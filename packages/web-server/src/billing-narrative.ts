import { maskSecrets } from '@aico/shared/secrets'
import { readingDay } from '@aico/shared/time'
import { readRoadmap } from '@aico/tasks'
import type { InvoicePresentation } from '@aico/time'
import { inAutomaticBilling } from './automatic-ai'
import { runBillingBatch } from './billing-attempt'
import { billingPrompt } from './billing-drafts'
import { allocation } from './billing-reconciliation'
import type { WebStore } from './db'
import { billingResponse, containsTaxId, type draftReviews, fingerprint } from './invoice-work'
import { type monthlyReview, usesWorkNote } from './monthly-review'

type Work = ReturnType<typeof monthlyReview>['work']
type Narrative = NonNullable<InvoicePresentation['narrative']>
type Signed = {
  instructions: string
  signature: string
  reviewer: string
  at: number
  narrative: Narrative
}

// Only signed-off work has a brief. A pending or flagged row has a private
// placeholder and must never be evidence, even when previewing the rest.
function source(store: WebStore, id: string, period: string, work: Work) {
  const rows = Object.entries(work).filter(([, item]) => item.brief)
  if (!rows.length || !store.billingEnabled(id)) return
  const key = 'billing-narrative:' + id + ':' + period
  const facts = store.ownerBilling('billing-evidence:' + id + ':' + period)
  const signature = fingerprint([rows.sort(([left], [right]) => left.localeCompare(right)), facts])
  const cached: Signed | null = JSON.parse(store.ownerBilling(key) ?? 'null')
  return {
    key,
    signature,
    rows,
    facts,
    instructions: cached?.instructions,
    current: cached?.signature === signature ? cached.narrative : undefined,
  }
}

export function savedNarrative(store: WebStore, id: string, period: string, work: Work) {
  return source(store, id, period, work)?.current
}

const paragraphs = { type: 'array', items: { type: 'string' } }
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['progress', 'invoice', 'highlight'],
  properties: { progress: paragraphs, invoice: paragraphs, highlight: { type: 'string' } },
}

function safe(line: string) {
  return (
    !containsTaxId(line) &&
    maskSecrets(line) === line &&
    !/[\p{Cc}<>@`\\]|:\/\/|(?:^|\s)[~/]/u.test(line)
  )
}

// A comma separating thousands is optional. The roadmap cannot supply numbers
// for a result. The reviewer is responsible for what each figure refers to.
function figures(line: string) {
  return (line.match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(',', ''))
}

function read(value: unknown, supported: Set<string>): Narrative | undefined {
  if (!value || typeof value !== 'object') return
  const { progress, invoice, highlight } = value as Partial<Narrative>
  const valid = (s: unknown) =>
    typeof s === 'string' && !!s.trim() && safe(s) && figures(s).every((n) => supported.has(n))
  const copy = (a: unknown): a is string[] =>
    Array.isArray(a) && (a.length === 1 || a.length === 2) && a.every(valid)
  if (!copy(progress) || !copy(invoice) || (highlight !== '' && !valid(highlight))) return
  return { progress, invoice, ...(highlight ? { highlight } : {}) }
}

export async function reviewNarrative(
  store: WebStore,
  project: { id: string; rootPath: string | null },
  period: string,
  work: Work,
  reviews: ReturnType<typeof draftReviews>,
): Promise<void> {
  const input = source(store, project.id, period, work)
  if (!input) return
  const prompt = billingPrompt('billing-client-review')
  const instructions = fingerprint(prompt)
  if (input.current && instructions === input.instructions) return
  const facts: unknown = JSON.parse(input.facts ?? 'null')
  const verifiedFacts =
    typeof facts === 'string' ? facts.split(/\r?\n/).filter(safe).join('\n') : null
  const reviewed = new Map<string, Work[string]>()
  const supportingEvidence = new Set<string>()
  const ownerConfirmed = new Set<string>()
  for (const [id, item] of input.rows) {
    const entry = store.getTimeEntry(id)
    if (entry?.project_id !== project.id) continue
    const choice = allocation(store, entry)
    if ((choice?.action === 'include' && choice.reason) || usesWorkNote(store, entry)) {
      // When the owner describes work outside the captured session, use
      // the approved wording once, without the private note or side topics.
      ownerConfirmed.add(item.description)
      continue
    }
    reviewed.set(fingerprint(item), item)
    const review = reviews.get(id)
    if (!review || review.mixed) continue
    const date = new Date(readingDay(entry.started_at)).toISOString().slice(0, 10)
    for (const line of [...review.view.evidence, ...review.changes]) {
      if (safe(line)) supportingEvidence.add(date + ' ' + line)
    }
  }
  const evidence = {
    reviewed: [...reviewed.values()],
    ...(ownerConfirmed.size ? { ownerConfirmed: [...ownerConfirmed] } : {}),
    supportingEvidence: [...supportingEvidence].sort(),
    verifiedFacts,
  }
  const supported = new Set(figures(JSON.stringify(evidence)))
  const roadmap = project.rootPath ? readRoadmap(project.rootPath) : null
  const roadmapContextOnly = [
    roadmap?.overview,
    ...(roadmap?.now.map((item) => item.text) ?? []),
  ].filter((line): line is string => !!line && safe(line))
  await runBillingBatch(
    store,
    [{ key: input.key, signature: fingerprint([input.signature, instructions]) }],
    (attempt) => attempt,
    inAutomaticBilling(),
    async () => {
      const response = await billingResponse(
        'summary',
        {
          cwd: project.rootPath ?? process.cwd(),
          schema,
          usageSource: 'billing',
          question: prompt + '\n' + JSON.stringify({ ...evidence, roadmapContextOnly }),
        },
        (value) => read(value, supported),
      )
      // An edit or disabling billing while the agent was working voids the answer.
      if (source(store, project.id, period, work)?.signature !== input.signature) return
      store.saveOwnerBilling(input.key, {
        instructions,
        signature: input.signature,
        at: Date.now(),
        reviewer: response.model,
        narrative: response.result,
      } satisfies Signed)
    },
    true,
  )
}

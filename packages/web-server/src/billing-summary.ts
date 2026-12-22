// Hours belong to the ledger. A writer can combine related descriptions, never
// choose which time to charge, how long it took or which entries are new.
import { effectiveMinutes, type InvoicePresentation } from '@aico/time'
import { inAutomaticBilling } from './automatic-ai'
import { runBillingBatch } from './billing-attempt'
import { ownerDay } from './billing-cycle'
import type { RequestRecord } from './billing-mail'
import { billingPrompt } from './billing-prompt'
import type { TimeEntryRow, WebStore } from './db'
import { billingResponse, fingerprint, type publicTextPolicy, validWording } from './invoice-work'
import type { monthlyReview } from './monthly-review'
import { paymentKey } from './retainer-refresh'

type Review = ReturnType<typeof monthlyReview>
type Rules = ReturnType<typeof publicTextPolicy>
type SentUpdate = Partial<RequestRecord> & {
  at: number
  deliveryConfirmed?: { at: number }
  project: string
  status: string
}
type Section = { title: string; description: string; recent: string; sources: number[] }

// A session can span several days or have several contributors. Count it
// once per period. Only the summary belongs in the client presentation.
export function workspaceUsage(
  store: Pick<WebStore, 'listTimeActivity'>,
  projectId: string,
  fromMs: number,
  toMs: number,
) {
  const sessions = new Set<string>()
  const days = new Map<string, Set<string>>()
  for (const { kind, session_id, at } of store.listTimeActivity({ projectId, fromMs, toMs })) {
    if (!session_id || (kind !== 'ws_input' && kind !== 'chat_send')) continue
    sessions.add(session_id)
    const day = ownerDay(at)
    if (!days.has(day)) days.set(day, new Set())
    days.get(day)!.add(session_id)
  }
  const usage = sessions.size
    ? `${sessions.size} project session${sessions.size === 1 ? '' : 's'} on ${days.size} day${days.size === 1 ? '' : 's'}. `
    : ''
  return {
    summary: usage + 'The team can test and share changes before they go live.',
    evidence: Object.fromEntries([...days].map(([day, ids]) => [day, [...ids]])),
  }
}

function lastUpdate(store: WebStore, project: string, start: number, end: number) {
  return store
    .listOwnerBilling('sent:' + project + ':refresh')
    .map(({ data }) => JSON.parse(data) as SentUpdate)
    .filter((s) => s.project === project && s.at >= start && s.at <= end)
    .sort((a, b) => b.at - a.at)
    .find(({ status, request }) => {
      // A lost send response may have been followed by a client decision
      // (including a decline) or a confirmed payment for this exact request.
      if (status === 'sent' || request?.decision) return true
      if (!request?.id) return false
      return !!JSON.parse(store.ownerBilling(paymentKey(project, request.id)) ?? 'null')?.paidAt
    })
}

function legacyCoverage(sent: SentUpdate, entries: readonly TimeEntryRow[], review: Review) {
  // Older updates stored only a total. Cover completed work first, then
  // any known part of an ongoing entry. Later postings were never included.
  let remaining = sent.request?.usedMinutes
  const coverage: Record<string, number> = {}
  const prior = entries
    .filter(
      (e) =>
        review.work[e.id] &&
        Date.parse(e.started_at) <= sent.at &&
        Date.parse(e.created_at) <= sent.at,
    )
    .sort((a, b) => Date.parse(a.ended_at) - Date.parse(b.ended_at) || a.id.localeCompare(b.id))
  for (const entry of prior) {
    if (remaining === undefined && Date.parse(entry.ended_at) > sent.at) continue
    const minutes = effectiveMinutes(entry)
    const covered = Math.min(minutes, remaining ?? minutes)
    if (remaining !== undefined) remaining -= covered
    coverage[entry.id] = covered
  }
  return coverage
}

export function prepaidWorkSummary(
  store: WebStore,
  project: string,
  period: { from: string; fromMs: number; toMs: number },
  entries: readonly TimeEntryRow[],
  review: Review,
  rules: Rules,
) {
  const sent = lastUpdate(store, project, period.fromMs, period.toMs)
  const coverage = sent && (sent.coverage ?? legacyCoverage(sent, entries, review))
  const breakdown = entries.flatMap((entry) => {
    const { id } = entry
    const item = review.work[id]
    const minutes = effectiveMinutes(entry)
    if (!item || minutes <= 0) return []
    const previous = coverage?.[id] ?? 0
    return [
      {
        id,
        title: item.title,
        minutes,
        recentMinutes: Math.max(0, minutes - previous),
        pending: review.pending.has(id),
      },
    ]
  })
  const titles = [...new Set(breakdown.map((row) => row.title))].sort()
  const topics = titles.map((title, index) => {
    const rows = breakdown.filter((row) => row.title === title)
    const facts = rows.map((row) => review.work[row.id])
    return {
      index,
      title,
      period: facts.find((item) => item.brief)?.brief ?? facts[0].description,
      recent: [
        ...new Set(
          rows.filter((row) => row.recentMinutes).map((row) => review.work[row.id].description),
        ),
      ],
    }
  })
  const key = 'prepaid-summary:' + project + ':' + period.from
  const signature = fingerprint(topics)
  const cached: { signature: string; instructions?: string; sections: Section[] } | null =
    JSON.parse(store.ownerBilling(key) ?? 'null')
  const reviewed =
    cached?.signature === signature ? readSections(cached.sections, topics, rules) : undefined
  const sections =
    reviewed ??
    topics.map((topic) => ({
      title: topic.title,
      description: topic.period,
      recent: topic.recent[0] ?? '',
      sources: [topic.index],
    }))
  const byTitle = new Map(sections.flatMap((s) => s.sources.map((i) => [titles[i], s] as const)))
  const grouped = breakdown.map((row) => ({ ...row, title: byTitle.get(row.title)!.title }))
  const outcomes: { title: string; description: string; minutes: number }[] = []
  const work: typeof outcomes = []
  for (const { title, description, recent } of sections) {
    const rows = grouped.filter((row) => row.title === title)
    const minutes = rows.reduce((n, row) => n + row.minutes, 0)
    const delta = rows.reduce((n, row) => n + row.recentMinutes, 0)
    outcomes.push({ title, description, minutes })
    if (delta) work.push({ title, description: recent, minutes: delta })
  }
  const update = {
    ...(sent ? { since: ownerDay(sent.deliveryConfirmed?.at ?? sent.at) } : {}),
    minutes: work.reduce((n, row) => n + row.minutes, 0),
    work,
  } satisfies InvoicePresentation['update']
  return {
    key,
    signature,
    instructions: cached?.instructions,
    topics,
    breakdown: grouped,
    outcomes,
    update,
    narrative: reviewed
      ? {
          progress: work.map((row) => row.description),
          invoice: outcomes.map((row) => row.description),
        }
      : undefined,
  }
}

function readSections(value: unknown, topics: { recent: string[] }[], rules: Rules) {
  if (!Array.isArray(value) || !value.length) return
  const remaining = new Set(topics.map((_, index) => index))
  const headings = new Set<string>()
  const result: Section[] = []
  for (const s of value) {
    if (
      !s ||
      !validWording(s, rules) ||
      headings.has(s.title) ||
      !Array.isArray(s.sources) ||
      !s.sources.length ||
      typeof s.recent !== 'string'
    )
      return
    headings.add(s.title)
    let hasNew = false
    for (const source of s.sources) {
      if (!remaining.delete(source)) return
      hasNew ||= !!topics[source].recent.length
    }
    if (hasNew ? !validWording({ title: s.title, description: s.recent }, rules) : !!s.recent)
      return
    result.push({
      title: s.title,
      description: s.description,
      recent: s.recent,
      sources: s.sources,
    })
  }
  if (!remaining.size) return result
}

const sectionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sections'],
  properties: {
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'description', 'recent', 'sources'],
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          recent: { type: 'string' },
          sources: { type: 'array', items: { type: 'integer' } },
        },
      },
    },
  },
}

// Reuse the existing on-demand narrative pass. The owner and both documents
// share a grouping. New work has its own evidence and never borrows a full brief.
export async function reviewPrepaidSummary(
  store: WebStore,
  project: { id: string; rootPath: string | null },
  summary: ReturnType<typeof prepaidWorkSummary>,
  rules: Rules,
) {
  if (!summary.topics.length) return
  const { key, signature, topics } = summary
  const prompt = billingPrompt('billing-client-review')
  const instructions = fingerprint(prompt)
  if (summary.narrative && instructions === summary.instructions) return
  await runBillingBatch(
    store,
    [{ key, signature: fingerprint([signature, prompt]) }],
    (a) => a,
    inAutomaticBilling(),
    async () => {
      const response = await billingResponse(
        'summary',
        {
          cwd: project.rootPath ?? process.cwd(),
          schema: sectionSchema,
          usageSource: 'billing',
          question: prompt + '\n' + JSON.stringify({ kind: 'prepaid', topics }),
        },
        (value) => readSections((value as { sections?: unknown })?.sections, topics, rules),
      )
      if (store.billingEnabled(project.id))
        store.saveOwnerBilling(key, {
          signature,
          instructions,
          sections: response.result,
          reviewer: response.model,
          at: Date.now(),
        })
    },
    true,
  )
}

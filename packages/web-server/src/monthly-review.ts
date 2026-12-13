// Only the owner's monthly work descriptions pass through here. The reviewer has
// no authority to add time, change prices, approve an overage or send anything.
import { readingDay } from '@aico/shared/time'
import { readRoadmap } from '@aico/tasks'
import { effectiveMinutes } from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import type { Agreement } from './billing-cycle'
import type { TimeEntryRow, WebStore } from './db'
import {
  type draftReviews,
  fingerprint,
  type publicTextPolicy,
  validWording,
  type WorkDrafter,
  writeOutcomes,
} from './invoice-work'

type Rules = ReturnType<typeof publicTextPolicy>
type Reviews = ReturnType<typeof draftReviews>
type Copy = { title: string; description: string }
type Decision = Copy & { signature: string; reason?: string; reviewer: string; at: number }
type Item = {
  entry: TimeEntryRow
  review: NonNullable<ReturnType<Reviews['get']>>
  evidence: string[]
  signature: string
  key: string
  decision?: Decision
  conflict?: string
}
export function cycleEntry(e: TimeEntryRow, owner: string, plan: Agreement) {
  return (
    e.source !== 'agent' &&
    (e.user_email === owner ||
      (e.user_email === plan.priorAuthor &&
        e.source === 'auto' &&
        Date.parse(e.started_at) < plan.trackingFrom))
  )
}

function saved(store: WebStore, key: string, signature: string, rules: Rules) {
  const decision: Decision | null = JSON.parse(store.ownerBilling(key) ?? 'null')
  if (decision?.signature === signature && (decision.reason || validWording(decision, rules)))
    return decision
}

// A later block covered by a previous quarter still contributes to its description.
function inputs(store: WebStore, entries: TimeEntryRow[], reviews: Reviews, rules: Rules) {
  const items: Item[] = []
  const paid = new Map<string, Item>()
  for (const entry of [...entries].sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const review = reviews.get(entry.id)
    if (
      !review ||
      !entry.billable ||
      entry.invoice_id ||
      entry.source === 'agent' ||
      entry.status === 'invoiced' ||
      review.view.state === 'excluded'
    )
      continue
    const evidence = [...new Set([...review.view.evidence, ...review.changes])]
    const day = JSON.stringify([
      entry.project_id,
      entry.user_email,
      readingDay(Date.parse(entry.started_at)),
    ])
    const clock = entry.source_ref?.startsWith('clock:')
    if (effectiveMinutes(entry) <= 0) {
      const prior = paid.get(day)
      if (clock && prior && !entry.billable_minutes && !entry.adjustment_min && evidence.length) {
        prior.evidence.push(...evidence)
        prior.signature = fingerprint([prior.signature, review.attempt])
      }
      continue
    }
    const item: Item = {
      entry,
      review,
      conflict: review.mixed
        ? 'This interval includes other project activity or overlapping identities.'
        : review.manual && review.view.state === 'review'
          ? 'The saved description no longer matches this activity.'
          : undefined,
      evidence,
      key: 'work-check:' + entry.project_id + ':' + entry.id,
      signature: fingerprint([review.view.revision, review.signals, evidence]),
    }
    if (clock) paid.set(day, item)
    items.push(item)
  }
  for (const item of items)
    if (!item.conflict) item.decision = saved(store, item.key, item.signature, rules)
  return items
}

function groupsFor(store: WebStore, items: Item[], rules: Rules, period: string) {
  const groups = new Map<string, Item[]>()
  for (const item of items) {
    const d = item.decision
    if (!d || d.reason) continue
    const rows = groups.get(d.title) ?? []
    rows.push(item)
    groups.set(d.title, rows)
  }
  return [...groups].map(([title, rows]) => {
    const descriptions = [...new Set(rows.map((r) => r.decision!.description))]
    const key = 'work-brief:' + rows[0].entry.project_id + ':' + period + ':' + fingerprint(title)
    const signature = fingerprint(
      rows.map(({ signature, decision }) => [signature, decision!.title, decision!.description]),
    )
    const decision =
      descriptions.length === 1 ? rows[0].decision : saved(store, key, signature, rules)
    return { title, rows, key, signature, decision, descriptions }
  })
}

export function monthlyReview(
  store: WebStore,
  entries: TimeEntryRow[],
  reviews: Reviews,
  rules: Rules,
  period: string,
) {
  const items = inputs(store, entries, reviews, rules)
  const work: Record<string, Copy & { brief?: string }> = Object.create(null)
  const status = {
    pendingMinutes: 0,
    reviewedMinutes: 0,
    flaggedMinutes: 0,
    flags: [] as { id: string; started_at: string; minutes: number; reason: string }[],
  }
  const groups = groupsFor(store, items, rules, period)
  for (const { entry, decision, review, conflict } of items) {
    const minutes = effectiveMinutes(entry)
    const group = groups.find((g) => g.title === decision?.title)
    const reason = conflict || decision?.reason || group?.decision?.reason
    if (reason) {
      status.flaggedMinutes += minutes
      status.flags.push({ id: entry.id, started_at: entry.started_at, minutes, reason })
      work[entry.id] = {
        title: 'Time under review',
        description: 'Included in this draft total pending reconciliation.',
      }
    } else if (decision && group?.decision) {
      status.reviewedMinutes += minutes
      work[entry.id] = {
        title: decision.title,
        description: decision.description,
        brief: group.decision.description,
      }
    } else {
      status.pendingMinutes += minutes
      work[entry.id] = {
        title: 'Work summary pending',
        description: 'Recorded time awaiting review.',
      }
    }
    if (!review.manual) {
      const { title, description } = decision && !reason ? decision : work[entry.id]
      Object.assign(review.view, {
        title,
        description,
        reason: reason || (decision ? 'AI reviewed this description.' : 'Awaiting AI review.'),
      })
    }
  }
  return { status, work }
}

type Check = { key: string; signature: string; lines: string[]; fixed?: Copy; heading?: string }

export async function reviewMonthlyWork(
  store: WebStore,
  project: { id: string; rootPath: string | null },
  entries: TimeEntryRow[],
  reviews: Reviews,
  rules: Rules,
  period: string,
  reviewer: WorkDrafter = (input, cwd) => writeOutcomes(input, cwd, 'review', undefined, rules),
  grouper: WorkDrafter = (input, cwd) => writeOutcomes(input, cwd, true, undefined, rules),
) {
  const items = inputs(store, entries, reviews, rules)
  let updated = 0
  async function run(checks: Check[], agent: WorkDrafter) {
    for (let offset = 0; offset < checks.length; offset += policy.journal.batchSize) {
      const batch = checks.slice(offset, offset + policy.journal.batchSize)
      const response = await agent(
        batch.map((c) => c.lines),
        project.rootPath ?? process.cwd(),
      )
      const answers =
        response && typeof response === 'object' && 'items' in response ? response.items : null
      if (!Array.isArray(answers) || !store.billingEnabled(project.id)) return
      for (const [index, check] of batch.entries()) {
        const matches = answers.filter((a) => a?.index === index)
        if (matches.length !== 1) continue
        const answer = matches[0]
        const copy = { title: check.heading ?? answer.title, description: answer.description }
        if (!['outcome', 'support', 'uncertain', 'unrelated'].includes(answer.kind)) continue
        const reason =
          answer.kind === 'unrelated'
            ? 'The evidence points to work outside this project.'
            : answer.kind === 'uncertain'
              ? 'The activity conflicts with the proposed work description.'
              : check.fixed &&
                  (copy.title !== check.fixed.title || copy.description !== check.fixed.description)
                ? 'The saved description differs from the work the agent found.'
                : ''
        if (!reason && !validWording(copy, rules)) continue
        const source = response as { model?: string; reviewers?: Record<number, string> }
        const reviewer = source.reviewers?.[index] ?? source.model
        const decision: Decision = {
          signature: check.signature,
          reviewer: typeof reviewer === 'string' ? reviewer : 'session',
          at: Date.now(),
          ...(reason
            ? {
                title: '',
                description: '',
                reason:
                  typeof answer.reason === 'string' && rules.safe(answer.reason)
                    ? answer.reason
                    : reason,
              }
            : copy),
        }
        store.saveOwnerBilling(check.key, decision)
        if (!check.heading) updated++
      }
    }
  }
  const missing = items.filter((i) => !i.decision && !i.conflict)
  if (missing.length) {
    const roadmap = project.rootPath ? readRoadmap(project.rootPath) : null
    const context = [roadmap?.overview, ...(roadmap?.now.map((r) => r.text) ?? [])]
      .flatMap((s) => (s && rules.safe(s) ? [s] : []))
      .slice(0, policy.journal.maxSentences)
    const headings = [
      ...new Set(items.flatMap((i) => (i.decision?.title ? [i.decision.title] : []))),
    ]
    await run(
      missing.map(({ key, signature, review, entry, evidence }) => {
        const { title, description } = review.view
        const fixed = review.manual ? { title, description } : undefined
        const lines = [
          'Activity: ' +
            (entry.source === 'manual' ? 'owner logged project time' : review.signals.join(', ')),
          ...(fixed
            ? ['Owner wording. Return both fields unchanged if supported: ' + JSON.stringify(fixed)]
            : evidence.length
              ? ['Unverified proposal: ' + title + ' — ' + description]
              : []),
          ...(headings.length ? ['Previous headings only: ' + headings.join(', ')] : []),
          ...(context.length ? ['Plan for context only: ' + context.join(' ')] : []),
          'Direct evidence:',
          ...evidence,
        ]
        return { key, signature, fixed, lines }
      }),
      reviewer,
    )
    for (const item of missing) item.decision = saved(store, item.key, item.signature, rules)
  }
  await run(
    groupsFor(store, items, rules, period).flatMap(
      ({ decision, key, signature, title, descriptions }) =>
        decision
          ? []
          : [
              {
                key,
                signature,
                heading: title,
                lines: [title, ...descriptions],
              },
            ],
    ),
    grouper,
  )
  return { updated }
}

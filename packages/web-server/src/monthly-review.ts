// Only the owner's monthly work descriptions pass through here. The reviewer has
// no authority to add time, change prices, approve an overage or send anything.
import { maskSecrets } from '@aico/shared/secrets'
import { readRoadmap } from '@aico/tasks'
import { effectiveMinutes, workRange } from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import { inAutomaticBilling } from './automatic-ai'
import { runBillingBatch } from './billing-attempt'
import { type Agreement, agreement, billingCalendar } from './billing-cycle'
import { type Adjustment, allocation, type Flag } from './billing-reconciliation'
import { DEFAULT_BILLING_ROUND_MIN, type TimeEntryRow, type WebStore } from './db'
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
type Decision = Copy & {
  signature: string
  reason?: string
  reviewer: string
  at: number
  recommendedMinutes?: number
  candidate?: Copy
  // Historical presence-only events verified against the session timeline.
  inactive?: boolean
}
type Item = {
  entry: TimeEntryRow
  review: NonNullable<ReturnType<Reviews['get']>>
  evidence: string[]
  signature: string
  key: string
  decision?: Decision
  conflict?: string
  choice?: ReturnType<typeof allocation>
  manualNote?: string
  manualOverlap?: boolean
  merged?: boolean
  continuations?: TimeEntryRow[]
}

// Only a manual entry explicitly marked by its owner can supply context.
// Read the current note from the entry so a later correction takes effect.
export const manualWorkKey = (entry: TimeEntryRow) =>
  'manual-work:' + entry.project_id + ':' + entry.id

export function usesWorkNote(store: Pick<WebStore, 'ownerBilling'>, entry: TimeEntryRow) {
  return entry.source === 'manual' && !!store.ownerBilling(manualWorkKey(entry))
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

function saved(
  store: Pick<WebStore, 'ownerBilling'>,
  key: string,
  signature: string,
  rules: Rules,
) {
  const decision: Decision | null = JSON.parse(store.ownerBilling(key) ?? 'null')
  if (decision?.signature === signature && (decision.reason || validWording(decision, rules)))
    return decision
}

// A later block covered by a previous quarter still contributes to its description.
function inputs(store: WebStore, entries: TimeEntryRow[], reviews: Reviews, rules: Rules) {
  const items: Item[] = []
  const reconciled: Adjustment[] = []
  const plan = entries.length ? agreement(store, entries[0].project_id) : null
  const decisions = store.billingReads(
    entries.flatMap(({ project_id, id }) => {
      const suffix = project_id + ':' + id
      return [
        'time-resolution:' + suffix,
        'manual-work:' + suffix,
        'work-check:' + suffix,
        'confirmed-work:' + suffix,
      ]
    }),
  )
  const dayOf = billingCalendar()
  const paid = new Map<string, Item>()
  for (const entry of [...entries].sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const day = JSON.stringify([
      entry.project_id,
      entry.user_email,
      dayOf(Date.parse(entry.started_at)),
    ])
    const clock = entry.source === 'auto' && entry.source_ref?.startsWith('clock:')
    // A new paid block starts a new quarter, even when the owner excludes it.
    if (clock && entry.billable_minutes > 0) paid.delete(day)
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
    if (effectiveMinutes(entry) <= 0) {
      const prior = paid.get(day)
      if (clock && prior && !entry.billable_minutes && !entry.adjustment_min) {
        // Daily rounding may assign no additional minutes to a real interval.
        // Keep it with the paying row without turning the gap into worked time.
        if (
          entry.raw_minutes > 0 &&
          (!review.signals.length ||
            review.signals.some((kind) => kind !== 'ws_visible' && kind !== 'git_commit'))
        ) {
          prior.continuations ??= []
          prior.continuations.push(entry)
          if (review.uncertain && !prior.choice)
            prior.conflict = 'Check whether this work belongs to the client or internal overhead.'
        }
        if (evidence.length) {
          prior.evidence.push(...evidence)
          prior.signature = fingerprint([prior.signature, review.attempt])
        }
      }
      continue
    }
    const choice = allocation(decisions, entry)
    if (choice) {
      reconciled.push({
        id: entry.id,
        started_at: entry.started_at,
        action: choice.action,
        ...(choice.group ? { group: choice.group } : {}),
        recordedMinutes: effectiveMinutes(entry),
        minutes: choice.minutes || effectiveMinutes(entry),
        reason:
          choice.reason ||
          (choice.action === 'omit' ? 'Left off this bill.' : 'Confirmed as project work.'),
      })
      if (choice.action === 'omit') continue
    }
    // Imported change-only rows used an earlier identity. Require an actual
    // intersection with the owner's activity, and room for the whole change
    // in the paid interval. Rounding alone is never evidence of overlap.
    if (
      !choice &&
      plan?.owner &&
      entry.user_email === plan.priorAuthor &&
      entry.user_email !== plan.owner &&
      Date.parse(entry.started_at) < plan.trackingFrom &&
      entry.source === 'auto' &&
      entry.status === 'draft' &&
      !entry.adjustment_min &&
      !review.mixed &&
      !review.manual &&
      review.signals.length === 1 &&
      review.signals[0] === 'git_commit'
    ) {
      const host = items.findLast(
        (i) =>
          i.entry.user_email === plan.owner &&
          i.entry.source === 'auto' &&
          i.entry.status === 'draft' &&
          !i.conflict &&
          !i.entry.adjustment_min &&
          !i.review.manual &&
          i.review.signals.some((k) => k !== 'ws_visible' && k !== 'git_commit') &&
          i.entry.started_at <= entry.started_at &&
          i.entry.ended_at >= entry.started_at &&
          Date.parse(entry.ended_at) <=
            Date.parse(i.entry.started_at) +
              (i.choice?.minutes ?? effectiveMinutes(i.entry)) * 60000,
      )
      if (host) {
        host.merged = true
        host.evidence = [...new Set([...host.evidence, ...evidence])]
        host.signature = fingerprint([host.signature, review.attempt, evidence])
        reconciled.push({
          id: entry.id,
          started_at: entry.started_at,
          action: 'covered',
          minutes: effectiveMinutes(entry),
          recordedMinutes: effectiveMinutes(entry),
          reason:
            'The same change falls inside a paid work session. Its details are included there.',
        })
        continue
      }
    }
    const manualNote = usesWorkNote(decisions, entry) ? entry.note.trim() : undefined
    const item: Item = {
      manualNote,
      choice,
      entry,
      review,
      conflict: choice
        ? undefined
        : review.mixed
          ? 'This interval includes other project activity or overlapping identities.'
          : review.uncertain
            ? 'Check whether this work belongs to the client or internal overhead.'
            : review.manual && review.view.state === 'review'
              ? 'The saved description no longer matches this activity.'
              : undefined,
      evidence,
      key: (choice ? 'confirmed-work:' : 'work-check:') + entry.project_id + ':' + entry.id,
      signature: fingerprint([
        review.view.revision,
        review.signals,
        evidence,
        ...(choice ? [choice] : []),
        ...(manualNote !== undefined ? [manualNote] : []),
      ]),
    }
    if (clock) paid.set(day, item)
    items.push(item)
  }
  const billable = items.filter((item) => {
    const { entry, review, evidence, choice } = item
    // Attach the shared review after all covered evidence has been merged.
    // Every member must read and write the same decision and signature.
    if (choice?.group) {
      item.key = 'confirmed-group:' + entry.project_id + ':' + choice.group
      item.signature = fingerprint([choice.group, choice.reason])
    }
    if (!item.conflict) {
      item.decision = saved(decisions, item.key, item.signature, rules)
      // The working agent already supplied the client copy. More than one
      // outcome or a merged interval still needs the regular synthesis pass.
      if (
        !item.decision &&
        !choice &&
        !review.manual &&
        review.outcome &&
        !item.continuations &&
        !item.merged &&
        evidence.includes(review.outcome.description)
      ) {
        item.decision = {
          ...review.outcome,
          signature: item.signature,
          reviewer: 'session',
          at: Date.parse(entry.started_at),
        }
      }
    }
    // Earlier clocks made a draft just because a terminal attached. Preserve
    // signed work, disputed entries and owner edits. A verified reconnect or
    // a mere presence event with no other evidence needs no time decision.
    if (
      entry.source === 'auto' &&
      entry.status === 'draft' &&
      !choice &&
      !review.manual &&
      !entry.adjustment_min &&
      !entry.note?.trim() &&
      !evidence.length &&
      review.signals.length === 1 &&
      review.signals[0] === 'ws_visible' &&
      (!item.decision || item.decision.inactive)
    ) {
      const minutes = effectiveMinutes(entry)
      reconciled.push({
        id: entry.id,
        started_at: entry.started_at,
        minutes,
        recordedMinutes: minutes,
        action: 'inactive',
        reason: item.decision?.reason || 'The session opened without any recorded project work.',
      })
      return false
    }
    // Input establishes activity, not its purpose. Evaluate after merging the
    // whole quarter and honoring explicit choices, before any model can infer
    // the work from a neighboring entry or the project plan.
    if (
      !choice &&
      !item.conflict &&
      !review.manual &&
      entry.source === 'auto' &&
      entry.status === 'draft' &&
      entry.source_ref?.startsWith('clock:') &&
      !evidence.length
    ) {
      item.decision = undefined
      item.conflict =
        entry.raw_minutes +
        ' min recorded, ' +
        effectiveMinutes(entry) +
        ' min after daily rounding. There is no work description. Review the activity before deciding.'
    }
    return true
  })
  // Check only actual work intervals still on the bill. Rounding never extends
  // an interval. Between two quick entries, flag only the later submission.
  for (const item of billable) {
    if (item.manualNote === undefined || item.choice || item.conflict || workRange(item.entry))
      continue
    const { entry } = item
    const start = Date.parse(entry.started_at)
    const end = Date.parse(entry.ended_at)
    const intersects = (row: TimeEntryRow) =>
      Math.max(start, Date.parse(row.started_at)) < Math.min(end, Date.parse(row.ended_at))
    if (
      billable.some((other) => {
        const row = other.entry
        if (
          row.project_id !== entry.project_id ||
          row.user_email !== entry.user_email ||
          workRange(row) ||
          row.id === entry.id
        )
          return false
        if (
          other.manualNote !== undefined &&
          (row.created_at > entry.created_at ||
            (row.created_at === entry.created_at && row.id > entry.id))
        )
          return false
        return intersects(row) || other.continuations?.some(intersects)
      })
    ) {
      item.conflict = 'This entry overlaps other billable work on this project.'
      item.manualOverlap = true
      item.decision = undefined
    }
  }
  return { items: billable, reconciled }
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
  const { items, reconciled } = inputs(store, entries, reviews, rules)
  const work: Record<string, Copy & { brief?: string }> = Object.create(null)
  const pending = new Set<string>()
  const status = {
    pendingMinutes: 0,
    reviewedMinutes: 0,
    flaggedMinutes: 0,
    flags: [] as Flag[],
    reconciled,
  }
  const groups = groupsFor(store, items, rules, period)
  for (const { entry, decision, review, conflict, evidence, choice, manualOverlap } of items) {
    const minutes = choice?.minutes ?? effectiveMinutes(entry)
    const group = groups.find((g) => g.title === decision?.title)
    const reason = conflict || decision?.reason || (!choice && group?.decision?.reason) || undefined
    if (reason) {
      status.flaggedMinutes += minutes
      // Zero also meant "unknown" in saved reviews. A split drops the
      // remainder, so require the owner to enter it explicitly as well.
      const supported =
        !conflict &&
        evidence.length > 0 &&
        decision?.candidate &&
        decision.recommendedMinutes === minutes &&
        validWording(decision.candidate, rules)
      status.flags.push({
        id: entry.id,
        started_at: entry.started_at,
        minutes,
        reason,
        evidence,
        canInclude: true,
        ...(supported && { recommendation: { action: 'include' as const, minutes } }),
        suggestion: manualOverlap
          ? 'Compare the two intervals and count any shared time only once.'
          : reason,
      })
      work[entry.id] = {
        title: 'Time under review',
        description: 'Included in this draft total pending reconciliation.',
      }
    } else if (decision && group?.decision) {
      status.reviewedMinutes += minutes
      work[entry.id] = {
        title: decision.title,
        description: decision.description,
        brief: group.decision.reason ? decision.description : group.decision.description,
      }
    } else {
      pending.add(entry.id)
      status.pendingMinutes += minutes
      // Keep reviewed details visible while the shared brief is deferred.
      // The period remains pending for issuance until that brief is validated.
      work[entry.id] = decision
        ? { title: decision.title, description: decision.description }
        : {
            title: 'Work summary pending',
            description: 'Recorded time awaiting review.',
          }
    }
    if (!review.manual || choice) {
      review.view.evidence = evidence
      const { title, description } = decision && !reason ? decision : work[entry.id]
      Object.assign(review.view, {
        title,
        description,
        reason: reason || (decision ? 'AI reviewed this description.' : 'Awaiting AI review.'),
      })
    }
  }
  return { status, work, pending }
}

type Check = {
  confirmed?: boolean
  key: string
  signature: string
  lines: string[]
  fixed?: Copy
  heading?: string
}

export async function reviewMonthlyWork(
  store: WebStore,
  project: { id: string; rootPath: string | null },
  readWork: () => { rows: TimeEntryRow[]; reviews: Reviews },
  rules: Rules,
  period: string,
  reviewer: WorkDrafter = (input, cwd) => writeOutcomes(input, cwd, 'review', undefined, rules),
  grouper: WorkDrafter = (input, cwd) => writeOutcomes(input, cwd, true, undefined, rules),
  summary = true,
) {
  const readItems = () => {
    const { rows, reviews } = readWork()
    return inputs(store, rows, reviews, rules).items
  }
  const unchecked = (items: Item[]) => items.filter((item) => !item.decision && !item.conflict)
  const ungrouped = (items: Item[]) =>
    groupsFor(store, items, rules, period).filter(({ decision }) => !decision)
  let updated = 0
  async function run(
    checks: Check[],
    agent: WorkDrafter,
    pending: (items: Item[]) => { key: string; signature: string }[],
  ) {
    for (let offset = 0; offset < checks.length; offset += policy.journal.batchSize) {
      if (!store.billingEnabled(project.id)) return
      // Exclusions, edits and allocations can change while a prior batch is running.
      const batch = checks.slice(offset, offset + policy.journal.batchSize)
      const current =
        offset === 0
          ? null
          : new Map(pending(readItems()).map(({ key, signature }) => [key, signature]))
      await runBillingBatch(
        store,
        current ? batch.filter(({ key, signature }) => current.get(key) === signature) : batch,
        (check) => check,
        inAutomaticBilling(),
        async (batch) => {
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
                      (copy.title !== check.fixed.title ||
                        copy.description !== check.fixed.description)
                    ? 'The saved description differs from the work the agent found.'
                    : ''
            // An agent may edit copy, never reverse an explicit time decision.
            if (reason && check.confirmed) continue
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
                    ...(answer.kind === 'uncertain' &&
                    answer.recommendedMinutes > 0 &&
                    validWording(copy, rules)
                      ? { candidate: copy }
                      : {}),
                    ...(answer.kind === 'uncertain' &&
                    !check.fixed &&
                    Number.isInteger(answer.recommendedMinutes) &&
                    answer.recommendedMinutes > 0
                      ? { recommendedMinutes: answer.recommendedMinutes }
                      : {}),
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
        },
        true,
      )
    }
  }
  if (!store.billingEnabled(project.id)) return { updated }
  const items = readItems()
  const missing = unchecked(items)
  const step = store.getProjectSettings(project.id)?.billing_round_min ?? DEFAULT_BILLING_ROUND_MIN
  if (missing.length) {
    const roadmap = project.rootPath ? readRoadmap(project.rootPath) : null
    const context = [roadmap?.overview, ...(roadmap?.now.map((r) => r.text) ?? [])]
      .flatMap((s) => (s && rules.safe(s) ? [s] : []))
      .slice(0, policy.journal.maxSentences)
    const headings = [
      ...new Set(items.flatMap((i) => (i.decision?.title ? [i.decision.title] : []))),
    ]
    await run(
      [...new Map(missing.map((i) => [i.key, i])).values()].map(
        ({ key, signature, review, entry, evidence, choice, manualNote }) => {
          const ownerContext = choice?.reason || (!review.manual || choice ? manualNote : undefined)
          if (ownerContext)
            return {
              key,
              signature,
              confirmed: !!choice,
              lines: [
                'Owner-confirmed project work',
                'Owner context: ' + maskSecrets(ownerContext),
              ],
            }
          const { title, description } = review.view
          const fixed = review.manual && !choice ? { title, description } : undefined
          // Keep the supported work behind an accepted split, without passing
          // the private explanation of the excluded portion to the writer.
          const prior =
            choice &&
            saved(
              store,
              'work-check:' + entry.project_id + ':' + entry.id,
              fingerprint([review.view.revision, review.signals, evidence]),
              rules,
            )
          const lines = [
            ...(choice ? ['Owner-confirmed project work'] : []),
            ...(prior?.candidate &&
            prior.recommendedMinutes === choice?.minutes &&
            validWording(prior.candidate, rules)
              ? ['Proposed description for the included work: ' + prior.candidate.description]
              : []),
            'Recorded: ' +
              (choice?.minutes ?? effectiveMinutes(entry)) +
              ' minutes. Increment: ' +
              step +
              ' minutes.',
            'Activity: ' +
              (entry.source === 'manual' ? 'owner logged project time' : review.signals.join(', ')),
            ...(fixed
              ? [
                  'Owner wording. Return both fields unchanged if supported: ' +
                    JSON.stringify(fixed),
                ]
              : evidence.length
                ? ['Unverified proposal: ' + title + ' — ' + description]
                : []),
            ...(headings.length ? ['Previous headings only: ' + headings.join(', ')] : []),
            ...(context.length ? ['Plan for context only: ' + context.join(' ')] : []),
            'Direct evidence:',
            ...evidence,
          ]
          return { key, signature, fixed, lines, confirmed: !!choice }
        },
      ),
      reviewer,
      unchecked,
    )
  }
  if (!summary || !store.billingEnabled(project.id)) return { updated }
  await run(
    ungrouped(missing.length ? readItems() : items).map(
      ({ key, signature, title, descriptions }) => ({
        key,
        signature,
        heading: title,
        lines: [title, ...descriptions],
      }),
    ),
    grouper,
    ungrouped,
  )
  return { updated }
}

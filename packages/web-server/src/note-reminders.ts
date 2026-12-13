// The leased note-reminders job calls POST /api/notes/reminders/run every minute.
// Note and billing claims sync to the other owner hub. Ask snoozes stay local.
// All three use the same reminder interrupt and the owner's notification settings.

import type { NoteRow } from '@aico/notes/data'
import type { NotesStore } from '@aico/notes/db'
import type { Notifier } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { ago as agoText, readingDay } from '@aico/shared/time'
import type { Ask } from './asks'
import type { SnoozeRow, WebStore } from './db'
import { fromThisMachine } from './guard'
import type { Router } from './http'
import { taxReviewsOn } from './tax-calendar'
import { HttpError } from './tether'
import { isPersonalWorkstationHost } from './users'

const TITLE_MAX = 120
/** A reminder this much later than its time says how late it is. */
const LATE_MS = 5 * 60_000

/** Local ask snooze store methods needed by the 1-minute reminder tick. */
export interface SnoozeReminderStore {
  dueSnoozes(nowMs?: number): SnoozeRow[]
  claimSnooze(askId: string, nowMs?: number): SnoozeRow | null
  releaseSnooze(askId: string, until: number): void
  deleteSnooze(askId: string): boolean
}

type BillingReminderStore = Pick<
  WebStore,
  'hostName' | 'allProjectSettings' | 'ownerBilling' | 'saveOwnerBilling' | 'listOwnerBilling'
>

export interface ReminderDeps {
  store: NotesStore
  billing?: BillingReminderStore
  notifier: Pick<Notifier, 'receive'>
  publicHost: string | null
  now?: () => number
  /** Local hub-only ask snoozes to wake when `until <= now` (never synced). */
  snoozes?: SnoozeReminderStore
  /** Optional asks source so closed/withdrawn asks are pruned rather than woken. */
  asks?: { list(): Promise<Ask[]> }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** "3 h ago", "2 days ago" for a time `ms` back: no clock time, since the two hosts do not share a time zone. */
export const ago = (ms: number): string => agoText(0, ms)

/** What the notice calls the note: its title, else the first line of its text. */
function nameOf(note: NoteRow): string {
  const title = note.title.trim() || note.body.trim().split('\n', 1)[0]?.trim() || ''
  const clean = maskSecrets(title).replace(/\s+/g, ' ')
  if (!clean) return 'Untitled note'
  return [...clean].length > TITLE_MAX ? `${[...clean].slice(0, TITLE_MAX - 1).join('')}…` : clean
}

export function reminderNotice(
  publicHost: string | null,
  path: string,
  content: { key: string; title: string; body: string },
) {
  return {
    v: 1,
    source: 'aico',
    kind: 'info',
    severity: 'warning',
    push: 'phone',
    interrupt: 'reminder',
    ...content,
    cooldown: 86_400,
    ...(publicHost
      ? {
          open: `https://${publicHost}${path}`,
          actions: ['open', 'mark-read'],
          primary: 'open',
        }
      : {}),
  }
}

function noticeFor(note: NoteRow, sentAt: number, publicHost: string | null) {
  const remindAt = note.remind_at as number
  const late = sentAt - remindAt
  return reminderNotice(publicHost, `/notes?id=${note.id}`, {
    key: `reminder:${note.id}:${remindAt}`,
    title: `Reminder: ${nameOf(note)}`,
    body: late > LATE_MS ? `This was due ${ago(late)}.` : 'It is due now.',
  })
}

function snoozeNoticeFor(
  snooze: SnoozeRow,
  ask: Ask | undefined,
  sentAt: number,
  publicHost: string | null,
) {
  const late = sentAt - snooze.until
  const requester = ask?.requester ? maskSecrets(ask.requester).replace(/\s+/g, ' ').trim() : ''
  const who = requester
    ? `“${[...requester].length > TITLE_MAX ? `${[...requester].slice(0, TITLE_MAX - 1).join('')}…` : requester}”`
    : 'A snoozed question'
  return reminderNotice(publicHost, `/?ask=${snooze.ask_id}`, {
    key: `reminder:snooze:${snooze.ask_id}:${snooze.until}`,
    title: 'Snoozed question is back',
    body:
      late > LATE_MS
        ? `${who} was due back ${ago(late)}. Open Aico to answer it.`
        : `${who} is back. Open Aico to answer it.`,
  })
}

/** One private mark per installment, even if relief changes the date or combines several reviews. */
function billingReviews(store: BillingReminderStore, today: string): string[] {
  const key = (year: number, quarter: number) => `tax-reminder:${year}:Q${quarter}`
  const pending = new Set(
    taxReviewsOn(today)
      .map(({ taxYear, quarter }) => key(taxYear, quarter))
      .filter((id) => store.ownerBilling(id) === null),
  )
  if (!pending.size || ![...store.allProjectSettings().values()].some((s) => s.billing_enabled))
    return []

  // A January payment can cover the prior tax year. Never infer an unassigned quarter.
  for (const { data } of store.listOwnerBilling('tax')) {
    const { tax_year, quarter, paid_on, amount_cents } = JSON.parse(data)
    if (quarter != null && paid_on <= today && amount_cents > 0)
      pending.delete(key(tax_year, quarter))
  }
  return [...pending]
}

/** Queue reminders on the leased job's existing local route. */
export function sendDueReminders(
  deps: ReminderDeps,
  asksById?: ReadonlyMap<string, Ask> | null,
): { sent: number; failed: number } {
  const now = (deps.now ?? Date.now)()
  const notes = deps.store.notes
  let sent = 0
  let failed = 0
  for (const due of deps.store.notes.dueReminders(now)) {
    const claimed = notes.claimReminder(due.id, now)
    if (!claimed) continue
    try {
      deps.notifier.receive(noticeFor(claimed, now, deps.publicHost), 'local')
      sent += 1
    } catch (error) {
      deps.store.notes.releaseReminder(claimed.id, claimed.remind_at as number)
      failed += 1
      console.error(`[aico-web] reminder for note ${claimed.id} not queued:`, error)
    }
  }
  if (deps.snoozes) {
    for (const due of deps.snoozes.dueSnoozes(now)) {
      const ask = asksById?.get(due.ask_id)
      // When Tether was read and the ask is already answered/done/withdrawn/gone, prune quietly.
      if (asksById && ask?.state !== 'open') {
        deps.snoozes.deleteSnooze(due.ask_id)
        continue
      }
      const claimed = deps.snoozes.claimSnooze(due.ask_id, now)
      if (!claimed) continue
      try {
        deps.notifier.receive(snoozeNoticeFor(claimed, ask, now, deps.publicHost), 'local')
        sent += 1
      } catch (error) {
        deps.snoozes.releaseSnooze(claimed.ask_id, claimed.until)
        failed += 1
        console.error(`[aico-web] snooze wake for ask ${claimed.ask_id} not queued:`, error)
      }
    }
  }
  const billing = deps.billing
  if (billing && isPersonalWorkstationHost(billing.hostName)) {
    const claimed: string[] = []
    try {
      const today = new Date(readingDay(now)).toISOString().slice(0, 10)
      for (const id of billingReviews(billing, today)) {
        billing.saveOwnerBilling(id, today)
        claimed.push(id)
      }
      if (claimed.length) {
        const notice = reminderNotice(deps.publicHost, '/billing', {
          key: `reminder:billing:${today}`,
          title: 'Billing review',
          body: 'Check whether a payment is needed.',
        })
        deps.notifier.receive(notice, 'local')
        sent += 1
      }
    } catch {
      for (const id of claimed) billing.saveOwnerBilling(id, null)
      failed += 1
      console.error('[aico-web] Billing reminder could not be queued.')
    }
  }
  return { sent, failed }
}

export function registerReminderRoutes(router: Router, deps: ReminderDeps): void {
  router.on('POST', '/api/notes/reminders/run', async (ctx) => {
    // Only the job on this machine runs it; a page or the other host cannot.
    if (!fromThisMachine(ctx.req)) throw new HttpError(403, 'Send reminders from the Aico host.')
    let asksById: Map<string, Ask> | null = null
    if (deps.snoozes && deps.asks && deps.snoozes.dueSnoozes((deps.now ?? Date.now)()).length > 0) {
      try {
        asksById = new Map((await deps.asks.list()).map((ask) => [ask.id, ask]))
      } catch {
        // Tether temporarily unavailable: wake due snoozes anyway so nothing is silently dropped.
      }
    }
    const { sent, failed } = sendDueReminders(deps, asksById)
    if (failed > 0)
      return {
        state: 'failed',
        message: `${plural(failed, 'reminder')} could not be queued.`,
        sent,
      }
    return {
      state: 'ok',
      message: sent ? `Sent ${plural(sent, 'reminder')}.` : 'No reminders due.',
      sent,
    }
  })
}

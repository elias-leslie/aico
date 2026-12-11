// Reminders on notes. A note carries `remind_at`; when it passes, the owner gets one phone
// notice through the notify path. `POST /api/notes/reminders/run` sends what is due: the
// `note-reminders` job calls it every minute, and the jobs lease means one host runs it at a
// time. Each reminder is marked sent (a synced write) before its notice is queued, so a
// second pass, or the other host once the mark has synced, finds it done.
//
// Notice rules (packages/notify/src/notice.ts): only warnings and criticals go to the phone,
// so a reminder is a warning. Titles are masked like the list previews.

import type { NoteRow } from '@aico/notes/data'
import type { NotesStore } from '@aico/notes/db'
import type { Notifier } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { ago as agoText } from '@aico/shared/time'
import type { Ask } from './asks'
import type { SnoozeRow } from './db'
import { fromThisMachine } from './guard'
import type { Router } from './http'
import { HttpError } from './tether'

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

export interface ReminderDeps {
  store: NotesStore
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

function noticeFor(note: NoteRow, sentAt: number, publicHost: string | null) {
  const remindAt = note.remind_at as number
  const late = sentAt - remindAt
  return {
    v: 1,
    source: 'aico',
    kind: 'info',
    severity: 'warning',
    push: 'phone',
    interrupt: 'reminder',
    key: `reminder:${note.id}:${remindAt}`,
    title: `Reminder: ${nameOf(note)}`,
    body: late > LATE_MS ? `This was due ${ago(late)}.` : 'It is due now.',
    cooldown: 86_400,
    ...(publicHost
      ? {
          open: `https://${publicHost}/notes?id=${note.id}`,
          actions: ['open', 'mark-read'],
          primary: 'open',
        }
      : {}),
  }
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
  return {
    v: 1,
    source: 'aico',
    kind: 'info',
    severity: 'warning',
    push: 'phone',
    interrupt: 'reminder',
    key: `reminder:snooze:${snooze.ask_id}:${snooze.until}`,
    title: 'Snoozed question is back',
    body:
      late > LATE_MS
        ? `${who} was due back ${ago(late)}. Open Aico to answer it.`
        : `${who} is back. Open Aico to answer it.`,
    cooldown: 86_400,
    ...(publicHost
      ? {
          open: `https://${publicHost}/?ask=${snooze.ask_id}`,
          actions: ['open', 'mark-read'],
          primary: 'open',
        }
      : {}),
  }
}

/** Sends every note reminder and expired ask snooze that is due and not yet sent; returns counts. */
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

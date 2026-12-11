// Local ask-only snooze: hides an open Tether ask in this hub's Needs you until a
// chosen time without mutating ask.state in Tether and without syncing across hubs.
// Strictly asks only: sessions (which use Check in later), notices, and FIDO
// security-key grant approvals are refused.

import type { Approval, Ask } from './asks'
import type { SnoozeRow, WebStore } from './db'
import { objectBody, type Router } from './http'
import { HttpError } from './tether'

/** Maximum snooze horizon: one year ahead, matching Check in later. */
export const MAX_SNOOZE_MS = 365 * 86_400_000

const ASK_ID = /^[0-9a-f]{12}$/
const SESSION_ID = /^[0-9a-f]{8}$/
const GRANT_ID = /^[0-9a-f]{32}$/
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/
const FORBIDDEN_TARGET_FIELDS = [
  'sessionId',
  'session',
  'noticeId',
  'notice',
  'approvalId',
  'grantId',
] as const

interface SnoozeItem {
  askId: string
  until: number
  createdAt: number
}

export interface SnoozeDeps {
  store: Pick<WebStore, 'listActiveSnoozes' | 'upsertSnooze' | 'deleteSnooze'>
  asks: {
    get(id: string): Promise<Ask>
    approvals?(): Promise<Approval[] | null>
  }
  /** Optional local notice lookup so a 12-hex notice id gets a clear notice refusal. */
  notify?: { get(id: string): unknown }
  now?: () => number
}

function toSnoozeItem(row: SnoozeRow): SnoozeItem {
  return {
    askId: row.ask_id,
    until: row.until,
    createdAt: row.created_at,
  }
}

function parseAskId(body: Record<string, unknown>): string {
  for (const field of FORBIDDEN_TARGET_FIELDS) {
    if (body[field] !== undefined) {
      throw new HttpError(400, 'Only open questions can be snoozed')
    }
  }
  for (const kindField of ['kind', 'type', 'targetType'] as const) {
    if (body[kindField] !== undefined && body[kindField] !== 'ask') {
      throw new HttpError(400, 'Only open questions can be snoozed')
    }
  }
  const raw = body.askId
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'askId is required')
  }
  const askId = raw.trim()
  if (SESSION_ID.test(askId)) {
    throw new HttpError(400, 'Sessions cannot be snoozed; use Check in later instead')
  }
  if (GRANT_ID.test(askId) || /^(approve|grant|tap)[:_-]/i.test(askId)) {
    throw new HttpError(400, 'Security-key approvals cannot be snoozed')
  }
  if (/^(notice|status)[:_-]/i.test(askId)) {
    throw new HttpError(400, 'Notices cannot be snoozed')
  }
  if (!ASK_ID.test(askId)) {
    throw new HttpError(400, 'Only questions can be snoozed')
  }
  return askId
}

function parseUntil(raw: unknown, nowMs: number): number {
  let until: number
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new HttpError(400, 'Pick a time from now to a year ahead')
    }
    until = raw
  } else if (typeof raw === 'string' && ISO_TIMESTAMP.test(raw.trim())) {
    until = Date.parse(raw.trim())
  } else {
    throw new HttpError(400, 'Pick a time from now to a year ahead')
  }
  if (!Number.isSafeInteger(until) || until <= nowMs || until > nowMs + MAX_SNOOZE_MS) {
    throw new HttpError(400, 'Pick a time from now to a year ahead')
  }
  return until
}

export function registerSnoozeRoutes(router: Router, deps: SnoozeDeps): void {
  const now = () => (deps.now ?? Date.now)()

  router.on(
    'GET',
    '/api/snoozes',
    () => ({
      snoozes: deps.store.listActiveSnoozes(now()).map(toSnoozeItem),
    }),
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/snoozes',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const askId = parseAskId(body)
      const nowMs = now()
      const until = parseUntil(body.until, nowMs)

      let ask: Ask
      try {
        ask = await deps.asks.get(askId)
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          if (deps.notify?.get(askId)) {
            throw new HttpError(400, 'Notices cannot be snoozed')
          }
          const approvals = (await deps.asks.approvals?.().catch(() => null)) ?? []
          if (approvals.some((tap) => tap.id === askId)) {
            throw new HttpError(400, 'Security-key approvals cannot be snoozed')
          }
        }
        throw error
      }

      if (ask.origin === 'notice') {
        throw new HttpError(400, 'Notices cannot be snoozed')
      }
      if (ask.state !== 'open') {
        throw new HttpError(409, 'Only open questions can be snoozed')
      }

      // Local-only write in web.db; Tether's ask.state remains strictly 'open'.
      const saved = deps.store.upsertSnooze(askId, until, nowMs)
      return { snooze: toSnoozeItem(saved) }
    },
    { ownerOnly: true },
  )

  router.on(
    'DELETE',
    '/api/snoozes/:askId',
    (ctx) => {
      const askId = ctx.params.askId
      if (!ASK_ID.test(askId)) throw new HttpError(404, 'Snooze not found')
      const deleted = deps.store.deleteSnooze(askId)
      return { deleted, askId }
    },
    { ownerOnly: true },
  )
}

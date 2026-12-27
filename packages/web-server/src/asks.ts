// Owner asks for the web app's Needs you drawer: the default Tether keeps them
// (GET /v1/asks) and announces each change (`asks.changed`); the server lists
// them for the drawer, passes the owner's answer back, and sends one fixed-text
// notice (the Notifier) for each new blocking ask. The Approvals tab lists
// the pending host grants (host-steward) as links only: approving stays in
// the desktop tray with the security key. Every field crosses an agent-controlled
// boundary, so each is checked again here.

import { resolve } from 'node:path'
import { blobPath } from '@aico/notes/blobs'
import type { NotesStore } from '@aico/notes/db'
import type { TetherClient } from '@aico/tether-client'
import {
  ASK_LIMITS,
  ASK_OPEN_LINK,
  ASK_ORIGINS,
  type AskOrigin,
  type AskSessionScope,
} from '@aico/tether-client/asks'
import type { SnoozeRow } from './db'
import { pendingGrants } from './grants'
import { objectBody, type Router } from './http'
import { tetherCall } from './lifecycle'
import type { NeedsYouRouting } from './needs-you-routing'
import { type Notice, type NoticeSink, resolveNotice, sendNotice } from './notice'
import { HttpError } from './tether'
import type { RequestUser } from './users'

/** Ids pushed already, so a replayed event never pushes twice. */
const PUSHED_KEPT = 500

const ID = /^[0-9a-f]{12}$/
const SESSION = /^[0-9a-f]{8}$/
const NOT_ONE_LINE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const NOT_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const STATES = ['open', 'answered', 'done', 'withdrawn'] as const
/** What the answer says when the owner chose to answer without the files. */
const NO_FILES_TEXT = 'No files'

/** What an ask wants back (Tether API 26). */
export interface WantsFiles {
  min: number
  max: number
  hint: string | null
}

/** A file the owner answered with: a capture, and where its bytes are on `host`. */
export interface AnswerFile {
  id: string
  name: string
  mime: string
  size: number
  path: string | null
  host: string | null
}

/** A file or folder the asker attached for the owner to look at, as it is on
 * disk now (Tether works it out on each read); `missing` once moved or deleted. */
export interface AttachedFile {
  path: string
  name: string
  kind: 'file' | 'folder' | 'missing'
  size: number | null
}

export interface Ask {
  id: string
  session: string | null
  requester: string | null
  question: string
  options: string[]
  recommended: number | null
  body: string | null
  command: string | null
  /** An https link the ask opens (Tether API 31); absent from an older Tether. */
  open?: string | null
  /** Who filed it when an app did (Tether API 31); absent from an older Tether. */
  origin?: AskOrigin | null
  share: string | null
  /** What the asker attached (`tether ask create --file`); validateAsk gives [] for an older Tether. */
  attached?: AttachedFile[]
  /** The files the ask wants; null when none (and from a Tether older than API 26). */
  wantsFiles: WantsFiles | null
  /** The files the owner answered with. */
  files: AnswerFile[]
  blocking: boolean
  state: (typeof STATES)[number]
  answer: string | null
  note: string | null
  delivery: 'wake' | 'pull' | null
  /** The session that launched the asker (Tether API 17); absent from an older Tether. */
  launcher?: string | null
  /** The session the answer goes to (while open, where it would go now; once
   * answered, where it went); null: no session gets it. Absent from an older Tether. */
  answerTo?: string | null
  createdAt: number
  updatedAt: number
  answeredAt: number | null
  answeredBy?: string | null
  owner_only?: boolean
  sessionScope?: AskSessionScope | null
  attribution?: {
    recipient: string | null
    host: string
    project: string | null
    requestedBy?: string
  }
  unassigned?: boolean
  canTakeResponsibility?: boolean
  /** The linked host whose Tether holds this ask; absent: this door's own. */
  host?: string
  /** Why a linked host's ask is not live (its link is down): this is the last copy seen. */
  peer?: PeerMark
  /** Local-only snooze deadline (epoch ms) on this hub; never synced and never mutates Tether's state. */
  snoozedUntil?: number
}

/** The hub's mark on what a down host last told us (`state`: offline, powered_off, ...). */
export interface PeerMark {
  state: string
  since: number
  listedAt: number | null
}

const NOT_ONE_LINE_ALL = new RegExp(NOT_ONE_LINE.source, 'gu')

/** Whether an ask already holds exactly this answer. */
function sameAnswer(ask: Ask, body: Record<string, unknown>): boolean {
  const files = (body.files ?? []) as AnswerFile[]
  const option = typeof body.option === 'number' ? ask.options[body.option] : undefined
  return (
    ask.files.length === files.length &&
    ask.files.every((file, i) => file.id === files[i]?.id) &&
    (ask.answer ?? null) === (option ?? (body.text as string | undefined) ?? null) &&
    (ask.note ?? null) ===
      (typeof body.note === 'string' ? body.note.replace(/\r\n?/g, '\n').trim() || null : null)
  )
}

const length = (text: string) => Array.from(text).length
const line = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  length(value) >= 1 &&
  length(value) <= max &&
  !NOT_ONE_LINE.test(value)
const text = (value: unknown, max: number): value is string | null =>
  value === null || (typeof value === 'string' && length(value) <= max && !NOT_TEXT.test(value))
const time = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0

function validWants(value: unknown): value is WantsFiles | null {
  if (value === null) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const w = value as Record<string, unknown>
  return (
    Number.isSafeInteger(w.min) &&
    Number.isSafeInteger(w.max) &&
    (w.min as number) >= 0 &&
    (w.max as number) >= 1 &&
    (w.max as number) <= ASK_LIMITS.files &&
    (w.min as number) <= (w.max as number) &&
    (w.hint === null || line(w.hint, ASK_LIMITS.fileHint))
  )
}

function validFile(value: unknown): value is AnswerFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const f = value as Record<string, unknown>
  return (
    typeof f.id === 'string' &&
    ID.test(f.id) &&
    line(f.name, ASK_LIMITS.fileName) &&
    line(f.mime, ASK_LIMITS.fileMime) &&
    time(f.size) &&
    (f.path === null || line(f.path, ASK_LIMITS.path)) &&
    (f.host === null || line(f.host, ASK_LIMITS.host))
  )
}

function validAttached(value: unknown): value is AttachedFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const f = value as Record<string, unknown>
  return (
    line(f.path, ASK_LIMITS.path) &&
    (f.path as string).startsWith('/') &&
    line(f.name, ASK_LIMITS.fileName) &&
    (f.kind === 'file' || f.kind === 'folder' || f.kind === 'missing') &&
    (f.size === null || time(f.size))
  )
}

function validPeer(value: unknown): value is PeerMark {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const p = value as Record<string, unknown>
  return line(p.state, 40) && time(p.since) && (p.listedAt === null || time(p.listedAt))
}

/** An ask as Tether sends it, or null when any field is not what Tether sends. */
export function validateAsk(data: unknown): Ask | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const a = data as Record<string, unknown>
  if (typeof a.id !== 'string' || !ID.test(a.id)) return null
  if (a.session !== null && (typeof a.session !== 'string' || !SESSION.test(a.session))) return null
  if (a.requester !== null && !line(a.requester, ASK_LIMITS.requester)) return null
  if (a.session === null && a.requester === null) return null
  if (!line(a.question, ASK_LIMITS.question)) return null
  if (
    !Array.isArray(a.options) ||
    a.options.length > ASK_LIMITS.options ||
    !a.options.every((o) => line(o, ASK_LIMITS.option))
  )
    return null
  if (
    a.recommended !== null &&
    (!Number.isSafeInteger(a.recommended) ||
      (a.recommended as number) < 0 ||
      (a.recommended as number) >= a.options.length)
  )
    return null
  if (
    !text(a.body, ASK_LIMITS.body) ||
    !text(a.command, ASK_LIMITS.command) ||
    !text(a.note, ASK_LIMITS.note)
  )
    return null
  if (
    a.open !== undefined &&
    a.open !== null &&
    !(line(a.open, ASK_LIMITS.open) && ASK_OPEN_LINK.test(a.open as string))
  )
    return null
  if (a.origin !== undefined && a.origin !== null && !ASK_ORIGINS.includes(a.origin as AskOrigin))
    return null
  if (a.share !== null && (typeof a.share !== 'string' || !ID.test(a.share))) return null
  if (a.answer !== null && !line(a.answer, ASK_LIMITS.option)) return null
  // Absent from a Tether older than API 26: wants none.
  const wantsFiles = a.wantsFiles ?? null
  if (!validWants(wantsFiles)) return null
  const files = a.files ?? []
  if (!Array.isArray(files) || files.length > ASK_LIMITS.files || !files.every(validFile))
    return null
  const attached = a.attached ?? []
  if (
    !Array.isArray(attached) ||
    attached.length > ASK_LIMITS.files ||
    !attached.every(validAttached)
  )
    return null
  if (typeof a.blocking !== 'boolean') return null
  if (!STATES.includes(a.state as Ask['state'])) return null
  if (a.delivery !== null && a.delivery !== 'wake' && a.delivery !== 'pull') return null
  for (const key of ['launcher', 'answerTo'] as const) {
    const value = a[key]
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== 'string' || !SESSION.test(value))
    )
      return null
  }
  if (!time(a.createdAt) || !time(a.updatedAt) || (a.answeredAt !== null && !time(a.answeredAt)))
    return null
  if (a.host !== undefined && !line(a.host, ASK_LIMITS.host)) return null
  if (a.peer !== undefined && !validPeer(a.peer)) return null
  const scope = a.sessionScope as AskSessionScope | null | undefined
  if (
    scope != null &&
    (typeof scope !== 'object' ||
      (scope.ownerEmail !== null && !line(scope.ownerEmail, 254)) ||
      (scope.projectId !== null && !line(scope.projectId, 80)) ||
      !['owner', 'shared', 'collaborator'].includes(scope.visibility))
  )
    return null
  if (a.answeredBy != null && !line(a.answeredBy, 254)) return null
  return {
    id: a.id,
    session: a.session as string | null,
    requester: a.requester as string | null,
    question: a.question,
    options: a.options as string[],
    recommended: a.recommended as number | null,
    body: a.body,
    command: a.command,
    ...(typeof a.open === 'string' ? { open: a.open } : {}),
    ...(ASK_ORIGINS.includes(a.origin as AskOrigin) ? { origin: a.origin as AskOrigin } : {}),
    share: a.share as string | null,
    attached: attached as AttachedFile[],
    wantsFiles,
    files: files as AnswerFile[],
    blocking: a.blocking,
    state: a.state as Ask['state'],
    answer: a.answer as string | null,
    note: a.note,
    delivery: a.delivery as Ask['delivery'],
    ...(a.launcher !== undefined ? { launcher: a.launcher as string | null } : {}),
    ...(a.answerTo !== undefined ? { answerTo: a.answerTo as string | null } : {}),
    createdAt: a.createdAt as number,
    updatedAt: a.updatedAt as number,
    answeredAt: a.answeredAt as number | null,
    ...(a.answeredBy !== undefined && { answeredBy: a.answeredBy as string | null }),
    ...(a.owner_only === true || a.audience === 'owner' ? { owner_only: true } : {}),
    ...(scope && {
      sessionScope: { ...scope, ownerEmail: scope.ownerEmail?.toLowerCase() ?? null },
    }),
    ...(a.host !== undefined ? { host: a.host as string } : {}),
    ...(a.peer !== undefined ? { peer: a.peer as PeerMark } : {}),
  }
}

/** The notice for a new blocking ask: the session's name, never the question. A question needs the
 * ask's own link; without the public host it goes as plain information. */
export function askNotice(ask: Ask, who: string | null, publicHost: string | null): Notice {
  const notice: Notice = {
    v: 1,
    source: 'aico',
    kind: publicHost ? 'question' : 'info',
    severity: 'warning',
    title: 'An agent is waiting on you',
    body: `${who ? `“${who}”` : 'A session'} has a question for you${attachedText(ask)}. Open Aico to answer it.`,
    key: askKey(ask.id),
    push: 'phone',
    interrupt: 'needs-you',
  }
  if (publicHost) {
    notice.open = `https://${publicHost}/?ask=${ask.id}`
    notice.actions = ['answer']
    notice.primary = 'answer'
  }
  return notice
}

/** `, with 2 files to look at`: the count only, since the push never carries
 * what the ask says (file names included). */
function attachedText(ask: Ask): string {
  const count = ask.attached?.length ?? 0
  return count ? `, with ${count} ${count === 1 ? 'file' : 'files'} to look at` : ''
}

const askKey = (id: string) => `ask:${id}`
const knownAskKey = (ask: Ask) => `${ask.host ?? ''}:${ask.id}`

function askProgress(ask: Ask): number {
  if (ask.state === 'open') return Number(ask.blocking)
  return ask.state === 'answered' ? 2 : 3
}

function compareAskVersions(left: Ask, right: Ask): number {
  return askProgress(left) - askProgress(right) || left.updatedAt - right.updatedAt
}

/** A host grant waiting for the owner, as a link. */
export interface Approval {
  finishBackup?: boolean
  reason?: string
  requester?: string
  grant?: string
  expires?: number
  minutes?: number
  approval_tier?: 'routine' | 'hardware_key' | 'desktop_only'
  mobile_approval?: boolean
  id: string
  title: string
  url: string
  expiresInS: number
}

/** What Asks needs of Tether. */
type AskSource = Pick<TetherClient, 'request'> & Partial<Pick<TetherClient, 'getSession'>>

/** What the card sends for an answer; `files` are capture ids, `skippedFiles`
 * says the owner chose to answer without them. */
export interface AnswerReply {
  option?: number
  text?: string
  note?: string
  files?: string[]
  skippedFiles?: boolean
}

/** Where the owner's files for an ask live: the captures store and its blob folder. */
export interface AskFileSource {
  store: NotesStore
  blobsDir: string
  /** This door's name, put on each file so an agent knows which host has the path. */
  hostName: string
}

/** Local snooze storage wired from WebStore (unsynced, asks only). */
export interface AskSnoozeStore {
  listActiveSnoozes(nowMs?: number): SnoozeRow[]
  deleteSnooze(askId: string): boolean
}

export class Asks {
  private known = new Map<string, Ask>()
  private loaded = false
  private listFailed = false
  private listing: Promise<Ask[]> | null = null
  onChange?: () => void

  /** Active snooze deadlines keyed by ask id at `nowMs` (empty when no snooze store is wired). */
  private activeSnoozes(nowMs = (this.options.now ?? Date.now)()): Map<string, number> {
    const store = this.options.snoozes
    if (!store) return new Map()
    return new Map(store.listActiveSnoozes(nowMs).map((row) => [row.ask_id, row.until]))
  }

  /** Annotates an open ask with its local snooze deadline without mutating `ask.state`. */
  private withSnooze(ask: Ask, snoozes: ReadonlyMap<string, number>): Ask {
    if (ask.state !== 'open') return ask
    const until = snoozes.get(ask.id)
    return until === undefined ? ask : { ...ask, snoozedUntil: until }
  }

  /** Event-fed projection for a chat stream; reading it never waits on Tether. */
  snapshot(user?: RequestUser) {
    const snoozes = this.activeSnoozes()
    return {
      asks: [...this.known.values()]
        .filter((ask) => !this.routed(ask) && this.isPersonal(ask, user))
        .map((ask) => this.withSnooze(ask, snoozes)),
      state: this.loaded
        ? this.listFailed
          ? 'stale'
          : 'ready'
        : this.listFailed
          ? 'failed'
          : 'loading',
    } as const
  }
  private remember(ask: Ask) {
    this.known.set(knownAskKey(ask), ask)
    this.onChange?.()
  }
  private readonly pushed = new Set<string>()
  /** Asks with an answer on its way to Tether, so a double tap sends it once. */
  private readonly answering = new Set<string>()

  constructor(
    private readonly options: {
      tether: AskSource
      routing?: NeedsYouRouting
      publicHost: string | null
      pendingGrants?: () => Promise<Approval[] | null>
      /** This server's Notifier: the phone push for a new blocking ask. */
      notices: NoticeSink
      files?: AskFileSource
      /** The session that started the chat this ask came from, when another
       * session did: its asks go to that session, not the owner's Needs you. */
      starterOf?: (ask: Ask) => string | null
      /** Where that session answers (this server's loopback address). */
      answerUrl?: string
      /** Local hub-only snooze table (unsynced); annotates open asks without mutating Tether. */
      snoozes?: AskSnoozeStore
      /** Wall clock in ms (tests pass a fake). */
      now?: () => number
      /** Optional callback invoked when an owner/user answers an ask (P6 activity hook). */
      onAnswered?: (ask: Ask, user?: RequestUser) => void
    },
  ) {}

  private route(ask: Ask, user?: RequestUser) {
    return (
      this.options.routing?.ask(user, ask) ?? {
        inbox: user?.role === 'collaborator' ? 'hidden' : 'personal',
        attribution: undefined,
        canTakeResponsibility: false,
      }
    )
  }

  isPersonal(ask: Ask, user?: RequestUser): boolean {
    return this.route(ask, user).inbox === 'personal'
  }

  requirePersonal(ask: Ask, user?: RequestUser): void {
    if (!this.isPersonal(ask, user)) throw new HttpError(404, 'That question is gone')
  }

  /** Notify optional activity observer when an ask is answered via HTTP. */
  notifyAnswered(ask: Ask, user?: RequestUser): void {
    this.options.onAnswered?.(ask, user)
  }

  private canTakeResponsibility(ask: Ask, allowed: boolean): boolean {
    return ask.state === 'open' && !ask.peer && ask.answeredBy !== undefined && allowed === true
  }

  /** Asks the starting session was told about (or not yet failed to be): the owner never sees them. */
  routed(ask: Ask): boolean {
    return !ask.host && !this.undelivered.has(ask.id) && Boolean(this.options.starterOf?.(ask))
  }
  private readonly undelivered = new Set<string>()
  private readonly tellingStarter = new Set<string>()

  /** Push once when a question starts blocking, at creation or on a later wait. */
  async receive(data: unknown): Promise<void> {
    const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    const incoming = validateAsk(record.ask)
    const created = record.created === true
    const promoted = record.becameBlocking === true
    if (!incoming) {
      if (created || promoted) console.log('[aico-web] ask rejected')
      return
    }
    // An answered or closed ID never reopens. Ignore a replay of the
    // original create or promotion even if it arrives after the answer.
    const key = knownAskKey(incoming)
    const prior = this.known.get(key)
    if (incoming.state === 'open' && prior && prior.state !== 'open') return
    // Tether only promotes an open ask. A replay of the quiet creation must
    // keep the promotion that arrived while its starter delivery was pending.
    if (incoming.state !== 'open' || incoming.blocking || !prior?.blocking) this.remember(incoming)
    if (!created && !promoted) {
      // Once an ask leaves 'open', any local snooze on it is moot and removed.
      if (incoming.state !== 'open') this.options.snoozes?.deleteSnooze(incoming.id)
      // A blocking ask that is no longer open stops being a waiting notice.
      if (incoming.blocking && incoming.state !== 'open')
        await resolveNotice(
          this.options.notices,
          askKey(incoming.id),
          `The ask was ${incoming.state}.`,
        )
      return
    }
    if (created && incoming.state === 'open' && this.routed(incoming)) {
      if (this.tellingStarter.has(incoming.id) || (await this.tellStarter(incoming))) return
      this.onChange?.()
    }
    // A promotion, answer, or dismissal can arrive during starter delivery.
    const ask = this.known.get(key)
    if (
      !ask?.blocking ||
      ask.state !== 'open' ||
      this.pushed.has(ask.id) ||
      !this.isPersonal(ask) ||
      this.routed(ask)
    )
      return
    this.pushed.add(ask.id)
    if (this.pushed.size > PUSHED_KEPT) this.pushed.delete(this.pushed.values().next().value ?? '')
    let who: string | null = null
    if (ask.session && this.options.tether.getSession) {
      try {
        const session = await this.options.tether.getSession(ask.session)
        const name = session.displayTitle?.trim() || session.label
        who = line(name, 120) ? name : null
      } catch {
        // The push still goes out, naming no session.
      }
    } else who = ask.requester
    // A remote session lookup can finish after the owner has answered.
    if (this.known.get(key)?.state === 'open' && !this.activeSnoozes().has(ask.id))
      await sendNotice(this.options.notices, askNotice(ask, who, this.options.publicHost))
  }

  /** The question as one line for the session that started the chat; false when it could not be told. */
  private async tellStarter(ask: Ask): Promise<boolean> {
    const starter = this.options.starterOf?.(ask)
    if (!starter) return false
    const choices = ask.options.map((option, i) => `${i}=${option}`).join('; ')
    const how = this.options.answerUrl
      ? ` Answer: curl -s -X POST ${this.options.answerUrl}/api/asks/${ask.id}/answer -H 'content-type: application/json' -d '{"option":N}' or '{"text":"..."}'.`
      : ''
    const line = `[Chat question ${ask.id} from your test chat ${ask.session}] ${ask.question.replace(/\s+/g, ' ')}${choices ? ` (${choices})` : ''}.${how}`
    this.tellingStarter.add(ask.id)
    try {
      await tetherCall(() =>
        this.options.tether.request('POST', `/v1/sessions/${starter}/deliveries`, {
          source: `aico:chat-ask-${ask.id}`,
          line,
        }),
      )
      return true
    } catch (error) {
      // The starter is gone or cannot take lines: the owner sees it after all.
      console.log(`[aico-web] chat ask ${ask.id} not delivered to ${starter}:`, String(error))
      this.undelivered.add(ask.id)
      return false
    } finally {
      this.tellingStarter.delete(ask.id)
    }
  }

  /** Open and answered asks plus recently closed ones; any failing the checks are left out.
   * Active local snoozes are annotated as `snoozedUntil` without ever mutating `ask.state`. */
  async list(options?: {
    openOnly?: boolean
    excludeSnoozed?: boolean
    user?: RequestUser
    team?: boolean
  }): Promise<Ask[]> {
    if (!this.listing) {
      this.listing = this.readList().finally(() => {
        this.listing = null
      })
    }
    // Keep the full event projection for chat and replay protection. Skip
    // starter and per-user routing for history on routine Needs You polls.
    const items = (await this.listing).flatMap((ask) => {
      if ((options?.openOnly && ask.state !== 'open') || this.routed(ask)) return []
      const routing = this.route(ask, options?.user)
      if (options?.team) {
        return routing.inbox === 'team' || routing.inbox === 'unassigned'
          ? [
              {
                ...ask,
                attribution: routing.attribution,
                unassigned: routing.inbox === 'unassigned',
                canTakeResponsibility: this.canTakeResponsibility(
                  ask,
                  routing.canTakeResponsibility,
                ),
              },
            ]
          : []
      }
      if (routing.inbox !== 'personal') return []
      return [routing.attribution ? { ...ask, attribution: routing.attribution } : ask]
    })
    const snoozes = this.activeSnoozes()
    if (snoozes.size === 0) return items
    const annotated = items.map((ask) => this.withSnooze(ask, snoozes))
    return options?.excludeSnoozed
      ? annotated.filter((ask) => ask.snoozedUntil === undefined)
      : annotated
  }
  private async readList(): Promise<Ask[]> {
    const before = new Map(this.known)
    try {
      const { body } = await tetherCall(() =>
        this.options.tether.request<{ items?: unknown }>('GET', '/v1/asks?hosts=all'),
      )
      const items = Array.isArray(body?.items)
        ? body.items.map(validateAsk).filter((ask): ask is Ask => ask !== null)
        : []
      const latest = new Map(items.map((ask) => [knownAskKey(ask), ask]))
      // Events and individual reads may finish while the listing is in flight.
      // Keep their progress when the list is older, including same-tick transitions.
      for (const [key, current] of this.known) {
        if (before.get(key) === current) continue
        const listed = latest.get(key)
        if (!listed) {
          latest.set(key, current)
          continue
        }
        if (compareAskVersions(current, listed) >= 0) latest.set(key, current)
      }
      this.known = latest
      this.loaded = true
      this.listFailed = false
      this.onChange?.()
      return [...latest.values()]
    } catch (error) {
      this.listFailed = true
      this.onChange?.()
      throw error
    }
  }

  async act(
    id: string,
    action: 'answer' | 'done' | 'withdraw',
    body?: Record<string, unknown>,
    user?: RequestUser,
  ): Promise<Ask> {
    if (this.options.routing || user?.role === 'collaborator') {
      const ask = await this.get(id)
      this.requirePersonal(ask, user)
    }
    return this.send(id, action, body, user?.role === 'collaborator')
  }

  private async send(
    id: string,
    action: 'answer' | 'done' | 'withdraw',
    body?: Record<string, unknown>,
    routineOnly = false,
    openOnly = false,
  ): Promise<Ask> {
    if (!ID.test(id)) throw new HttpError(404, 'That question is gone')
    const query = new URLSearchParams()
    if (routineOnly) query.set('routineOnly', '1')
    if (openOnly) query.set('openOnly', '1')
    const path = `/v1/asks/${id}/${action}${query.size ? `?${query}` : ''}`
    const { body: result } = await tetherCall(
      () => this.options.tether.request<unknown>('POST', path, body),
      'That question is gone',
    )
    const ask = validateAsk(result)
    if (!ask) throw new HttpError(502, 'Tether answered with an ask that does not check out')
    if (ask.state !== 'open') this.options.snoozes?.deleteSnooze(ask.id)
    this.remember(ask)
    return ask
  }

  /** One ask from Tether; 404 when it is gone. */
  async get(id: string): Promise<Ask> {
    if (!ID.test(id)) throw new HttpError(404, 'That question is gone')
    const { body } = await tetherCall(
      () => this.options.tether.request<unknown>('GET', `/v1/asks/${id}`),
      'That question is gone',
    )
    const ask = validateAsk(body)
    if (!ask) throw new HttpError(502, 'Tether answered with an ask that does not check out')
    // An event or another read may have observed newer state while this GET was in flight.
    const current = this.known.get(knownAskKey(ask))
    if (current && compareAskVersions(current, ask) > 0) return current
    this.remember(ask)
    return ask
  }

  /** The answer for `files` (capture ids): each must be a live capture tagged
   * to this ask, within what the ask wants, with the path of its bytes on this host. */
  private answerFiles(ask: Ask, ids: string[]): AnswerFile[] {
    const source = this.options.files
    if (!source) throw new HttpError(400, 'This server does not take files for questions')
    if (!ask.wantsFiles) throw new HttpError(409, 'This question does not take files')
    if (ids.length > ask.wantsFiles.max)
      throw new HttpError(409, `This question takes at most ${ask.wantsFiles.max} files`)
    return ids.map((id) => {
      const capture = ID.test(id) ? source.store.getCapture(id) : null
      if (!capture || capture.ask_id !== ask.id)
        throw new HttpError(422, 'One of those files does not belong to this question')
      return {
        id: capture.id,
        name:
          capture.name.replace(NOT_ONE_LINE_ALL, '').trim().slice(0, ASK_LIMITS.fileName) || 'file',
        mime: capture.mime,
        size: capture.size,
        // On a linked host's ask this folder is not the asker's: it reads the file by id.
        path: capture.hash && !ask.host ? resolve(blobPath(source.blobsDir, capture.hash)) : null,
        host: source.hostName,
      }
    })
  }

  /** The ask wants at least `min` files and this answer carries `count`: the
   * plain reason it is refused, or null. Only a decline (no choice, files
   * skipped: "Not now") may go below the minimum. */
  private tooFewFiles(ask: Ask, count: number, reply: AnswerReply): string | null {
    const min = ask.wantsFiles?.min ?? 0
    if (count >= min) return null
    if (reply.skippedFiles === true && reply.option === undefined && count === 0) return null
    const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
    return count === 0
      ? `This question needs at least ${files(min)}. None are saved yet.`
      : `This question needs at least ${files(min)}. Only ${count} saved so far; add ${min - count} more.`
  }

  /** The owner's answer to an ask that may want files. Files are checked here,
   * then Tether gets the answer with their paths. An ask with a minimum is not
   * answered until that many files are saved. */
  async answer(
    id: string,
    reply: AnswerReply,
    user?: RequestUser,
    takeResponsibility = false,
  ): Promise<Ask> {
    const { files, skippedFiles, ...rest } = reply
    const body: Record<string, unknown> = { ...rest }
    const ask = await this.get(id)
    if (takeResponsibility) {
      if (
        !this.canTakeResponsibility(ask, this.route(ask, user).canTakeResponsibility) ||
        files?.length
      )
        throw new HttpError(404, 'That question is gone')
    } else this.requirePersonal(ask, user)
    // Older peers reject the new attribution field.
    if (ask.answeredBy !== undefined) {
      const responder = user ?? this.options.routing?.owner
      if (responder?.name && responder.name !== 'local')
        body.answeredBy = responder.name.slice(0, 254)
    }
    if (!files?.length) {
      if (ask.state === 'open' || ask.state === 'answered') {
        const refused = this.tooFewFiles(ask, 0, reply)
        if (refused) throw new HttpError(409, refused)
      }
      if (skippedFiles && !Object.keys(rest).length) body.text = NO_FILES_TEXT
      return this.send(
        id,
        'answer',
        body,
        takeResponsibility || user?.role === 'collaborator',
        takeResponsibility,
      )
    }
    if (this.answering.has(id)) throw new HttpError(409, 'Your answer is already being sent')
    this.answering.add(id)
    try {
      if (ask.state !== 'open' && ask.state !== 'answered')
        throw new HttpError(409, 'This question was closed. Your files are kept in Captures.')
      body.files = this.answerFiles(ask, files)
      const refused = this.tooFewFiles(ask, (body.files as AnswerFile[]).length, reply)
      if (refused) throw new HttpError(409, refused)
      // The same answer again (a second tap after the first landed) changes nothing.
      if (ask.state === 'answered' && sameAnswer(ask, body)) return ask
      return await this.send(id, 'answer', body, user?.role === 'collaborator')
    } finally {
      this.answering.delete(id)
    }
  }

  /** The pending host grants, or null when they cannot be read. */
  async approvals(): Promise<Approval[] | null> {
    return (this.options.pendingGrants ?? pendingGrants)()
  }
}

export function registerAskRoutes(
  router: Router,
  asks: Asks,
  answered?: (ask: Ask, user?: RequestUser) => void,
): void {
  router.on(
    'GET',
    '/api/asks',
    async (ctx) => {
      const excludeSnoozed =
        ctx.query.get('excludeSnoozed') === '1' || ctx.query.get('excludeSnoozed') === 'true'
      const team = ctx.query.get('view') === 'team'
      if (team && ctx.user?.role === 'collaborator')
        throw new HttpError(403, 'Only the hub owner may review Team questions')
      const openOnly = ctx.query.get('state') === 'open'
      return { asks: await asks.list({ openOnly, excludeSnoozed, user: ctx.user, team }) }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/asks/:askId/answer',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const reply: AnswerReply = {}
      if (body.option !== undefined) {
        if (!Number.isSafeInteger(body.option)) throw new HttpError(400, 'Pick one of the choices')
        reply.option = body.option as number
      }
      for (const key of ['text', 'note'] as const) {
        const value = body[key]
        if (value === undefined || value === null || value === '') continue
        if (typeof value !== 'string') throw new HttpError(400, `Invalid ${key}`)
        reply[key] = value
      }
      const files = body.files
      if (files !== undefined && files !== null) {
        if (!Array.isArray(files) || !files.every((id) => typeof id === 'string'))
          throw new HttpError(400, 'Invalid files')
        if (new Set(files).size !== files.length) throw new HttpError(400, 'A file is listed twice')
        if (files.length) reply.files = files as string[]
      }
      if (body.skippedFiles !== undefined && typeof body.skippedFiles !== 'boolean')
        throw new HttpError(400, 'Invalid skippedFiles')
      if (body.skippedFiles === true) reply.skippedFiles = true
      if (!Object.keys(reply).length)
        throw new HttpError(400, 'Pick a choice, write a note or add files')
      if (files && ctx.user?.role === 'collaborator')
        throw new HttpError(403, 'Reply using text or a choice')
      if (body.takeResponsibility !== undefined && typeof body.takeResponsibility !== 'boolean')
        throw new HttpError(400, 'Invalid takeResponsibility')
      const ask = await asks.answer(
        ctx.params.askId,
        reply,
        ctx.user,
        body.takeResponsibility === true,
      )
      asks.notifyAnswered?.(ask, ctx.user)
      answered?.(ask, ctx.user)
      return { ask }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/asks/:askId/done',
    async (ctx) => ({
      ask: await asks.act(ctx.params.askId, 'done', undefined, ctx.user),
    }),
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/asks/:askId/dismiss',
    async (ctx) => ({
      ask: await asks.act(ctx.params.askId, 'withdraw', undefined, ctx.user),
    }),
    { collaborator: true },
  )

  // Live requests only. Decisions use the signed grant routes.
  router.on(
    'GET',
    '/api/approvals',
    async () => {
      const taps = await asks.approvals()
      return taps === null ? { state: 'unavailable', taps: [] } : { state: 'ok', taps }
    },
    { ownerOnly: true },
  )
}

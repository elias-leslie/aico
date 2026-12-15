// Owner notices in aico-web (packages/notify does the work):
//
// - POST /api/notices: a program on this machine sends a notice (contracts/notice.schema.json).
// - POST /api/notices/resolve: that program ends its notice by `{source, key, text}`.
// - GET /api/notices: the notice log, newest first.
// - POST /api/ominull/push: the OmniNull hub sends notices and Status rows. It names itself with
//   X-API-Key, checked against the sha256 hashes in the keys file (the hub's own scheme for its
//   callers), and is taken only straight on loopback or on the private LAN door
//   (AICO_OMINULL_LISTEN), never through the public host.
// - The outbox runs every pass and on each new phone notice, and writes its Status row.
// - Needs you: notices that ask something and failing Status rows become Tether asks; the owner's
//   "That was me" goes back to the hub's verdict route.

import { createHash, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { ModelHealth } from '@aico/agent'
import {
  ANY_PHONE,
  type AnsweredAsk,
  type AskPort,
  FcmSender,
  NeedsYou,
  NOTIFY_SCHEMA_VERSION,
  type NoticeChoices,
  NoticeError,
  Notifier,
  NotifyStore,
  notifyDbPath,
  Outbox,
  type PhoneSender,
  parseNotice,
  SYNC_SETTLE_MS,
  type VerdictPort,
} from '@aico/notify'
import { parseRow, RowError, type StatusRow, type StatusStore } from '@aico/status'
import { type TetherClient, TetherError } from '@aico/tether-client'
import type { NotifyConfig } from './config'
import { fromThisMachine } from './guard'
import { type RequestContext, Router } from './http'
import type { HubMachine } from './hub-machines'
import { modelHealthReporter } from './model-health'
import { relaySender } from './phone-relay'
import { frontedBy, primaryUrl } from './service-primary'
import type { SyncHandle, SyncRow } from './sync/engine'
import { NOTIFY_SYNC_TABLES } from './sync/registry'
import { HttpError } from './tether'

/** The one Tether call notify makes. */
type TetherRequest = Pick<TetherClient, 'request'>

const MAX_PER_PUSH = 50
const VERDICT_ROUTE = '/api/v1/aico/alerts/verdict'
const VERDICT_TIMEOUT_MS = 10_000
const RELAY_KEY = /^nsa_\S{64}$/

// -- Tether asks ------------------------------------------------------------------

export function tetherAsks(tether: TetherRequest): AskPort {
  return {
    async create(ask) {
      const { body } = await tether.request<{ id?: unknown }>('POST', '/v1/asks', {
        ...ask,
        blocking: false,
      })
      if (typeof body?.id !== 'string') throw new Error('Tether answered without an ask id')
      return body.id
    },
    async close(id, how) {
      try {
        await tether.request('POST', `/v1/asks/${encodeURIComponent(id)}/${how}`)
      } catch (error) {
        // Closed already (409) or gone (404): nothing left to close.
        if (!(error instanceof TetherError && (error.status === 409 || error.status === 404)))
          throw error
      }
    },
  }
}

/** The ask an `asks.changed` event carries, as Needs you reads it; null when it is not one. */
export function changedAsk(data: unknown): AnsweredAsk | null {
  const ask = (data as { ask?: Record<string, unknown> } | null)?.ask
  if (!ask || typeof ask.id !== 'string' || typeof ask.state !== 'string') return null
  return {
    id: ask.id,
    state: ask.state,
    answer: typeof ask.answer === 'string' ? ask.answer : null,
  }
}

// -- The hub ------------------------------------------------------------------------

/** The hub's base URL and CA file from the site file's `ominull` ingest source. */
export function hubSource(siteFile: string): { base: string; ca: string } {
  const site = JSON.parse(readFileSync(siteFile, 'utf8'))
  const sources = (site?.config?.ingest ?? site?.ingest ?? {}).sources ?? []
  for (const source of Array.isArray(sources) ? sources : []) {
    if (source?.name !== 'ominull' || typeof source.url !== 'string') continue
    const url = new URL(source.url)
    if (url.protocol === 'https:' && typeof source.ca_file === 'string')
      return { base: url.origin, ca: source.ca_file }
  }
  throw new Error('the site file has no https OmniNull source')
}

/** The relay key: one line in a 0600 file of this user's, never followed through a link. */
function readRelayKey(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error('the relay key file must be yours and mode 0600')
    const buffer = Buffer.alloc(256)
    const key = buffer.subarray(0, readSync(fd, buffer)).toString('utf8').split('\n')[0]?.trim()
    if (!key || !RELAY_KEY.test(key)) throw new Error('the relay key file holds no relay key')
    return key
  } finally {
    closeSync(fd)
  }
}

/** "That was me" to the hub: Confirm benign on the alerts; never throws, says what happened. */
function hubVerdict(config: NotifyConfig['ominull']): VerdictPort {
  const fallback = 'choose Confirm benign in its console'
  return {
    async confirmBenign(ids) {
      let answer: { status: number; body: string }
      try {
        const { base, ca } = hubSource(config.siteFile)
        const key = readRelayKey(config.relayKeyFile)
        const payload = JSON.stringify({ ids })
        answer = await new Promise((resolve, reject) => {
          const req = httpsRequest(
            new URL(VERDICT_ROUTE, base),
            {
              method: 'POST',
              ca: readFileSync(ca),
              timeout: VERDICT_TIMEOUT_MS,
              headers: {
                'X-API-Key': key,
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              const parts: Buffer[] = []
              res.on('data', (chunk: Buffer) => parts.push(chunk))
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString() }),
              )
              res.on('error', reject)
            },
          )
          req.on('timeout', () => req.destroy(new Error('timed out')))
          req.on('error', reject)
          req.end(payload)
        })
      } catch (error) {
        return `OmniNull not reached (${(error as Error).message}); ${fallback}.`
      }
      if (answer.status < 200 || answer.status >= 300)
        return `OmniNull refused the confirmation (${answer.status}); ${fallback}.`
      let confirmed = 0
      try {
        confirmed = Number(JSON.parse(answer.body)?.confirmed) || 0
      } catch {}
      return `OmniNull confirmed ${confirmed} alert${confirmed === 1 ? '' : 's'} benign.`
    },
  }
}

/** Whether `key` is one the keys file lists (as sha256 hex); the file is read on each push. */
export function hubKeyAccepted(key: string | undefined, keysFile: string): boolean {
  if (!key) return false
  let hashes: string[]
  try {
    const keys = JSON.parse(readFileSync(keysFile, 'utf8'))?.keys
    hashes = Array.isArray(keys)
      ? keys
          .map((entry) => String(entry?.sha256 ?? '').toLowerCase())
          .filter((h) => /^[0-9a-f]{64}$/.test(h))
      : []
  } catch {
    return false
  }
  const offered = createHash('sha256').update(key).digest()
  return hashes.some((hash) => timingSafeEqual(Buffer.from(hash, 'hex'), offered))
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const PRIVATE_PEER = /^(::ffff:)?(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/

/** A peer on loopback or a private IPv4 network, with no proxy in between: the LAN door's callers. */
export function fromLan(req: IncomingMessage): boolean {
  const peer = req.socket.remoteAddress ?? ''
  if (!LOOPBACK.has(peer) && !PRIVATE_PEER.test(peer)) return false
  return !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip'].some(
    (name) => req.headers[name] !== undefined,
  )
}

function list(value: unknown, field: string): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_PER_PUSH)
    throw new HttpError(422, `${field}: a list of at most ${MAX_PER_PUSH}`)
  return value
}

// -- Wiring -------------------------------------------------------------------------

export interface NotifyDeps {
  config: NotifyConfig
  dataDir: string
  publicHost: string | null
  machine: string
  status: StatusStore
  tether: TetherRequest
  /** The owner's Settings > Notifications choices (web.db). */
  choices: NoticeChoices
  /** This Aico's name in the shared list (AICO_HOST_NAME). */
  hostName: string
}

/** A peer stops counting as alive after this many sync passes without a clean one. */
export const NOTICE_PEER_ALIVE_PASSES = 2.5
/** After a start, how long a sender waits for the first sync at most. */
export const NOTICE_FIRST_SYNC_MS = 30_000

/** How the other Aicos' state decides whether this one sends. */
export interface SenderPeer {
  host: string | null
  state: string
  lastSyncAt: number | null
  standby?: boolean
}

export interface SenderRule {
  hostName: string
  standby: boolean
  peers(): readonly SenderPeer[]
  /** A peer that hasn't finished a sync for this long no longer counts as alive. */
  aliveMs: number
  /** After a start, how long to wait for the first sync before sending anyway. */
  settleMs: number
  startedAt: number
  now?: () => number
}

/**
 * One sender at a time: among the Aicos that answer and sync, a primary comes before a standby, then
 * the lower name. A peer this one can't sync with doesn't count, so a broken link or a machine that's
 * off never stops an alert; each Aico sends when it's alone, and a holder's row goes out after a
 * deadline in any case (Outbox holdMaxMs). Right after a start nothing goes until the first clean
 * sync (a short while at most), so what another Aico sent while this one was off isn't sent again.
 * Every full Aico syncs with every other (hosts.json): the rule reads only its own peers.
 */
export function holdingFor(rule: SenderRule): { by: string; firm?: boolean } | null {
  const now = (rule.now ?? Date.now)()
  const peers = rule.peers()
  if (now - rule.startedAt < rule.settleMs && peers.some((peer) => peer.lastSyncAt === null))
    return { by: 'The first sync', firm: true }
  const rank = (standby: boolean, host: string) => `${standby ? 1 : 0}:${host}`
  const me = rank(rule.standby, rule.hostName)
  for (const peer of peers) {
    if (peer.state !== 'ok' || !peer.host || peer.lastSyncAt === null) continue
    if (now - peer.lastSyncAt > rule.aliveMs) continue
    if (rank(peer.standby === true, peer.host) < me) return { by: peer.host }
  }
  return null
}

export class NotifyHub {
  readonly store: NotifyStore
  readonly outbox: Outbox
  readonly needsYou: NeedsYou
  readonly notifier: Notifier
  private timer: NodeJS.Timeout | null = null
  private door: Server | null = null
  /** Set once the machines service exists (it starts after this hub). */
  hubFleet: (() => HubMachine[]) | null = null
  /** Set once sync runs: who sends now. Until then this Aico sends. */
  holding: (() => { by: string; firm?: boolean } | null) | null = null
  private readonly sender: PhoneSender

  constructor(private readonly deps: NotifyDeps) {
    const { config } = deps
    this.store = new NotifyStore(notifyDbPath(deps.dataDir), { hostName: deps.hostName })
    // A host without its own FCM sender (CT 190) hands each phone item to the Proxmox sender.
    const relay = process.env.AICO_PUSH_SSH?.trim()
    const sender = relay
      ? relaySender(relay)
      : new FcmSender({ tokenFile: config.fcmTokenFile, devicesFile: config.devicesFile })
    this.sender = sender
    this.outbox = new Outbox({
      store: this.store,
      sender,
      publicHost: deps.publicHost,
      choices: deps.choices,
      holding: () => this.holding?.() ?? null,
    })
    this.store.onRead = () => this.wakeOutbox()
    this.needsYou = new NeedsYou({
      store: this.store,
      asks: tetherAsks(deps.tether),
      verdict: hubVerdict(config.ominull),
      choices: deps.choices,
    })
    this.notifier = new Notifier({
      store: this.store,
      sender,
      outbox: this.outbox,
      needsYou: this.needsYou,
      choices: deps.choices,
      raisedBy: deps.machine,
      machine: deps.machine,
    })
  }

  private wakeOutbox(): void {
    void this.outbox.kick().catch((error) => console.error('[notify] outbox pass failed:', error))
  }

  /** notify.db as a sync set: what comes from another Aico joins this one's list and outbox. */
  syncHandle(): SyncHandle {
    return {
      ...this.store.syncParts(),
      set: 'notify',
      tables: NOTIFY_SYNC_TABLES,
      schemaVersion: () => NOTIFY_SCHEMA_VERSION,
      afterApply: (touched) => {
        // Read marks and recoveries can arrive on their own. Send after the sync commits.
        if (touched.some(({ table }) => table !== 'notice_sends'))
          setImmediate(() => this.wakeOutbox())
        const rows = touched.flatMap(({ table, row }) =>
          table === 'notices'
            ? [{ table, id: String(row.id) }]
            : table === 'notice_sends'
              ? [{ table, id: String(row.notice_id) }]
              : [],
        )
        if (rows.length === 0) return
        this.withdrawOwnAsks(touched)
        const devices = this.sender.devices()?.map((device) => device.id) ?? [ANY_PHONE]
        if (this.store.takeSynced(rows, devices, Date.now()))
          setTimeout(() => this.wakeOutbox(), SYNC_SETTLE_MS + 100).unref()
      },
    }
  }

  /** A recovery from another Aico ends the problem here too: asks filed here before it close. */
  private withdrawOwnAsks(touched: readonly { table: string; row: SyncRow }[]): void {
    for (const { table, row } of touched) {
      if (table !== 'notices' || !row.key) continue
      const doc = JSON.parse(String(row.doc)) as { severity?: string }
      if (doc.severity !== 'ok') continue
      const asked = this.store
        .forKey(String(row.source), String(row.key))
        .filter((stored) => stored.askId && stored.receivedAt <= Number(row.received_at))
      // After the sync's transaction: this calls Tether.
      setImmediate(() => {
        for (const stored of asked)
          void this.needsYou
            .noticeResolved(stored.id)
            .catch((error) =>
              console.error('[notify] could not withdraw an ask:', (error as Error).message),
            )
      })
    }
  }

  /** Recovers rows a stopped process left mid-send, then runs the outbox every pass. */
  start(readModels?: () => ModelHealth[]): void {
    // Reconcile existing row asks too: an ordinary failed job no longer needs
    // the owner's answer just because it was recorded before this rule.
    void this.needsYou
      .rowsWritten(this.deps.status.rows().map(({ row }) => row))
      .catch((error) =>
        console.error('[notify] Status ask reconciliation failed:', (error as Error).message),
      )
    const recovered = this.outbox.recover()
    if (recovered)
      console.log(`[notify] ${recovered} send(s) left unfinished at the last stop, not resent`)
    const reportModels = modelHealthReporter(this.deps, this)
    const pass = () => {
      if (readModels) {
        try {
          reportModels(readModels())
        } catch {
          console.warn('[notify] Could not update model availability')
        }
      }
      this.outbox
        .kick()
        .catch((error) => console.error('[notify] outbox pass failed:', error))
        .finally(() =>
          this.writeRows([this.outbox.statusRow(this.deps.machine, this.deps.config.passMs)]),
        )
    }
    pass()
    this.timer = setInterval(pass, this.deps.config.passMs)
    this.timer.unref()
    const listen = this.deps.config.ominull.listen
    if (listen) {
      const router = new Router()
      router.on('POST', '/api/ominull/push', (ctx) => this.hubPush(ctx, fromLan))
      this.door = createServer(
        frontedBy(
          primaryUrl(process.env, listen.port),
          (req, res) => {
            router.handle(req, res, new URL(req.url ?? '/', 'http://door')).then((handled) => {
              if (!handled) res.writeHead(404).end()
            })
          },
          { taken: (_req, body) => this.keepHubRows(body) },
        ),
      )
      // A door that can't open (address gone, port taken) is logged; aico-web keeps running.
      this.door.on('error', (error) => {
        console.error(
          `[notify] OmniNull door on ${listen.host}:${listen.port} is closed: ${error.message}`,
        )
        this.door = null
      })
      this.door.listen(listen.port, listen.host, () =>
        console.log(`[notify] OmniNull door on ${listen.host}:${listen.port}`),
      )
    }
  }

  /** The hub's rows the workstation took (this machine is the standby): kept here too, so this
   * Status has them from the moment the workstation is off. Bad rows are the workstation's to refuse. */
  private keepHubRows(body: Buffer): void {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as { rows?: unknown }
      const rows = list(parsed.rows, 'rows')
        .map((item) => parseRow(item))
        .filter((row) => row.id.startsWith('ominull'))
      if (rows.length) this.deps.status.upsert(rows)
    } catch {
      /* A row this machine can't keep comes again with the hub's next report. */
    }
  }

  /** Rows written to Status (here or by a program on this machine): Needs you looks at them. */
  rowsWritten(rows: readonly StatusRow[]): void {
    this.needsYou
      .rowsWritten(rows)
      .catch((error) =>
        console.error('[notify] Needs you on rows failed:', (error as Error).message),
      )
  }

  rowRemoved(id: string): void {
    this.needsYou
      .rowRemoved(id)
      .catch((error) =>
        console.error('[notify] Needs you on a row failed:', (error as Error).message),
      )
  }

  /** An `asks.changed` event from Tether. */
  async askChanged(data: unknown): Promise<void> {
    const ask = changedAsk(data)
    if (ask) await this.needsYou.askChanged(ask)
  }

  private writeRows(rows: StatusRow[]): void {
    try {
      this.deps.status.upsert(rows)
      this.rowsWritten(rows)
    } catch (error) {
      console.error('[notify] Status row failed:', error)
    }
  }

  register(router: Router, changed?: () => void): void {
    router.on('POST', '/api/notices', async (ctx) => {
      if (!fromThisMachine(ctx.req))
        throw new HttpError(403, 'Notices are sent only by programs on this machine (loopback)')
      const received = this.receive(await ctx.body(), 'local')
      changed?.()
      return received
    })
    // A program on this machine ends its own notice (`aico notify resolve`): the owner
    // question it filed is withdrawn, an `ok` follows.
    router.on('POST', '/api/notices/resolve', async (ctx) => {
      if (!fromThisMachine(ctx.req))
        throw new HttpError(403, 'Notices are resolved only by programs on this machine (loopback)')
      const body = (await ctx.body()) as Record<string, unknown> | undefined
      const text = (name: string, max: number, pattern?: RegExp) => {
        const value = body?.[name]
        if (typeof value !== 'string' || !value.trim() || value.length > max)
          throw new HttpError(422, `${name}: a string of 1 to ${max} characters`)
        if (pattern && !pattern.test(value)) throw new HttpError(422, `${name}: not allowed`)
        return value
      }
      const resolved = await this.notifier.resolve(
        // The notice contract's source and key patterns (contracts/notice.schema.json).
        text('source', 40, /^[a-z0-9][a-z0-9-]{0,39}$/),
        text('key', 200, /^[A-Za-z0-9][A-Za-z0-9_.:/@+=,-]{0,199}$/),
        text('text', 1000),
      )
      changed?.()
      return resolved
    })
    router.on('GET', '/api/notices', (ctx) => {
      const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 50, 1), 500)
      return { items: this.store.list(limit) }
    })
    router.on('POST', '/api/ominull/push', (ctx) => this.hubPush(ctx, fromThisMachine))
  }

  private receive(body: unknown, via: 'local' | 'ominull') {
    try {
      return this.notifier.receive(body, via)
    } catch (error) {
      if (error instanceof NoticeError) throw new HttpError(422, `${error.field}: ${error.message}`)
      throw error
    }
  }

  /** What the reply tells the hub about the fleet; a failed reading must not fail its push. */
  private fleet(): HubMachine[] | undefined {
    try {
      return this.hubFleet?.()
    } catch (error) {
      console.error('The fleet view for the OmniNull hub failed:', error)
      return undefined
    }
  }

  /** `{notices?: [...], rows?: [...]}` from the hub: all checked first, then all taken. */
  private async hubPush(ctx: RequestContext, door: (req: IncomingMessage) => boolean) {
    if (!door(ctx.req))
      throw new HttpError(403, 'The OmniNull door is on loopback and the LAN only')
    const key = ctx.req.headers['x-api-key']
    if (
      !hubKeyAccepted(typeof key === 'string' ? key : undefined, this.deps.config.ominull.keysFile)
    )
      throw new HttpError(401, 'Unknown key')
    const body = (await ctx.body()) as { notices?: unknown; rows?: unknown } | undefined
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(422, 'Send {notices: [...], rows: [...]}')
    const notices = list(body.notices, 'notices')
    const rows = list(body.rows, 'rows').map((item, index) => {
      try {
        const row = parseRow(item)
        if (!row.id.startsWith('ominull')) throw new RowError('id', 'starts with ominull')
        if (row.guard) throw new RowError('guard', 'host guard events come from the native writer')
        return row
      } catch (error) {
        if (error instanceof RowError)
          throw new HttpError(422, `rows[${index}].${error.field}: ${error.message}`)
        throw error
      }
    })
    notices.forEach((notice, index) => {
      try {
        if (parseNotice(notice).source !== 'ominull') throw new NoticeError('source', 'ominull')
      } catch (error) {
        if (error instanceof NoticeError)
          throw new HttpError(422, `notices[${index}].${error.field}: ${error.message}`)
        throw error
      }
    })
    if (rows.length) this.writeRows(rows)
    const taken = notices.map((notice) => this.notifier.receive(notice, 'ominull'))
    return { notices: taken, rows: rows.length, machines: this.fleet() }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.door?.close()
    this.store.close()
  }
}

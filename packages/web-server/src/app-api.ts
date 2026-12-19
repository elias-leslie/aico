// The phone app's API (native/android): /api/app/*, every call signed by the phone's own key
// (app-phones.ts). The wire protocol is the Android app's, unchanged (its x-nightshift-* header names are
// part of it): errors are `{error}`; the rows are Status problems, open Tether asks, the pending
// host grants and the notice log.
//
//   GET  /api/app/health          {ok, now, checked_at, phone_confirmed_at, line, phone_local_off, site_alerts, monitors, builtins}; 503 {drill:true} in a drill
//   GET  /api/app/items           {health, needs_you: [Row], recent: [Row], monitoring: [Site], monitors, builtins, removedBuiltins, phone_local_off, site_alerts}
//   POST /api/app/act/monitoring  {op, nonce, ...} for all monitors or {id, alerts, nonce} on older phones
//   POST /api/app/token           {fcm_token}              the phone's FCM token changed
//   POST /api/app/ack             {acks: [...], state}     receipt, plus current site IDs before display
//   POST /api/app/items/:item/act {action}                 a button without a link
//   POST /api/app/act             {row, action}            the same, by row id (older builds)
//   GET  /api/app/update          {version_code, version_name, sha256, size, download}
//   GET  /api/app/apk             the published APK
//   GET  /api/app/stream          Server-Sent Events: hello, item, health, reset; a keepalive every 15 s
//
// Pairing starts on the owner-only /api/phone-pair route; registration keeps the installed app's protocol.
//
// Health is "fresh" when aico-web reports itself and the host checks report: checked_at is the
// older of the two newest reports. The phone alarms when it is more than 60 minutes old.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { type NotifyStore, type StoredNotice, siteType, typeOf } from '@aico/notify'
import type { MonitorList } from '@aico/shared/monitors'
import { maskSecrets } from '@aico/shared/secrets'
import { ago, shortAgo } from '@aico/shared/time'
import { counted, type ShownRow, type StatusStore } from '@aico/status'
import { isOwnerOnlyAsk } from '@aico/tether-client/asks'
import { Pairing, type PairingConfig } from './app-pairing'
import { AppError, cantBuzz, type Phone, type PhoneRegistry } from './app-phones'
import { apkPath, currentRelease, releaseDir } from './app-release'
import type { Approval, Ask } from './asks'
import { builtinSource } from './builtin-monitors'
import { APPROVAL_OPERATIONS, type GrantCall, remoteApproval } from './grants'
import { RAW, type RequestContext, type Router, sendJson } from './http'
import { currentNotices, liveCardKeys } from './inbox'
import type { Monitors } from './monitors'
import type { ChoiceStore } from './notifications'
import { monitoredSites, type Site, siteId } from './site-monitoring'
import { HttpError } from './tether'

const MAX_BODY = 16 * 1024
const DAY_MS = 86_400_000
/** Notices older than this are not listed as recent. */
const RECENT_MS = 7 * DAY_MS
const RECENT_MAX = 40
const KEEPALIVE_MS = 15_000
const WATCH_MS = 10_000
const MAX_STREAMS = 4
const DRILL_MAX_MIN = 120
const NOT_FOUND = 'not found'

export interface AppApiDeps {
  grantCall?: GrantCall
  pairing?: PairingConfig
  phoneLocalOff(): string[]
  phones: PhoneRegistry
  status: Pick<StatusStore, 'read'>
  monitoring: ChoiceStore
  monitors: Pick<Monitors, 'list' | 'action' | 'preferences' | 'builtins'>
  notify: NotifyStore
  syncNotices(): Promise<void>
  asks: {
    list(): Promise<Ask[]>
    answer(id: string, reply: { option: number }): Promise<Ask>
    approvals(): Promise<Approval[] | null>
  }
  /** The machine whose `<machine>/aico-web` row is aico-web's own report. */
  machine: string
  publicHost: string | null
  dataDir: string
  /** Epoch ms. */
  now?: () => number
  /** How often a live feed checks the list, health and that its phone is still paired. */
  watchMs?: number
}

// -- Words -------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0')
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** HH:MM today, else "Fri 17:12" (a stale time must not read as today's). */
function hhmm(seconds: number | null, nowMs: number): string {
  if (!seconds) return 'never'
  const at = new Date(seconds * 1000)
  const today = new Date(nowMs)
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  return at.toDateString() === today.toDateString() ? time : `${DAYS[at.getDay()]} ${time}`
}

const STATE_WORD: Record<string, string> = {
  failed: 'Failed',
  warn: 'Warning',
  late: 'Late',
  unknown: 'Unknown',
}

const cut = (text: string, max: number) =>
  [...text].length <= max ? text : `${[...text].slice(0, max - 1).join('')}…`

// -- Rows ----------------------------------------------------------------------------------

interface Action {
  id: string
  label: string
  tier: 'view' | 'plain' | 'key'
  url?: string
}

interface Row {
  id: string
  title: string
  body: string
  severity: 'critical' | 'warning' | 'info' | 'ok'
  state: string
  ts: number
  age: string
  url: string
  /** What /api/app/items/<item>/act takes; null when the row has no button that posts. */
  item: string | null
  actions: Action[]
  requester?: string
  approval_tier?: 'routine' | 'hardware_key' | 'desktop_only'
  mobile_approval?: boolean
  grant?: string
  minutes?: number
  ends?: number
}

const choiceId = (index: number, option: string) =>
  `choice:${index}:${createHash('sha256').update(option).digest('hex').slice(0, 8)}`

const base = (host: string | null) => (host ? `https://${host}` : '')

function openAction(url: string, label: string): Action[] {
  return url ? [{ id: 'open', label, tier: 'view', url }] : []
}

function problemRow(row: ShownRow, host: string | null, nowMs: number): Row {
  const since = Date.parse(row.shown_since ?? row.updated_at)
  const url = host ? `${base(host)}/status` : ''
  return {
    id: `k:${row.id}`,
    title: cut(`${row.what} ${STATE_WORD[row.shown]?.toLowerCase() ?? row.shown}`, 200),
    body: cut(row.meaning, 1000),
    severity: row.shown === 'failed' ? 'critical' : 'warning',
    state: STATE_WORD[row.shown] ?? row.shown,
    ts: Math.floor(since / 1000),
    age: shortAgo(since, nowMs),
    url,
    item: null,
    actions: openAction(url, 'Open Status'),
  }
}

// Keep commands, attachments and the asker's link behind the paired Aico URL,
// including when a description repeats an attachment path or the link.
function askText(ask: Ask, text: string) {
  if (ask.command) {
    // A short command such as "ls" must not change ordinary words like "details".
    text = text.replaceAll(ask.command, (match, at: number) =>
      /\w/.test(text.charAt(at - 1) + text.charAt(at + match.length)) ? match : '[command]',
    )
  }
  if (ask.open) text = text.replaceAll(ask.open, '[link]')
  for (const file of ask.attached ?? []) text = text.replaceAll(file.path, '[attachment]')
  return maskSecrets(text)
}

function askRow(ask: Ask, host: string | null, nowMs: number): Row {
  const url = host ? `${base(host)}/?ask=${ask.id}` : ''
  const context: string[] = []
  const count = ask.attached?.length || (ask.share ? 1 : 0)
  if (count) context.push(`${count} ${count === 1 ? 'attachment' : 'attachments'}`)
  if (ask.command) context.push('Command to review')
  if (ask.open) context.push('Linked page')
  const body = askText(ask, ask.body ?? '')
  const preview = cut(body, 1000)
  if (preview !== body) context.push('Full details in Aico')
  const files = ask.wantsFiles
  if (files) {
    const range = files.min === files.max ? files.max : `${files.min}–${files.max}`
    const unit = files.max === 1 ? 'file' : 'files'
    context.push(
      files.min ? `${range} ${unit} required` : `Optional upload · up to ${files.max} ${unit}`,
    )
  }
  // Tether bounds each option to 100 characters. The distinguishing word can be at the end.
  const labels = ask.options.map((option) => askText(ask, option))
  const hidden = labels.some((label, i) => label !== ask.options[i])
  if (hidden) context.push('Review the full choices in Aico')
  const choices: Action[] = ask.options.map((option, index) => ({
    id: choiceId(index, option),
    label: labels[index] + (ask.recommended === index ? ' (recommended)' : ''),
    tier: 'plain',
  }))
  const webReview = ask.host && isOwnerOnlyAsk(ask)
  const direct = choices.length > 0 && !files?.min && !ask.peer && !hidden && !webReview
  const attribution = ask.attribution
  const notes = [
    attribution &&
      [
        attribution.recipient,
        attribution.requestedBy && `From ${attribution.requestedBy}`,
        attribution.host,
        attribution.project,
      ]
        .filter(Boolean)
        .join(' · '),
    context.join(' · '),
    preview,
  ]
  if (!direct && choices.length) notes.push(choices.map(({ label }) => `• ${label}`).join('\n'))
  let open = 'Open in Aico'
  if (ask.peer) notes.unshift('The other computer is offline. You can answer when it reconnects.')
  else if (files) open = files.min ? 'Add files in Aico' : 'Add files or a note in Aico'
  else if (!ask.origin && !choices.length) open = 'Write a reply in Aico'
  else if (context.length || ask.origin || webReview) open = 'Review details in Aico'
  else open = 'Open in Aico to add a note'
  return {
    id: `q:${ask.id}`,
    title: askText(ask, ask.question),
    body: notes.filter(Boolean).join('\n\n'),
    severity: ask.blocking ? 'warning' : 'info',
    state: 'Needs your answer',
    ts: Math.floor(ask.createdAt / 1000),
    age: shortAgo(ask.createdAt, nowMs),
    url,
    item: direct ? ask.id : null,
    actions: [...(direct ? choices : []), ...openAction(url, open)],
  }
}

function approvalRow(tap: Approval): Row {
  return {
    id: `a:${tap.id}`,
    title: tap.title,
    body: tap.reason || 'Approve or deny with your security key in the Aico tray on your computer.',
    ...(tap.requester ? { requester: tap.requester } : {}),
    ...(tap.expires ? { ends: tap.expires } : {}),
    ...(tap.approval_tier ? { approval_tier: tap.approval_tier } : {}),
    ...(tap.mobile_approval && tap.grant && tap.minutes
      ? { mobile_approval: true, grant: tap.grant, minutes: tap.minutes }
      : {}),
    severity: 'warning',
    state: 'Access request',
    ts: 0,
    age: `${Math.max(1, Math.round(tap.expiresInS / 60))} min left`,
    url: tap.url,
    item: null,
    actions: [{ id: 'open', label: 'Review request', tier: 'view', url: tap.url }],
  }
}

function noticeRow(stored: StoredNotice, nowMs: number): Row {
  const { notice } = stored
  const open = notice.open && /^https:\/\//.test(notice.open) ? notice.open : ''
  return {
    id: `n:${stored.id}`,
    title: cut(notice.title, 200),
    body: cut(notice.body, 1000),
    severity: notice.severity,
    // The phone shows this beside the age: what it's about and which Aico raised it.
    state: stored.answer
      ? `Answered: ${cut(stored.answer, 40)}`
      : [notice.machine, notice.raised_by].filter(Boolean).join(' · '),
    ts: Math.floor(stored.receivedAt / 1000),
    age: ago(stored.receivedAt, nowMs),
    url: open,
    item: stored.id,
    actions: [...openAction(open, 'Open'), { id: 'mark-read', label: 'Mark read', tier: 'view' }],
  }
}

// -- The drill -----------------------------------------------------------------------------

const drillFile = (dataDir: string) => join(releaseDir(dataDir), 'drill.json')

/** When the outage drill ends (epoch ms), or 0. */
export function drillUntil(dataDir: string, nowMs: number): number {
  try {
    const until = JSON.parse(readFileSync(drillFile(dataDir), 'utf8')).until
    return typeof until === 'number' && until > nowMs ? until : 0
  } catch {
    return 0
  }
}

/** Starts (minutes) or stops (null) the drill: health answers 503 until it ends. Returns the end (epoch ms) or 0. */
export function setDrill(dataDir: string, minutes: number | null, nowMs: number): number {
  const until =
    minutes === null ? 0 : nowMs + Math.min(Math.max(minutes, 1), DRILL_MAX_MIN) * 60_000
  mkdirSync(dirname(drillFile(dataDir)), { recursive: true, mode: 0o700 })
  writeFileSync(`${drillFile(dataDir)}.tmp`, JSON.stringify({ until, at: nowMs }))
  renameSync(`${drillFile(dataDir)}.tmp`, drillFile(dataDir))
  return until
}

// -- The API -------------------------------------------------------------------------------

function rawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new AppError(400, 'body too large'))
        req.destroy()
        return
      }
      parts.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => resolve(Buffer.concat(parts)))
  })
}

function jsonObject(body: Buffer): Record<string, unknown> {
  if (body.length === 0) return {}
  let value: unknown
  try {
    value = JSON.parse(body.toString('utf8'))
  } catch {
    throw new AppError(400, 'body is not JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError(400, 'body must be a JSON object')
  return value as Record<string, unknown>
}

// An empty list enables the first edit. An omitted list means this server lacks monitor support.
interface Snapshot extends MonitorList {
  unavailable?: string[]
  monitoring?: Site[]
  site_alerts: string[]
  needs_you: Row[]
  recent: Row[]
}

function legacySites(
  rows: readonly ShownRow[],
  choices: ReturnType<ChoiceStore['noticeChoices']>,
  list: MonitorList,
) {
  const removed = new Set(list.removedBuiltins?.map((m) => m.id))
  const sites = monitoredSites(rows, choices).filter((s) => !removed.has(s.id))
  for (const site of sites) {
    const rule = list.builtins?.find((m) => m.id === site.id)
    if (!rule) continue
    site.title = rule.title
    if (!rule.enabled) {
      site.state = 'off'
      site.alerts = false
      site.next_at = null
      site.detail = 'Paused in Monitoring.'
    }
  }
  return sites
}

// Older phones also use this list to run their own public checks when home is offline.
function siteAlerts(
  choices: ReturnType<ChoiceStore['noticeChoices']>,
  builtins?: { id: string; enabled: boolean; phoneMin: number }[],
) {
  return [...choices]
    .flatMap(([id, choice]) => {
      if (!choice.phone || !siteType(id)) return []
      const source = builtinSource(id)
      if (!source || !builtins) return [id]
      const rule = builtins.find((m) => m.id === id)
      return rule?.enabled && (!source.phone || rule.phoneMin > 0) ? [id] : []
    })
    .sort()
}

// Age labels are presentation only. A minute passing must not wake every phone for a new list.
export function feedRevision(snapshot: Snapshot) {
  return createHash('sha256')
    .update(JSON.stringify(snapshot, (key, value) => (key === 'age' ? undefined : value)))
    .digest('hex')
    .slice(0, 12)
}

interface LiveStream {
  device: string
  rev: string
  line: string
  send: (event: string, data: unknown) => void
  keep: ReturnType<typeof setInterval>
}

// Validate and stream one open file even if a release is replaced mid-download.
async function downloadApk(ctx: RequestContext, dataDir: string) {
  const file = await open(apkPath(dataDir), 'r').catch(() => null)
  const release = file && currentRelease(dataDir, file.fd)
  if (!file || !release || ctx.res.destroyed) {
    await file?.close()
    if (!ctx.res.destroyed) sendJson(ctx.res, 404, { error: 'The app is not published yet.' })
    return RAW
  }
  ctx.res.setHeader('Content-Type', 'application/vnd.android.package-archive')
  ctx.res.setHeader('Content-Length', release.size)
  const stream = file.createReadStream()
  ctx.res.once('close', () => stream.destroy())
  stream.once('error', () => ctx.res.destroy())
  stream.pipe(ctx.res)
  return RAW
}

export class AppApi {
  /** Each live feed with the device that opened it. */
  private readonly streams = new Map<ServerResponse, LiveStream>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private polling = false
  private pollAgain = false

  changed() {
    if (this.streams.size > 0) void this.pollStreams()
  }

  constructor(private readonly deps: AppApiDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** The newest report of aico-web itself and of the host checks, as the older of the two (epoch s), or null. */
  private checkedAt(rows: readonly ShownRow[] = this.deps.status.read().rows): number | null {
    const newest = (match: (row: ShownRow) => boolean) =>
      rows.filter(match).reduce((max, row) => Math.max(max, Date.parse(row.updated_at)), 0)
    const web = newest((row) => row.id === `${this.deps.machine}/aico-web`)
    const checks = newest((row) => row.kind === 'check')
    const at = Math.min(web, checks)
    return at > 0 ? Math.floor(at / 1000) : null
  }

  private health(phone: Phone | undefined, rows?: readonly ShownRow[]): Record<string, unknown> {
    const nowMs = this.now()
    const checked = this.checkedAt(rows)
    const confirmed = Number(phone?.last_ack) || null
    const why = phone && cantBuzz(phone)
    const line = `last check ${hhmm(checked, nowMs)}, ${
      why ? `phone can't buzz: ${why}` : `phone confirmed ${hhmm(confirmed, nowMs)}`
    }`
    return {
      ok: true,
      now: Math.floor(nowMs / 1000),
      checked_at: checked,
      phone_confirmed_at: confirmed,
      line,
    }
  }

  private async buildSnapshot(): Promise<{ snapshot: Snapshot; statusRows: ShownRow[] }> {
    const nowMs = this.now()
    const host = this.deps.publicHost
    const rowAsks = this.deps.notify.rowAskIds()
    const [asks, approvals] = await Promise.all([
      this.deps.asks.list().catch(() => null),
      this.deps.asks.approvals().catch(() => null),
    ])
    const open = (asks ?? []).filter(
      (ask) => ask.state === 'open' && !rowAsks.has(ask.id) && (ask.snoozedUntil ?? 0) <= nowMs,
    )
    open.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.createdAt - b.createdAt)
    const { rows } = this.deps.status.read()
    const unavailable = []
    if (!rows.length) unavailable.push('Status')
    if (approvals === null) unavailable.push('approvals')
    if (asks === null) unavailable.push('questions')
    const needs_you = [
      ...(approvals ?? [])
        .filter((tap) => tap.grant !== 'phone-enroll' && tap.grant !== 'browser-enroll')
        .map(approvalRow),
      ...open.map((ask) => askRow(ask, host, nowMs)),
      // Individual worker probes live in Monitoring, where a newer run on
      // another worker replaces the previous one. Keep existing job failures.
      ...rows
        .filter((row) => counted(row) && (row.kind === 'job' || !siteId(row)))
        .map((row) => problemRow(row, host, nowMs)),
    ]
    const asked = new Set(open.map((ask) => ask.id))
    const recent = currentNotices(
      this.deps.notify.list(200),
      nowMs,
      liveCardKeys(asks, approvals),
      this.deps.notify.readMarks(),
      (stored) =>
        stored.receivedAt >= nowMs - RECENT_MS &&
        stored.notice.push === 'phone' &&
        !(stored.notice.source === 'aico' && stored.notice.key?.startsWith('ask:')) &&
        !(stored.askId && asked.has(stored.askId)),
    )
      .slice(0, RECENT_MAX)
      .map((stored) => noticeRow(stored, nowMs))
    const choices = this.deps.monitoring.noticeChoices()
    const list = this.deps.monitors.list(choices)
    return {
      statusRows: rows,
      snapshot: {
        needs_you,
        recent,
        monitoring: legacySites(rows, choices, list),
        site_alerts: siteAlerts(choices, list.builtins),
        ...list,
        ...(unavailable.length ? { unavailable } : {}),
      },
    }
  }

  /** A push accepted by FCM can be hours old by the time the phone connects.
   * Recheck the exact incident, independent of the recent list's size or age.
   * Only the phone knows whether it actually displayed the warning that ended. */
  private siteReceipts(ids: string[]) {
    const { notify, monitoring } = this.deps
    const settings = monitoring.noticeChoices()
    const pending = [...new Set(ids)].flatMap((id) => notify.get(id) ?? [])
    const active_site_ids: string[] = []
    const site_recoveries: Record<string, string> = {}
    const live = currentNotices(
      pending,
      this.now(),
      new Set(),
      notify.readMarks(),
      ({ id, notice }) => {
        const type = typeOf(notice)
        return (
          siteType(type) &&
          this.deps.monitors.builtins?.choice(type, 'phone') !== false &&
          settings.get(type)?.phone === true &&
          notice.push === 'phone' &&
          !!notice.key &&
          notify.latestForKey(notice.source, notice.key)?.id === id
        )
      },
    )
    for (const { id, notice } of live) {
      if (notice.key?.endsWith(':recovered')) {
        const warning = notify.recoveredId(notice.source, notice.key.slice(0, -':recovered'.length))
        if (!warning) continue
        site_recoveries[id] = warning
      }
      active_site_ids.push(id)
    }
    return { active_site_ids, site_recoveries }
  }

  /** The button a row's `item` and action id name, done now. Answers `{ok, text}` or throws an AppError. */
  private async act(
    phone: Phone,
    kind: 'q' | 'n',
    id: string,
    action: string,
  ): Promise<Record<string, unknown>> {
    const choice = /^choice:(\d{1,2}):([0-9a-f]{8})$/.exec(action)
    if (choice && kind === 'q') {
      const asks = await this.deps.asks.list().catch(() => null)
      if (!asks) throw new AppError(503, "Aico can't read its questions now; nothing was done")
      const ask = asks.find((item) => item.id === id)
      if (!ask) throw new AppError(404, NOT_FOUND)
      if (ask.host && isOwnerOnlyAsk(ask)) throw new AppError(409, 'Review this question in Aico.')
      const option = ask.options[Number(choice[1])]
      if (
        ask.state !== 'open' ||
        option === undefined ||
        choiceId(Number(choice[1]), option) !== action
      )
        throw new AppError(409, 'No longer open.')
      await this.deps.asks.answer(id, { option: Number(choice[1]) })
      this.deps.notify.markRead([id], `phone:${phone.id.slice(0, 8)}`, this.now())
      return { ok: true, text: `Answered: ${askText(ask, option)}.`, item: id }
    }
    if (kind === 'n') {
      const stored = this.deps.notify.get(id)
      if (!stored) throw new AppError(404, NOT_FOUND)
      if (action === 'mark-read' || action === 'done') {
        this.deps.notify.markRead([id], `phone:${phone.id.slice(0, 8)}`, this.now())
        return { ok: true, text: 'Marked read.', item: id }
      }
      throw new AppError(400, stored.notice.open ? 'open it instead' : 'not available from the app')
    }
    if (kind === 'q' && !choice) throw new AppError(400, 'open it instead')
    throw new AppError(404, NOT_FOUND)
  }

  /** One handler for the router: verifies the phone, answers `{error}` on a refusal. */
  private wrap(handler: (ctx: RequestContext, phone: Phone, body: Buffer) => Promise<unknown>) {
    return async (ctx: RequestContext) => {
      try {
        const body = await rawBody(ctx.req)
        const phone = this.deps.phones.verify(
          ctx.req.method ?? 'GET',
          ctx.req.url ?? '',
          ctx.req.headers,
          body,
          Math.floor(this.now() / 1000),
        )
        const out = await handler(ctx, phone, body)
        if (out === RAW) return RAW
        sendJson(ctx.res, 200, out)
      } catch (error) {
        if (error instanceof AppError || error instanceof HttpError)
          sendJson(ctx.res, error.status, { error: error.message })
        else {
          console.error(`[app] ${ctx.req.method} ${ctx.req.url} failed:`, error)
          sendJson(ctx.res, 500, { error: 'unexpected error' })
        }
      }
      return RAW
    }
  }

  register(router: Router): void {
    router.on(
      'POST',
      '/api/app/act/monitoring',
      this.wrap(async (_ctx, phone, body) => {
        const action = jsonObject(body)
        const monitors = this.deps.monitors
        if (action.op !== undefined) {
          // Verify the current pairing before starting the action. Network
          // latency on a manual check must not hold the approval queue.
          const reply =
            action.op === 'check'
              ? await this.deps.phones
                  .withPairing(phone, async () => true)
                  .then(() => monitors.action(action))
              : await this.deps.phones.withPairing(phone, () => monitors.action(action))
          if (action.op !== 'history' && action.op !== 'list') this.changed()
          return reply
        }
        return this.deps.phones.withPairing(phone, async () => {
          const choices = this.deps.monitoring
          const { id, alerts } = action
          if (typeof id !== 'string' || typeof alerts !== 'boolean')
            throw new AppError(400, 'A site and an on or off setting are required.')
          const rows = this.deps.status.read().rows
          // The signed app can change only the phone setting of a site we actually monitor.
          const saved = choices.noticeChoices()
          const list = monitors.list(saved)
          const monitoring = legacySites(rows, saved, list)
          const site = monitoring.find((item) => item.id === id)
          if (!site) throw new AppError(404, 'This site is no longer monitored.')
          if (list.builtins?.some((m) => m.id === id && !m.enabled))
            throw new AppError(409, 'Resume this check in Monitoring to change alerts.')
          choices.setNoticeChoice(site.id, 'phone', alerts)
          site.alerts = alerts
          this.changed()
          return { ok: true, monitoring }
        })
      }),
    )
    for (const op of APPROVAL_OPERATIONS) {
      router.on(
        'POST',
        `/api/app/approvals/${op}`,
        this.wrap(async (_ctx, phone, body) => {
          const result = await this.deps.phones.withPairing(phone, () =>
            remoteApproval(op, jsonObject(body), phone, this.deps.grantCall),
          )
          if (op === 'answer' || op === 'revoke') this.changed()
          return result
        }),
      )
    }
    const pairing = this.deps.pairing ? new Pairing(this.deps.phones, this.deps.pairing) : null
    const unsigned =
      (handler: (ctx: RequestContext) => Promise<unknown>) => async (ctx: RequestContext) => {
        try {
          sendJson(ctx.res, 200, await handler(ctx))
        } catch (error) {
          if (error instanceof AppError) sendJson(ctx.res, error.status, { error: error.message })
          else sendJson(ctx.res, 503, { error: 'Phone pairing could not be completed. Try again.' })
        }
        return RAW
      }
    router.on(
      'POST',
      '/api/phone-pair',
      unsigned(async (ctx) => {
        if (!pairing) throw new AppError(503, 'Phone pairing is not set up on this host.')
        return {
          link: pairing.issue(
            String(ctx.req.headers['user-agent'] ?? 'Phone'),
            Math.floor(this.now() / 1000),
          ),
          expires_in: this.deps.pairing?.ttlSeconds,
        }
      }),
    )
    router.on(
      'POST',
      '/api/app/register',
      unsigned(async (ctx) => {
        if (!pairing) throw new AppError(503, 'Phone pairing is not set up on this host.')
        return pairing.register(
          await rawBody(ctx.req),
          ctx.req.url ?? '',
          ctx.req.headers,
          Math.floor(this.now() / 1000),
        )
      }),
    )
    router.on('GET', '/api/phone-app', async () => ({
      published: currentRelease(this.deps.dataDir) !== null,
      phones:
        this.deps.phones.all()?.map((phone) => ({
          id: phone.id,
          name: phone.name || 'Phone',
          last_ack: phone.last_ack ?? null,
          last_message_ack: phone.last_message_ack ?? null,
        })) ?? null,
    }))
    router.on(
      'DELETE',
      '/api/phone-app/:id',
      unsigned(async (ctx) => {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(ctx.params.id ?? ''))
          throw new AppError(400, 'invalid phone id')
        return { removed: await this.deps.phones.remove(ctx.params.id as string) }
      }),
    )
    router.on('GET', '/app/aico.apk', (ctx) => downloadApk(ctx, this.deps.dataDir))
    router.on(
      'GET',
      '/api/app/health',
      this.wrap(async (ctx, phone) => {
        await this.deps.phones.probed(
          phone.id,
          Math.floor(this.now() / 1000),
          Number(ctx.req.headers['x-nightshift-ts']),
        )
        if (drillUntil(this.deps.dataDir, this.now())) {
          sendJson(ctx.res, 503, { drill: true })
          return RAW
        }
        const choices = this.deps.monitoring.noticeChoices()
        const rules = this.deps.monitors.preferences(choices)
        return {
          ...this.health(phone),
          phone_local_off: this.deps.phoneLocalOff(),
          site_alerts: siteAlerts(choices, rules.builtins),
          ...rules,
        }
      }),
    )
    router.on(
      'GET',
      '/api/app/items',
      this.wrap(async (_ctx, phone) => {
        try {
          const { snapshot, statusRows } = await this.buildSnapshot()
          return {
            health: this.health(phone, statusRows),
            phone_local_off: this.deps.phoneLocalOff(),
            ...snapshot,
          }
        } catch (error) {
          console.error('[app] items failed:', error)
          throw new AppError(503, 'the list cannot be read now')
        }
      }),
    )
    router.on(
      'POST',
      '/api/app/token',
      this.wrap(async (_ctx, phone, body) => {
        const token = jsonObject(body).fcm_token
        if (typeof token !== 'string' || !token) throw new AppError(400, 'fcm_token required')
        await this.deps.phones.setToken(phone.id, token, Math.floor(this.now() / 1000))
        return { ok: true }
      }),
    )
    router.on(
      'POST',
      '/api/app/ack',
      this.wrap(async (_ctx, phone, body) => {
        const data = jsonObject(body)
        await this.deps.phones.ack(phone.id, data, Math.floor(this.now() / 1000))
        if (Array.isArray(data.acks)) {
          const shown = data.acks.flatMap((ack) =>
            ack?.t === 'm' && ack.shown === true && typeof ack.id === 'string' ? [ack.id] : [],
          )
          if (shown.length) this.deps.notify.shown(phone.id, shown)
          const cleared = data.acks.filter((ack) => ack?.t === 'c').length
          if (cleared) console.log(`[notify] phone acknowledged ${cleared} clear message(s)`)
          const pending = data.acks.flatMap((ack) =>
            ack?.t === 'm' && ack.shown === false && typeof ack.id === 'string' ? [ack.id] : [],
          )
          if (pending.length) {
            // The phone can reach a different Aico before the sender's sync
            // nudge arrives. Catch up once for that batch, never for ordinary acks.
            if (Array.isArray(data.pending_sites)) {
              const sites = new Set(data.pending_sites)
              if (
                pending.some(
                  (id) => sites.has(id) && /^[a-f0-9]{12}$/.test(id) && !this.deps.notify.get(id),
                )
              )
                await this.deps.syncNotices()
            }
            return { ok: true, ...this.siteReceipts(pending) }
          }
        }
        return { ok: true }
      }),
    )
    router.on(
      'POST',
      '/api/app/items/:item/act',
      this.wrap(async (ctx, phone, body) => {
        const action = jsonObject(body).action
        if (typeof action !== 'string' || !action) throw new AppError(400, 'action required')
        const item = ctx.params.item as string
        // The item is an ask when its choice button is pressed, else a notice.
        return this.act(phone, action.startsWith('choice:') ? 'q' : 'n', item, action)
      }),
    )
    router.on(
      'POST',
      '/api/app/act',
      this.wrap(async (_ctx, phone, body) => {
        const { row, action } = jsonObject(body)
        const match = typeof row === 'string' ? /^([knaq]):(.+)$/.exec(row) : null
        if (!match || typeof action !== 'string' || !action)
          throw new AppError(400, 'row and action required')
        if (match[1] === 'q' || match[1] === 'n')
          return this.act(phone, match[1], match[2] as string, action)
        throw new AppError(409, 'open it instead')
      }),
    )
    router.on(
      'GET',
      '/api/app/update',
      this.wrap(async () => {
        const release = currentRelease(this.deps.dataDir)
        if (!release) throw new AppError(404, 'nothing is published')
        return { ...release, download: '/api/app/apk' }
      }),
    )
    router.on(
      'GET',
      '/api/app/apk',
      this.wrap((ctx) => downloadApk(ctx, this.deps.dataDir)),
    )
    router.on(
      'GET',
      '/api/app/stream',
      this.wrap(async (ctx, phone) => {
        // One feed per phone, newest wins: a copy of an old request, or a connection the phone
        // lost without closing, never crowds out the phone's own new feed.
        this.closeStreams(phone.id)
        if (this.streams.size >= MAX_STREAMS) throw new AppError(429, 'too many live feeds')
        this.stream(ctx, phone.id)
        return RAW
      }),
    )
  }

  private dropStream(res: ServerResponse): void {
    const state = this.streams.get(res)
    if (!state) return
    clearInterval(state.keep)
    this.streams.delete(res)
    if (this.streams.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /** Coalesced poll across open phone streams: shared owner snapshot, per-device revocation & health. */
  private async pollStreams(): Promise<void> {
    if (!this.streams.size) return
    if (this.polling) {
      this.pollAgain = true
      return
    }
    this.polling = true
    try {
      const { snapshot, statusRows } = await this.buildSnapshot()
      if (!this.streams.size) return
      const next = feedRevision(snapshot)
      const all = this.deps.phones.all()
      const byId = all ? new Map(all.map((phone) => [phone.id, phone])) : null
      for (const [res, state] of [...this.streams]) {
        if (!this.streams.has(res)) continue
        try {
          // A phone that was unpaired (or whose file entry is gone) loses its feeds at the next tick.
          if (byId && !byId.has(state.device)) {
            this.closeStreams(state.device)
            continue
          }
          const phone = byId?.get(state.device)
          const nextLine = String(this.health(phone, statusRows).line)
          if (state.rev && next !== state.rev) state.send('item', { rev: next })
          state.rev = next
          if (state.line && nextLine !== state.line) state.send('health', { line: nextLine })
          state.line = nextLine
        } catch (error) {
          console.error('[app] live feed stream failed:', error)
        }
      }
    } catch (error) {
      console.error('[app] live feed check failed:', error)
    } finally {
      this.polling = false
      if (this.pollAgain && this.streams.size > 0) {
        this.pollAgain = false
        void this.pollStreams()
      }
    }
  }

  /**
   * The live feed. Nothing here is a replay buffer: `hello` first, and the phone re-reads the list
   * on it. After that an `item` event goes out when the list changes (checked every few seconds),
   * and a `health` event when health's words change. A Last-Event-ID that is no time this process
   * could have issued is answered with `reset`.
   */
  private stream(ctx: RequestContext, device: string): void {
    const { req, res } = ctx
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    })
    const send = (event: string, data: unknown) =>
      res.write(`id: ${this.now()}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    res.write('retry: 3000\n\n')
    const last = req.headers['last-event-id']
    const lastMs = typeof last === 'string' ? Number(last) : null
    if (lastMs !== null && (!Number.isFinite(lastMs) || lastMs > this.now()))
      send('reset', { reason: 'unknown id' })
    send('hello', { now: Math.floor(this.now() / 1000) })

    const keep = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    this.streams.set(res, { device, rev: '', line: '', send, keep })
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.pollStreams(), this.deps.watchMs ?? WATCH_MS)
    }
    void this.pollStreams()
    const end = () => this.dropStream(res)
    res.on('close', end)
    res.on('error', end)
  }

  /** Ends every live feed `device` has open. */
  private closeStreams(device: string): void {
    for (const [res, owner] of [...this.streams]) {
      if (owner.device !== device) continue
      this.dropStream(res)
      res.end()
    }
  }

  stop(): void {
    for (const res of [...this.streams.keys()]) {
      this.dropStream(res)
      res.end()
    }
  }
}

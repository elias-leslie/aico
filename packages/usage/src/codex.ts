// Codex: its session logs (~/.codex/sessions/YYYY/MM/DD/*.jsonl) carry, on every
// token_count line, the account's rate limits (5h and weekly windows, plan, credit
// balance). Read only what was appended since the last pass (a cursor per file, saved
// in the same transaction as the rows it produced, so nothing counts twice) and keep:
//   - window readings (the newest wins, see readings.ts);
//   - the credits drawn: balance reports from concurrent sessions are stale, so a draw
//     is the drop below a running minimum, and a rise of lot_min_credits or more that no
//     lot explains is a new lot;
//   - per local day, model, project and speed: requests and tokens, and the credits drawn.
// A log file nobody has written to since the cutover day is read for its readings only
// (its tail, once). Conversation text is never kept.
// The whole pass runs in one write transaction, so two collects at once count a line once. A
// file that shrank or was rewritten is read again from its start and replaces what it
// contributed (credit draws are against the running minimum, so they never repeat).
// A file in a home or working directory marked private contributes numbers only: its cursor
// is keyed by a hash of its path, and neither its working directory nor its id is kept.

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { transaction } from '@aico/store'
import config from '../data/usage.json' with { type: 'json' }
import { type Database, getState, putState } from './db'
import { localDay } from './plans'
import { type ReadingEvent, storeReading } from './readings'
import {
  type Found,
  gatherFiles,
  newLines,
  num,
  parseLine,
  privateKey,
  projectOf,
  resumeFile,
  saveCursors,
  sha,
  speedOf,
  startFile,
} from './transcripts'
import type { CodexChoice } from './windows'

const CODEX_SOURCE = 'codex_session_log'
const CODEX_APP_SERVER_SOURCE = 'codex_app_server'
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const MAX_PROBE_BUFFER_BYTES = 2 * 1024 * 1024

interface FileState {
  cwd?: string
  model?: string
  speed?: string
  histStart?: number
  lastTotal?: number
  id?: string
  /** Only numbers are kept from this file. */
  private?: boolean
  /** Hash of the file's first bytes: a different one means the file was rewritten. */
  head?: string
  /** What this file added to the daily rows (key to requests, input, cached, output). */
  rolls?: Record<string, [number, number, number, number]>
}

interface Balance {
  at: number
  balance: number
  key: string
}

interface Rollup {
  requests: number
  input: number
  cached: number
  output: number
  drawn: number
}

export interface CodexResult {
  files: number
  bytes: number
  readings: number
  /** Credits drawn found this pass. */
  drawn: number
  newLots: number
  /** Session folders that exist, and how many of them could not be read (counts only, never names). */
  roots: number
  unreadable: number
}

/** The JSONL files under the sessions root changed since `sinceMs`, newest day folders only. */
function recentFiles(root: string, sinceMs: number): Found[] {
  const out: Found[] = []
  const start = new Date(sinceMs - 86400_000)
  const end = new Date(Date.now() + 86400_000)
  for (let at = start.getTime(); at <= end.getTime(); at += 86400_000) {
    const day = new Date(at)
    const dir = join(
      root,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    )
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue
      const path = join(dir, name)
      try {
        const stat = statSync(path)
        if (stat.mtimeMs >= sinceMs) out.push({ path, size: stat.size, mtime: stat.mtimeMs })
      } catch {
        // gone between listing and stat
      }
    }
  }
  return out
}

export interface CodexOptions {
  /** The sessions roots, one per native home (HOME/.codex/sessions). */
  roots: string[]
  /** True for a path or working directory this collector keeps only numbers from. */
  isPrivate: (text: string) => boolean
  /** Home folders whose names stand for the project (for a working directory under them). */
  homes: readonly string[]
  now: number
  /** The first local day this package counts (YYYY-MM-DD): earlier days came from Agent Hub. */
  cutoverDay: string
  /** Lot start times already known (plans file and detected), epoch ms. */
  lotTimes: number[]
}

export function collectCodex(db: Database, options: CodexOptions): CodexResult {
  // One write transaction for the whole pass: a second collect waits here, then reads the
  // cursors the first one saved, so no line is counted twice.
  return transaction(db, () => pass(db, options))
}

function pass(db: Database, options: CodexOptions): CodexResult {
  const { now, cutoverDay } = options
  const cfg = config.codex
  const result: CodexResult = {
    files: 0,
    bytes: 0,
    readings: 0,
    drawn: 0,
    newLots: 0,
    roots: 0,
    unreadable: 0,
  }
  const [y, m, d] = cutoverDay.split('-').map(Number) as [number, number, number]
  const cutoverMs = new Date(y, m - 1, d).getTime()
  const lookbackMs = now - config.lookback_days * 86400_000
  // Never earlier than the lookback (not the cutover: once that is old, every run would walk
  // every folder since it): an older file is read only when it has a cursor.
  // A private file's cursor is keyed by a hash, so it can only be found again in the recent
  // day folders.
  const { files, saved } = gatherFiles(
    db,
    options.roots,
    lookbackMs,
    recentFiles,
    'SELECT path, offset, state FROM cursors',
    result,
  )
  hidePrivateCursors(db, options, saved)
  const events: ReadingEvent[] = []
  const balances: Balance[] = []
  const rollups = new Map<string, Rollup>()
  const cursors = new Map<string, { offset: number; state: FileState }>()
  const roll = (key: string): Rollup => {
    const found = rollups.get(key) ?? { requests: 0, input: 0, cached: 0, output: 0, drawn: 0 }
    rollups.set(key, found)
    return found
  }

  for (const file of [...files.values()].sort((a, b) => a.mtime - b.mtime)) {
    const prior = saved.get(privateKey(file.path)) ?? saved.get(file.path)
    const resumed = resumeFile<FileState>(
      file,
      prior,
      options.isPrivate,
      (key, [requests, input, cached, output]) => {
        const back = roll(key)
        back.requests -= requests
        back.input -= input
        back.cached -= cached
        back.output -= output
      },
    )
    if (!resumed) continue
    const { state } = resumed
    let { offset } = resumed
    // Untouched since before the cutover and never read: its tail is all that can still matter.
    const old = !prior && file.mtime < cutoverMs
    if (old) offset = Math.max(file.size - cfg.tail_bytes, 0)
    if (!startFile(file, offset, state, cursors)) continue
    state.rolls ??= {}
    const mine = state.rolls
    let first = old && offset > 0
    let end = offset
    const projectName = () => (state.private ? 'private' : projectOf(state.cwd, options.homes))
    for (const [line, after] of newLines(file.path, offset, file.size)) {
      end = after
      if (first) {
        first = false // a tail read starts mid-line
        continue
      }
      const head = line.slice(0, 400)
      if (head.includes('"session_meta"')) {
        const meta = parseLine(line)?.payload
        if (meta) {
          const hide = state.private || options.isPrivate(String(meta.cwd ?? ''))
          const id = hide && meta.id !== undefined ? sha(String(meta.id)) : meta.id
          if (!state.id || id === state.id) {
            state.id = id
            if (hide) {
              state.private = true
              state.cwd = undefined
            } else state.cwd = meta.cwd ?? state.cwd
            if (Number.isInteger(meta.subagent_history_start_ordinal))
              state.histStart = meta.subagent_history_start_ordinal
          }
        }
        continue
      }
      if (head.includes('"turn_context"')) {
        const context = parseLine(line)?.payload
        if (context) {
          state.model = context.model ?? state.model
          state.speed = speedOf(context.service_tier)
        }
        continue
      }
      if (!head.includes('"token_count"')) continue
      const record = parseLine(line)
      const payload = record?.payload
      const at = Date.parse(record?.timestamp ?? '')
      if (payload?.type !== 'token_count' || Number.isNaN(at)) continue
      const inherited =
        state.histStart !== undefined &&
        Number(/"ordinal":\s*(\d+)/.exec(head)?.[1] ?? Number.POSITIVE_INFINITY) < state.histStart
      if (inherited) continue
      const counts = !old && localDay(at) >= cutoverDay
      const key = () =>
        [localDay(at), state.model ?? 'unknown', projectName(), state.speed ?? 'standard'].join(
          '\n',
        )
      const limits = payload.rate_limits
      if (limits && typeof limits === 'object') {
        const credits = limits.credits
        let balance: number | null = null
        if (credits && credits.balance != null && !credits.unlimited) {
          const value = Number(credits.balance)
          if (Number.isFinite(value)) balance = value
        }
        if (balance !== null && counts) balances.push({ at, balance, key: key() })
        for (const name of ['primary', 'secondary']) {
          const window = limits[name]
          if (
            window &&
            Number.isInteger(window.window_minutes) &&
            typeof window.used_percent === 'number'
          )
            events.push({
              provider: 'codex',
              window_minutes: window.window_minutes,
              observedAt: at,
              used_percent: window.used_percent,
              resetsAt: num(window.resets_at) > 0 ? num(window.resets_at) * 1000 : null,
              source: CODEX_SOURCE,
              plan_type: typeof limits.plan_type === 'string' ? limits.plan_type : null,
            })
        }
      }
      if (!counts) continue
      const last = payload.info?.last_token_usage ?? {}
      const total = payload.info?.total_token_usage?.total_tokens
      const positive =
        num(last.input_tokens) + num(last.cached_input_tokens) + num(last.output_tokens) > 0
      if (positive && total !== state.lastTotal) {
        state.lastTotal = total
        const rollKey = key()
        const cached = num(last.cached_input_tokens)
        const input = Math.max(num(last.input_tokens) - cached, 0)
        const output = num(last.output_tokens)
        const add = roll(rollKey)
        add.requests += 1
        add.input += input
        add.cached += cached
        add.output += output
        const own = mine[rollKey] ?? [0, 0, 0, 0]
        mine[rollKey] = own
        own[0] += 1
        own[1] += input
        own[2] += cached
        own[3] += output
      }
    }
    if (end !== offset) {
      result.files += 1
      result.bytes += end - offset
    }
    cursors.set(file.path, { offset: old ? file.size : end, state })
  }

  // Credit draws: against a running minimum, in time order.
  let runmin = getState<number | null>(db, 'codex.runmin') ?? null
  const newLots: { at: number; credits: number }[] = []
  for (const event of balances.sort((a, b) => a.at - b.at)) {
    if (runmin === null) {
      runmin = event.balance
      continue
    }
    if (event.balance >= runmin + cfg.lot_min_credits) {
      if (!options.lotTimes.some((time) => Math.abs(time - event.at) < 3600_000)) {
        newLots.push({ at: event.at, credits: event.balance - runmin })
        options.lotTimes.push(event.at)
      }
      runmin = event.balance
    } else if (event.balance < runmin) {
      roll(event.key).drawn += runmin - event.balance
      result.drawn += runmin - event.balance
      runmin = event.balance
    }
  }

  const upsert = db.prepare(
    `INSERT INTO daily (day, provider, model, project, speed, requests, input_tokens, cached_input_tokens, output_tokens, credits_drawn)
     VALUES (?, 'codex', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, provider, model, project, speed) DO UPDATE SET
       requests = requests + excluded.requests,
       input_tokens = input_tokens + excluded.input_tokens,
       cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       credits_drawn = credits_drawn + excluded.credits_drawn`,
  )
  for (const [key, entry] of rollups) {
    const [day, model, project, speed] = key.split('\n') as [string, string, string, string]
    upsert.run(
      day,
      model.slice(0, 100),
      project.slice(0, 200),
      speed,
      entry.requests,
      entry.input,
      entry.cached,
      entry.output,
      entry.drawn,
    )
  }
  const lot = db.prepare(
    'INSERT OR IGNORE INTO detected_lots (provider, at, credits) VALUES (?, ?, ?)',
  )
  for (const found of newLots) lot.run('codex', new Date(found.at).toISOString(), found.credits)
  result.newLots = newLots.length
  for (const event of events.sort((a, b) => a.observedAt - b.observedAt))
    if (storeReading(db, event, config.reading_min_interval_s)) result.readings += 1
  saveCursors(db, cursors)
  putState(db, 'codex.runmin', runmin)
  return result
}

/**
 * Cursors saved before a path or working directory was marked private still hold its path, working
 * directory or session id: re-key them by hash and drop the rest (idempotent; the counts stay).
 */
function hidePrivateCursors(
  db: Database,
  options: CodexOptions,
  saved: Map<string, { offset: number; state: string }>,
): void {
  const drop = db.prepare('DELETE FROM cursors WHERE path = ?')
  const put = db.prepare('INSERT OR REPLACE INTO cursors (path, offset, state) VALUES (?, ?, ?)')
  for (const [path, cursor] of [...saved]) {
    if (path.startsWith('private:')) continue
    const state = JSON.parse(cursor.state) as FileState
    if (!state.private && !options.isPrivate(path) && !options.isPrivate(state.cwd ?? '')) continue
    const hidden: FileState = { ...state, private: true, cwd: undefined }
    if (state.id) hidden.id = sha(state.id)
    drop.run(path)
    saved.delete(path)
    const key = privateKey(path)
    put.run(key, cursor.offset, JSON.stringify(hidden))
    saved.set(key, { offset: cursor.offset, state: JSON.stringify(hidden) })
  }
}

// --- Live Codex app-server rate-limit probe --------------------------------------

export interface CodexAppServerProcess {
  stdin: NodeJS.WritableStream | null
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
}

export type CodexSpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; env: NodeJS.ProcessEnv },
) => CodexAppServerProcess

export interface CodexLiveProbePayload {
  /** Result object returned by `account/rateLimits/read`. */
  rateLimits: unknown
  /** Optional result object returned by `account/read` (fallback source for `planType`). */
  account?: unknown
  models?: CodexChoice[]
}

export interface CodexProbeOptions {
  /** Explicit path to the `codex` executable (defaults to `findCodexBinary(env, home)`). */
  bin?: string
  home: string
  env: NodeJS.ProcessEnv
  /** Bounded probe timeout in milliseconds (default 5000). */
  timeoutMs?: number
  /** Optional test seam replacing `node:child_process.spawn`. */
  spawnFn?: CodexSpawnFn
}

export interface CodexLiveOptions {
  home: string
  env: NodeJS.ProcessEnv
  /** Epoch ms for stored `observed_at`. */
  now: number
  minIntervalS: number
  timeoutMs?: number
  /** Optional test seam returning a probed payload (null when Codex is unavailable). */
  probeCodex?: () => Promise<CodexLiveProbePayload | null>
}

export interface CodexLiveResult {
  status: 'ok' | 'unavailable' | 'fallback'
  readings: number
  planType: string | null
  models?: CodexChoice[]
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate the `codex` binary from `AICO_CODEX_BIN`, `PATH`, `<home>/.codex/bin/codex`, or `<home>/.local/bin/codex`. */
export function findCodexBinary(env: NodeJS.ProcessEnv, home: string): string | null {
  const override = env.AICO_CODEX_BIN?.trim()
  if (override) return existsSync(override) && isExecutable(override) ? override : null
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = join(dir, 'codex')
    if (existsSync(candidate) && isExecutable(candidate)) return candidate
  }
  for (const candidate of [
    join(home, '.codex', 'bin', 'codex'),
    join(home, '.local', 'bin', 'codex'),
  ]) {
    if (existsSync(candidate) && isExecutable(candidate)) return candidate
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function visibleChoices(data: unknown[]): CodexChoice[] {
  return data.flatMap((item) => {
    const row = asRecord(item)
    const model = stringOrNull(row?.model)
    if (!model || row?.hidden !== false || !Array.isArray(row.supportedReasoningEfforts)) return []
    const efforts = row.supportedReasoningEfforts.flatMap(
      (entry) => stringOrNull(asRecord(entry)?.reasoningEffort) ?? [],
    )
    return [{ model, isDefault: row.isDefault === true, efforts }]
  })
}

function parseEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Parse `account/rateLimits/read` (plus optional `account/read`) results from `codex app-server`
 * into standard `ReadingEvent`s (`source: 'codex_app_server'`). Supports both camelCase
 * (`windowDurationMins`, `usedPercent`, `resetsAt`, `planType`) and snake_case field names.
 */
export function parseCodexRateLimits(
  payload: CodexLiveProbePayload | null | undefined,
  observedAtMs: number,
): { events: ReadingEvent[]; planType: string | null } {
  if (!payload) return { events: [], planType: null }
  const account = asRecord(payload.account)
  const nestedAccount = asRecord(account?.account)
  const accountPlanType =
    stringOrNull(nestedAccount?.planType) ??
    stringOrNull(nestedAccount?.plan_type) ??
    stringOrNull(account?.planType) ??
    stringOrNull(account?.plan_type)

  const raw = asRecord(payload.rateLimits)
  const byLimitId = asRecord(raw?.rateLimitsByLimitId)
  const snapshot =
    asRecord(raw?.rateLimits) ??
    asRecord(byLimitId?.codex) ??
    (raw && ('primary' in raw || 'secondary' in raw) ? raw : null)

  const planType =
    stringOrNull(snapshot?.planType) ?? stringOrNull(snapshot?.plan_type) ?? accountPlanType

  const events: ReadingEvent[] = []
  if (snapshot) {
    for (const slot of ['primary', 'secondary'] as const) {
      const win = asRecord(snapshot[slot])
      if (!win) continue
      const minutes =
        typeof win.windowDurationMins === 'number'
          ? win.windowDurationMins
          : typeof win.window_minutes === 'number'
            ? win.window_minutes
            : Number.NaN
      const used =
        typeof win.usedPercent === 'number'
          ? win.usedPercent
          : typeof win.used_percent === 'number'
            ? win.used_percent
            : Number.NaN
      if (!Number.isInteger(minutes) || minutes <= 0 || !Number.isFinite(used)) continue
      events.push({
        provider: 'codex',
        window_minutes: minutes,
        observedAt: observedAtMs,
        used_percent: Math.min(100, Math.max(0, used)),
        resetsAt: parseEpochMs(win.resetsAt ?? win.resets_at ?? null),
        source: CODEX_APP_SERVER_SOURCE,
        plan_type: planType,
      })
    }
  }
  return { events, planType }
}

/**
 * Query live rate limits (`account/rateLimits/read`) and account plan (`account/read`) from
 * `codex app-server --stdio` over JSON-RPC with a bounded timeout. Returns `null` when Codex
 * is unavailable, offline, times out, or returns an error.
 */
export async function probeCodexRateLimits(
  options: CodexProbeOptions,
): Promise<CodexLiveProbePayload | null> {
  const bin = options.bin ?? findCodexBinary(options.env, options.home)
  if (!bin) return null
  const timeoutMs = Math.max(10, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
  const spawnImpl: CodexSpawnFn =
    options.spawnFn ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions))
  const env: NodeJS.ProcessEnv = { ...options.env, HOME: options.env.HOME ?? options.home }

  let child: CodexAppServerProcess
  try {
    child = spawnImpl(bin, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], env })
  } catch {
    return null
  }
  if (!child.stdin || !child.stdout) {
    try {
      child.kill()
    } catch {
      // ignore
    }
    return null
  }
  const stdin = child.stdin
  const stdout = child.stdout

  return new Promise<CodexLiveProbePayload | null>((resolve) => {
    let settled = false
    let initialized = false
    let gotAccount = false
    let gotRateLimits = false
    let gotModels = false
    let pageId = 4
    const models: CodexChoice[] = []
    let accountResult: unknown = null
    let rateLimitsResult: unknown = null
    let buffer = ''

    const currentPayload = (): CodexLiveProbePayload | null =>
      rateLimitsResult !== null
        ? {
            rateLimits: rateLimitsResult,
            account: accountResult,
            ...(gotModels && models.length ? { models } : {}),
          }
        : null

    const finish = (payload: CodexLiveProbePayload | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        stdin.end()
      } catch {
        // ignore
      }
      try {
        child.kill()
      } catch {
        // ignore
      }
      resolve(payload)
    }

    const writeMessage = (message: Record<string, unknown>): void => {
      if (settled) return
      try {
        stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        finish(currentPayload())
      }
    }

    const maybeFinish = (): void => {
      if (gotAccount && gotRateLimits && (gotModels || !rateLimitsResult)) finish(currentPayload())
    }

    const handleLine = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return
      }
      const msg = asRecord(parsed)
      if (!msg || typeof msg.id !== 'number') return
      if (msg.id === 1) {
        if (msg.error !== undefined) {
          finish(null)
          return
        }
        if (!initialized) {
          initialized = true
          writeMessage({ jsonrpc: '2.0', method: 'initialized', params: {} })
          writeMessage({ jsonrpc: '2.0', id: 2, method: 'account/read', params: {} })
          writeMessage({ jsonrpc: '2.0', id: 3, method: 'account/rateLimits/read', params: {} })
          writeMessage({ jsonrpc: '2.0', id: pageId, method: 'model/list', params: {} })
        }
        return
      }
      if (msg.id === 2) {
        gotAccount = true
        accountResult = msg.error !== undefined ? null : (msg.result ?? null)
        maybeFinish()
        return
      }
      if (msg.id === 3) {
        gotRateLimits = true
        rateLimitsResult = msg.error !== undefined ? null : (msg.result ?? null)
        maybeFinish()
      }
      if (msg.id === pageId && !gotModels) {
        const page = asRecord(msg.result)
        if (!Array.isArray(page?.data)) models.length = 0
        else {
          models.push(...visibleChoices(page.data))
          const cursor = stringOrNull(page.nextCursor)
          if (cursor) {
            writeMessage({ jsonrpc: '2.0', id: ++pageId, method: 'model/list', params: { cursor } })
            return
          }
        }
        gotModels = true
        maybeFinish()
      }
    }

    const timer = setTimeout(() => finish(currentPayload()), timeoutMs)
    stdin.on('error', () => {
      // Avoid unhandled EPIPE when the child exits before stdin drains.
    })
    child.stderr?.on('data', () => {
      // Drain stderr so the child cannot block on a full pipe buffer.
    })
    stdout.on('data', (chunk: Buffer | string) => {
      if (settled) return
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (buffer.length > MAX_PROBE_BUFFER_BYTES) {
        finish(currentPayload())
        return
      }
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        handleLine(line)
        if (settled) return
      }
    })
    child.on('error', () => finish(null))
    child.on('close', () => {
      if (!settled && buffer.trim()) handleLine(buffer)
      finish(currentPayload())
    })

    writeMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'aico-usage', version: '1.0.0' } },
    })
  })
}

/**
 * Probe live Codex quota via `codex app-server --stdio` and store any returned window readings.
 * Never throws on unavailable/offline Codex so callers fall back cleanly to session logs.
 */
export async function collectCodexLive(
  db: Database,
  options: CodexLiveOptions,
): Promise<CodexLiveResult> {
  let payload: CodexLiveProbePayload | null = null
  if (options.probeCodex) {
    try {
      payload = await options.probeCodex()
    } catch {
      return { status: 'fallback', readings: 0, planType: null }
    }
    if (!payload) return { status: 'unavailable', readings: 0, planType: null }
  } else {
    const bin = findCodexBinary(options.env, options.home)
    if (!bin) return { status: 'unavailable', readings: 0, planType: null }
    payload = await probeCodexRateLimits({
      bin,
      home: options.home,
      env: options.env,
      timeoutMs: options.timeoutMs,
    })
    if (!payload) return { status: 'fallback', readings: 0, planType: null }
  }

  const { events, planType } = parseCodexRateLimits(payload, options.now)
  if (!events.length) return { status: 'fallback', readings: 0, planType }

  const readings = transaction(db, () => {
    let stored = 0
    for (const event of events) {
      if (storeReading(db, event, options.minIntervalS)) stored += 1
    }
    return stored
  })
  return { status: 'ok', readings, planType, models: payload.models }
}

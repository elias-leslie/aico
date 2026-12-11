// Pi session logs (~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl) for the
// Google AI Ultra 3rd-party harness pilot (provider ID `google-ai-ultra`). Reads only
// appended lines via cursors in one write transaction and aggregates real requests, tokens,
// and sessions by day, model, and project — strictly separated from Antigravity's native
// pools and from Pi's other providers (OpenAI, Anthropic, OpenCode Go, API keys).
// Private paths/working directories keep only numbers.

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { transaction } from '@aico/store'
import config from '../data/usage.json' with { type: 'json' }
import type { Database } from './db'
import { localDay } from './plans'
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
  startFile,
} from './transcripts'

const GOOGLE_ULTRA_PROVIDER = 'google-ai-ultra'

interface FileState {
  cwd?: string
  /** Only numbers are kept from this file. */
  private?: boolean
  /** Hash of the file's first bytes: a different one means the file was rewritten. */
  head?: string
  /** Recently counted entry ids so no entry is counted twice. */
  seen?: Record<string, 1>
  /** Days for which this session file already counted a session. */
  sessionDays?: Record<string, 1>
  /** What this file added to daily rows (key -> [requests, input, cached, cacheWrite, output, sessions]). */
  rolls?: Record<string, [number, number, number, number, number, number]>
}

export interface PiOptions {
  /** Session roots, one per native home (HOME/.pi/agent/sessions). */
  roots: string[]
  /** True for a path or working directory this collector keeps only numbers from. */
  isPrivate: (text: string) => boolean
  /** Home folders whose names stand for the project (for a working directory under them). */
  homes: readonly string[]
  now: number
  /** First local day counted (YYYY-MM-DD). */
  cutoverDay: string
}

export interface PiResult {
  files: number
  bytes: number
  requests: number
  roots: number
  unreadable: number
}

function recentFiles(root: string, sinceMs: number): Found[] {
  const out: Found[] = []
  const add = (path: string) => {
    try {
      const stat = statSync(path)
      if (stat.isFile() && stat.mtimeMs >= sinceMs) {
        out.push({ path, size: stat.size, mtime: stat.mtimeMs })
      }
    } catch {
      // gone between listing and stat
    }
  }
  for (const folder of readdirSync(root, { withFileTypes: true })) {
    if (folder.isFile() && folder.name.endsWith('.jsonl')) {
      add(join(root, folder.name))
      continue
    }
    if (!folder.isDirectory()) continue
    const base = join(root, folder.name)
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) add(join(base, entry.name))
    }
  }
  return out
}

interface ExtractedPiUsage {
  provider: string
  model: string
  at: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  entryId: string | null
}

function extractUsage(
  // biome-ignore lint/suspicious/noExplicitAny: provider log lines, read defensively field by field
  record: any,
  trackedProviders: ReadonlySet<string>,
): ExtractedPiUsage | null {
  if (!record || typeof record !== 'object') return null

  let provider: unknown
  let model: unknown
  // biome-ignore lint/suspicious/noExplicitAny: provider usage object, read defensively field by field
  let usage: any
  let stopReason: unknown
  let at = Number.NaN

  if (record.type === 'message') {
    const msg = record.message
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant' || !msg.usage) return null
    provider = msg.provider
    model =
      typeof msg.responseModel === 'string' && msg.responseModel.trim()
        ? msg.responseModel
        : msg.model
    usage = msg.usage
    stopReason = msg.stopReason
    at =
      typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : Date.parse(record.timestamp ?? '')
  } else if (
    (record.type === 'usage' || record.type === 'compaction' || record.type === 'branch_summary') &&
    record.usage
  ) {
    provider = record.provider
    model = record.model
    usage = record.usage
    at = Date.parse(record.timestamp ?? '')
  } else {
    return null
  }

  if (typeof provider !== 'string' || !trackedProviders.has(provider)) return null
  if (typeof model !== 'string' || !model.trim()) return null
  if (Number.isNaN(at)) return null

  const input = num(usage.input)
  const cached = num(usage.cacheRead)
  const cacheWrite = num(usage.cacheWrite) + num(usage.cacheWrite1h)
  const output = num(usage.output) + num(usage.imageOutput)
  if (input === 0 && cached === 0 && cacheWrite === 0 && output === 0) return null
  if (stopReason === 'error' && input === 0 && output === 0) return null

  return {
    provider: GOOGLE_ULTRA_PROVIDER,
    model: model.trim(),
    at,
    input,
    cached,
    cacheWrite,
    output,
    entryId: typeof record.id === 'string' && record.id ? record.id : null,
  }
}

export function collectPi(db: Database, options: PiOptions): PiResult {
  return transaction(db, () => pass(db, options))
}

function pass(db: Database, options: PiOptions): PiResult {
  const { now, cutoverDay } = options
  const cfg = config.pi
  const trackedProviders = new Set<string>(cfg.google_ultra_providers)
  const result: PiResult = {
    files: 0,
    bytes: 0,
    requests: 0,
    roots: 0,
    unreadable: 0,
  }
  const [y, m, d] = cutoverDay.split('-').map(Number) as [number, number, number]
  const sinceMs = Math.max(new Date(y, m - 1, d).getTime(), now - config.lookback_days * 86400_000)

  const { files, saved } = gatherFiles(
    db,
    options.roots,
    sinceMs,
    recentFiles,
    "SELECT path, offset, state FROM cursors WHERE path LIKE '%.jsonl' OR path LIKE 'private:%'",
    result,
  )

  const rollups = new Map<string, [number, number, number, number, number, number]>()
  const roll = (key: string) => {
    const found = rollups.get(key) ?? [0, 0, 0, 0, 0, 0]
    rollups.set(key, found)
    return found
  }
  const cursors = new Map<string, { offset: number; state: FileState }>()

  for (const file of [...files.values()].sort((a, b) => a.mtime - b.mtime)) {
    const resumed = resumeFile<FileState>(
      file,
      saved.get(privateKey(file.path)) ?? saved.get(file.path),
      options.isPrivate,
      (key, back) =>
        roll(key).forEach((_, i, own) => {
          own[i] = (own[i] as number) - (back[i] as number)
        }),
    )
    if (!resumed) continue
    const { state, offset } = resumed
    if (!startFile(file, offset, state, cursors)) continue
    state.rolls ??= {}
    state.seen ??= {}
    state.sessionDays ??= {}
    const mine = state.rolls
    const seen = state.seen
    const sessionDays = state.sessionDays
    let end = offset

    for (const [line, after] of newLines(file.path, offset, file.size)) {
      end = after
      if (line.includes('"type":"session"') || line.includes('"type": "session"')) {
        const header = parseLine(line)
        if (header?.type === 'session' && typeof header.cwd === 'string' && !state.private) {
          if (options.isPrivate(header.cwd)) {
            state.private = true
            delete state.cwd
          } else if (!state.cwd) {
            state.cwd = header.cwd
          }
        }
        continue
      }
      if (!line.includes('"usage"')) continue
      const record = parseLine(line)
      const extracted = extractUsage(record, trackedProviders)
      if (!extracted) continue

      const day = localDay(extracted.at)
      if (day < cutoverDay) continue

      if (extracted.entryId) {
        if (seen[extracted.entryId]) continue
        seen[extracted.entryId] = 1
        const ids = Object.keys(seen)
        for (const old of ids.slice(0, Math.max(ids.length - cfg.remembered_entries, 0))) {
          delete seen[old]
        }
      }

      const project = state.private ? 'private' : projectOf(state.cwd, options.homes)
      const sessions = sessionDays[day] ? 0 : 1
      if (sessions) sessionDays[day] = 1

      const key = [day, extracted.model, project, 'standard'].join('\n')
      const total = roll(key)
      const own = mine[key] ?? [0, 0, 0, 0, 0, 0]
      mine[key] = own
      for (const row of [total, own]) {
        row[0] += 1
        row[1] += extracted.input
        row[2] += extracted.cached
        row[3] += extracted.cacheWrite
        row[4] += extracted.output
        row[5] += sessions
      }
      result.requests += 1
    }
    if (end !== offset) {
      result.files += 1
      result.bytes += end - offset
    }
    cursors.set(file.path, { offset: end, state })
  }

  const upsert = db.prepare(
    `INSERT INTO daily (day, provider, model, project, speed, requests, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, sessions)
     VALUES (?, '${GOOGLE_ULTRA_PROVIDER}', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, provider, model, project, speed) DO UPDATE SET
       requests = MAX(0, requests + excluded.requests),
       input_tokens = MAX(0, input_tokens + excluded.input_tokens),
       cached_input_tokens = MAX(0, cached_input_tokens + excluded.cached_input_tokens),
       cache_write_tokens = MAX(0, cache_write_tokens + excluded.cache_write_tokens),
       output_tokens = MAX(0, output_tokens + excluded.output_tokens),
       sessions = MAX(0, sessions + excluded.sessions)`,
  )
  for (const [key, entry] of rollups) {
    const [day, model, project, speed] = key.split('\n') as [string, string, string, string]
    upsert.run(day, model.slice(0, 100), project.slice(0, 200), speed, ...entry)
  }
  saveCursors(db, cursors)
  return result
}

// Antigravity local conversation transcripts (~/.gemini/antigravity-cli/brain/<id>/
// .system_generated/logs/transcript.jsonl): each completed model step carries `model`,
// `input_tokens`, `cache_read_tokens`, and `output_tokens`. Workspace attribution comes
// read-only from the configured summaries store (resolving swarm worktrees to their parent
// conversation's workspace) with history fallback. Read incrementally via cursors
// in one write transaction; private paths/workspaces keep only numbers.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readQuery, transaction } from '@aico/store'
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

const GEMINI_POOL_PROVIDER = config.antigravity.pool_providers.gemini
const THIRD_PARTY_POOL_PROVIDER = config.antigravity.pool_providers.third_party

interface FileState {
  cwd?: string
  /** Only numbers are kept from this file. */
  private?: boolean
  /** Hash of the file's first bytes: a different one means the file was rewritten. */
  head?: string
  /** Recently counted step indices so no step is counted twice. */
  seen?: Record<string, 1>
  /** Days+providers for which this conversation already counted a session. */
  sessionDays?: Record<string, 1>
  /** What this file added to daily rows (key -> [requests, input, cached, cacheWrite, output, sessions]). */
  rolls?: Record<string, [number, number, number, number, number, number]>
}

export interface AgyTranscriptOptions {
  /** Antigravity data dirs, one per native home (HOME/.gemini/antigravity-cli). */
  roots: string[]
  /** True for a path or working directory this collector keeps only numbers from. */
  isPrivate: (text: string) => boolean
  /** Home folders whose names stand for the project (for a working directory under them). */
  homes: readonly string[]
  now: number
  /** First local day counted (YYYY-MM-DD). */
  cutoverDay: string
}

export interface AgyTranscriptResult {
  files: number
  bytes: number
  requests: number
  roots: number
  unreadable: number
}

/** Classify an Antigravity model name into the native Gemini pool or the Claude/GPT pool. */
export function agyPoolProviderForModel(model: string): string {
  if (/(?:^|[-_/])(claude|opus|sonnet|haiku|gpt|o[134])(?=$|[-_/.0-9])/i.test(model)) {
    return THIRD_PARTY_POOL_PROVIDER
  }
  return GEMINI_POOL_PROVIDER
}

function uriToPath(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return decodeURIComponent(trimmed.slice('file://'.length))
    }
  }
  return trimmed.startsWith('/') ? trimmed : null
}

function isWorktreePath(path: string): boolean {
  return path.includes('/.gemini/antigravity-cli/worktrees/')
}

/** Load conversationId -> workspace path from read-only summaries store and history file. */
function loadWorkspaceMap(dataDir: string): Map<string, string> {
  const rawWorkspace = new Map<string, string>()
  const parentOf = new Map<string, string>()

  const summariesDb = join(dataDir, config.antigravity.summaries_db)
  if (existsSync(summariesDb)) {
    try {
      const rows = readQuery(
        summariesDb,
        'SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries',
      )
      for (const row of rows) {
        const id = typeof row.conversation_id === 'string' ? row.conversation_id : ''
        if (!id) continue
        if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id) {
          parentOf.set(id, row.parent_conversation_id)
        }
        if (typeof row.workspace_uris === 'string' && row.workspace_uris) {
          try {
            const uris = JSON.parse(row.workspace_uris) as unknown
            if (Array.isArray(uris)) {
              for (const item of uris) {
                if (typeof item !== 'string') continue
                const resolved = uriToPath(item)
                if (resolved) {
                  rawWorkspace.set(id, resolved)
                  break
                }
              }
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }
    } catch {
      // summaries store may be locked or absent; fall back to history file
    }
  }

  const historyPath = join(dataDir, config.antigravity.history_file)
  if (existsSync(historyPath)) {
    try {
      const content = readFileSync(historyPath, 'utf8')
      for (const line of content.split('\n')) {
        if (!line.includes('"conversationId"')) continue
        const rec = parseLine(line)
        const id = typeof rec?.conversationId === 'string' ? rec.conversationId : ''
        const ws = typeof rec?.workspace === 'string' ? rec.workspace : ''
        if (id && ws && (!rawWorkspace.has(id) || isWorktreePath(rawWorkspace.get(id) ?? ''))) {
          rawWorkspace.set(id, ws)
        }
      }
    } catch {
      // ignore unreadable history
    }
  }

  // Resolve swarm worktrees to their parent conversation's real project workspace.
  const resolved = new Map<string, string>()
  for (const [id, ws] of rawWorkspace) {
    let currentWs = ws
    let currentId = id
    for (let depth = 0; depth < 5 && isWorktreePath(currentWs); depth += 1) {
      const parent = parentOf.get(currentId)
      if (!parent) break
      const parentWs = rawWorkspace.get(parent)
      if (!parentWs) break
      currentWs = parentWs
      currentId = parent
    }
    resolved.set(id, currentWs)
  }
  return resolved
}

/** Conversation id from `<root>/brain/<convId>/.system_generated/logs/transcript.jsonl`. */
function conversationIdFromPath(transcriptPath: string): string {
  return basename(dirname(dirname(dirname(transcriptPath))))
}

function recentTranscripts(brainRoot: string, sinceMs: number): Found[] {
  const out: Found[] = []
  for (const folder of readdirSync(brainRoot, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue
    const transcriptPath = join(
      brainRoot,
      folder.name,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    try {
      const stat = statSync(transcriptPath)
      if (stat.isFile() && stat.mtimeMs >= sinceMs) {
        out.push({ path: transcriptPath, size: stat.size, mtime: stat.mtimeMs })
      }
    } catch {
      // no transcript yet or vanished
    }
  }
  return out
}

export function collectAgyTranscripts(
  db: Database,
  options: AgyTranscriptOptions,
): AgyTranscriptResult {
  return transaction(db, () => pass(db, options))
}

function pass(db: Database, options: AgyTranscriptOptions): AgyTranscriptResult {
  const { now, cutoverDay } = options
  const cfg = config.antigravity
  const result: AgyTranscriptResult = {
    files: 0,
    bytes: 0,
    requests: 0,
    roots: 0,
    unreadable: 0,
  }
  const [y, m, d] = cutoverDay.split('-').map(Number) as [number, number, number]
  const sinceMs = Math.max(new Date(y, m - 1, d).getTime(), now - config.lookback_days * 86400_000)

  const brainRoots = options.roots.map((root) => join(root, 'brain'))
  const { files, saved } = gatherFiles(
    db,
    brainRoots,
    sinceMs,
    recentTranscripts,
    "SELECT path, offset, state FROM cursors WHERE path LIKE '%transcript.jsonl' OR path LIKE 'private:%'",
    result,
  )

  // Load workspace maps lazily per Antigravity data dir only when files need reading.
  const workspaceMaps = new Map<string, Map<string, string>>()
  const workspaceFor = (transcriptPath: string): string | undefined => {
    const dataDir = options.roots.find((root) =>
      transcriptPath.startsWith(`${join(root, 'brain')}/`),
    )
    if (!dataDir) return undefined
    let map = workspaceMaps.get(dataDir)
    if (!map) {
      map = loadWorkspaceMap(dataDir)
      workspaceMaps.set(dataDir, map)
    }
    return map.get(conversationIdFromPath(transcriptPath))
  }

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
    if (!state.cwd && !state.private) {
      const ws = workspaceFor(file.path)
      if (ws) {
        if (options.isPrivate(ws)) state.private = true
        else state.cwd = ws
      }
    }
    const mine = state.rolls
    const seen = state.seen
    const sessionDays = state.sessionDays
    let end = offset
    for (const [line, after] of newLines(file.path, offset, file.size)) {
      end = after
      if (!line.includes('"input_tokens"') && !line.includes('"output_tokens"')) continue
      const record = parseLine(line)
      if (!record || typeof record.model !== 'string' || !record.model.trim()) continue
      if (typeof record.status === 'string' && record.status !== 'DONE') continue
      const at = Date.parse(record.created_at ?? '')
      if (Number.isNaN(at)) continue
      const day = localDay(at)
      if (day < cutoverDay) continue
      const input = num(record.input_tokens)
      const cached = num(record.cache_read_tokens)
      const cacheWrite = num(record.cache_write_tokens)
      const output = num(record.output_tokens) + num(record.thinking_tokens)
      if (input === 0 && cached === 0 && cacheWrite === 0 && output === 0) continue

      const stepKey =
        typeof record.step_index === 'number'
          ? String(record.step_index)
          : typeof record.created_at === 'string'
            ? `${record.created_at}:${record.model}:${input}:${output}`
            : null
      if (stepKey) {
        if (seen[stepKey]) continue
        seen[stepKey] = 1
        const keys = Object.keys(seen)
        for (const old of keys.slice(0, Math.max(keys.length - cfg.remembered_steps, 0))) {
          delete seen[old]
        }
      }

      const provider = agyPoolProviderForModel(record.model)
      const project = state.private ? 'private' : projectOf(state.cwd, options.homes)
      const sessionKey = `${day}\n${provider}`
      const sessions = sessionDays[sessionKey] ? 0 : 1
      if (sessions) sessionDays[sessionKey] = 1

      const key = [day, provider, record.model.trim(), project, 'standard'].join('\n')
      const total = roll(key)
      const own = mine[key] ?? [0, 0, 0, 0, 0, 0]
      mine[key] = own
      for (const row of [total, own]) {
        row[0] += 1
        row[1] += input
        row[2] += cached
        row[3] += cacheWrite
        row[4] += output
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
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, provider, model, project, speed) DO UPDATE SET
       requests = MAX(0, requests + excluded.requests),
       input_tokens = MAX(0, input_tokens + excluded.input_tokens),
       cached_input_tokens = MAX(0, cached_input_tokens + excluded.cached_input_tokens),
       cache_write_tokens = MAX(0, cache_write_tokens + excluded.cache_write_tokens),
       output_tokens = MAX(0, output_tokens + excluded.output_tokens),
       sessions = MAX(0, sessions + excluded.sessions)`,
  )
  for (const [key, entry] of rollups) {
    const [day, provider, model, project, speed] = key.split('\n') as [
      string,
      string,
      string,
      string,
      string,
    ]
    upsert.run(day, provider, model.slice(0, 100), project.slice(0, 200), speed, ...entry)
  }
  saveCursors(db, cursors)
  return result
}

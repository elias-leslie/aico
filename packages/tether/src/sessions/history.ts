// The session history: one row per conversation a tool kept a transcript for
// (schema v31 `transcripts`). Tether reads each tool's transcript itself, one
// reader per tool (readers/), keeps the totals the owner looks at, and reads
// the events from the file when they are asked for. Nothing here copies a
// conversation.
//
// `scan()` is one pass: it finds the transcripts under the native homes, and
// for each new or grown one reads the lines past where it stopped. A file that
// was rewritten (shorter, or its first or last bytes changed) is read again
// from the start. A tick reads at most `budget` bytes, newest files first, so a
// first run over old files spreads over many ticks.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import {
  CONVERSATION_LIMIT,
  conversationMatcher,
  MESSAGE_PAGE_SIZE,
  searchMessages,
} from '@aico/shared/conversation-search'
import { maskKnownSecrets } from '@aico/shared/secrets'
import { isTestRun } from '@aico/shared/test-runs'
import { completeEnd, edgeHash, fileFacts, readBackward, readForward } from './lines'
import { MessageIndex } from './message-search'
import { READERS, readerFor, readLine } from './readers'
import { type SearchHit, type SearchRun, searchFile, stopOf } from './search'
import type {
  Fold,
  HistoryTool,
  Outcome,
  Reader,
  SessionEvent,
  TranscriptFile,
  Usage,
} from './types'

export interface HistoryOptions {
  /** Native homes whose transcripts are read. */
  homes: string[]
  now?: () => number
  /** The project a working directory belongs to, or null. */
  projectOf?: (cwd: string) => string | null
  /** A transcript whose path or working directory matches is never read. */
  skip?: RegExp[]
  /** New transcripts older than this are not picked up (a known one is always followed). */
  sinceMs?: number
  /** Bytes one `scan()` reads at most. */
  budget?: number
  /** Rows idle longer than this go. */
  keepMs?: number
  /** Bytes one `search()` reads at most (the rest of the history is reported as unread). */
  searchBytes?: number
  /** Estimated bytes retained for repeat message searches. */
  searchCacheBytes?: number
  /** Milliseconds one `search()` runs at most. */
  searchMs?: number
}

export interface SessionSummary {
  id: string
  /** Tether session bound to this conversation, when known in a history list. */
  sessionId?: string
  tool: HistoryTool
  parentId: string | null
  project: string | null
  cwd: string | null
  model: string | null
  startedAt: number | null
  endedAt: number | null
  outcome: Outcome | null
  tokens: Tokens
  /** Prompt tokens of the latest model call: the context fill. null: not read yet. */
  contextTokens: number | null
  toolCalls: number
  filesWritten: number
  /** What the conversation is called: the tool's own name for it, else the first prompt
   * (trimmed). null: neither is known yet. */
  title: string | null
  /** What it is doing as of its last record, one line. null: nothing to say. Meaningful
   * while a turn runs; the row says nothing about whether one does. */
  doing: string | null
}

/** What a running session's conversation is called, and by which source. */
interface ConversationName {
  title: string | null
  prompt: string | null
  /** The row's doing-now line. */
  doing: string | null
}

export interface Tokens {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

export interface SessionDetail extends SessionSummary {
  path: string
  files: { path: string; writes: number }[]
  /** Subagent transcripts of this conversation: their count and token total. */
  subagents: { count: number; tokens: Tokens; toolCalls: number }
  /** A pushed run's turns and the model that ran each (the Aico agent); absent otherwise. */
  turns?: RunTurn[]
}

/** The tool that pushes its runs instead of keeping a transcript Tether reads. */
const PUSHED_TOOL = 'aico-agent'

export interface RunTurn {
  turn: number
  model: string
  /** How the turn ended (`stop`, `toolUse`, `error`...). */
  stop: string
}

/** What `aico agent run` pushes at its start and end (`PUT /v1/history/aico-agent/:run`). */
export interface PushedRun {
  chat?: { title: string; state: string; updatedAt: number }
  runId: string
  cwd: string
  role: string | null
  startedAt: number
  /** Null while a prompt runs. */
  endedAt: number | null
  outcome: Outcome | null
  tokens: Tokens
  toolCalls: number
  turns: RunTurn[]
}

/** The tools whose transcripts a search reads. */
const SEARCHED_TOOLS: HistoryTool[] = ['claude-code', 'codex', 'pi']

export interface SearchResult {
  session: SessionSummary
  /** Events (said or run) that contain the text. */
  matches: number
  /** The first few, oldest first. */
  hits: SearchHit[]
}

export interface SearchPage {
  /** Where a budget-limited message search can resume. */
  next?: string
  query: string
  items: SearchResult[]
  /** Eligible retained chats for the web server to search where their messages live. */
  chats?: SessionSummary[]
  /** Tools searched by Tether. */
  covers: HistoryTool[]
  /** The conversations read (a part of one counts), the start of the oldest of them, the
   * bytes read and the time taken. Newest first, so older ones past `sessions` are unread
   * when `more`. */
  searched: { sessions: number; since: number | null; bytes: number; ms: number }
  /** Older conversations were not read; `stop` says why. */
  more: boolean
  /** `limit`: enough conversations matched. `budget`: the read or time budget ran out.
   * `cancelled`: the caller went away. Null when the whole history was read. */
  stop: 'limit' | 'budget' | 'cancelled' | null
}

export interface EventPage {
  items: SessionEvent[]
  /** Pass as `before` for the older events; null: this is the start. */
  older: number | null
  /** Pass as `from` for newer events past this page; null: this is the end. */
  newer: number | null
  size: number
}

const DAY = 24 * 3600_000
const SLICE = 4 << 20
/** Bytes of old transcripts one pass starts reading for names. */
const HARVEST_BUDGET = 32 << 20
const CLOSING_READ_LIMITS = [20, 100, 500]

interface Row {
  id: string
  tool: string
  path: string
  parent_id: string | null
  project: string | null
  cwd: string | null
  model: string | null
  started_at: number | null
  ended_at: number | null
  outcome: Outcome | null
  input_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  output_tokens: number
  context_tokens: number | null
  title: string | null
  first_prompt: string | null
  doing: string | null
  names_read: number
  tool_calls: number
  ignored: number
  read_offset: number
  file_size: number
  file_mtime: number
  file_inode: number
  head_hash: string | null
  tail_hash: string | null
  reader_state: string | null
}

interface Known {
  id: string
  path: string
  file_size: number
  file_mtime: number
  file_inode: number
  ignored: number
}

function tokensOf(row: Row): Tokens {
  return {
    input: row.input_tokens,
    cacheRead: row.cache_read_tokens,
    cacheWrite: row.cache_write_tokens,
    output: row.output_tokens,
  }
}

function yieldLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** The part of the store's SQLite handle the history uses (only the store package imports node:sqlite). */
type SqlValue = string | number | bigint | null

export interface HistoryDb {
  exec(sql: string): void
  prepare(sql: string): {
    all(...args: SqlValue[]): unknown[]
    get(...args: SqlValue[]): unknown
    run(...args: SqlValue[]): unknown
  }
}

export class History {
  private readonly messages: MessageIndex
  private readonly now: () => number
  /** Codex keeps thread names in one index file; its facts at the last read. */
  private codexIndex: { path: string; mtime: number; size: number; names: Map<string, string> }[] =
    []
  /** Newest conversation name per running session; null: rebuild on next ask. */
  private owned: Map<string, ConversationName> | null = null
  /** The conversation last written as seen in each session's pane. */
  private readonly inPane = new Map<string, string>()
  private readonly options: Required<Omit<HistoryOptions, 'now' | 'projectOf'>> &
    Pick<HistoryOptions, 'projectOf'>

  constructor(
    private readonly db: HistoryDb,
    options: HistoryOptions,
  ) {
    this.now = options.now ?? Date.now
    this.options = {
      homes: options.homes,
      projectOf: options.projectOf,
      skip: options.skip ?? [],
      sinceMs: options.sinceMs ?? 3 * DAY,
      budget: options.budget ?? 48 << 20,
      keepMs: options.keepMs ?? 90 * DAY,
      searchBytes: options.searchBytes ?? 1 << 30,
      searchMs: options.searchMs ?? 10_000,
      searchCacheBytes: options.searchCacheBytes ?? 64 << 20,
    }
    this.messages = new MessageIndex(this.options.searchCacheBytes)
  }

  // --- ingestion ------------------------------------------------------------

  /** Bind an observed native conversation to the workload Tether owns. */
  bind(session: string, tool: string, nativeId: string): boolean {
    if (tool === 'claude') tool = 'claude-code'
    this.owned = null
    const result = this.db
      .prepare(`INSERT INTO transcript_owners (transcript_id, session_id, ended_at)
      VALUES (?, ?, (SELECT retired_at FROM retired_session_ids WHERE id = ?))
      ON CONFLICT(transcript_id) DO UPDATE SET session_id = excluded.session_id,
      pane_seen_at = CASE WHEN session_id = excluded.session_id THEN pane_seen_at END,
      ended_at = CASE WHEN session_id = excluded.session_id THEN coalesce(ended_at, excluded.ended_at) ELSE excluded.ended_at END
      WHERE session_id != excluded.session_id OR (ended_at IS NULL AND excluded.ended_at IS NOT NULL)`)
      .run(`${tool}:${nativeId}`, session, session)
    const moved = Number((result as { changes?: number | bigint }).changes ?? 0) > 0
    // Its pane mark went with the old owner: seen in a pane again, it gets a new one.
    if (moved)
      for (const [pane, id] of this.inPane)
        if (id === `${tool}:${nativeId}`) this.inPane.delete(pane)
    return moved
  }

  /** The conversation the agent in the session's own pane is on. Binding alone can't say: a side run
   * in the pane (an agent's `claude -p`) binds itself too. Written only when it changes: polled often.
   * Pi's probe stays on its launch conversation past a `/new`, so it says nothing about the pane. */
  seenInPane(session: string, tool: string, nativeId: string): void {
    if (tool === 'claude') tool = 'claude-code'
    const moved = this.bind(session, tool, nativeId)
    const id = `${tool}:${nativeId}`
    if (tool === 'pi' || (!moved && this.inPane.get(session) === id)) return
    this.db
      .prepare('UPDATE transcript_owners SET pane_seen_at = ? WHERE transcript_id = ?')
      .run(Date.now(), id)
    this.inPane.set(session, id)
  }

  endOwned(session: string): void {
    this.inPane.delete(session)
    this.db
      .prepare(
        'UPDATE transcript_owners SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL',
      )
      .run(this.now(), session)
    this.settleEnded()
  }

  private settleEnded(): void {
    this.db.exec(`UPDATE transcripts SET outcome = 'aborted'
      WHERE ignored = 0 AND outcome IS NULL AND id IN
      (SELECT transcript_id FROM transcript_owners WHERE ended_at IS NOT NULL)`)
  }

  endRetired(): void {
    this.db.exec(`UPDATE transcript_owners SET ended_at =
      (SELECT retired_at FROM retired_session_ids WHERE id = transcript_owners.session_id)
      WHERE ended_at IS NULL AND session_id IN (SELECT id FROM retired_session_ids)`)
    this.settleEnded()
  }

  /** One pass over the transcripts; returns how many it read from. */
  async scan(): Promise<{ files: number; bytes: number }> {
    const known = new Map<string, Known>()
    for (const row of this.db
      .prepare('SELECT id, path, file_size, file_mtime, file_inode, ignored FROM transcripts')
      .all() as unknown as Known[]) {
      known.set(row.path, row)
    }
    const due: { reader: Reader; file: TranscriptFile; mtime: number }[] = []
    const cutoff = this.now() - this.options.sinceMs
    for (const home of this.options.homes) {
      for (const reader of READERS) {
        for (const file of reader.discover(home)) {
          const facts = fileFacts(file.path)
          if (!facts) continue
          const seen = known.get(file.path)
          if (seen) {
            if (
              seen.file_size === facts.size &&
              seen.file_mtime === facts.mtime &&
              seen.file_inode === facts.inode
            ) {
              continue
            }
          } else if (facts.mtime < cutoff) continue
          due.push({ reader, file, mtime: facts.mtime })
        }
      }
    }
    due.sort((a, b) => b.mtime - a.mtime)
    let bytes = 0
    let files = 0
    for (const item of due) {
      if (bytes >= this.options.budget) break
      files += 1
      bytes += await this.follow(item.reader, item.file, this.options.budget - bytes)
      await yieldLoop()
    }
    bytes += await this.harvestNames(HARVEST_BUDGET)
    this.refreshCodexNames()
    this.prune()
    this.settleEnded()
    this.owned = null
    return { files, bytes }
  }

  // --- names ----------------------------------------------------------------

  /** Codex names a thread in ~/.codex/session_index.jsonl (the latest line of an id wins);
   * its rows take the name from there. */
  private refreshCodexNames(): void {
    let changed = false
    const seen = this.options.homes.map((home) => {
      const path = join(home, '.codex', 'session_index.jsonl')
      const facts = fileFacts(path)
      const before = this.codexIndex.find((item) => item.path === path)
      if (!facts)
        return before ? null : { path, mtime: 0, size: 0, names: new Map<string, string>() }
      if (before && before.mtime === facts.mtime && before.size === facts.size) return before
      changed = true
      const names = new Map<string, string>()
      try {
        for (const line of readFileSync(path, 'utf8').split('\n')) {
          if (!line) continue
          try {
            const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown }
            if (typeof entry.id === 'string' && typeof entry.thread_name === 'string') {
              const name = entry.thread_name.replace(/\s+/g, ' ').trim()
              if (name) names.set(entry.id, name)
              else names.delete(entry.id)
            }
          } catch {
            // a half-written last line
          }
        }
      } catch {
        // gone between the stat and the read: the next pass tries again
      }
      return { path, mtime: facts.mtime, size: facts.size, names }
    })
    this.codexIndex = seen.filter((item): item is NonNullable<typeof item> => item !== null)
    if (!changed) return
    const update = this.db.prepare(
      "UPDATE transcripts SET title = ? WHERE id = ? AND tool = 'codex' AND title IS NOT ?",
    )
    for (const { names } of this.codexIndex)
      for (const [id, raw] of names) {
        const name = maskKnownSecrets(raw)
        update.run(name, `codex:${id}`, name)
      }
  }

  private codexName(nativeId: string): string | null {
    for (const { names } of this.codexIndex) {
      const name = names.get(nativeId)
      if (name) return maskKnownSecrets(name)
    }
    return null
  }

  /** Rows read before names existed: one more read of each transcript for its name and
   * its last line, newest first. A file is read whole, so at most `budget` bytes of
   * further files are started. */
  private async harvestNames(budget: number): Promise<number> {
    const rows = this.db
      .prepare(
        `SELECT id, tool, path FROM transcripts WHERE ignored = 0 AND names_read = 0 AND tool != ?
         ORDER BY COALESCE(ended_at, file_mtime) DESC LIMIT 40`,
      )
      .all(PUSHED_TOOL) as unknown as { id: string; tool: string; path: string }[]
    let spent = 0
    for (const row of rows) {
      if (spent >= budget) break
      const reader = readerFor(row.tool)
      const facts = fileFacts(row.path)
      if (!reader || !facts) {
        this.db.prepare('UPDATE transcripts SET names_read = 1 WHERE id = ?').run(row.id)
        continue
      }
      const found: { title?: string | null; prompt?: string; doing?: string | null } = {}
      const state = reader.initialState()
      let offset = 0
      while (offset < facts.size) {
        const before = offset
        const { end } = readForward(row.path, offset, SLICE, (line) => {
          const reading = readLine(reader, line.text, state, false)
          if (!reading) return true
          const { fold } = reading
          if (fold.title !== undefined) found.title = fold.title && maskKnownSecrets(fold.title)
          if (fold.prompt) found.prompt ??= maskKnownSecrets(fold.prompt)
          if (fold.doing !== undefined) found.doing = fold.doing && maskKnownSecrets(fold.doing)
          return true
        })
        if (end === before) break
        spent += end - before
        offset = end
        await yieldLoop()
      }
      this.db
        .prepare(
          `UPDATE transcripts SET title = coalesce(?, title), first_prompt = coalesce(first_prompt, ?),
             doing = ?, names_read = 1 WHERE id = ?`,
        )
        .run(found.title ?? null, found.prompt ?? null, found.doing ?? null, row.id)
    }
    return spent
  }

  /** What the newest named conversation of each running session is called. */
  private ownedNames(): Map<string, ConversationName> {
    if (this.owned) return this.owned
    const names = new Map<string, ConversationName>()
    const rows = this.db
      .prepare(
        `SELECT o.session_id AS session, t.title AS title, t.first_prompt AS prompt, t.doing AS doing
         FROM transcript_owners o JOIN transcripts t ON t.id = o.transcript_id
         WHERE t.ignored = 0 AND t.parent_id IS NULL AND (t.title IS NOT NULL OR t.first_prompt IS NOT NULL OR t.doing IS NOT NULL)
         ORDER BY COALESCE(t.ended_at, t.file_mtime)`,
      )
      .all() as unknown as ({ session: string } & ConversationName)[]
    for (const row of rows)
      names.set(row.session, { title: row.title, prompt: row.prompt, doing: row.doing })
    this.owned = names
    return names
  }

  /** What a Tether session's conversation is called (its newest named one), or undefined.
   * The session's own typed name comes before this; the caller decides. */
  conversationName = (session: string): ConversationName | undefined =>
    this.ownedNames().get(session)

  private blocked(text: string): boolean {
    return this.options.skip.some((pattern) => pattern.test(text))
  }

  /** Reads one transcript from where it stopped; returns the bytes read. */
  private async follow(reader: Reader, file: TranscriptFile, budget: number): Promise<number> {
    const facts = fileFacts(file.path)
    if (!facts) return 0
    const id = `${reader.tool}:${reader.nativeIdOf(file.path)}`
    const row = this.db.prepare('SELECT * FROM transcripts WHERE path = ?').get(file.path) as
      | Row
      | undefined
    if (row?.ignored) {
      this.touch(row.path, facts)
      return 0
    }
    if (!row && this.blocked(file.path)) {
      this.insertIgnored(id, reader.tool, file.path, facts)
      return 0
    }
    let offset = row?.read_offset ?? 0
    let state: Record<string, unknown> = row?.reader_state
      ? (JSON.parse(row.reader_state) as Record<string, unknown>)
      : reader.initialState()
    let totals = row ? { ...row } : this.blankRow(id, reader.tool, file, facts)
    let rewritten = false
    if (row && offset > 0) {
      // An in-place edit can leave the first and last hash windows untouched.
      const same =
        facts.inode === row.file_inode &&
        (facts.mtime === row.file_mtime || facts.size > row.file_size) &&
        facts.size >= offset &&
        edgeHash(file.path, 'head', offset) === row.head_hash &&
        edgeHash(file.path, 'tail', offset) === row.tail_hash
      if (!same) {
        rewritten = true
        offset = 0
        state = reader.initialState()
        totals = this.blankRow(id, reader.tool, file, facts)
      }
    }
    const written = new Map<string, number>()
    let spent = 0
    let blockedCwd = false
    while (spent < budget && offset < facts.size) {
      const slice = Math.min(SLICE, budget - spent)
      const before = offset
      const { end } = readForward(file.path, offset, slice, (line) => {
        const reading = readLine(reader, line.text, state, false)
        if (!reading) return true
        applyFold(totals, reading.fold, written)
        if (!blockedCwd && totals.cwd && this.blocked(totals.cwd)) blockedCwd = true
        return !blockedCwd
      })
      if (end === before) break // only a partial line is there so far
      spent += end - before
      offset = end
      if (blockedCwd) break
      await yieldLoop()
    }
    if (blockedCwd) {
      this.messages.remove(file.path)
      this.db.prepare('DELETE FROM transcripts WHERE path = ?').run(file.path)
      this.insertIgnored(id, reader.tool, file.path, facts)
      return spent
    }
    if (!totals.project && totals.cwd) {
      totals.project = this.options.projectOf?.(totals.cwd) ?? basename(totals.cwd)
    }
    if (reader.tool === 'codex')
      totals.title = this.codexName(reader.nativeIdOf(file.path)) ?? totals.title
    totals.parent_id = file.parentNativeId ? `${reader.tool}:${file.parentNativeId}` : null
    totals.read_offset = offset
    // A read the budget cut short saves the size it reached, so the next scan sees the
    // file as changed and carries on; a partial last line waits for the file to grow.
    totals.file_size = spent >= budget && offset < facts.size ? offset : facts.size
    totals.file_mtime = facts.mtime
    totals.file_inode = facts.inode
    totals.head_hash = edgeHash(file.path, 'head', offset)
    totals.tail_hash = edgeHash(file.path, 'tail', offset)
    totals.reader_state = JSON.stringify(state)
    if (rewritten) this.messages.remove(file.path)
    this.save(totals, written, rewritten)
    return spent
  }

  private blankRow(
    id: string,
    tool: string,
    file: TranscriptFile,
    facts: ReturnType<typeof fileFacts>,
  ): Row {
    return {
      id,
      tool,
      path: file.path,
      parent_id: null,
      project: null,
      cwd: null,
      model: null,
      started_at: null,
      ended_at: null,
      outcome: null,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      context_tokens: null,
      title: null,
      first_prompt: null,
      doing: null,
      // Read from the first byte on, so every name in the file is seen as it comes.
      names_read: 1,
      tool_calls: 0,
      ignored: 0,
      read_offset: 0,
      file_size: facts?.size ?? 0,
      file_mtime: facts?.mtime ?? 0,
      file_inode: facts?.inode ?? 0,
      head_hash: null,
      tail_hash: null,
      reader_state: null,
    }
  }

  private insertIgnored(
    id: string,
    tool: string,
    path: string,
    facts: NonNullable<ReturnType<typeof fileFacts>>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO transcripts (id, tool, native_id, path, ignored, file_size, file_mtime, file_inode)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET ignored = 1, path = excluded.path`,
      )
      .run(id, tool, id.slice(tool.length + 1), path, facts.size, facts.mtime, facts.inode)
  }

  private touch(path: string, facts: NonNullable<ReturnType<typeof fileFacts>>): void {
    this.db
      .prepare(
        'UPDATE transcripts SET file_size = ?, file_mtime = ?, file_inode = ? WHERE path = ?',
      )
      .run(facts.size, facts.mtime, facts.inode, path)
  }

  private save(row: Row, written: Map<string, number>, reset: boolean): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const exists = this.db.prepare('SELECT 1 FROM transcripts WHERE id = ?').get(row.id)
      if (!exists) {
        this.db
          .prepare(
            `INSERT INTO transcripts (id, tool, native_id, path, file_size, file_mtime, file_inode)
             VALUES (?, ?, ?, ?, 0, 0, 0)`,
          )
          .run(row.id, row.tool, row.id.slice(row.tool.length + 1), row.path)
      }
      this.db
        .prepare(
          `UPDATE transcripts SET parent_id = ?, project = ?, cwd = ?, model = ?, path = ?,
             started_at = ?, ended_at = ?, outcome = ?, input_tokens = ?, cache_read_tokens = ?,
             cache_write_tokens = ?, output_tokens = ?, context_tokens = ?, tool_calls = ?, read_offset = ?,
             file_size = ?, file_mtime = ?, file_inode = ?, head_hash = ?, tail_hash = ?,
             reader_state = ?, title = ?, first_prompt = ?, doing = ?, names_read = ?
           WHERE id = ?`,
        )
        .run(
          row.parent_id,
          row.project,
          row.cwd,
          row.model,
          row.path,
          row.started_at,
          row.ended_at,
          row.outcome,
          row.input_tokens,
          row.cache_read_tokens,
          row.cache_write_tokens,
          row.output_tokens,
          row.context_tokens,
          row.tool_calls,
          row.read_offset,
          row.file_size,
          row.file_mtime,
          row.file_inode,
          row.head_hash,
          row.tail_hash,
          row.reader_state,
          row.title,
          row.first_prompt,
          row.doing,
          row.names_read,
          row.id,
        )
      if (reset) this.db.prepare('DELETE FROM transcript_files WHERE transcript_id = ?').run(row.id)
      const upsert = this.db.prepare(
        `INSERT INTO transcript_files (transcript_id, path, writes) VALUES (?, ?, ?)
         ON CONFLICT(transcript_id, path) DO UPDATE SET writes = writes + excluded.writes`,
      )
      for (const [path, writes] of written) upsert.run(row.id, path, writes)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private prune(): void {
    const expired = this.db
      .prepare('DELETE FROM transcripts WHERE COALESCE(ended_at, file_mtime) < ? RETURNING path')
      .all(this.now() - this.options.keepMs) as { path: string }[]
    for (const { path } of expired) this.messages.remove(path)
  }

  // --- pushed runs ----------------------------------------------------------

  /** A run the Aico agent pushed: its row replaces what it pushed before. Its path is
   * the command that shows the whole run; its turns are kept in `reader_state`. A run
   * in a skipped folder is not kept: returns false. */
  record(run: PushedRun): boolean {
    if (this.blocked(run.cwd)) return false
    const id = `${PUSHED_TOOL}:${run.runId}`
    const model = run.turns.at(-1)?.model ?? null
    const project = this.options.projectOf?.(run.cwd) ?? basename(run.cwd)
    this.db
      .prepare(
        `INSERT INTO transcripts (id, tool, native_id, path, project, cwd, model, started_at, ended_at,
           outcome, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, tool_calls,
           file_mtime, reader_state, title, names_read)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(id) DO UPDATE SET project = excluded.project, cwd = excluded.cwd,
           model = excluded.model, started_at = excluded.started_at, ended_at = excluded.ended_at,
           outcome = excluded.outcome, input_tokens = excluded.input_tokens,
           cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens,
           output_tokens = excluded.output_tokens, tool_calls = excluded.tool_calls,
           file_mtime = excluded.file_mtime, reader_state = excluded.reader_state,
           title = excluded.title`,
      )
      .run(
        id,
        PUSHED_TOOL,
        run.runId,
        `aico agent show ${run.runId}`,
        project,
        run.cwd,
        model,
        run.startedAt,
        run.endedAt,
        run.outcome,
        run.tokens.input,
        run.tokens.cacheRead,
        run.tokens.cacheWrite,
        run.tokens.output,
        run.toolCalls,
        this.now(),
        JSON.stringify({ role: run.role, turns: run.turns, ...(run.chat && { chat: run.chat }) }),
        run.chat?.title ? maskKnownSecrets(run.chat.title) : null,
      )
    return true
  }

  /** A built-in chat has no terminal widget. Only an open chat can receive local mail. */
  openChat(id: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM transcripts WHERE id = ? AND ignored = 0
           AND json_extract(reader_state, '$.chat.state') != 'ended'
           AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?)`,
        )
        .get(`${PUSHED_TOOL}:${id}`, id),
    )
  }

  /** A pushed run's start and end, by the agent's own run id (its live state). */
  readonly agentRun = (
    runId: string,
  ): { startedAt: number | null; endedAt: number | null } | null => {
    const row = this.db
      .prepare('SELECT started_at, ended_at FROM transcripts WHERE id = ?')
      .get(`${PUSHED_TOOL}:${runId}`) as
      | { started_at: number | null; ended_at: number | null }
      | undefined
    return row ? { startedAt: row.started_at, endedAt: row.ended_at } : null
  }

  // --- reading --------------------------------------------------------------

  /** `session`: only the conversations bound to that Tether session (live or ended). */
  list(
    options: { limit?: number; tool?: string; project?: string; session?: string } = {},
  ): SessionSummary[] {
    return this.rows(options, Math.min(Math.max(options.limit ?? 50, 1), 500)).map(summaryOf)
  }

  private rows(options: { tool?: string; project?: string; session?: string }, limit?: number) {
    const where = ['ignored = 0', 'parent_id IS NULL']
    const args: (string | number)[] = []
    // Antigravity transcripts have no cwd. Only an explicit tool + session
    // lookup may use the observed binding below instead. Never assign a project
    // from the current pane, which may have resumed an older conversation.
    if (options.tool === 'agy' && options.session) {
      const owner = this.db
        .prepare('SELECT project_id, project_root FROM sessions WHERE id = ?')
        .get(options.session) as
        | { project_id: string | null; project_root: string | null }
        | undefined
      if (owner && (this.blocked(owner.project_id ?? '') || this.blocked(owner.project_root ?? '')))
        return []
    } else where.push('cwd IS NOT NULL')
    if (options.tool) {
      where.push('tool = ?')
      args.push(options.tool)
    }
    if (options.project) {
      where.push('project = ?')
      args.push(options.project)
    }
    if (options.session) {
      where.push('id IN (SELECT transcript_id FROM transcript_owners WHERE session_id = ?)')
      args.push(options.session)
    }

    const rows = this.db
      .prepare(
        `SELECT t.*, (SELECT session_id FROM transcript_owners WHERE transcript_id = t.id) AS bound_session,
          (SELECT count(*) FROM transcript_files f WHERE f.transcript_id = t.id) AS files_written
         FROM transcripts t WHERE ${where.join(' AND ')}
         ORDER BY COALESCE(ended_at, file_mtime) DESC, t.id ${limit === undefined ? '' : `LIMIT ${limit}`}`,
      )
      .all(...args) as unknown as (Row & { files_written: number })[]
    return rows
  }

  /** Text search over the kept conversations of Claude Code, Codex and Pi, newest first. A
   * phrase, case-blind, in what was said and the commands run. Stops once `limit`
   * conversations matched (`more` says there were others). */
  async search(
    query: string,
    options: {
      limit?: number
      tool?: string
      project?: string
      session?: string
      messages?: boolean
      cursor?: string
      skip?: number
      hits?: number
      /** Aborted when the caller goes away: the search ends at the next chunk. */
      signal?: AbortSignal
    } = {},
  ): Promise<SearchPage> {
    const started = this.now()
    const text = query.trim()
    const limit = Math.min(Math.max(options.limit ?? CONVERSATION_LIMIT, 1), 200)
    const keep = Math.min(Math.max(options.hits ?? 3, 1), MESSAGE_PAGE_SIZE)
    const tools: HistoryTool[] =
      options.tool === 'agy' && options.session ? ['agy'] : SEARCHED_TOOLS
    const eligible = this.rows(options).filter(
      (row) => !options.messages || options.session || !isTestRun(row),
    )
    const rows = eligible.filter((row) => tools.includes(row.tool as HistoryTool))
    // Antigravity has no cwd. Search only explicit bindings to local open sessions,
    // under the same budget and project exclusions as the other providers.
    if (options.messages && !options.session && !options.project && !options.tool) {
      const owners = this.db
        .prepare(
          "SELECT id,project_id as project,project_root as cwd FROM sessions WHERE tool='agy'",
        )
        .all() as { id: string; project: string | null; cwd: string | null }[]
      for (const owner of owners) {
        if (!isTestRun(owner)) rows.push(...this.rows({ tool: 'agy', session: owner.id }))
      }
      if (owners.length)
        rows.sort(
          (a, b) =>
            (b.ended_at ?? b.file_mtime) - (a.ended_at ?? a.file_mtime) || a.id.localeCompare(b.id),
        )
    }
    const chats =
      options.messages && !options.cursor && (!options.tool || options.tool === PUSHED_TOOL)
        ? (options.session && options.tool === PUSHED_TOOL
            ? this.rows({ tool: PUSHED_TOOL, project: options.project }).filter(
                (row) => row.id === `${PUSHED_TOOL}:${options.session}`,
              )
            : eligible.filter((row) => row.tool === PUSHED_TOOL)
          ).map(summaryOf)
        : undefined
    const needle = text.replace(/\s+/g, ' ').toLowerCase()
    const match = options.messages ? conversationMatcher(needle) : null
    const exact = (item: SearchResult) => Number(item.hits[0]?.match?.toLowerCase() === needle)
    let exactCount = 0
    let next: string | undefined
    // A cursor can only resume a row still eligible in this request's scope.
    const resume = options.cursor?.match(/^(\d+),(\d+):(.+)$/)
    const first = options.cursor ? rows.findIndex((row) => row.id === resume?.[3]) : 0
    let from = Number(resume?.[1] ?? 0)
    // Scoped results follow transcript order. Carry one position across files and
    // budget boundaries so a cold read produces exactly the same page as a warm read.
    const scoped = Boolean(match && options.session)
    let position = Number(resume?.[2] ?? 0)
    const resumeAt = (offset: number, id: string) => `${offset},${position}:${id}`
    const items: SearchResult[] = []
    const run: SearchRun = {
      bytes: 0,
      maxBytes: this.options.searchBytes,
      deadline: started + this.options.searchMs,
      now: this.now,
      signal: options.signal,
    }
    let read = 0
    let more = false
    let stop: SearchPage['stop'] = null
    let since: number | null = null
    let slice = performance.now()
    if (first < 0 || !Number.isSafeInteger(position) || from > (rows[first]?.read_offset ?? 0)) {
      stop = 'budget'
      more = true
    }
    for (const row of more ? [] : rows.slice(first)) {
      if (performance.now() - slice > 12) {
        await yieldLoop()
        slice = performance.now()
      }
      if (!text) break
      if (!scoped && (match ? exactCount : items.length) >= limit) {
        more = true
        stop = 'limit'
        break
      }
      const why = stopOf(run)
      if (why) {
        more = true
        stop = why
        if (match && read && why === 'budget') next = resumeAt(0, row.id)
        break
      }
      const block = match ? await this.messages.read(row, run, from) : undefined
      const found =
        match && block
          ? {
              ...searchMessages(
                block.messages,
                match,
                keep,
                scoped ? (options.skip ?? 0) - position : undefined,
              ),
              complete: block.complete,
            }
          : await searchFile(row, text, keep, run)
      from = 0
      read += 1
      if (row.started_at !== null && (since === null || row.started_at < since))
        since = row.started_at
      if (found.matches) {
        const item = { session: summaryOf(row), matches: found.matches, hits: found.hits }
        if (scoped) position += found.matches
        else if (match) exactCount += exact(item)
        items.push(item)
      }
      if (!found.complete) {
        more = true
        stop = stopOf(run) ?? 'budget'
        if (block?.next && stop === 'budget') next = resumeAt(block.next, row.id)
        break
      }
    }
    if (match && !scoped) {
      items.sort((a, b) => exact(b) - exact(a))
      if (items.length > limit) {
        items.length = limit
        more = true
        stop ??= 'limit'
      }
    }
    return {
      query: text,
      ...(chats && { chats }),
      ...(next && { next }),
      items,
      covers: options.tool
        ? tools.filter((tool) => tool === options.tool)
        : rows.some((row) => row.tool === 'agy')
          ? [...tools, 'agy']
          : tools,
      searched: { sessions: read, since, bytes: run.bytes, ms: this.now() - started },
      more,
      stop,
    }
  }

  /** A session by its full id or the start of its tool's own id. */
  find(idOrPrefix: string): Row | 'ambiguous' | undefined {
    const exact = this.db
      .prepare('SELECT * FROM transcripts WHERE id = ? AND ignored = 0')
      .get(idOrPrefix)
    if (exact) return exact as unknown as Row
    const like = `${idOrPrefix.replace(/[\\%_]/g, '\\$&')}%`
    const rows = this.db
      .prepare(
        `SELECT * FROM transcripts WHERE ignored = 0 AND (native_id LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\') LIMIT 2`,
      )
      .all(like, like) as unknown as Row[]
    return rows.length > 1 ? 'ambiguous' : rows[0]
  }

  get(row: Row): SessionDetail {
    const files = this.db
      .prepare(
        'SELECT path, writes FROM transcript_files WHERE transcript_id = ? ORDER BY writes DESC, path',
      )
      .all(row.id) as { path: string; writes: number }[]
    const kids = this.db
      .prepare(
        `SELECT count(*) AS count, COALESCE(sum(input_tokens), 0) AS input, COALESCE(sum(cache_read_tokens), 0) AS cacheRead,
                COALESCE(sum(cache_write_tokens), 0) AS cacheWrite, COALESCE(sum(output_tokens), 0) AS output,
                COALESCE(sum(tool_calls), 0) AS toolCalls
         FROM transcripts WHERE parent_id = ? AND ignored = 0`,
      )
      .get(row.id) as unknown as {
      count: number
      input: number
      cacheRead: number
      cacheWrite: number
      output: number
      toolCalls: number
    }
    return {
      ...summaryOf({ ...row, files_written: files.length }),
      ...(row.tool === PUSHED_TOOL && { turns: pushedTurns(row) }),
      path: row.path,
      files,
      subagents: {
        count: kids.count,
        toolCalls: kids.toolCalls,
        tokens: {
          input: kids.input,
          cacheRead: kids.cacheRead,
          cacheWrite: kids.cacheWrite,
          output: kids.output,
        },
      },
    }
  }

  /** The session's current conversation in its own tool: the one last seen in its pane (a session
   * also owns side runs: an agent's `claude -p` or `codex exec`), else the one written last. */
  private currentOf(session: string, tool?: string): Row | undefined {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM transcript_owners o JOIN transcripts t ON t.id = o.transcript_id
         WHERE o.session_id = ? AND t.ignored = 0 AND t.parent_id IS NULL
         ORDER BY o.pane_seen_at IS NULL, o.pane_seen_at DESC, COALESCE(t.ended_at, t.file_mtime) DESC`,
      )
      .all(session) as unknown as Row[]
    return rows.find((row) => row.tool === tool) ?? rows[0]
  }

  /** What the agent in a session said last: its newest reply text, masked and cut as every event
   * is, unless `textMax` says otherwise. null: no conversation, transcript or reply to read. */
  closingMessage(
    session: string,
    tool?: string,
    textMax?: number,
  ): { text: string; at: number | null } | null {
    const row = this.currentOf(session, tool)
    if (!row) return null
    try {
      // The newest reply is nearly always close to the end: read no further back than it takes.
      for (const limit of CLOSING_READ_LIMITS) {
        const page = this.events(row, { limit, textMax })
        if (page === 'gone') return null
        for (const event of [...page.items].reverse())
          if (event.role === 'assistant' && event.kind === 'text' && event.text.trim())
            return { text: event.text, at: event.at ?? null }
        if (page.items.length < limit) return null
      }
    } catch {
      // A transcript that went away mid-read has nothing to say; this runs inside Tether's timers.
    }
    return null
  }

  /** The session's context fill at its latest reply. Unknown is null, never zero. */
  contextOf(session: string, tool?: string): { tokens: number | null; model: string | null } {
    const row = this.currentOf(session, tool)
    return { tokens: row?.context_tokens ?? null, model: row?.model ?? null }
  }

  /** Events read from the transcript: the last `limit` before `before` (default: the end), or
   * the first `limit` from `from`. */
  events(
    row: Row,
    options: { limit?: number; before?: number; from?: number; textMax?: number },
  ): EventPage | 'gone' {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500)
    if (row.tool === PUSHED_TOOL) return turnEvents(row, limit, options)
    const reader = readerFor(row.tool)
    const facts = fileFacts(row.path)
    if (!reader || !facts) return 'gone'
    const state = reader.initialState()
    const budget = 32 << 20
    const parse = (text: string, offset: number): SessionEvent[] => {
      const reading = readLine(reader, text, state, true, options.textMax)
      return reading ? reading.events.map((event) => ({ ...event, offset })) : []
    }
    if ((options.before ?? 0) > facts.size || (options.from ?? 0) > facts.size)
      return { items: [], older: null, newer: null, size: facts.size }
    if (options.from !== undefined) {
      const items: SessionEvent[] = []
      let next = options.from
      readForward(row.path, options.from, budget, (line) => {
        items.push(...parse(line.text, line.start))
        next = line.end
        return items.length < limit
      })
      return {
        items,
        older: options.from > 0 ? options.from : null,
        newer: next < facts.size && next > options.from ? next : null,
        size: facts.size,
      }
    }
    const before = options.before ?? completeEnd(row.path)
    const collected: SessionEvent[][] = []
    let count = 0
    const resume = readBackward(row.path, before, budget, (line) => {
      // Claude's state (message ids) only matters for tokens, so lines read newest first are fine here.
      const found = parse(line.text, line.start)
      if (found.length) {
        collected.push(found)
        count += found.length
      }
      return count < limit
    })
    return {
      items: collected.reverse().flat(),
      older: resume > 0 ? resume : null,
      newer: null,
      size: facts.size,
    }
  }
}

function summaryOf(
  row: Row & { files_written: number; bound_session?: string | null },
): SessionSummary {
  return {
    id: row.id,
    ...(row.bound_session ? { sessionId: row.bound_session } : {}),
    tool: row.tool as HistoryTool,
    parentId: row.parent_id,
    project: row.project,
    cwd: row.cwd,
    model: row.model,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome,
    tokens: tokensOf(row),
    contextTokens: row.context_tokens ?? null,
    toolCalls: row.tool_calls,
    filesWritten: row.files_written,
    title: row.title ?? row.first_prompt ?? null,
    doing: row.doing ?? null,
  }
}

function pushedTurns(row: Row): RunTurn[] {
  try {
    return (JSON.parse(row.reader_state ?? '{}') as { turns?: RunTurn[] }).turns ?? []
  } catch {
    return []
  }
}

/** A pushed run's events: one note per turn naming the model that ran it (its messages
 * stay with the agent: `aico agent show`). An event's offset is its turn's index. */
function turnEvents(
  row: Row,
  limit: number,
  options: { before?: number; from?: number },
): EventPage {
  const all = pushedTurns(row).map(
    (turn, index): SessionEvent => ({
      offset: index,
      at: null,
      role: 'system',
      kind: 'note',
      text: `turn ${turn.turn}: ${turn.model} (${turn.stop})`,
      model: turn.model,
    }),
  )
  const start =
    options.from !== undefined
      ? Math.min(options.from, all.length)
      : Math.max(0, Math.min(options.before ?? all.length, all.length) - limit)
  const end = Math.min(all.length, start + limit)
  return {
    items: all.slice(start, end),
    older: start > 0 ? start : null,
    newer: end < all.length ? end : null,
    size: all.length,
  }
}

function applyFold(row: Row, fold: Fold, written: Map<string, number>): void {
  if (fold.cwd && !row.cwd) row.cwd = fold.cwd
  if (fold.model) row.model = fold.model
  if (fold.at !== undefined) {
    if (row.started_at === null || fold.at < row.started_at) row.started_at = fold.at
    if (row.ended_at === null || fold.at > row.ended_at) row.ended_at = fold.at
  }
  addUsage(row, fold.usage)
  if (fold.usageTotal) setUsage(row, fold.usageTotal)
  if (fold.context) row.context_tokens = fold.context
  if (fold.toolCalls) row.tool_calls += fold.toolCalls
  for (const path of fold.files ?? []) written.set(path, (written.get(path) ?? 0) + 1)
  if (fold.outcome !== undefined) row.outcome = fold.outcome
  // Names and the doing-now line are shown beside the session, so they pass the same mask as events.
  if (fold.title !== undefined) row.title = fold.title && maskKnownSecrets(fold.title)
  if (fold.prompt && !row.first_prompt) row.first_prompt = maskKnownSecrets(fold.prompt)
  if (fold.doing !== undefined) row.doing = fold.doing && maskKnownSecrets(fold.doing)
}

function addUsage(row: Row, usage: Usage | undefined): void {
  if (!usage) return
  row.input_tokens += usage.input
  row.cache_read_tokens += usage.cacheRead
  row.cache_write_tokens += usage.cacheWrite
  row.output_tokens += usage.output
}

function setUsage(row: Row, usage: Usage): void {
  row.input_tokens = usage.input
  row.cache_read_tokens = usage.cacheRead
  row.cache_write_tokens = usage.cacheWrite
  row.output_tokens = usage.output
}

/** The longest project root that contains `cwd`. */
function projectOfRoots(roots: ReadonlyMap<string, string>): (cwd: string) => string | null {
  return (cwd) => {
    let best: { id: string; length: number } | null = null
    for (const [id, root] of roots) {
      const inside = cwd === root || cwd.startsWith(root.endsWith('/') ? root : `${root}/`)
      if (inside && (!best || root.length > best.length)) best = { id, length: root.length }
    }
    return best?.id ?? null
  }
}

/** `value` (a positive number) times `unit`, or undefined for the default. */
function positive(value: string | undefined, unit: number): number | undefined {
  const number = Number(value)
  return value && Number.isFinite(number) && number > 0 ? number * unit : undefined
}

/**
 * The history for a Tether instance. `TETHER_HISTORY_HOMES` (path-list) replaces
 * the one native home (this user's); `TETHER_HISTORY_SKIP` (comma list of words)
 * names projects whose transcripts are never read (default: neri);
 * `TETHER_HISTORY_DAYS` is how far back a first pass looks (default 3);
 * `TETHER_HISTORY_SEARCH_MB` and `TETHER_HISTORY_SEARCH_SECONDS` bound one text search
 * (default 1024 and 10). `TETHER_HISTORY_CACHE_MB` bounds retained message text (default 64).
 */
export function historyFromEnv(
  db: HistoryDb,
  env: NodeJS.ProcessEnv,
  roots: ReadonlyMap<string, string>,
): History {
  const homes = (env.TETHER_HISTORY_HOMES ?? '').split(delimiter).filter(Boolean)
  const words = (env.TETHER_HISTORY_SKIP ?? 'neri')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean)
  const days = Number(env.TETHER_HISTORY_DAYS)
  return new History(db, {
    homes: homes.length ? homes : [env.HOME ?? homedir()],
    projectOf: projectOfRoots(roots),
    // A whole word, so "generic" does not match "neri".
    skip: words.map(
      (word) =>
        new RegExp(`(?<![a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i'),
    ),
    sinceMs: Number.isFinite(days) && days > 0 ? days * DAY : undefined,
    searchCacheBytes: positive(env.TETHER_HISTORY_CACHE_MB, 1 << 20),
    searchBytes: positive(env.TETHER_HISTORY_SEARCH_MB, 1 << 20),
    searchMs: positive(env.TETHER_HISTORY_SEARCH_SECONDS, 1000),
  })
}

/** How often a pass over the transcripts runs. */
const SCAN_MS = 15_000

export function startHistoryScan(history: History | undefined): void {
  if (!history) return
  let running = false
  const pass = () => {
    if (running) return
    running = true
    history
      .scan()
      .catch((error) => console.error('[tether] session history pass failed:', error))
      .finally(() => {
        running = false
      })
  }
  setTimeout(pass, 2000).unref()
  setInterval(pass, SCAN_MS).unref()
}

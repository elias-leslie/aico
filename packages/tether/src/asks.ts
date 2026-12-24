// Owner asks: a question an agent puts to the owner once, with optional
// choices (one recommended), a longer body, a command to copy or a share to
// look at. The owner answers in Aico; the answer reaches a session Tether can
// wake as a check-in that is due now (wakes.ts: delivered when the agent is
// idle, its input line empty and the owner quiet), and any asker reads it with
// `tether ask get`. Re-asking the same open question updates it instead of
// adding another. An open blocking ask marks its session as needing the owner
// (the descriptor's `asks`), whatever state the agent reports.

import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Hub } from '@aico/fleet/hub/hub'
import type { EventBus } from '@aico/session-engine/events'
import { type Db, prepareCached } from '@aico/session-engine/store'
import { HttpError, onlyFields, type Router, readJsonObject, sendJson } from '@aico/shared/http'
import {
  ASK_LIMITS,
  ASK_OPEN_LINK,
  ASK_ORIGINS,
  type AskOrigin,
  type AskSessionScope,
  isOwnerOnlyAsk,
} from '@aico/tether-client/asks'
import type { ShowConfig } from './config'
import { realPaths, ShareStore } from './shares'

/** Ids named in the wake line; the rest are in `tether ask get`. */
const FILES_IN_NOTE = 5
/** The most asks listed at once (newest kept). */
const MAX_LISTED_ASKS = 200

const ID = /^[0-9a-f]{12}$/
const SESSION = /^[0-9a-f]{8}$/
/** Control and format characters; a one-line field also refuses line breaks. */
const ONE_LINE_BAD = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u
/** Text that may span lines: tabs and newlines are fine, other controls are not. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const MULTI_LINE_BAD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}\u2028\u2029]/u

export type AskState = 'open' | 'answered' | 'done' | 'withdrawn'

/** What an ask wants back: `min` to `max` files, `hint` saying what. */
export interface WantsFiles {
  min: number
  max: number
  hint: string | null
}

/** A file or folder the asker attached for the owner to look at (its
 * share's paths), as it is on disk now: `missing` once moved, deleted or
 * unreadable. */
export interface AttachedFile {
  path: string
  name: string
  kind: 'file' | 'folder' | 'missing'
  /** Bytes, for a file; null for a folder or a missing file. */
  size: number | null
}

/** A file the owner answered with: a capture in Aico (`tether capture get ID`).
 * `path` and `host`: where its bytes are, null when not known. */
export interface AnswerFile {
  id: string
  name: string
  mime: string
  size: number
  path: string | null
  host: string | null
}

export interface Ask {
  id: string
  session: string | null
  requester: string | null
  question: string
  options: string[]
  /** Index into `options`, or null. */
  recommended: number | null
  body: string | null
  command: string | null
  /** An https link the ask opens (an app notice's item), or null. */
  open: string | null
  /** Who filed it when an app did: `notice` (a notice that asks something) or
   * `status` (a failed Status row); null for a question an agent or person asked. */
  origin: AskOrigin | null
  /** A `tether share` id to look at. */
  share: string | null
  /** The share's files and folders as they are now (API responses only:
   * worked out on each read, never stored); empty without a files share. */
  attached?: AttachedFile[]
  /** The files the ask wants, or null. */
  wantsFiles: WantsFiles | null
  /** The files the owner answered with (empty until a files answer). */
  files: AnswerFile[]
  blocking: boolean
  state: AskState
  answer: string | null
  note: string | null
  /** How the answer travels: `wake` (a line queued to a session) or `pull`. */
  delivery: 'wake' | 'pull' | null
  /** The session that launched the asker (asks from ended lanes). */
  launcher: string | null
  /** The asker's coordinator when filed: where the answer goes when the asker
   * and its launcher have both ended. */
  coordinator: string | null
  /** The session the answer goes to: while open, where it would go now (the
   * asker, or its launcher once the asker has ended); once answered, where
   * it went. Null: no session gets it (read with `tether ask get`). */
  answerTo: string | null
  createdAt: number
  updatedAt: number
  answeredAt: number | null
  answeredBy?: string | null
  owner_only?: boolean
  sessionScope?: AskSessionScope | null
}

export interface AskRequest {
  session: string | null
  requester: string | null
  question: string
  options: string[]
  recommended: number | null
  body: string | null
  command: string | null
  open: string | null
  origin: AskOrigin | null
  share: string | null
  /** Absolute paths to attach (`--file`): the route links them as a share. */
  attach: string[] | null
  owner_only?: boolean
  sessionScope?: AskSessionScope | null
  wantsFiles: WantsFiles | null
  blocking: boolean
}

interface AskRow {
  id: string
  session_id: string | null
  requester: string | null
  question_hash: string
  question: string
  options: string
  recommended: number | null
  body: string | null
  command: string | null
  open_url?: string | null
  origin?: AskOrigin | null
  share_id: string | null
  files_min?: number | null
  files_max?: number | null
  files_hint?: string | null
  files?: string | null
  blocking: number
  state: AskState
  answer: string | null
  note: string | null
  wake_id: string | null
  delivery: 'wake' | 'pull' | null
  launcher_id: string | null
  answer_to: string | null
  coordinator_id?: string | null
  created_at: number
  updated_at: number
  answered_at: number | null
  answered_by?: string | null
  owner_only?: number
  session_scope?: string | null
}

function fromRow(row: AskRow): Ask {
  let options: string[] = []
  try {
    const parsed = JSON.parse(row.options) as unknown
    if (Array.isArray(parsed)) options = parsed.filter((item) => typeof item === 'string')
  } catch {
    options = []
  }
  let files: AnswerFile[] = []
  try {
    const parsed = JSON.parse(row.files ?? '[]') as unknown
    if (Array.isArray(parsed)) files = parsed.filter(isAnswerFile)
  } catch {
    files = []
  }
  const wantsFiles =
    row.files_min != null && row.files_max != null
      ? { min: row.files_min, max: row.files_max, hint: row.files_hint ?? null }
      : null
  return {
    id: row.id,
    session: row.session_id,
    requester: row.requester,
    question: row.question,
    options,
    recommended: row.recommended,
    body: row.body,
    command: row.command,
    open: row.open_url ?? null,
    origin: row.origin ?? null,
    share: row.share_id,
    wantsFiles,
    files,
    blocking: row.blocking === 1,
    state: row.state,
    answer: row.answer,
    note: row.note,
    delivery: row.delivery,
    launcher: row.launcher_id ?? null,
    coordinator: row.coordinator_id ?? null,
    answerTo: row.answer_to ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    answeredAt: row.answered_at,
    answeredBy: row.answered_by ?? null,
    owner_only: row.owner_only === 1,
    sessionScope: row.session_scope ? (JSON.parse(row.session_scope) as AskSessionScope) : null,
  }
}

const chars = (text: string) => Array.from(text).length

function isAnswerFile(value: unknown): value is AnswerFile {
  if (!value || typeof value !== 'object') return false
  const file = value as Record<string, unknown>
  return (
    typeof file.id === 'string' &&
    ID.test(file.id) &&
    typeof file.name === 'string' &&
    typeof file.mime === 'string' &&
    typeof file.size === 'number' &&
    (file.path === null || typeof file.path === 'string') &&
    (file.host === null || typeof file.host === 'string')
  )
}

/** Same question, whatever its spacing or case. */
export function questionHash(question: string): string {
  return createHash('sha256')
    .update(question.trim().replace(/\s+/g, ' ').toLowerCase())
    .digest('hex')
    .slice(0, 32)
}

function oneLine(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, 'invalid_body', { field })
    return null
  }
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_body', { field })
  const text = value.trim()
  if (!text || chars(text) > max || ONE_LINE_BAD.test(text))
    throw new HttpError(400, 'invalid_body', { field, detail: `one line, 1 to ${max} characters` })
  return text
}

function multiLine(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_body', { field })
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (!text) return null
  if (chars(text) > max || MULTI_LINE_BAD.test(text))
    throw new HttpError(400, 'invalid_body', { field, detail: `at most ${max} characters` })
  return text
}

function parseAsk(body: Record<string, unknown>): AskRequest {
  onlyFields(body, [
    'session',
    'requester',
    'question',
    'options',
    'recommended',
    'body',
    'command',
    'open',
    'origin',
    'share',
    'attach',
    'files',
    'blocking',
    'owner_only',
    'audience',
  ])
  const session = body.session ?? null
  if (session !== null && (typeof session !== 'string' || !SESSION.test(session)))
    throw new HttpError(400, 'invalid_body', { field: 'session' })
  const requester = oneLine(body.requester, 'requester', ASK_LIMITS.requester, false)
  if (session === null && requester === null)
    throw new HttpError(400, 'invalid_body', {
      field: 'requester',
      detail: 'name the asker: a session or a requester',
    })
  const question = oneLine(body.question, 'question', ASK_LIMITS.question, true) as string
  const rawOptions = body.options ?? []
  if (!Array.isArray(rawOptions) || rawOptions.length > ASK_LIMITS.options)
    throw new HttpError(400, 'invalid_body', {
      field: 'options',
      detail: `at most ${ASK_LIMITS.options} choices`,
    })
  const options = rawOptions.map(
    (option) => oneLine(option, 'options', ASK_LIMITS.option, true) as string,
  )
  if (new Set(options).size !== options.length)
    throw new HttpError(400, 'invalid_body', { field: 'options', detail: 'choices repeat' })
  const recommended = body.recommended ?? null
  if (
    recommended !== null &&
    (!Number.isSafeInteger(recommended) ||
      (recommended as number) < 0 ||
      (recommended as number) >= options.length)
  )
    throw new HttpError(400, 'invalid_body', {
      field: 'recommended',
      detail: 'the index of one of the choices',
    })
  const share = body.share ?? null
  if (share !== null && (typeof share !== 'string' || !ID.test(share)))
    throw new HttpError(400, 'invalid_body', { field: 'share' })
  const attach = parseAttach(body.attach)
  if (attach && share !== null)
    throw new HttpError(400, 'invalid_body', {
      field: 'attach',
      detail: 'give attach or share, not both',
    })
  if (body.blocking !== undefined && typeof body.blocking !== 'boolean')
    throw new HttpError(400, 'invalid_body', { field: 'blocking' })
  if (body.owner_only !== undefined && typeof body.owner_only !== 'boolean')
    throw new HttpError(400, 'invalid_body', { field: 'owner_only' })
  if (body.audience !== undefined && body.audience !== 'owner')
    throw new HttpError(400, 'invalid_body', { field: 'audience' })
  return {
    owner_only: body.owner_only === true || body.audience === 'owner',
    session: session as string | null,
    requester,
    question,
    options,
    recommended: recommended as number | null,
    body: multiLine(body.body, 'body', ASK_LIMITS.body),
    command: multiLine(body.command, 'command', ASK_LIMITS.command),
    open: openLink(body.open),
    origin: parseOrigin(body.origin),
    share: share as string | null,
    attach,
    wantsFiles: parseWantsFiles(body.files),
    blocking: body.blocking === true,
  }
}

/** `attach`: 1 to 20 absolute paths (they must exist; the route checks). */
function parseAttach(value: unknown): string[] | null {
  if (value === undefined || value === null) return null
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > ASK_LIMITS.files ||
    !value.every(
      (path) =>
        typeof path === 'string' &&
        isAbsolute(path) &&
        path.length <= ASK_LIMITS.path &&
        !ONE_LINE_BAD.test(path),
    )
  )
    throw new HttpError(400, 'invalid_body', {
      field: 'attach',
      detail: `1 to ${ASK_LIMITS.files} absolute paths`,
    })
  return value as string[]
}

/** A share's paths as they are on disk now. */
function attachedFiles(paths: readonly string[]): AttachedFile[] {
  return paths.map((path) => {
    const trimmed = path.replace(/(?<=.)\/$/, '')
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed
    try {
      const info = statSync(path)
      accessSync(path, constants.R_OK)
      if (info.isDirectory()) return { path, name, kind: 'folder', size: null }
      if (info.isFile()) return { path, name, kind: 'file', size: info.size }
    } catch {}
    return { path, name, kind: 'missing', size: null }
  })
}

export type { AskOrigin }

function parseOrigin(value: unknown): AskOrigin | null {
  if (value === undefined || value === null) return null
  if (!ASK_ORIGINS.includes(value as AskOrigin))
    throw new HttpError(400, 'invalid_body', { field: 'origin', detail: ASK_ORIGINS.join(' or ') })
  return value as AskOrigin
}

/** `open`: one https link of at most 300 characters. */
function openLink(value: unknown): string | null {
  const link = oneLine(value, 'open', ASK_LIMITS.open, false)
  if (link === null) return null
  if (!ASK_OPEN_LINK.test(link))
    throw new HttpError(400, 'invalid_body', { field: 'open', detail: 'an https link' })
  return link
}

/** `files: {min, max, hint}`: 0 to 20 files, at least one wanted at most. */
function parseWantsFiles(value: unknown): WantsFiles | null {
  if (value === undefined || value === null) return null
  const bad = (detail: string) => new HttpError(400, 'invalid_body', { field: 'files', detail })
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('{min, max, hint}')
  const wanted = value as Record<string, unknown>
  const unknown = Object.keys(wanted).filter((key) => !['min', 'max', 'hint'].includes(key))
  if (unknown.length) throw bad(`unknown: ${unknown.join(', ')}`)
  const { min, max } = wanted
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max))
    throw bad('min and max are whole numbers')
  if ((min as number) < 0 || (max as number) < 1 || (max as number) > ASK_LIMITS.files)
    throw bad(`min from 0, max from 1 to ${ASK_LIMITS.files}`)
  if ((min as number) > (max as number)) throw bad('min is over max')
  return {
    min: min as number,
    max: max as number,
    hint: oneLine(wanted.hint, 'files.hint', ASK_LIMITS.fileHint, false),
  }
}

/** The files the owner answered with: at most `max`, each a well-formed
 * `AnswerFile`. Shapes only; the content is aico-web's business. */
function parseAnswerFiles(value: unknown, max: number): AnswerFile[] {
  const bad = (detail: string) => new HttpError(400, 'invalid_body', { field: 'files', detail })
  if (!Array.isArray(value)) throw bad('a list of files')
  if (value.length > max) throw bad(`at most ${max}`)
  const seen = new Set<string>()
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw bad('{id, name, mime, size, path, host}')
    const file = item as Record<string, unknown>
    const unknown = Object.keys(file).filter(
      (key) => !['id', 'name', 'mime', 'size', 'path', 'host'].includes(key),
    )
    if (unknown.length) throw bad(`unknown: ${unknown.join(', ')}`)
    if (typeof file.id !== 'string' || !ID.test(file.id)) throw bad('id is 12 hex characters')
    if (seen.has(file.id)) throw bad('a file repeats')
    seen.add(file.id)
    if (!Number.isSafeInteger(file.size) || (file.size as number) < 0) throw bad('size')
    return {
      id: file.id,
      name: oneLine(file.name, 'files.name', ASK_LIMITS.fileName, true) as string,
      mime: oneLine(file.mime, 'files.mime', ASK_LIMITS.fileMime, true) as string,
      size: file.size as number,
      path: oneLine(file.path, 'files.path', ASK_LIMITS.path, false),
      host: oneLine(file.host, 'files.host', ASK_LIMITS.host, false),
    }
  })
}

/** The line that carries an answer: the question and the answer in one
 * line, at most `max` characters, always ending with how to read it whole and
 * close it. `handedFrom` names the ended session that asked when the answer
 * goes to its launcher. */
export function answerNote(ask: Ask, max: number, handedFrom: string | null = null): string {
  const tail = ` (full: tether ask get ${ask.id}; when handled: tether ask done ${ask.id})`
  const reply = [
    ask.answer ? `"${ask.answer}"` : null,
    ask.note ? `note: "${ask.note.replace(/\s+/g, ' ')}"` : null,
  ]
    .filter(Boolean)
    .join(', ')
  const from = handedFrom ? ` (asked by ended session ${handedFrom})` : ''
  const head = `Owner answered ask ${ask.id}${from} "${ask.question}":${reply ? ` ${reply}` : ''}`
  const room = max - chars(tail)
  // The ids are what the agent needs, so a long answer is clipped before them.
  const files = filesPart(ask.files)
  const join = reply ? ', ' : ' '
  const lead = files ? room - chars(files) - join.length : room
  if (files && lead >= 20) return `${clipText(head, lead)}${join}${files}${tail}`
  return `${clipText(files ? `${head}${join}${files}` : head, room)}${tail}`
}

function clipText(text: string, room: number): string {
  if (chars(text) <= room) return text
  return `${Array.from(text)
    .slice(0, Math.max(0, room - 1))
    .join('')}…`
}

/** `files: 2 (ids a, b; read: tether capture get ID)`, or null without files. */
function filesPart(files: readonly AnswerFile[]): string | null {
  if (!files.length) return null
  const ids = files.slice(0, FILES_IN_NOTE).map((file) => file.id)
  const more = files.length > ids.length ? ` and ${files.length - ids.length} more` : ''
  return `files: ${files.length} (ids ${ids.join(', ')}${more}; read: tether capture get ID)`
}

/** The asks table (schema v17). One daemon writes it. */
export class AskStore {
  constructor(
    private readonly db: Db,
    private readonly random: () => string = () => randomBytes(6).toString('hex'),
  ) {}

  get(id: string): Ask | undefined {
    const row = this.row(id)
    return row && fromRow(row)
  }

  /** Only an accepted wait from the asking session can turn a quiet
   * question into a blocking one. Never revive an answer or refresh a retry. */
  markWaiting(id: string, session: string, now: number): Ask | undefined {
    const result = prepareCached(
      this.db,
      "UPDATE asks SET blocking = 1, updated_at = ? WHERE id = ? AND session_id = ? AND state = 'open' AND blocking = 0",
    ).run(now, id, session)
    return result.changes ? this.get(id) : undefined
  }

  /** The pending check-in carrying this ask's answer, if any. */
  wakeOf(id: string): string | null {
    return this.row(id)?.wake_id ?? null
  }

  private row(id: string): AskRow | undefined {
    return prepareCached(this.db, 'SELECT * FROM asks WHERE id = ?').get(id) as unknown as
      | AskRow
      | undefined
  }

  /** A new ask, or the asker's open (or still unclosed answered) ask with the
   * same question: an open one takes the new details, an answered one comes
   * back as it is so the asker reads the answer. */
  add(request: AskRequest, now: number): { ask: Ask; created: boolean; becameBlocking?: boolean } {
    const hash = questionHash(request.question)
    const existing = prepareCached(
      this.db,
      `SELECT * FROM asks WHERE question_hash = ? AND state IN ('open', 'answered')
         AND ((? IS NOT NULL AND session_id = ?) OR (? IS NULL AND session_id IS NULL AND requester = ?))
       ORDER BY created_at DESC LIMIT 1`,
    ).get(hash, request.session, request.session, request.session, request.requester) as unknown as
      | AskRow
      | undefined
    if (existing?.state === 'answered') return { ask: fromRow(existing), created: false }
    const values = [
      request.requester,
      request.question,
      JSON.stringify(request.options),
      request.recommended,
      request.body,
      request.command,
      request.open,
      request.origin,
      request.share,
      request.blocking || existing?.blocking ? 1 : 0,
    ]
    const ownerOnly = isOwnerOnlyAsk(request) || (existing && isOwnerOnlyAsk(fromRow(existing)))
    const wants = [
      request.wantsFiles?.min ?? null,
      request.wantsFiles?.max ?? null,
      request.wantsFiles?.hint ?? null,
    ]
    if (existing) {
      prepareCached(
        this.db,
        `UPDATE asks SET requester = ?, question = ?, options = ?, recommended = ?, body = ?,
           command = ?, open_url = ?, origin = ?, share_id = ?, blocking = ?, files_min = ?, files_max = ?, files_hint = ?,
           owner_only = ?, updated_at = ? WHERE id = ?`,
      ).run(...values, ...wants, ownerOnly ? 1 : 0, now, existing.id)
      return {
        ask: this.get(existing.id) as Ask,
        created: false,
        becameBlocking: !existing.blocking && request.blocking,
      }
    }
    const id = this.random()
    prepareCached(
      this.db,
      `INSERT INTO asks (id, session_id, requester, question, options, recommended, body,
         command, open_url, origin, share_id, blocking, files_min, files_max, files_hint, question_hash,
         created_at, updated_at, owner_only, session_scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      request.session,
      ...values,
      ...wants,
      hash,
      now,
      now,
      ownerOnly ? 1 : 0,
      request.sessionScope ? JSON.stringify(request.sessionScope) : null,
    )
    return { ask: this.get(id) as Ask, created: true }
  }

  answer(
    id: string,
    answer: {
      answer: string | null
      note: string | null
      files?: AnswerFile[]
      answeredBy?: string | null
    },
    now: number,
  ): Ask | undefined {
    prepareCached(
      this.db,
      `UPDATE asks SET state = 'answered', answer = ?, note = ?, files = ?, answered_at = ?,
         updated_at = ?, answered_by = ?, wake_id = NULL, delivery = NULL WHERE id = ?`,
    ).run(
      answer.answer,
      answer.note,
      answer.files?.length ? JSON.stringify(answer.files) : null,
      now,
      now,
      answer.answeredBy ?? null,
      id,
    )
    return this.get(id)
  }

  delivered(id: string, wakeId: string | null, to: string | null = null): void {
    prepareCached(
      this.db,
      'UPDATE asks SET wake_id = ?, delivery = ?, answer_to = ? WHERE id = ?',
    ).run(wakeId, wakeId ? 'wake' : 'pull', wakeId ? to : null, id)
  }

  /** Record the session that launched the asker. */
  setLauncher(id: string, launcher: string | null): void {
    prepareCached(this.db, 'UPDATE asks SET launcher_id = ? WHERE id = ?').run(launcher, id)
  }

  /** Record the asker's lineage when filed: its launcher and coordinator. */
  setLineage(id: string, launcher: string | null, coordinator: string | null): void {
    prepareCached(this.db, 'UPDATE asks SET launcher_id = ?, coordinator_id = ? WHERE id = ?').run(
      launcher,
      coordinator,
      id,
    )
  }

  /** Transfer open questions with their still-running lane. Answered questions
   * keep their delivery history; future questions read the new catalog lineage. */
  transferLineage(
    session: string,
    launcher: string | null,
    coordinator: string,
  ): { ask: Ask; from: string | null }[] {
    const open = this.openFor(session)
    for (const ask of open) this.setLineage(ask.id, launcher, coordinator)
    return open.map((ask) => ({ ask: this.get(ask.id) as Ask, from: ask.launcher }))
  }

  /** Open asks another session filed that this one holds as launcher. */
  openLaunchedBy(sessionId: string): Ask[] {
    return (
      prepareCached(
        this.db,
        `SELECT * FROM asks WHERE launcher_id = ? AND state = 'open'
           AND (session_id IS NULL OR session_id != ?) ORDER BY created_at, rowid`,
      ).all(sessionId, sessionId) as unknown as AskRow[]
    ).map(fromRow)
  }

  /** Answered asks whose answer line was queued to this session. */
  answeredTo(sessionId: string): Ask[] {
    return (
      prepareCached(
        this.db,
        `SELECT * FROM asks WHERE answer_to = ? AND state = 'answered' AND delivery = 'wake'
           AND wake_id IS NOT NULL ORDER BY answered_at, rowid`,
      ).all(sessionId) as unknown as AskRow[]
    ).map(fromRow)
  }

  close(id: string, state: 'done' | 'withdrawn', now: number): Ask | undefined {
    prepareCached(
      this.db,
      'UPDATE asks SET state = ?, wake_id = NULL, updated_at = ? WHERE id = ?',
    ).run(state, now, id)
    return this.get(id)
  }

  /** Open and answered asks, then recently closed ones; newest first. */
  list(filter: { session?: string; requester?: string; states?: AskState[] } = {}): Ask[] {
    const where: string[] = []
    const args: (string | number)[] = []
    if (filter.session) {
      where.push('session_id = ?')
      args.push(filter.session)
    }
    if (filter.requester) {
      where.push('session_id IS NULL AND requester = ?')
      args.push(filter.requester)
    }
    if (filter.states?.length) {
      where.push(`state IN (${filter.states.map(() => '?').join(', ')})`)
      args.push(...filter.states)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM asks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args, MAX_LISTED_ASKS) as unknown as AskRow[]
    return rows.map(fromRow)
  }

  /** A session's open asks, oldest first (the descriptor's `asks`). */
  openFor(sessionId: string): Ask[] {
    return (
      prepareCached(
        this.db,
        "SELECT * FROM asks WHERE session_id = ? AND state = 'open' ORDER BY created_at, rowid",
      ).all(sessionId) as unknown as AskRow[]
    ).map(fromRow)
  }

  /** How many asks are open and how many block, with the newest open one. */
  openSummary(covers: (ask: Ask) => boolean): {
    open: number
    blocking: number
    newest: Ask | null
  } {
    const rows = prepareCached(
      this.db,
      "SELECT * FROM asks WHERE state = 'open' ORDER BY created_at DESC, rowid DESC",
    ).all() as unknown as AskRow[]
    const open = rows.map(fromRow).filter(covers)
    return {
      open: open.length,
      blocking: open.filter((ask) => ask.blocking).length,
      newest: open[0] ?? null,
    }
  }

  /** Drop closed asks past the retention. */
  prune(before: number): void {
    prepareCached(
      this.db,
      "DELETE FROM asks WHERE state IN ('done', 'withdrawn') AND updated_at < ?",
    ).run(before)
  }
}

// --- the descriptor overlay ---------------------------------------------------------

let bound: AskStore | null = null

export function bindAskStore(store: AskStore | null): void {
  bound = store
}

/** The session's open asks for its descriptor (`asks`), oldest first. */
export function sessionAsks(sessionId: string): Record<string, unknown>[] {
  return (bound?.openFor(sessionId) ?? []).map((ask) => ({
    id: ask.id,
    question: ask.question,
    blocking: ask.blocking,
    ...(isOwnerOnlyAsk(ask) && { owner_only: true }),
    createdAt: ask.createdAt,
  }))
}

// --- the tray feed --------------------------------------------------------------

/** How often the feed is rewritten unchanged, so a reader can tell Tether is up. */
const FEED_HEARTBEAT_MS = 60_000

/** The Aico tray's view of the asks (handoffs TRAY-FEED-CONTRACT.md):
 * counts and the newest open ask's id and asker, never the question. */
export interface NeedsYouFeed {
  version: 1
  writtenAt: number
  open: number
  blocking: number
  newest: {
    id: string
    name: string
    blocking: boolean
    createdAt: number
    /** Aico's link to the ask, or null when Tether is not told where Aico is. */
    url: string | null
  } | null
}

/** The Aico web origin from TETHER_AICO_URL (https only), else null. */
export function aicoOrigin(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

function needsYouFeed(
  summary: ReturnType<AskStore['openSummary']>,
  nameOf: (sessionId: string) => string | null,
  now: number,
  origin: string | null = null,
): NeedsYouFeed {
  const { newest } = summary
  return {
    version: 1,
    writtenAt: now,
    open: summary.open,
    blocking: summary.blocking,
    newest: newest
      ? {
          id: newest.id,
          name:
            (newest.session && nameOf(newest.session)) ||
            newest.requester ||
            (newest.session ? `Session ${newest.session}` : 'An agent'),
          blocking: newest.blocking,
          createdAt: newest.createdAt,
          url: origin ? `${origin}/?ask=${newest.id}` : null,
        }
      : null,
  }
}

// --- routes ---------------------------------------------------------------------

/** What the asks need from the running daemon. */
export interface AskDelivery {
  /** Queue the note as a due-now line on the session (`source` coalesces
   * it); the queued row's id, or null when the session cannot take it (gone,
   * a shell, no state reader). */
  wake(sessionId: string, note: string, source?: string): string | null
  /** A session that takes lines now (a live agent session). Without it, the
   * asker is always the one answered. */
  receiver?(sessionId: string): boolean
  /** The session that launched this one (its lineage from a launch), or null. */
  launcherOf?(sessionId: string): string | null
  /** This session's coordinator (lineage from a launch), or null. */
  coordinatorOf?(sessionId: string): string | null
  /** A line queued with `wake` that is gone undelivered (its session ended). */
  lost?(wakeId: string): boolean
  /** A short name for a session in a line. */
  nameOf?(sessionId: string): string | null
  /** Take back a line not yet delivered (`why` is logged). */
  cancel(wakeId: string, why: string): void
  /** Take back undelivered lines by source on any session (an `[Ask] filed`
   * line once its ask is answered or closed). Returns the lines taken. */
  withdraw?(source: string): number
  noteMaxChars(): number
  /** The session's descriptor changed (its `asks`). */
  sessionChanged(sessionId: string): void
}

const STATES: readonly AskState[] = ['open', 'answered', 'done', 'withdrawn']

/** Where an ask's answer goes now: the asker while it is there, else the
 * session that launched it, else its coordinator, else nobody (read it with
 * `tether ask get`). */
function answerTarget(ask: Ask, delivery: AskDelivery | undefined): string | null {
  if (!ask.session || !delivery) return null
  if (!delivery.receiver) return ask.session
  for (const id of [ask.session, ask.launcher, ask.coordinator])
    if (id && delivery.receiver(id)) return id
  return null
}

/** The asker's name in a line: its name when known, else its id. */
function askerName(sessionId: string, delivery: AskDelivery | undefined): string {
  const name = delivery?.nameOf?.(sessionId)
  return name ? `"${clipLine(name, 40)}" (${sessionId})` : sessionId
}

function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const all = Array.from(flat)
  return all.length <= max ? flat : `${all.slice(0, max - 1).join('')}…`
}

/** The line a lane's launcher gets when the lane files an ask: relay it or
 * close it, never ask the owner again. */
function askFiledLine(ask: Ask, name: string, max: number): string {
  const tail = ` · relay or close it, don't ask again: tether ask get ${ask.id}`
  const head = `[Ask] session ${name} asked the owner (${ask.id}): `
  const room = Math.max(10, max - chars(head) - chars(tail) - 2)
  return `${head}"${clipLine(ask.question, Math.min(room, 120))}"${tail}`
}

/** Move the undelivered notice of an existing question, without asking again:
 * only a notice still queued for a launcher that changed goes to the new one.
 * One already delivered stays delivered (the new launcher reads the ask). */
export function transferAskNotices(
  moves: readonly { ask: Ask; from: string | null }[],
  delivery: AskDelivery,
): void {
  for (const { ask, from } of moves) {
    if (ask.launcher === from) continue
    if (!delivery.withdraw?.(`ask:${ask.id}:filed`)) continue
    if (ask.launcher && delivery.receiver?.(ask.launcher))
      delivery.wake(
        ask.launcher,
        askFiledLine(ask, askerName(ask.session as string, delivery), delivery.noteMaxChars()),
        `ask:${ask.id}:filed`,
      )
  }
}

/** The one line a launcher gets when a session ends with open asks. */
function askHandOffLine(asks: readonly Ask[], name: string): string {
  const ids = asks.slice(0, 5).map((ask) => ask.id)
  const more = asks.length > ids.length ? ` and ${asks.length - ids.length} more` : ''
  const which = asks.length === 1 ? 'an open ask' : `${asks.length} open asks`
  return `[Asks handed over] session ${name} ended with ${which} to the owner (${ids.join(', ')}${more}); the answers come to you · tether ask get ${ids[0]}`
}

/**
 * A session ended (its row is gone): never leave an answer an orphan.
 * - Its open asks go up the chain (launcher, else coordinator), one line to
 *   each session that takes some.
 * - Open asks it held as launcher move to their coordinator; ones whose asker
 *   has ended too are handed on the same way.
 * - An answer already queued to it but not delivered is queued again to the
 *   next session up the chain.
 * Returns the asks whose `answerTo` changed, as the API shows them.
 */
export function handOffAsks(
  asks: AskStore,
  delivery: AskDelivery,
  sessionId: string,
  name: string | null,
): Ask[] {
  const changed = new Map<string, Ask>()
  const handed: Ask[] = asks.openFor(sessionId)
  for (const held of asks.openLaunchedBy(sessionId)) {
    const next = held.coordinator && held.coordinator !== sessionId ? held.coordinator : null
    asks.setLauncher(held.id, next)
    const ask = asks.get(held.id) as Ask
    if (ask.session && !delivery.receiver?.(ask.session)) handed.push(ask)
  }
  const byTarget = new Map<string, Ask[]>()
  for (const ask of handed) {
    const to = answerTarget(ask, delivery)
    if (!to || to === sessionId) continue
    byTarget.set(to, [...(byTarget.get(to) ?? []), ask])
    changed.set(ask.id, { ...ask, answerTo: to })
  }
  const shown = name ? `"${clipLine(name, 40)}" (${sessionId})` : sessionId
  for (const [to, list] of byTarget)
    delivery.wake(
      to,
      clipLine(askHandOffLine(list, shown), delivery.noteMaxChars()),
      `ask:handoff:${sessionId}`,
    )
  for (const ask of asks.answeredTo(sessionId)) {
    const queued = asks.wakeOf(ask.id)
    if (!ask.session || !queued || !delivery.lost?.(queued)) continue
    const to = answerTarget(ask, delivery)
    if (!to || to === sessionId) continue
    const handedFrom = to !== ask.session ? askerName(ask.session, delivery) : null
    const wakeId = delivery.wake(
      to,
      answerNote(ask, delivery.noteMaxChars(), handedFrom),
      `ask:${ask.id}`,
    )
    asks.delivered(ask.id, wakeId, to)
    changed.set(ask.id, asks.get(ask.id) as Ask)
  }
  return [...changed.values()]
}

export function registerAskRoutes(
  router: Router,
  options: {
    db: Db
    events: EventBus
    show: ShowConfig
    delivery?: AskDelivery
    /** `GET /v1/asks?hosts=all` adds the linked hosts' asks. */
    hub?: Pick<Hub, 'mergeAsks'> | null
    scopeOf?: (id: string) => AskSessionScope | null
    /** Keep the tray feed: write it with this on every change and each heartbeat. */
    feed?: {
      write(feed: NeedsYouFeed): void
      nameOf(sessionId: string): string | null
      origin?: string | null
      covers?: (scope: AskSessionScope | null) => boolean
    }
    now?: () => number
  },
): (id: string, session: string) => void {
  const asks = new AskStore(options.db)
  const now = options.now ?? Date.now
  const { events, delivery, feed } = options
  bindAskStore(asks)

  const writeFeed = () => {
    if (!feed) return
    try {
      feed.write(
        needsYouFeed(
          asks.openSummary(
            (ask) =>
              isOwnerOnlyAsk(ask) ||
              (feed.covers?.(scopeOf(ask.session) ?? ask.sessionScope ?? null) ?? true),
          ),
          feed.nameOf,
          now(),
          feed.origin ?? null,
        ),
      )
    } catch (error) {
      console.warn(`[tether] needs-you feed not written: ${(error as Error).message}`)
    }
  }
  const scopeOf = (id: string | null) => (id ? (options.scopeOf?.(id) ?? null) : null)
  if (feed) {
    writeFeed()
    setInterval(writeFeed, FEED_HEARTBEAT_MS).unref()
  }

  const shares = new ShareStore(options.db, options.show)
  /** The ask's attached files as they are now: its share's paths. */
  const attachedOf = (ask: Ask): AttachedFile[] => {
    const share = ask.share ? shares.get(ask.share) : undefined
    return share?.kind === 'files' ? attachedFiles(share.paths) : []
  }
  /** An ask as the API shows it: an open one says where its answer would go
   * now; each says how its attached files are. */
  const present = (ask: Ask): Ask => ({
    ...ask,
    sessionScope: scopeOf(ask.session) ?? ask.sessionScope ?? null,
    ...(ask.state === 'open' ? { answerTo: answerTarget(ask, delivery) } : {}),
    attached: attachedOf(ask),
  })
  const changed = (ask: Ask, created = false, becameBlocking = false) => {
    events.publish('asks.changed', {
      ask: present(ask),
      created,
      ...(becameBlocking && { becameBlocking }),
    })
    if (ask.session) delivery?.sessionChanged(ask.session)
    writeFeed()
  }
  const requireAsk = (id: string | undefined): Ask => {
    const ask = id && ID.test(id) ? asks.get(id) : undefined
    if (!ask) throw new HttpError(404, 'not_found')
    return ask
  }
  const requireRoutine = (ask: Ask, routineOnly: string | null) => {
    if (routineOnly === '1' && isOwnerOnlyAsk(ask)) throw new HttpError(404, 'not_found')
  }
  const cancelWake = (id: string, why: string) => {
    const wakeId = asks.wakeOf(id)
    if (wakeId) delivery?.cancel(wakeId, `ask ${id} ${why}`)
    // The launcher's "[Ask] filed" line is stale once the ask is settled.
    delivery?.withdraw?.(`ask:${id}:filed`)
  }
  const shareExists = (id: string) =>
    Boolean(options.db.prepare('SELECT 1 FROM shares WHERE id = ?').get(id))

  router
    .add('POST', '/v1/asks', async (req, res) => {
      const request = parseAsk(await readJsonObject(req))
      request.sessionScope = scopeOf(request.session)
      if (request.attach) {
        // Linked where they are, as `tether share` does: nothing is copied.
        const paths = await realPaths(request.attach)
        // Named by its file: in Shared, a question's words would read as still waiting once answered.
        request.share = shares.filesShare(request.session, null, paths, now()).id
      }
      if (request.share && !shareExists(request.share))
        throw new HttpError(400, 'invalid_body', { field: 'share', detail: 'no such share' })
      // The session's name as it was, so the ask still says who asked once the session ends.
      if (request.session && !request.requester) {
        const name = delivery?.nameOf?.(request.session)
        request.requester = name ? clipText(name, ASK_LIMITS.requester) : null
      }
      const at = now()
      asks.prune(at - options.show.retentionDays * 24 * 60 * 60 * 1000)
      let { ask, created, becameBlocking } = asks.add(request, at)
      if (created && ask.session) {
        // Lineage when filed; the launcher hears of it so it relays or closes
        // the ask instead of asking the owner again.
        const launcher = delivery?.launcherOf?.(ask.session) ?? null
        const coordinator = delivery?.coordinatorOf?.(ask.session) ?? null
        if (launcher || coordinator) {
          asks.setLineage(
            ask.id,
            launcher !== ask.session ? launcher : null,
            coordinator !== ask.session ? coordinator : null,
          )
          ask = asks.get(ask.id) as Ask
        }
        if (launcher && launcher !== ask.session) {
          if (delivery?.receiver?.(launcher))
            delivery.wake(
              launcher,
              askFiledLine(
                ask,
                askerName(ask.session as string, delivery),
                delivery.noteMaxChars(),
              ),
              `ask:${ask.id}:filed`,
            )
        }
      }
      if (created || ask.state === 'open') changed(ask, created, becameBlocking)
      sendJson(res, created ? 201 : 200, present(ask))
    })
    .add('GET', '/v1/asks', (_req, res, _params, query) => {
      const session = query.get('session') ?? undefined
      if (session !== undefined && !SESSION.test(session))
        throw new HttpError(400, 'invalid_query', { field: 'session' })
      const requester = query.get('requester') ?? undefined
      const states = (query.get('state') ?? '').split(',').filter(Boolean) as AskState[]
      if (!states.every((state) => STATES.includes(state)))
        throw new HttpError(400, 'invalid_query', { field: 'state' })
      const items = asks.list({ session, requester, states }).map(present)
      sendJson(res, 200, {
        items:
          options.hub && query.get('hosts') === 'all'
            ? options.hub.mergeAsks(items as unknown as Record<string, unknown>[], {
                ...(session ? { session } : {}),
                ...(requester ? { requester } : {}),
                states,
              })
            : items,
      })
    })
    .add('GET', '/v1/asks/:id', (_req, res, params) => {
      sendJson(res, 200, present(requireAsk(params.id)))
    })
    .add('POST', '/v1/asks/:id/answer', async (req, res, params, query) => {
      const body = await readJsonObject(req)
      onlyFields(body, ['option', 'text', 'note', 'files', 'answeredBy'])
      const answeredBy = oneLine(body.answeredBy, 'answeredBy', 254, false)
      const ask = requireAsk(params.id)
      requireRoutine(ask, query.get('routineOnly'))
      if (ask.state !== 'open' && (ask.state !== 'answered' || query.get('openOnly') === '1'))
        throw new HttpError(409, 'ask_closed', { state: ask.state })
      let answer: string | null = null
      if (body.option !== undefined) {
        const index = body.option
        if (
          !Number.isSafeInteger(index) ||
          (index as number) < 0 ||
          (index as number) >= ask.options.length
        )
          throw new HttpError(400, 'invalid_body', { field: 'option' })
        answer = ask.options[index as number] as string
      }
      const text = oneLine(body.text, 'text', ASK_LIMITS.option, false)
      if (text !== null) {
        if (answer !== null)
          throw new HttpError(400, 'invalid_body', { detail: 'give an option or a text, not both' })
        answer = text
      }
      const note = multiLine(body.note, 'note', ASK_LIMITS.note)
      let files: AnswerFile[] = []
      if (body.files !== undefined) {
        if (!ask.wantsFiles && !(Array.isArray(body.files) && body.files.length === 0))
          throw new HttpError(400, 'files_not_requested')
        files = parseAnswerFiles(body.files, ask.wantsFiles?.max ?? 0)
      }
      if (answer === null && note === null && files.length === 0)
        throw new HttpError(400, 'invalid_body', { detail: 'give an answer, a note or files' })
      cancelWake(ask.id, 'answered again')
      let answered = asks.answer(ask.id, { answer, note, files, answeredBy }, now()) as Ask
      // The asker, or its launcher once the asker has ended (worked out now).
      const to = answerTarget(answered, delivery)
      const handedFrom =
        to && answered.session && to !== answered.session
          ? askerName(answered.session, delivery)
          : null
      const wakeId =
        to && delivery
          ? delivery.wake(
              to,
              answerNote(answered, delivery.noteMaxChars(), handedFrom),
              `ask:${ask.id}`,
            )
          : null
      asks.delivered(ask.id, wakeId, to)
      answered = asks.get(ask.id) as Ask
      changed(answered)
      sendJson(res, 200, present(answered))
    })
    .add('POST', '/v1/asks/:id/done', (_req, res, params, query) => {
      const ask = requireAsk(params.id)
      requireRoutine(ask, query.get('routineOnly'))
      if (ask.state === 'done') return sendJson(res, 200, present(ask))
      if (ask.state === 'withdrawn') throw new HttpError(409, 'ask_closed', { state: ask.state })
      cancelWake(ask.id, 'closed as done')
      const closed = asks.close(ask.id, 'done', now()) as Ask
      changed(closed)
      sendJson(res, 200, present(closed))
    })
    .add('POST', '/v1/asks/:id/withdraw', (_req, res, params, query) => {
      const ask = requireAsk(params.id)
      requireRoutine(ask, query.get('routineOnly'))
      if (ask.state === 'withdrawn') return sendJson(res, 200, present(ask))
      if (ask.state === 'done') throw new HttpError(409, 'ask_closed', { state: ask.state })
      cancelWake(ask.id, 'withdrawn')
      const closed = asks.close(ask.id, 'withdrawn', now()) as Ask
      changed(closed)
      sendJson(res, 200, present(closed))
    })
  return (id, session) => {
    const ask = asks.markWaiting(id, session, now())
    if (ask) changed(ask, false, true)
  }
}

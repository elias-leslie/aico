import { createHash, type KeyObject, sign, verify } from 'node:crypto'
import { isIP } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { isGlobalIp } from '@aico/shared/network-address'
import { maskKnownSecrets, maskSecrets } from '@aico/shared/secrets'
import type { ProjectRecordRow } from './db'
import { objectBody, optionalString, requiredString } from './http'
import { milestoneDate, milestoneTitle } from './project-milestones'
import { type RecordProject, signerFor } from './project-record-config'
import { parseContent } from './project-workflows'
import { HttpError } from './tether'

const kinds = [
  'workflow',
  'milestone',
  'review',
  'knowledge',
  'decision',
  'handoff',
  'reference',
  'comment',
  'delivery',
  'incident',
  'message',
  'standard',
  'work',
] as const
export type RecordKind = (typeof kinds)[number]
export const MAX_DOCUMENT = 256 * 1024
const versionPattern = /^[0-9a-f]{64}$/
export const recordId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const invalid = () => new HttpError(422, 'Check the fields and version of this project record.')

export function recordKind(value: unknown): RecordKind {
  const kind = kinds.find((k) => k === value)
  if (!kind) throw invalid()
  return kind
}

export function plainText(text: string) {
  // A commit reference or document hash is not a token.
  const prose = text.replace(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/gi, 'revision')
  if (
    maskKnownSecrets(text) !== text ||
    maskSecrets(prose) !== prose ||
    /<\/?[a-z][^>]*>|<!doctype|\p{Cc}(?<![\n\r\t])|\b(?:data|file|javascript):(?:\/|[a-z])|\b(?:secret|authorization|cookie)\s*[:=]/iu.test(
      text.replace(/<[A-Z]>/g, ''),
    ) ||
    /(?:^|[\s('"=])(?:~\/|\/(?:etc|srv|home|Users|var|private|root|tmp|mnt|opt)\/|[A-Za-z]:\\)|(?:^|[\s/])\.env(?:\b|$)|\S+@\S+\.\S+/im.test(
      text.replace(/\b[\w-]+@\d+\.\d+\.\d+(?=$|[\s,;:!?)\]}])/g, 'version'),
    )
  )
    throw new HttpError(
      422,
      'Remove private details, credentials, local paths and markup before sharing.',
    )
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) safeLink(match[0])
}

function safeLink(text: string) {
  if (!URL.canParse(text)) throw invalid()
  const link = new URL(text)
  if (
    link.protocol !== 'https:' ||
    link.username ||
    link.password ||
    link.search ||
    (link.hash && !/^#L\d+(?:-L\d+)?$/.test(link.hash)) ||
    !link.hostname.includes('.') ||
    /\.(local|localhost|internal|lan)$/i.test(link.hostname) ||
    (isIP(link.hostname) && !isGlobalIp(link.hostname))
  )
    throw new HttpError(
      422,
      'Use an HTTPS team link without credentials or query parameters. Only line number fragments are allowed.',
    )
}

function checkStrings(data: unknown) {
  if (typeof data === 'string') {
    plainText(data)
  } else if (data && typeof data === 'object')
    for (const value of Object.values(data)) checkStrings(value)
}

const fields = [
  'source',
  'assignee',
  'branch',
  'commit',
  'next',
  'blocker',
  'url',
  'revision',
  'status',
  'timeZone',
  'estimate',
  'environment',
  'rollback',
  'deployment',
  'rationale',
  'role',
  'constraint',
  'question',
  'resolution',
  'risk',
  'owner',
  'base',
  'preview',
] as const
const listFields = ['dependencies', 'files', 'checks'] as const

function metadata(input: Record<string, unknown>) {
  const data: Record<string, string | string[]> = {}
  for (const key of fields) {
    const value = optionalString(input, key, { max: 2000 })
    if (value === undefined) continue
    if (key === 'url' || key === 'preview') safeLink(value)
    if ((key === 'commit' || key === 'base') && !/^[a-f\d]{7,64}$/i.test(value)) throw invalid()
    if (key === 'timeZone') {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value })
      } catch {
        throw invalid()
      }
    }
    data[key] = value
  }
  for (const key of listFields) {
    const items = input[key]
    if (items === undefined) continue
    if (
      !Array.isArray(items) ||
      !items.every((item) => typeof item === 'string' && item.trim() && item.length <= 1000)
    )
      throw invalid()
    if (key === 'files' && items.some((item) => /(?:^|\/)\.\.(?:\/|$)|^\/|\\/.test(item)))
      throw invalid()
    data[key] = items
  }
  return data
}

export function recordData(kind: RecordKind, value: unknown) {
  const input = objectBody(value)
  const extra = metadata(input)
  let output: Record<string, unknown>
  if (kind === 'message') {
    const text = requiredString(input, 'text', { max: 4000 }).trim()
    const { files, notify } = input
    if (
      !Array.isArray(files) ||
      files.length > 8 ||
      (!files.length && !text) ||
      !files.every((id) => typeof id === 'string' && recordId.test(id)) ||
      new Set(files).size !== files.length ||
      !Array.isArray(notify) ||
      !notify.every((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(id)) ||
      new Set(notify).size !== notify.length
    )
      throw invalid()
    output = { text, files, notify }
  } else if (kind === 'workflow') {
    output = { ...parseContent(input) }
    // The workflow editor preserves whitespace while typing. The private editor
    // trims these fields on save too. Do not retain hidden editor-only fields.
    const clean = JSON.parse(
      JSON.stringify(input, (_key, v) => (typeof v === 'string' ? v.trim() : v)),
    )
    if (!isDeepStrictEqual(clean, output)) throw invalid()
  } else if (kind === 'milestone') {
    const target = milestoneDate(input, 'target')
    if (
      typeof input.confirmed !== 'boolean' ||
      (input.confirmed && !target) ||
      typeof input.done !== 'boolean'
    )
      throw invalid()
    output = {
      title: milestoneTitle(input),
      target,
      confirmed: input.confirmed,
      done: input.done,
      ...extra,
    }
  } else {
    const title = requiredString(input, 'title', { max: 240 })
    const body = requiredString(input, 'body', { max: 32000 })
    if (!title.trim() || /[\r\n]/.test(title)) throw invalid()
    if (
      kind === 'review' &&
      (!extra.revision ||
        !['needs_review', 'reviewed', 'changes_requested', 'withdrawn'].includes(
          String(extra.status),
        ))
    )
      throw invalid()
    output = {
      title,
      body,
      ...extra,
      ...(input.target !== undefined ? { target: milestoneDate(input, 'target') } : {}),
    }
  }
  // The same allowlist applies to local exports and remote imports, down to the
  // individual diagram positions and branches.
  if (kind !== 'workflow' && !isDeepStrictEqual(input, output)) throw invalid()
  checkStrings(output)
  return output
}

export interface Change {
  schema: 'aico.project.v1'
  project: string
  repo: number
  kind: RecordKind
  id: string
  device: string
  author: string
  at: number
  parents: string[]
  data: ReturnType<typeof recordData> | null
}

export function parentVersions(raw: unknown) {
  if (
    !Array.isArray(raw) ||
    raw.some((v) => typeof v !== 'string' || !versionPattern.test(v)) ||
    new Set(raw).size !== raw.length
  )
    throw invalid()
  return [...raw].sort() as string[]
}

export function decodeChange(document: string): Change {
  return JSON.parse(document).change
}

function row(document: string, state: ProjectRecordRow['state']): ProjectRecordRow {
  if (Buffer.byteLength(document) > MAX_DOCUMENT)
    throw new HttpError(413, 'Use a reference for large documents.')
  return { document, version: createHash('sha256').update(document).digest('hex'), state }
}

export function signedRecord(change: Change, key: KeyObject) {
  if (!recordId.test(change.id)) throw invalid()
  const signature = sign(null, Buffer.from(JSON.stringify(change)), key).toString('base64')
  return row(JSON.stringify({ change, signature }), 'saved')
}

export function verifyRecord(cfg: RecordProject, document: string, version: string, now: number) {
  const entry = row(document, 'applied')
  if (entry.version !== version) throw invalid()
  const { change, signature } = objectBody(JSON.parse(document))
  const data = objectBody(change)
  if (
    data.schema !== 'aico.project.v1' ||
    data.project !== cfg.id ||
    data.repo !== cfg.repoId ||
    typeof data.at !== 'number' ||
    !Number.isSafeInteger(data.at) ||
    data.at < 0 ||
    typeof signature !== 'string'
  )
    throw invalid()
  const kind = recordKind(data.kind)
  const canonical: Change = {
    schema: data.schema,
    project: cfg.id,
    repo: cfg.repoId,
    kind,
    id: requiredString(data, 'id', { pattern: recordId }),
    device: requiredString(data, 'device'),
    author: requiredString(data, 'author'),
    at: data.at,
    parents: parentVersions(data.parents),
    data: data.data === null ? null : recordData(kind, data.data),
  }
  const bytes = Buffer.from(signature, 'base64')
  // Reject alternate encodings of the same signature. A version hashes the
  // whole envelope, so otherwise a replay could produce a spurious conflict.
  if (bytes.length !== 64 || bytes.toString('base64') !== signature) throw invalid()
  const key = signerFor(cfg, canonical.device, canonical.author, now)
  if (
    !key ||
    JSON.stringify({ change: canonical, signature }) !== document ||
    !verify(null, Buffer.from(JSON.stringify(canonical)), key, bytes)
  )
    throw invalid()
  return entry
}

// A signature authenticates a claim, never a grant. Reviewers can update
// only their own assessment of the exact same revision.
export function checkParents(change: Change, versions: Map<string, Change>) {
  if (
    (change.kind === 'message' && change.parents.length) ||
    (!change.parents.length && change.data === null)
  )
    throw invalid()
  for (const version of change.parents) {
    const prior = versions.get(version)
    if (!prior || prior.kind !== change.kind || prior.id !== change.id) throw invalid()
    if (change.kind === 'review') {
      if (
        change.author !== prior.author ||
        (change.data && objectBody(change.data).revision !== objectBody(prior.data).revision)
      )
        throw invalid()
    }
  }
}

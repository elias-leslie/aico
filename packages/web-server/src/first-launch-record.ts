// This file also runs in the operator tool with Node's TypeScript support.
import { createHash, type KeyObject, verify } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { join } from 'node:path'

const project = 'seeyousunday'
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const hash = /^[a-f0-9]{64}$/
const version = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const stale = () => new Error('Invalid first launch record.')
function objectBody(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw stale()
  return input as Record<string, unknown>
}

// These are the only public changes covered by a first launch decision.
// The hub records intent. It has no deployment, routing or DNS operation here.
export const launchMinutes = 10
const launch = {
  preview: 'https://launch.seeyousunday.com/',
  canonical: 'https://seeyousunday.com/',
  www: 'https://www.seeyousunday.com/',
  site: 'seeyousunday-production',
  directory: 'seeyousunday-production-directory',
  scope: `Approval authorizes immediate launch. Work must start within ${launchMinutes} minutes of approval. Move only these two web addresses from Vercel to the site Worker. Redirect www to the main address, keeping the path and query. Require Access only on /directory/staff. Leave private Review, mail records and all other DNS settings unchanged. If checks fail in the first hour after launch starts, the team can restore today's site at both addresses.`,
}

function readPrivate(file: string): Record<string, unknown> {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) throw stale()
    return objectBody(JSON.parse(readFileSync(fd, 'utf8')))
  } finally {
    closeSync(fd)
  }
}

export function candidate(folder: string) {
  const info = lstatSync(folder)
  if (
    realpathSync(folder) !== folder ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw stale()
  const config = readPrivate(join(folder, 'candidate.json'))
  const field = (key: string, pattern?: RegExp) => {
    const value = config[key]
    if (typeof value !== 'string' || !value.trim() || (pattern && !pattern.test(value)))
      throw stale()
    return value
  }
  const approvers = objectBody(config.approvers)
  const members = Object.entries(approvers)
  if (
    Object.keys(config).length !== 10 ||
    members.length !== 3 ||
    !['elias', 'hunt', 'nate'].every((name) => Object.hasOwn(approvers, name)) ||
    new Set(Object.values(approvers)).size !== 3 ||
    members.some(
      ([, email]) => typeof email !== 'string' || !/^[a-z0-9._+-]+@gmail\.com$/.test(email),
    )
  )
    throw stale()
  const threadId = field('threadId', hash)
  const threadVersion = field('threadVersion', hash)
  const zoneId = field('zoneId', /^[a-f0-9]{32}$/)
  const details = {
    ...launch,
    revision: field('revision', /^[a-f0-9]{40}$/),
    siteVersion: field('siteVersion', version),
    directoryVersion: field('directoryVersion', version),
    emailStatus: field('emailStatus'),
    accessStatus: field('accessStatus'),
    limitations: field('limitations'),
  }
  if (details.siteVersion === details.directoryVersion) throw stale()
  const id = digest([project, threadId, threadVersion, zoneId, details, members.sort()])
  return { id, threadId, threadVersion, zoneId, details, approvers }
}

export function statement(payload: unknown) {
  return Buffer.from(JSON.stringify(['aico:first-launch:v1', project, payload]))
}

type Candidate = ReturnType<typeof candidate>

export function actual(spec: Candidate, signature?: string) {
  const {
    threadId,
    threadVersion,
    zoneId,
    details: { revision, siteVersion, directoryVersion },
  } = spec
  return {
    candidateId: spec.id,
    decisionId: signature && digest(signature),
    threadId,
    threadVersion,
    revision,
    siteVersion,
    directoryVersion,
    zoneId,
  }
}

export function delivery(
  action: 'launch' | 'rollback',
  by: string,
  at: string,
  spec: Candidate,
  signature: string,
) {
  const payload = { action, by, at, ...actual(spec, signature) }
  const bytes = Buffer.from(JSON.stringify(['aico:first-launch:delivery:v1', project, payload]))
  return { payload, bytes }
}

export function decision(folder: string, spec: Candidate, key: KeyObject) {
  const file = join(folder, 'decision.json')
  if (!existsSync(file)) return
  const { payload, signature, proofs } = readPrivate(file)
  const {
    choice,
    by,
    at,
    id,
    threadId,
    threadVersion,
    email,
    candidate: details,
  } = objectBody(payload)
  if (
    id !== spec.id ||
    threadId !== spec.threadId ||
    threadVersion !== spec.threadVersion ||
    digest(details) !== digest(spec.details) ||
    typeof by !== 'string' ||
    !Object.hasOwn(spec.approvers, by) ||
    email !== spec.approvers[by] ||
    (choice !== 'approve' && choice !== 'hold') ||
    typeof at !== 'string' ||
    new Date(at).toISOString() !== at ||
    typeof signature !== 'string' ||
    Buffer.from(signature, 'base64').toString('base64') !== signature ||
    !verify(null, statement(payload), key, Buffer.from(signature, 'base64'))
  )
    throw stale()
  const checked = (action: 'launch' | 'rollback') => {
    const claim = delivery(action, by, at, spec, signature)
    const proof = objectBody(proofs)[action]
    if (typeof proof !== 'string' || !verify(null, claim.bytes, key, Buffer.from(proof, 'base64')))
      throw stale()
    return { payload: claim.payload, signature: proof }
  }
  const verified =
    choice === 'approve' ? { launch: checked('launch'), rollback: checked('rollback') } : undefined
  return { choice, by, at, actual: actual(spec, signature), proofs: verified } as const
}

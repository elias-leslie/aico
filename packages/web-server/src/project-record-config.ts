// A deployment chooses the audience and pins the repository, signers and
// permitted author aliases. Git data can never grant or extend access.
import { createPublicKey, type KeyObject } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fingerprint, loadIdentity, publicKeyOf } from '@aico/fleet/identity'
import { collabGuest } from '@aico/fleet/trust'
import { recordConfigContents } from '@aico/shared/data-dir'
import { validateStateRepoUrl } from './collab-state-sync'
import { objectBody, requiredString } from './http'
import { canAccessProject, type RequestUser, type UserDirectory } from './users'

interface Grant {
  role: 'reader' | 'editor'
  expiresAt?: number
}
interface Member extends Grant {
  author: string
  /** Read the project's published health projection. Team membership alone grants none. */
  status?: true
  /** Signed-in project editors may manage this project's fixed backup readers. */
  backupReaders?: true
  /** Dedicated managed VMs allowed to act through this hub, without their own signer. */
  guests?: string[]
}
interface Device extends Grant {
  id: string
  key: KeyObject
  authors: string[]
  hubUrl?: string
}
export interface RecordProject {
  id: string
  repoUrl: string
  repoId: number
  scope: string
  patLoginName?: string
  githubCli?: { login: string; id: number }
  owner: string
  /** Managed Fleet reader, never an independent records signer. */
  ownerGuest?: string
  devices: Map<string, Device>
  members: Map<string, Member>
}

const alias = /^[a-z0-9][a-z0-9_-]{0,62}$/
const invalid = () => new Error('Check the project records configuration.')

export { recordConfigContents as configContents, recordConfigPath } from '@aico/shared/data-dir'

export function recordIdentity(dataDir: string, name: string) {
  if (!existsSync(join(dataDir, 'fleet-key.pem')) || !existsSync(join(dataDir, 'fleet-cert.pem')))
    throw invalid()
  return loadIdentity(dataDir, name)
}

export function repoKey(url: string) {
  return url
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
}

function grant({ role, expiresAt }: Record<string, unknown>): Grant {
  if (role !== 'reader' && role !== 'editor') throw invalid()
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt))
  )
    throw invalid()
  return { role, expiresAt }
}

export function projectConfig(id: string, input: unknown, local: boolean): RecordProject {
  const data = objectBody(input)
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) throw invalid()
  const repoUrl = validateStateRepoUrl(requiredString(data, 'repoUrl'), { allowLocalRepo: local })
  const repoId = data.repoId
  if (!repoUrl || typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || repoId < 1)
    throw invalid()
  const devices = new Map<string, Device>()
  const members = new Map<string, Member>()
  const keys = new Set<string>()
  for (const [device, raw] of Object.entries(objectBody(data.devices))) {
    const entry = objectBody(raw)
    const encoded = requiredString(entry, 'publicKey')
    const key = createPublicKey({
      key: Buffer.from(encoded, 'base64'),
      type: 'spki',
      format: 'der',
    })
    const authors = entry.authors
    if (
      !alias.test(device) ||
      keys.has(encoded) ||
      publicKeyOf(key) !== encoded ||
      !Array.isArray(authors) ||
      !authors.every((a) => typeof a === 'string' && alias.test(a))
    )
      throw invalid()
    const hubUrl = entry.hubUrl
    if (hubUrl !== undefined) {
      if (typeof hubUrl !== 'string') throw invalid()
      const url = new URL(hubUrl)
      if (url.protocol !== 'https:' || url.origin !== hubUrl || url.username || url.password)
        throw invalid()
    }
    keys.add(encoded)
    devices.set(device, { ...grant(entry), id: fingerprint(encoded), key, authors, hubUrl })
  }
  const owner = requiredString(data, 'owner', { pattern: alias })
  const ownerGuest = data.ownerGuest
  if (
    ownerGuest !== undefined &&
    (typeof ownerGuest !== 'string' || !collabGuest.test(ownerGuest) || devices.has(ownerGuest))
  )
    throw invalid()
  const authors = new Set([owner])
  const reserved = new Set(ownerGuest ? [ownerGuest] : [])
  for (const [email, raw] of Object.entries(objectBody(data.members))) {
    const entry = objectBody(raw)
    const author = requiredString(entry, 'author', { pattern: alias })
    if (!email.includes('@') || email !== email.toLowerCase() || authors.has(author))
      throw invalid()
    authors.add(author)
    const guests = entry.guests
    if (guests !== undefined) {
      if (!Array.isArray(guests)) throw invalid()
      for (const peer of guests) {
        if (
          typeof peer !== 'string' ||
          !collabGuest.test(peer) ||
          devices.has(peer) ||
          reserved.has(peer)
        )
          throw invalid()
        reserved.add(peer)
      }
    }
    members.set(email, {
      ...grant(entry),
      author,
      ...(guests && { guests }),
      ...(entry.status === true && { status: true }),
      ...(entry.backupReaders === true && { backupReaders: true }),
    })
  }
  const github = data.githubCli === undefined ? undefined : objectBody(data.githubCli)
  if (
    github &&
    (data.patLoginName !== undefined ||
      typeof github.id !== 'number' ||
      !Number.isSafeInteger(github.id) ||
      github.id < 1)
  )
    throw invalid()
  return {
    id,
    repoId,
    repoUrl,
    scope: id + ':' + repoId,
    owner,
    ...(ownerGuest && { ownerGuest }),
    devices,
    members,
    ...(github
      ? {
          githubCli: {
            login: requiredString(github, 'login', { pattern: /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/ }),
            id: Number(github.id),
          },
        }
      : {
          patLoginName: requiredString(data, 'patLoginName', {
            pattern: /^[a-z0-9][a-z0-9._-]{0,79}$/i,
          }),
        }),
  }
}

export function recordProjects(path: string, local = false) {
  const raw = recordConfigContents(path)
  return parseRecordProjects(raw === undefined ? { projects: {} } : JSON.parse(raw), local)
}

export function parseRecordProjects(input: unknown, local = false) {
  const projects = new Map<string, RecordProject>()
  const root = objectBody(input)
  if (!root.projects) throw invalid()
  const names = new Set<string>()
  const ids = new Set<number>()
  for (const [id, raw] of Object.entries(objectBody(root.projects))) {
    const cfg = projectConfig(id, raw, local)
    const name = repoKey(cfg.repoUrl)
    if (names.has(name) || ids.has(cfg.repoId)) throw invalid()
    names.add(name)
    ids.add(cfg.repoId)
    projects.set(id, cfg)
  }
  return projects
}

export function active(grant: Grant | undefined, now: number): grant is Grant {
  return !!grant && (grant.expiresAt === undefined || grant.expiresAt > now)
}

export function signerFor(project: RecordProject, device: string, author: string, now: number) {
  const signer = [...project.devices.values()].find((entry) => entry.id === device)
  if (active(signer, now) && signer.role === 'editor' && signer.authors.includes(author))
    return signer.key
}

export function memberFor(
  project: RecordProject,
  user: RequestUser | undefined,
  directory: UserDirectory,
  now: number,
) {
  if (!user || user.role === 'owner') return { author: project.owner, role: 'editor' as const }
  if (
    !user.multiUser ||
    !user.email ||
    user.mode !== 'cloudflare-access' ||
    !canAccessProject(user, project.id)
  )
    return
  const member = project.members.get(user.email.toLowerCase())
  const identity = directory.resolve({ viaCloudflare: true, email: user.email })
  if (
    !active(member, now) ||
    !identity.ok ||
    identity.user.role !== 'collaborator' ||
    !canAccessProject(identity.user, project.id)
  )
    return
  return member
}

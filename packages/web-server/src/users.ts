// Deployment-configured users for multi-user (Collab Aico) hubs.
//
// Absence of users.json leaves Aico in its single-owner mode (exact existing
// behavior on personal workstations). When configured, every Cloudflare Access
// request must carry a verified email matching an allowlisted user; local
// loopback requests resolve to this hub's owner.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AccessIdentity } from './access'

export type UserRole = 'owner' | 'collaborator'

export interface UserPermissions {
  /** 'all' = current and future projects; string[] = allowlisted project IDs only. */
  projects: 'all' | string[]
  /** 'all' = any host in the fleet; string[] = allowlisted hostnames only. */
  hosts?: 'all' | string[]
  /** Allow switching from watch mode to interactive input on this hub. */
  interactiveTerminals: boolean
  /** Allow starting and stopping test-server previews on this hub. */
  managePreviews: boolean
  /** Allow pairing/connecting their own peer hub. */
  linkPeerHub: boolean
}

export type ResolvedUserPermissions = UserPermissions & { hosts: 'all' | string[] }

export interface UserRecord {
  email: string
  name: string
  role: UserRole
  permissions?: UserPermissions
}

export interface UsersConfig {
  users: UserRecord[]
}

export interface RequestUser {
  email: string | null
  name: string
  role: UserRole
  mode: 'local' | 'cloudflare-access'
  multiUser: boolean
  permissions: UserPermissions
}

export type UserRefusal = 'user_not_allowed'

export type UserResolution = { ok: true; user: RequestUser } | { ok: false; refusal: UserRefusal }

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

const FULL_PERMISSIONS: ResolvedUserPermissions = Object.freeze({
  projects: 'all',
  hosts: 'all',
  interactiveTerminals: true,
  managePreviews: true,
  linkPeerHub: true,
})

/** Normalize optional user permissions with full-access defaults for owners and backward-compatible defaults. */
export function resolvePermissions(
  role: UserRole,
  raw?: Partial<UserPermissions> | null,
): ResolvedUserPermissions {
  if (role === 'owner' || !raw) {
    return {
      projects: 'all',
      hosts: 'all',
      interactiveTerminals: true,
      managePreviews: true,
      linkPeerHub: true,
    }
  }
  const projects =
    raw.projects === 'all' || raw.projects === undefined
      ? 'all'
      : [...new Set(raw.projects.map((p) => p.trim().toLowerCase()).filter(Boolean))]
  const hosts =
    raw.hosts === 'all' || raw.hosts === undefined
      ? 'all'
      : [...new Set(raw.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))]
  return {
    projects,
    hosts,
    interactiveTerminals: raw.interactiveTerminals ?? true,
    managePreviews: raw.managePreviews ?? true,
    linkPeerHub: raw.linkPeerHub ?? true,
  }
}

/** True when `user` is allowed to see and interact with `projectId` (null/empty = ad-hoc). */
export function canAccessProject(
  user: RequestUser | undefined,
  projectId: string | null | undefined,
): boolean {
  if (!user?.multiUser || user.role === 'owner' || !user.permissions) return true
  if (user.permissions.projects === 'all') return true
  if (!projectId) return false
  const needle = projectId.trim().toLowerCase()
  if (!needle) return false
  return user.permissions.projects.some((id) => id.toLowerCase() === needle)
}

/** True when `user` is allowed to access sessions, terminals, or files on `host` (null/empty = `localHostName`). */
export function canAccessHost(
  user: RequestUser | undefined,
  host: string | null | undefined,
  localHostName?: string,
): boolean {
  if (!user || !user.multiUser || user.role === 'owner' || !user.permissions) return true
  if (user.permissions.hosts === undefined || user.permissions.hosts === 'all') return true
  const effective = (host?.trim() || localHostName?.trim() || '').toLowerCase()
  if (!effective) return false
  return user.permissions.hosts.some((h) => h.toLowerCase() === effective)
}

function parsePermissions(
  path: string,
  email: string,
  role: UserRole,
  raw: unknown,
): ResolvedUserPermissions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${path}: user ${email} permissions must be an object`)
  const obj = raw as Record<string, unknown>
  let projects: 'all' | string[] = 'all'
  if (obj.projects !== undefined && obj.projects !== 'all') {
    if (!Array.isArray(obj.projects))
      throw new Error(`${path}: user ${email} permissions.projects must be "all" or string[]`)
    projects = []
    for (const item of obj.projects) {
      if (typeof item !== 'string' || !PROJECT_ID_PATTERN.test(item.trim().toLowerCase()))
        throw new Error(`${path}: user ${email} has invalid project id "${String(item)}"`)
      projects.push(item.trim().toLowerCase())
    }
  }
  let hosts: 'all' | string[] = 'all'
  if (obj.hosts !== undefined && obj.hosts !== 'all') {
    if (!Array.isArray(obj.hosts))
      throw new Error(`${path}: user ${email} permissions.hosts must be "all" or string[]`)
    hosts = []
    for (const item of obj.hosts) {
      if (typeof item !== 'string' || !HOST_NAME_PATTERN.test(item.trim().toLowerCase()))
        throw new Error(`${path}: user ${email} has invalid host "${String(item)}"`)
      hosts.push(item.trim().toLowerCase())
    }
  }
  const boolOrDefault = (key: string): boolean => {
    const val = obj[key]
    if (val === undefined) return true
    if (typeof val !== 'boolean')
      throw new Error(`${path}: user ${email} permissions.${key} must be boolean`)
    return val
  }
  return resolvePermissions(role, {
    projects,
    hosts,
    interactiveTerminals: boolOrDefault('interactiveTerminals'),
    managePreviews: boolOrDefault('managePreviews'),
    linkPeerHub: boolOrDefault('linkPeerHub'),
  })
}

/** Read and validate a users.json file, or return null when the file does not exist. */
export function loadUsersConfig(path: string): UsersConfig | null {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${path} must be a JSON object with a "users" array`)
  const rawUsers = (parsed as { users?: unknown }).users
  if (!Array.isArray(rawUsers) || rawUsers.length === 0)
    throw new Error(`${path} must list at least one user in "users"`)
  const seen = new Set<string>()
  const users: UserRecord[] = []
  for (const entry of rawUsers) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`${path}: each user entry must be an object`)
    const record = entry as Record<string, unknown>
    const email = typeof record.email === 'string' ? record.email.trim().toLowerCase() : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const role = record.role
    if (!EMAIL_PATTERN.test(email)) throw new Error(`${path}: invalid user email "${email}"`)
    if (!name || name.length > 80) throw new Error(`${path}: user ${email} needs a non-empty name`)
    if (role !== 'owner' && role !== 'collaborator')
      throw new Error(`${path}: user ${email} role must be "owner" or "collaborator"`)
    if (seen.has(email)) throw new Error(`${path}: duplicate user email "${email}"`)
    seen.add(email)
    const permissions = parsePermissions(path, email, role, record.permissions)
    users.push(permissions ? { email, name, role, permissions } : { email, name, role })
  }
  if (!users.some((user) => user.role === 'owner'))
    throw new Error(`${path}: at least one user must have role "owner"`)
  return { users }
}

/** Atomically write a validated users.json file with 0600 permissions. */
export function saveUsersConfig(path: string, config: UsersConfig): void {
  if (!config.users.some((u) => u.role === 'owner')) {
    throw new Error('users.json must retain at least one owner')
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

export class UserDirectory {
  private config: UsersConfig | null
  private readonly byEmail = new Map<string, UserRecord>()
  private primaryOwner: UserRecord | null = null

  constructor(config: UsersConfig | null) {
    this.config = config
    this.rebuild()
  }

  private rebuild(): void {
    this.byEmail.clear()
    for (const user of this.config?.users ?? []) {
      this.byEmail.set(user.email.toLowerCase(), user)
    }
    this.primaryOwner = this.config?.users.find((user) => user.role === 'owner') ?? null
  }

  get enabled(): boolean {
    return this.config !== null
  }

  list(): UserRecord[] {
    return (this.config?.users ?? []).map((u) => ({
      email: u.email,
      name: u.name,
      role: u.role,
      permissions: resolvePermissions(u.role, u.permissions),
    }))
  }

  /** Replace the live allowlist in memory (takes effect immediately without restart). */
  replace(config: UsersConfig): void {
    if (!config.users.some((u) => u.role === 'owner')) {
      throw new Error('UserDirectory requires at least one owner')
    }
    this.config = {
      users: config.users.map((u) => ({
        email: u.email.trim().toLowerCase(),
        name: u.name.trim(),
        role: u.role,
        ...(u.role === 'collaborator' && u.permissions
          ? { permissions: resolvePermissions(u.role, u.permissions) }
          : {}),
      })),
    }
    this.rebuild()
  }

  resolve(identity: AccessIdentity, options: { phoneHost?: boolean } = {}): UserResolution {
    if (!this.config || !this.primaryOwner) {
      return {
        ok: true,
        user: {
          email: identity.email,
          name: 'local',
          role: 'owner',
          mode: identity.viaCloudflare ? 'cloudflare-access' : 'local',
          multiUser: false,
          permissions: FULL_PERMISSIONS,
        },
      }
    }
    if (!identity.viaCloudflare) {
      return {
        ok: true,
        user: {
          email: this.primaryOwner.email,
          name: this.primaryOwner.name,
          role: 'owner',
          mode: 'local',
          multiUser: true,
          permissions: FULL_PERMISSIONS,
        },
      }
    }
    if (options.phoneHost && !identity.email) {
      // Phone-host requests are gated by guard.phoneHosts + a Cloudflare Access service token
      // (which carries no email claim) and may only reach /api/app/* routes.
      return {
        ok: true,
        user: {
          email: this.primaryOwner.email,
          name: this.primaryOwner.name,
          role: 'owner',
          mode: 'cloudflare-access',
          multiUser: true,
          permissions: FULL_PERMISSIONS,
        },
      }
    }
    const matched = identity.email ? this.byEmail.get(identity.email.toLowerCase()) : undefined
    if (!matched) return { ok: false, refusal: 'user_not_allowed' }
    return {
      ok: true,
      user: {
        email: matched.email,
        name: matched.name,
        role: matched.role,
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: resolvePermissions(matched.role, matched.permissions),
      },
    }
  }
}

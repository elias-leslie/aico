// Deployment-configured users for multi-user (Collab Aico) hubs.
//
// A fresh hub without users.json defaults to single-owner mode.
// On shared hubs every Cloudflare Access
// request must carry a verified email matching an allowlisted user; local
// loopback requests resolve to this hub's owner.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AccessIdentity } from './access'

export type UserRole = 'owner' | 'collaborator'

export type SessionVisibility = 'hidden' | 'watch' | 'join'

/**
 * Personal/primary hosts where local shells run as the hub owner with access to
 * personal data (home, notes.db, notify.db, Logins, sudo). Collaborators may NEVER
 * interactively join, spawn, or mutate sessions on these hosts (OS boundary invariant).
 */
export const PERSONAL_WORKSTATION_HOSTS: ReadonlySet<string> = new Set([
  'davion-sidarli',
  'davion-gem',
  'aico',
])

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
  /** Allow reading `/api/changes`, `/api/changes/diff`, and `/api/changes/fetch`. */
  viewChanges?: boolean
  /** Allow writing review markers via `POST /api/changes/review`. */
  reviewChanges?: boolean
  /** Default visibility of hub-owner sessions on this hub (`'hidden'` by default). */
  yourSessions?: SessionVisibility
  /** Per-project visibility overrides for `yourSessions`, keyed by lowercase project id. */
  yourSessionsByProject?: Record<string, SessionVisibility>
}

export interface ResolvedUserPermissions {
  projects: 'all' | string[]
  hosts: 'all' | string[]
  interactiveTerminals: boolean
  managePreviews: boolean
  linkPeerHub: boolean
  viewChanges: boolean
  reviewChanges: boolean
  yourSessions: SessionVisibility
  yourSessionsByProject: Record<string, SessionVisibility>
}

export interface InteractiveHostBoundary {
  localHostName?: string
  /**
   * Explicitly mark whether local sessions on this hub allow interactive collaborator
   * shells. Personal workstation hosts (`PERSONAL_WORKSTATION_HOSTS`) can never be enabled.
   * When omitted, only dedicated collab hubs (`collab-*`) allow local interactive collab.
   */
  allowLocalInteractiveCollab?: boolean
}

export interface UserRecord {
  email: string
  name: string
  role: UserRole
  permissions?: UserPermissions
}

export interface UsersConfig {
  users: UserRecord[]
  /** Fleet host name → only collaborator allowed to use this VM. Never grants access by itself. */
  dedicatedHosts?: Readonly<Record<string, string>>
}

export interface RequestUser {
  email: string | null
  name: string
  role: UserRole
  mode: 'local' | 'cloudflare-access'
  multiUser: boolean
  permissions: UserPermissions
  /** Server-side exclusions from this user's grants. Never send another user's email to clients. */
  excludedHosts?: ReadonlySet<string>
}

export type UserRefusal = 'user_not_allowed'

export type UserResolution = { ok: true; user: RequestUser } | { ok: false; refusal: UserRefusal }

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function isSessionVisibility(value: unknown): value is SessionVisibility {
  return value === 'hidden' || value === 'watch' || value === 'join'
}

const FULL_PERMISSIONS: ResolvedUserPermissions = Object.freeze({
  projects: 'all',
  hosts: 'all',
  interactiveTerminals: true,
  managePreviews: true,
  linkPeerHub: true,
  viewChanges: true,
  reviewChanges: true,
  yourSessions: 'join',
  yourSessionsByProject: Object.freeze({}),
})

function emptyCollaboratorPermissions(): ResolvedUserPermissions {
  return {
    projects: [],
    hosts: [],
    interactiveTerminals: false,
    managePreviews: false,
    linkPeerHub: false,
    viewChanges: false,
    reviewChanges: false,
    yourSessions: 'hidden',
    yourSessionsByProject: {},
  }
}

function normalizeVisibilityMap(raw: unknown): Record<string, SessionVisibility> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, SessionVisibility> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase()
    if (!normalized || !PROJECT_ID_PATTERN.test(normalized)) continue
    if (isSessionVisibility(value)) out[normalized] = value
  }
  return out
}

/**
 * Normalize user permissions. Owners always receive full permissions. Collaborators
 * fail closed: missing permission blocks or omitted flags grant nothing (`[]`, `false`,
 * `'hidden'`).
 */
export function resolvePermissions(
  role: UserRole,
  raw?: Partial<UserPermissions> | null,
): ResolvedUserPermissions {
  if (role === 'owner') {
    return {
      ...FULL_PERMISSIONS,
      yourSessionsByProject: {},
    }
  }
  if (!raw) return emptyCollaboratorPermissions()
  const projects =
    raw.projects === 'all'
      ? 'all'
      : Array.isArray(raw.projects)
        ? [...new Set(raw.projects.map((p) => p.trim().toLowerCase()).filter(Boolean))]
        : []
  const hosts =
    raw.hosts === 'all'
      ? 'all'
      : Array.isArray(raw.hosts)
        ? [...new Set(raw.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))]
        : []
  return {
    projects,
    hosts,
    interactiveTerminals: raw.interactiveTerminals === true,
    managePreviews: raw.managePreviews === true,
    linkPeerHub: raw.linkPeerHub === true,
    viewChanges: raw.viewChanges === true,
    reviewChanges: raw.reviewChanges === true,
    yourSessions: isSessionVisibility(raw.yourSessions) ? raw.yourSessions : 'hidden',
    yourSessionsByProject: normalizeVisibilityMap(raw.yourSessionsByProject),
  }
}

/** True when `user` is allowed to see and interact with `projectId` (null/empty = ad-hoc). */
export function canAccessProject(
  user: RequestUser | undefined,
  projectId: string | null | undefined,
): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  if (!user.permissions) return false
  if (user.permissions.projects === 'all') return true
  if (!Array.isArray(user.permissions.projects)) return false
  if (!projectId) return false
  const needle = projectId.trim().toLowerCase()
  if (!needle) return false
  return user.permissions.projects.some((id) => id.toLowerCase() === needle)
}

/** Project sharing or an unrestricted host grant cannot override another person's dedicated VM. */
export function isReservedForAnother(
  user: RequestUser | undefined,
  host: string | null | undefined,
  localHostName?: string,
): boolean {
  if (!user?.multiUser || user.role === 'owner' || !user.excludedHosts?.size) return false
  const name = host?.trim().toLowerCase()
  const effective = !name || name === 'local' ? localHostName?.trim().toLowerCase() : name
  return !!effective && user.excludedHosts.has(effective)
}

/** True when `user` is allowed to access sessions, terminals, or files on `host` (null/empty = `localHostName`). */
export function canAccessHost(
  user: RequestUser | undefined,
  host: string | null | undefined,
  localHostName?: string,
): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  if (!user.permissions || isReservedForAnother(user, host, localHostName)) return false
  if (user.permissions.hosts === 'all') return true
  if (!Array.isArray(user.permissions.hosts)) return false
  const effective = (host?.trim() || localHostName?.trim() || '').toLowerCase()
  if (!effective) return false
  return user.permissions.hosts.some((h) => h.toLowerCase() === effective)
}

/** True when `host` (or `localHostName` when local) is a personal workstation/primary infrastructure host. */
export function isPersonalWorkstationHost(
  host: string | null | undefined,
  localHostName?: string,
): boolean {
  const effective = (host?.trim() || localHostName?.trim() || '').toLowerCase()
  return Boolean(effective && PERSONAL_WORKSTATION_HOSTS.has(effective))
}

/**
 * Standing permissions never allow interactive access on personal workstations
 * or local hubs without collab shells. SessionControl can separately authorize
 * input on one named run, never creation or management on the host.
 */
export function canCollaboratorInteractOnHost(
  user: RequestUser | undefined,
  host: string | null | undefined,
  boundary: InteractiveHostBoundary = {},
): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  if (isReservedForAnother(user, host, boundary.localHostName)) return false
  const trimmedHost = host?.trim().toLowerCase() || ''
  const trimmedLocal = boundary.localHostName?.trim().toLowerCase() || ''
  const effective = trimmedHost || trimmedLocal
  if (effective && PERSONAL_WORKSTATION_HOSTS.has(effective)) return false
  const isLocal = !trimmedHost || (Boolean(trimmedLocal) && trimmedHost === trimmedLocal)
  if (isLocal) {
    if (boundary.allowLocalInteractiveCollab === false) return false
    if (boundary.allowLocalInteractiveCollab === true) return true
    return Boolean(trimmedLocal?.startsWith('collab-'))
  }
  return true
}

/** Effective directional visibility of hub-owner sessions for `user` on `projectId`. */
export function sessionVisibilityFor(
  user: RequestUser | undefined,
  projectId: string | null | undefined,
): SessionVisibility {
  if (!user?.multiUser || user.role === 'owner') return 'join'
  if (!user.permissions) return 'hidden'
  if (projectId) {
    const key = projectId.trim().toLowerCase()
    const override = user.permissions.yourSessionsByProject?.[key]
    if (isSessionVisibility(override)) return override
  }
  return isSessionVisibility(user.permissions.yourSessions)
    ? user.permissions.yourSessions
    : 'hidden'
}

/** True when `sessionOwnerEmail` matches `user.email`. */
export function isOwnSession(
  user: RequestUser | undefined,
  sessionOwnerEmail: string | null | undefined,
): boolean {
  return Boolean(
    user?.email &&
      sessionOwnerEmail &&
      user.email.trim().toLowerCase() === sessionOwnerEmail.trim().toLowerCase(),
  )
}

/** How a visible terminal opens. Other people's sessions always start in Watch.
 * A Join grant is specific to this run. Recheck it at attach and on every input. */
export function terminalInputAccess(
  user: RequestUser | undefined,
  session: { project_id?: string | null; owner_email?: string | null },
  hostAllowsInteractive: boolean,
  temporary: boolean,
): 'type' | 'join' | 'watch' {
  const collaborator = user?.multiUser && user.role !== 'owner'
  const own = isOwnSession(user, session.owner_email)
  if (collaborator && !temporary) {
    if (!hostAllowsInteractive || user.permissions?.interactiveTerminals !== true) return 'watch'
    if (!own && sessionVisibilityFor(user, session.project_id) !== 'join') return 'watch'
  }
  return user?.multiUser && user.email && (session.owner_email ? !own : collaborator)
    ? 'join'
    : 'type'
}

/**
 * True when `user` may see a session (in lists, direct GET, or WS attach).
 * Collaborators see their own regular sessions (within granted project/host);
 * owner/other sessions require `yourSessions !== 'hidden'` for that project.
 */
export function canViewSession(
  user: RequestUser | undefined,
  projectId: string | null | undefined,
  sessionOwnerEmail: string | null | undefined,
  machineScoped = false,
): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  if (!canAccessProject(user, projectId)) return false
  if (
    (!machineScoped || user.permissions.interactiveTerminals) &&
    isOwnSession(user, sessionOwnerEmail)
  )
    return true
  return sessionVisibilityFor(user, projectId) !== 'hidden'
}

/** True when `user` may read `/api/changes`, `/api/changes/diff`, and `/api/changes/fetch`. */
export function canViewChanges(user: RequestUser | undefined): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  return user.permissions?.viewChanges === true
}

/** True when `user` may write review markers via `POST /api/changes/review`. */
export function canReviewChanges(user: RequestUser | undefined): boolean {
  if (!user?.multiUser || user.role === 'owner') return true
  return user.permissions?.reviewChanges === true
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
  let projects: 'all' | string[] = []
  if (obj.projects === 'all') {
    projects = 'all'
  } else if (obj.projects !== undefined) {
    if (!Array.isArray(obj.projects))
      throw new Error(`${path}: user ${email} permissions.projects must be "all" or string[]`)
    projects = []
    for (const item of obj.projects) {
      if (typeof item !== 'string' || !PROJECT_ID_PATTERN.test(item.trim().toLowerCase()))
        throw new Error(`${path}: user ${email} has invalid project id "${String(item)}"`)
      projects.push(item.trim().toLowerCase())
    }
  }
  let hosts: 'all' | string[] = []
  if (obj.hosts === 'all') {
    hosts = 'all'
  } else if (obj.hosts !== undefined) {
    if (!Array.isArray(obj.hosts))
      throw new Error(`${path}: user ${email} permissions.hosts must be "all" or string[]`)
    hosts = []
    for (const item of obj.hosts) {
      if (typeof item !== 'string' || !HOST_NAME_PATTERN.test(item.trim().toLowerCase()))
        throw new Error(`${path}: user ${email} has invalid host "${String(item)}"`)
      hosts.push(item.trim().toLowerCase())
    }
  }
  const boolOrFalse = (key: string): boolean => {
    const val = obj[key]
    if (val === undefined) return false
    if (typeof val !== 'boolean')
      throw new Error(`${path}: user ${email} permissions.${key} must be boolean`)
    return val
  }
  let yourSessions: SessionVisibility = 'hidden'
  if (obj.yourSessions !== undefined) {
    if (!isSessionVisibility(obj.yourSessions)) {
      throw new Error(
        `${path}: user ${email} permissions.yourSessions must be "hidden", "watch", or "join"`,
      )
    }
    yourSessions = obj.yourSessions
  }
  const yourSessionsByProject: Record<string, SessionVisibility> = {}
  if (obj.yourSessionsByProject !== undefined) {
    if (
      !obj.yourSessionsByProject ||
      typeof obj.yourSessionsByProject !== 'object' ||
      Array.isArray(obj.yourSessionsByProject)
    ) {
      throw new Error(`${path}: user ${email} permissions.yourSessionsByProject must be an object`)
    }
    for (const [proj, vis] of Object.entries(
      obj.yourSessionsByProject as Record<string, unknown>,
    )) {
      const normalized = proj.trim().toLowerCase()
      if (!PROJECT_ID_PATTERN.test(normalized)) {
        throw new Error(
          `${path}: user ${email} permissions.yourSessionsByProject has invalid project id "${proj}"`,
        )
      }
      if (!isSessionVisibility(vis)) {
        throw new Error(
          `${path}: user ${email} permissions.yourSessionsByProject.${proj} must be "hidden", "watch", or "join"`,
        )
      }
      yourSessionsByProject[normalized] = vis
    }
  }
  return resolvePermissions(role, {
    projects,
    hosts,
    interactiveTerminals: boolOrFalse('interactiveTerminals'),
    managePreviews: boolOrFalse('managePreviews'),
    linkPeerHub: boolOrFalse('linkPeerHub'),
    viewChanges: boolOrFalse('viewChanges'),
    reviewChanges: boolOrFalse('reviewChanges'),
    yourSessions,
    yourSessionsByProject,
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
  const rawHosts = (parsed as { dedicatedHosts?: unknown }).dedicatedHosts
  if (rawHosts === undefined) return { users }
  if (!rawHosts || typeof rawHosts !== 'object' || Array.isArray(rawHosts))
    throw new Error(`${path}: dedicatedHosts must map host names to collaborator emails`)
  const dedicatedHosts: Record<string, string> = {}
  for (const [rawHost, rawEmail] of Object.entries(rawHosts)) {
    const host = rawHost.trim().toLowerCase()
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : ''
    if (!HOST_NAME_PATTERN.test(host) || host === 'local' || Object.hasOwn(dedicatedHosts, host))
      throw new Error(`${path}: invalid or duplicate dedicated host "${host}"`)
    if (!EMAIL_PATTERN.test(email)) throw new Error(`${path}: invalid dedicated host email`)
    // Keep the reservation even after revocation. The VM may retain the departing user's logins.
    dedicatedHosts[host] = email
  }
  return { users, dedicatedHosts }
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

  constructor(
    config: UsersConfig | null,
    private readonly requireDirectory = false,
  ) {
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

  get dedicatedHosts(): Readonly<Record<string, string>> {
    return this.config?.dedicatedHosts ?? {}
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
      dedicatedHosts: config.dedicatedHosts,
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
      if (this.requireDirectory && identity.viaCloudflare)
        return { ok: false, refusal: 'user_not_allowed' }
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
    const excluded = Object.entries(this.dedicatedHosts)
      .filter(([, email]) => matched.role !== 'owner' && email !== matched.email.toLowerCase())
      .map(([host]) => host)
    return {
      ok: true,
      user: {
        email: matched.email,
        name: matched.name,
        role: matched.role,
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: resolvePermissions(matched.role, matched.permissions),
        ...(excluded.length && { excludedHosts: new Set(excluded) }),
      },
    }
  }
}

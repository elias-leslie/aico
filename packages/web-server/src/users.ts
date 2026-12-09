// Deployment-configured users for multi-user (Collab Aico) hubs.
//
// Absence of users.json leaves Aico in its single-owner mode (exact existing
// behavior on personal workstations). When configured, every Cloudflare Access
// request must carry a verified email matching an allowlisted user; local
// loopback requests resolve to this hub's owner.

import { readFileSync } from 'node:fs'
import type { AccessIdentity } from './access'

export type UserRole = 'owner' | 'collaborator'

export interface UserRecord {
  email: string
  name: string
  role: UserRole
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
}

export type UserRefusal = 'user_not_allowed'

export type UserResolution = { ok: true; user: RequestUser } | { ok: false; refusal: UserRefusal }

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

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
    users.push({ email, name, role })
  }
  if (!users.some((user) => user.role === 'owner'))
    throw new Error(`${path}: at least one user must have role "owner"`)
  return { users }
}

export class UserDirectory {
  private readonly byEmail = new Map<string, UserRecord>()
  private readonly primaryOwner: UserRecord | null

  constructor(private readonly config: UsersConfig | null) {
    for (const user of config?.users ?? []) this.byEmail.set(user.email.toLowerCase(), user)
    this.primaryOwner = config?.users.find((user) => user.role === 'owner') ?? null
  }

  get enabled(): boolean {
    return this.config !== null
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
      },
    }
  }
}

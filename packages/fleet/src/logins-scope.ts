import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Fail-closed project, collaborator, and ownerEmail scoping for Logins.
//
// An unscoped login (omitted or empty `projects`) is a personal login: the hub owner
// and the owner's own local non-collaborator agents on a personal hub keep unrestricted
// access, while collaborators and project-scoped access queries get ZERO access to
// unscoped logins (never "all projects").

const LOGIN_PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/
const LOGIN_OWNER_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface LoginScopeTarget {
  projects?: string[]
  ownerEmail?: string
  localOnly?: boolean
}

export interface LoginScopeCaller {
  project?: string
  userEmail?: string
  collaborator?: boolean
  personalOwnerAgent?: boolean
  owner?: boolean
}

export interface LoginScopePatch {
  projects?: string[] | null
  ownerEmail?: string | null
  localOnly?: boolean
}

export interface LoginScopeGap {
  kind: 'project' | 'owner'
  value: string
}

/** Normalized lowercase project allowlist (empty when omitted/unscoped). */
function normalizeLoginProjects(projects: readonly string[] | undefined): string[] {
  if (!Array.isArray(projects) || projects.length === 0) return []
  return [...new Set(projects.map((p) => p.trim().toLowerCase()).filter(Boolean))]
}

/** True when `entry` explicitly allows `project` (omitted/empty `projects` grants zero projects). */
export function matchesProjectScope(entry: LoginScopeTarget, project: string): boolean {
  const needle = project.trim().toLowerCase()
  if (!needle) return false
  return normalizeLoginProjects(entry.projects).includes(needle)
}

/**
 * Evaluate project and ownerEmail/localOnly gaps for `caller` against `entry`.
 *
 * Rules:
 * - `caller.owner === true` always bypasses scope gaps on their own hub.
 * - If `entry.projects` is non-empty, non-owner callers must supply a matching `caller.project`.
 * - If `entry.projects` is omitted/empty, collaborators (`caller.collaborator === true`) and
 *   project queries are denied (fail closed: zero projects).
 * - Personal-hub local agents (even with an active project) may still access
 *   unscoped logins on their own hub unless blocked by `localOnly` + `ownerEmail`.
 */
export function evaluateLoginScopeGaps(
  entry: LoginScopeTarget,
  caller: LoginScopeCaller,
): LoginScopeGap[] {
  if (caller.owner) return []
  const gaps: LoginScopeGap[] = []
  const projects = normalizeLoginProjects(entry.projects)
  const callerProject = caller.project?.trim().toLowerCase() || ''

  if (projects.length > 0) {
    if (!callerProject || !projects.includes(callerProject)) {
      gaps.push({ kind: 'project', value: callerProject || '(none)' })
    }
  } else if (caller.collaborator === true || (callerProject !== '' && !caller.personalOwnerAgent)) {
    gaps.push({ kind: 'project', value: callerProject || '(none)' })
  }

  const callerEmail = caller.userEmail?.trim().toLowerCase() || ''
  if (caller.collaborator === true && !callerEmail) {
    gaps.push({ kind: 'owner', value: '(unknown)' })
  }

  if (entry.localOnly && entry.ownerEmail) {
    const ownerEmail = entry.ownerEmail.trim().toLowerCase()
    if ((callerEmail || caller.personalOwnerAgent) && callerEmail !== ownerEmail) {
      gaps.push({ kind: 'owner', value: callerEmail || '(unknown)' })
    }
  }

  return gaps
}

/** Plain-words refusal detail for a `project` or `owner` gap. */
export function formatScopeGap(gap: LoginScopeGap, entry: LoginScopeTarget): string {
  if (gap.kind === 'owner') {
    if (gap.value === '(unknown)' && !entry.ownerEmail) return 'collaborator identity is unresolved'
    return `owned by ${entry.ownerEmail ?? 'another user'}`
  }
  const projects = normalizeLoginProjects(entry.projects)
  return projects.length > 0
    ? `project ${gap.value} is not allowed (scoped to ${projects.join(', ')})`
    : `project ${gap.value} is not allowed (login is not scoped to any project)`
}

/** Validate and apply a scope patch in place; returns audit change descriptions. */
export function applyLoginScopePatch(
  entry: LoginScopeTarget,
  scope: LoginScopePatch,
  fail: (message: string) => never,
): string[] {
  const changes: string[] = []
  if (scope.projects !== undefined) {
    if (scope.projects === null || scope.projects.length === 0) {
      delete entry.projects
      changes.push('projects none')
    } else {
      const clean = [...new Set(scope.projects.map((p) => p.trim().toLowerCase()))]
      if (clean.some((p) => !LOGIN_PROJECT_ID.test(p))) fail('Invalid project id in login scope')
      entry.projects = clean
      changes.push(`projects ${clean.join(',')}`)
    }
  }
  if (scope.ownerEmail !== undefined) {
    if (scope.ownerEmail === null || !scope.ownerEmail.trim()) {
      delete entry.ownerEmail
      changes.push('ownerEmail cleared')
    } else {
      const email = scope.ownerEmail.trim().toLowerCase()
      if (!LOGIN_OWNER_EMAIL.test(email)) fail('Invalid ownerEmail in login scope')
      entry.ownerEmail = email
      changes.push(`ownerEmail ${email}`)
    }
  }
  if (scope.localOnly !== undefined) {
    if (scope.localOnly) entry.localOnly = true
    else delete entry.localOnly
    changes.push(`localOnly ${scope.localOnly ? 'on' : 'off'}`)
  }
  return changes
}

/** True when a replicated snapshot entry's scope fields are structurally valid and non-localOnly. */
export function isValidSnapshotScope(entry: LoginScopeTarget): boolean {
  if (entry.localOnly === true) return false
  if (
    entry.projects !== undefined &&
    (!Array.isArray(entry.projects) ||
      entry.projects.some((p) => typeof p !== 'string' || !LOGIN_PROJECT_ID.test(p)))
  ) {
    return false
  }
  if (
    entry.ownerEmail !== undefined &&
    (typeof entry.ownerEmail !== 'string' || !LOGIN_OWNER_EMAIL.test(entry.ownerEmail))
  ) {
    return false
  }
  return true
}

export interface UsersConfigEntry {
  email: string
  role: 'owner' | 'collaborator'
  permissions?: { projects?: 'all' | string[]; hosts?: unknown }
  executionHosts: string[] | 'all'
}

interface UsersConfigSummary {
  malformed?: boolean
  dedicatedHosts?: unknown
  users: UsersConfigEntry[]
}

export function readUsersConfigSummary(env: NodeJS.ProcessEnv): UsersConfigSummary | null {
  const explicit = env.AICO_USERS_CONFIG?.trim()
  const home = env.HOME?.trim() || (env === process.env ? homedir() : '')
  const path = explicit || (home ? join(home, '.config', 'aico', 'users.json') : '')
  if (!path) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      users?: unknown
      dedicatedHosts?: unknown
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.users)) {
      return { malformed: true, users: [] }
    }
    const users: UsersConfigEntry[] = []
    for (const raw of parsed.users) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return { malformed: true, users: [] }
      const rec = raw as Record<string, unknown>
      const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : ''
      const role = rec.role === 'owner' || rec.role === 'collaborator' ? rec.role : null
      if (!email || !role || users.some((u) => u.email === email))
        return { malformed: true, users: [] }
      const perms =
        rec.permissions && typeof rec.permissions === 'object' && !Array.isArray(rec.permissions)
          ? (rec.permissions as {
              projects?: 'all' | string[]
              hosts?: unknown
              executionHosts?: unknown
            })
          : undefined
      // The hub stores machine grants under permissions.hosts. A legacy
      // collaborator with no host information cannot establish a personal hub.
      const grants = [rec.hosts, rec.executionHosts, perms?.hosts, perms?.executionHosts].filter(
        (v) => v !== undefined,
      )
      const executionHosts: string[] = []
      for (const grant of grants) {
        if (grant === 'all') continue
        if (!Array.isArray(grant) || grant.some((h) => typeof h !== 'string' || !h.trim()))
          return { malformed: true, users: [] }
        executionHosts.push(...grant.map((h) => h.trim().toLowerCase()))
      }
      users.push({
        email,
        role,
        executionHosts: !grants.length || grants.includes('all') ? 'all' : executionHosts,
        ...(perms ? { permissions: perms } : {}),
      })
    }
    return { users, dedicatedHosts: parsed.dedicatedHosts }
  } catch (error) {
    if (!explicit && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { malformed: true, users: [] }
  }
}

// A hosted collaborator VM is a fleet worker for shell access. It is not a
// personal machine and its agents cannot speak for the owner's login store.
export function isHostedWorker(machine: string, role: string | undefined): boolean {
  return role === 'worker' && machine.trim().toLowerCase().startsWith('collab-')
}

export class HostedToolLoginError extends Error {
  constructor() {
    super('Sign in on the collaborator VM or grant a tool login scoped to a shared project.')
  }
}

export function hostedWorkerProjects(machine: string, env: NodeJS.ProcessEnv): 'all' | string[] {
  const config = readUsersConfigSummary(env)
  const reserved = config?.dedicatedHosts
  if (!reserved || typeof reserved !== 'object' || Array.isArray(reserved)) return []
  const host = machine.trim().toLowerCase()
  const matches = Object.entries(reserved).filter(([key]) => key.trim().toLowerCase() === host)
  const email = matches.length === 1 ? matches[0]?.[1] : undefined
  if (typeof email !== 'string') return []
  const user = config?.users.find((u) => u.email === email.trim().toLowerCase())
  if (user?.role !== 'collaborator') return []
  const { hosts, projects } = user.permissions ?? {}
  if (
    hosts !== 'all' &&
    (!Array.isArray(hosts) || !hosts.some((h) => h.trim().toLowerCase() === host))
  )
    return []
  if (projects === 'all') return 'all'
  if (
    !Array.isArray(projects) ||
    projects.some((p) => typeof p !== 'string' || !LOGIN_PROJECT_ID.test(p.trim().toLowerCase()))
  )
    return []
  return normalizeLoginProjects(projects)
}

/** Machine grants are checked separately. Never forward site logins, backups or personal logins. */
export function hostedProjectTool(
  entry: LoginScopeTarget & { kind: string; lab?: unknown; verifierOnly?: boolean },
  projects: 'all' | readonly string[],
): boolean {
  return (
    (entry.kind === 'tool login' || entry.kind === 'API key') &&
    !entry.lab &&
    !entry.localOnly &&
    !entry.verifierOnly &&
    normalizeLoginProjects(entry.projects).some((id) => projects === 'all' || projects.includes(id))
  )
}

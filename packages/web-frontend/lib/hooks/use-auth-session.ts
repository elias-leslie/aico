'use client'

import { useEffect, useSyncExternalStore } from 'react'
import type { UserPermissions, UserRole } from '@/lib/api/collab'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'

export interface AuthSession {
  localMachine?: string
  status: 'checking' | 'ready' | 'failed'
  role: UserRole
  publicHost?: string
  isCollaborator: boolean
  multiUser: boolean
  name: string | null
  email: string | null
  permissions: UserPermissions | null
  statusProjects?: string[]
  workProjects?: string[]
}

interface AuthSessionResponse {
  localMachine?: string
  enabled?: boolean
  multiUser?: boolean
  role?: UserRole
  publicHost?: string
  name?: string | null
  email?: string | null
  permissions?: UserPermissions | null
  statusProjects?: string[]
  workProjects?: string[]
}

const DEFAULT_SESSION: AuthSession = Object.freeze({
  status: 'checking',
  role: 'owner',
  isCollaborator: false,
  multiUser: false,
  name: null,
  email: null,
  permissions: null,
})

const RETRY_COOLDOWN_MS = 15_000

let currentSession: AuthSession = DEFAULT_SESSION
let loadedFetch: typeof fetch | null = null
let inFlight: Promise<void> | null = null
let inFlightFetch: typeof fetch | null = null
let failedFetch: typeof fetch | null = null
let failedAt = 0
const listeners = new Set<() => void>()
let transientFailure = false
let retryTimer: ReturnType<typeof setTimeout> | undefined

function recoverSession() {
  if (
    transientFailure &&
    document.visibilityState !== 'hidden' &&
    navigator.onLine !== false
  ) {
    retryAuthSession()
  }
}

function scheduleRecovery() {
  clearTimeout(retryTimer)
  if (transientFailure && listeners.size) {
    retryTimer = setTimeout(
      recoverSession,
      Math.max(0, RETRY_COOLDOWN_MS - (Date.now() - failedAt)),
    )
  }
}

function emit() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) {
    window.addEventListener('online', recoverSession)
    document.addEventListener('visibilitychange', recoverSession)
    scheduleRecovery()
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      window.removeEventListener('online', recoverSession)
      document.removeEventListener('visibilitychange', recoverSession)
      clearTimeout(retryTimer)
    }
  }
}

function getSnapshot(): AuthSession {
  return currentSession
}

function getServerSnapshot(): AuthSession {
  return DEFAULT_SESSION
}

function samePermissions(
  a: UserPermissions | null,
  b: UserPermissions | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameSession(a: AuthSession, b: AuthSession): boolean {
  return (
    a.status === b.status &&
    a.role === b.role &&
    a.publicHost === b.publicHost &&
    a.localMachine === b.localMachine &&
    a.isCollaborator === b.isCollaborator &&
    a.multiUser === b.multiUser &&
    a.name === b.name &&
    a.email === b.email &&
    JSON.stringify(a.statusProjects) === JSON.stringify(b.statusProjects) &&
    JSON.stringify(a.workProjects) === JSON.stringify(b.workProjects) &&
    samePermissions(a.permissions, b.permissions)
  )
}

function parseAuthSession(raw: AuthSessionResponse | null): AuthSession {
  if (!raw || typeof raw !== 'object' || (raw.enabled && !raw.role))
    throw new Error('Missing session identity')
  const role: UserRole = raw.role === 'collaborator' ? 'collaborator' : 'owner'
  const multiUser = Boolean(
    raw.enabled ?? raw.multiUser ?? role === 'collaborator',
  )
  const name =
    typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null
  const email =
    typeof raw.email === 'string' && raw.email.trim() ? raw.email.trim() : null
  const permissions = raw.permissions ?? null
  return {
    status: 'ready',
    publicHost: raw.publicHost,
    localMachine: raw.localMachine,
    role,
    isCollaborator: role === 'collaborator',
    multiUser,
    name,
    email,
    permissions,
    statusProjects: raw.statusProjects,
    workProjects: raw.workProjects,
  }
}

/** The existing pane refresh carries changes to this account's launch access. */
export function updateWorkAccess(email: string, projects: string[]) {
  if (
    !email ||
    !currentSession.isCollaborator ||
    currentSession.email !== email
  )
    return
  const next = { ...currentSession, workProjects: projects }
  if (sameSession(currentSession, next)) return
  currentSession = next
  emit()
}

function loadAuthSession(): void {
  if (typeof globalThis.fetch !== 'function') return
  const fetchFn = globalThis.fetch
  if (loadedFetch === fetchFn) return
  if (inFlight && inFlightFetch === fetchFn) return
  if (failedFetch === fetchFn && Date.now() - failedAt < RETRY_COOLDOWN_MS) {
    return
  }

  transientFailure = false
  clearTimeout(retryTimer)
  inFlightFetch = fetchFn
  inFlight = (async () => {
    try {
      const res = await fetchFn('/api/auth/session', {
        credentials: 'include',
      })
      if (!res?.ok) throw new ApiError('Session unavailable', res?.status ?? 0)
      const data = (await res.json()) as AuthSessionResponse
      const next = parseAuthSession(data)
      loadedFetch = fetchFn
      failedFetch = null
      if (!sameSession(currentSession, next)) {
        currentSession = next
        emit()
      }
    } catch (error) {
      transientFailure = !isPermanentRefusal(error)
      failedFetch = fetchFn
      failedAt = Date.now()
      currentSession = { ...DEFAULT_SESSION, status: 'failed' }
      scheduleRecovery()
      emit()
    } finally {
      if (inFlightFetch === fetchFn) {
        inFlight = null
        inFlightFetch = null
      }
    }
  })()
}

/** Reset cached auth session state between unit tests. */
export function resetAuthSessionForTest(): void {
  currentSession = DEFAULT_SESSION
  loadedFetch = null
  inFlight = null
  inFlightFetch = null
  failedFetch = null
  failedAt = 0
  transientFailure = false
  clearTimeout(retryTimer)
  emit()
}

/**
 * Current authenticated session from `GET /api/auth/session`.
 * Defaults to single-owner mode (`role: 'owner', multiUser: false`) so
 * personal hubs and existing tests render immediately without flicker.
 */
export function useAuthSession(): AuthSession {
  const session = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  )
  useEffect(() => {
    loadAuthSession()
  }, [])
  return session
}

export function retryAuthSession() {
  loadedFetch = null
  failedFetch = null
  currentSession = { ...currentSession, status: 'checking' }
  emit()
  loadAuthSession()
}

/** Shared views mount before identity resolves. Wait before polling owner-only routes. */
export function useOwnerQueries(): boolean {
  const { status, role } = useAuthSession()
  return status === 'ready' && role === 'owner'
}

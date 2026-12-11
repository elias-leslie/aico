'use client'

import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect } from 'react'
import type { TerminalSession } from './use-terminal-sessions'

/** A tool's sign-in state on a host. `unknown` is never "signed out". */
export type LoginState =
  | 'signed_in'
  | 'needs_sign_in'
  | 'expired'
  | 'not_installed'
  | 'unknown'

export interface LoginCredential {
  name: string
  /** Plain display label (e.g. "Google AI Ultra", "OpenAI (ChatGPT)"). */
  label?: string
  rotates: boolean
  state: LoginState
  /** `Aico secrets folder` (served at launch) or `host:<path>` (a login on the host's disk). */
  source: string
  detail?: string
  expires_at?: string | null
  kind?: 'oauth' | 'api_key'
}

export interface AccountProfile {
  id: string
  provider: string
  label: string
  ownerEmail?: string
  projects?: string[]
  isDefault?: boolean
  shadowHome?: boolean
}

export interface ToolLogin {
  tool: string
  state: LoginState
  source: string
  account?: string | null
  detail?: string | null
  credentials: LoginCredential[]
  profiles?: AccountProfile[]
}

export interface ToolActions {
  signIn: boolean
  signOut: 'revoke' | 'command' | 'session' | null
}

export interface HostLogins {
  host: string
  hostname?: string
  tools: ToolLogin[]
  checkedAt: number
  actions: Record<string, ToolActions>
}

export interface ToolActionOptions {
  provider?: string
  mode?: 'interactive'
  accountId?: string
}

export interface SignInFlowState {
  tool: string
  url: string | null
  deviceCode: string | null
  acceptsCallback: boolean
  alive: boolean
}

interface HostActionAnswer {
  host?: string
  state?: string
  session?: TerminalSession
  signedIn?: boolean
  signedOut?: boolean
  note?: string
}

/** A failed host call, with the status the app can branch on (409: busy). */
export class HostCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const hostUrl = (host: string, rest = '') =>
  `/api/hosts/${encodeURIComponent(host)}${rest}`

/** POST a host action; a failure keeps the server's plain-words detail. */
async function hostPost(
  path: string,
  body: Record<string, unknown> | undefined,
  fallback: string,
): Promise<HostActionAnswer> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  let parsed: (HostActionAnswer & { detail?: string }) | undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }
  if (!res.ok) throw new HostCallError(parsed?.detail || fallback, res.status)
  return parsed ?? {}
}

export const powerHost = (host: string, action: 'on' | 'off', force = false) =>
  hostPost(
    hostUrl(host, '/power'),
    force ? { action, force } : { action },
    `Couldn’t power ${action} ${host}`,
  )

export const trustHost = (host: string) =>
  hostPost(hostUrl(host, '/trust'), undefined, `Couldn’t trust ${host}`)

export const toolAction = (
  host: string,
  tool: string,
  action: 'sign_in' | 'sign_out',
  options?: ToolActionOptions,
) =>
  hostPost(
    hostUrl(host, `/logins/${encodeURIComponent(tool)}`),
    {
      action,
      ...(options?.provider ? { provider: options.provider } : {}),
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.accountId ? { accountId: options.accountId } : {}),
    },
    action === 'sign_in'
      ? `Couldn’t start sign-in on ${host}`
      : `Couldn’t sign out on ${host}`,
  )

/** Paste an authorization code or localhost callback URL into an active sign-in session. */
export async function sendSignInInput(
  sessionId: string,
  text: string,
): Promise<void> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/sign-in-input`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    },
  )
  const raw = await res.text()
  let parsed: { detail?: string } | undefined
  try {
    parsed = raw ? (JSON.parse(raw) as { detail?: string }) : undefined
  } catch {
    parsed = undefined
  }
  if (!res.ok) {
    throw new HostCallError(
      parsed?.detail || 'Couldn’t send the sign-in code to the session',
      res.status,
    )
  }
}

/** Fetch one host's provider login status directly (shared by React Query and standalone callers). */
export async function fetchHostLogins(
  host: string,
  signal?: AbortSignal,
): Promise<HostLogins> {
  const res = await fetch(hostUrl(host, '/logins'), {
    cache: 'no-store',
    signal,
  })
  if (!res.ok) {
    const error = await res
      .json()
      .catch(() => ({ detail: undefined }) as { detail?: string })
    throw new HostCallError(
      error.detail || 'No answer from the host',
      res.status,
    )
  }
  return res.json()
}

/** Each tool's sign-in state on a connected host. Idle while the host is
 * away: there is nothing to ask. Fails with Tether's reason. */
export function useHostLogins(host: string, enabled: boolean) {
  return useQuery({
    queryKey: ['host-logins', host],
    queryFn: ({ signal }) => fetchHostLogins(host, signal),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
  })
}

/** Sign-in sessions opened from the Hosts sheet, by session id, with the host
 * to re-check when each ends. Module-level: the sheet is gone by then. */
const watchedSignIns = new Map<
  string,
  { host: string; seen: boolean; queryClient: QueryClient }
>()

export function watchSignIn(
  sessionId: string,
  host: string,
  queryClient: QueryClient,
) {
  watchedSignIns.set(sessionId, { host, seen: false, queryClient })
}

/** Refetch a host's sign-in state when a sign-in session from the Hosts sheet
 * ends (it leaves the list, or stops being alive). Mount once, beside the
 * session list. */
export function useSignInWatch(
  sessions: Pick<TerminalSession, 'id' | 'is_alive'>[],
  loaded: boolean,
) {
  useEffect(() => {
    if (!loaded || watchedSignIns.size === 0) return
    for (const [id, watch] of watchedSignIns) {
      const session = sessions.find((candidate) => candidate.id === id)
      if (session?.is_alive) {
        watch.seen = true
        continue
      }
      // Not yet listed: it has not shown up since the sign-in began.
      if (!session && !watch.seen) continue
      watchedSignIns.delete(id)
      void watch.queryClient.invalidateQueries({
        queryKey: ['host-logins', watch.host],
      })
    }
  }, [sessions, loaded])
}

/** Show a session by id, as the session list does (`?session=`): refresh the
 * list first so a session just created is known when the page switches. */
export function useOpenSession() {
  const router = useRouter()
  const queryClient = useQueryClient()
  return useCallback(
    async (sessionId: string) => {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ['terminal-sessions'] }),
        queryClient.refetchQueries({ queryKey: ['terminal-panes'] }),
      ]).catch(() => undefined)
      const params = new URLSearchParams(window.location.search)
      params.set('session', sessionId)
      router.push(`?${params.toString()}`, { scroll: false })
    },
    [queryClient, router],
  )
}

/** The title Tether gives a sign-in session (hub/host-admin.ts). */
const SIGN_IN_TITLE = 'Sign in: '

/** The tool a sign-in session's title names, else null. */
export function signInToolOf(title: string | null | undefined) {
  return title?.startsWith(SIGN_IN_TITLE)
    ? title.slice(SIGN_IN_TITLE.length)
    : null
}

/** Fetch live OAuth URL, device code, and liveness for an active sign-in session. */
export async function fetchSignInFlow(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SignInFlowState | null> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/sign-in-link`,
    { cache: 'no-store', signal },
  )
  if (res.status === 404 || res.status === 409) {
    return {
      tool: '',
      url: null,
      deviceCode: null,
      acceptsCallback: false,
      alive: false,
    }
  }
  if (!res.ok) return null
  const body = (await res.json()) as Partial<SignInFlowState>
  return {
    tool: typeof body.tool === 'string' ? body.tool : '',
    url: typeof body.url === 'string' ? body.url : null,
    deviceCode: typeof body.deviceCode === 'string' ? body.deviceCode : null,
    acceptsCallback: body.acceptsCallback === true,
    alive: body.alive !== false,
  }
}

/** The sign-in link the tool printed in a sign-in session, as one clean URL.
 * Asks every 2 s until it shows; null while the tool has not printed it or
 * when this tool prints none. */
export function useSignInLink(sessionId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['sign-in-link', sessionId],
    queryFn: async (): Promise<string | null> => {
      const flow = await fetchSignInFlow(sessionId ?? '')
      return flow?.url ?? null
    },
    enabled: enabled && !!sessionId,
    retry: false,
    refetchInterval: (query) => (query.state.data ? false : 2000),
  })
}

'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { apiFetch, isPermanentRefusal } from '../api-fetch'
import type { CoordinatorFields } from '../utils/coordinator-badge'
import { useAuthSession } from './use-auth-session'

/**
 * A session as the web app lists it (the server's session response, used by
 * the Sessions and Panes APIs alike). Ids are Tether's 8-hex session ids; an
 * Own tmux session (`source: 'tmux_external'`) keeps its tmux session name.
 *
 * What the UI may offer comes from `can_*`; `source`, `is_root` and
 * `is_external` are informational.
 */
/** A pending check-in; `time` reads `5:30 PM`, with the weekday when not today. */
export interface SessionCheckIn {
  id: string
  due_at: number
  time: string
}

export interface SessionAsk {
  id: string
  question: string
  blocking: boolean
  created_at: number
}

/** The agent's model changed under it, or a refusal paused it (Tether's
 * `modelSwitch`). `refusal` and `substituted` stopped the turn when `stopped`;
 * `changed` was picked in the window; `paused` waits on the owner. */
export interface SessionModelSwitch {
  key: string
  kind: 'refusal' | 'substituted' | 'changed' | 'paused'
  /** The model before; for `paused`, the model that was refused. */
  from: string
  /** The model now (the same as `from` for `paused`). */
  to: string
  /** The refusal's category (`cyber`), else null. */
  category: string | null
  at: number
  stopped: boolean
  /** The project's HEAD (short), else null. */
  commit: string | null
  /** A commit or changed file since the switch; null when unknown. */
  worktree_changed: boolean | null
  checked: boolean
  rewind_to: string | null
}

export interface TerminalSession extends CoordinatorFields {
  agent_name?: string | null
  viewers?: string[]
  id: string
  /** The name its owner typed, used as is (no project in front). */
  name: string
  /** The project's name when the session's name does not already say it. */
  project_name?: string | null
  user_id: string | null
  project_id: string | null
  working_dir: string | null
  mode: string
  display_order: number
  session_number?: number
  is_alive: boolean
  created_at: string | null
  last_accessed_at: string | null
  agent_state?: 'not_started' | 'starting' | 'running' | 'stopped' | 'error'
  claude_state?: 'not_started' | 'starting' | 'running' | 'stopped' | 'error'
  tmux_session_name?: string | null
  tmux_pane_id?: string | null
  tmux_socket?: string | null
  tmux_source?: string | null
  tmux_source_label?: string | null
  is_external?: boolean
  is_root?: boolean
  /** Pending check-ins, oldest first. */
  check_ins?: SessionCheckIn[]
  /** It has armed waits; End can keep them with its check-ins. */
  has_waits?: boolean
  /** Open owner asks from this session, oldest first; a blocking one means it needs the owner. */
  asks?: SessionAsk[]
  source?: string | null
  /** The app that created the session in Tether ('a-term', 'aico', ...). */
  origin?: string | null
  /** Tether status: running | pending | uncertain. */
  status?: string | null
  generation?: string | null
  /** The web app pane this session belongs to, if any. */
  pane_id?: string | null
  /** Tether's agent state (tether docs/agent-state.md). */
  needs_you_inbox?: 'personal' | 'team' | 'unassigned' | 'hidden'
  owner_name?: string | null
  activity?: 'working' | 'idle' | 'blocked' | 'unknown'
  activity_previous?: 'working' | 'idle' | 'blocked' | 'unknown'
  /** When the activity began (ms since the epoch). */
  activity_at?: number | null
  /** Why blocked: `permission prompt`, `input needed`, ... */
  activity_detail?: string | null
  /** What a working agent is doing now, one short line; null when it is not working. */
  doing?: string | null
  /** When the owner last had it open on any device (ms, the server's clock). */
  seen_at?: number | null
  /** The session can be renamed (in Tether). */
  can_rename: boolean
  /** The session can be reset (respawned) or switch tools. */
  can_respawn: boolean
  /** The session can be ended from the web app. */
  can_end: boolean
  /** How this session opens for the signed-in viewer, before any explicit Join. */
  input_access?: 'type' | 'join' | 'watch'
  /** Show this shared run independently of the owner’s chosen pane mode. */
  temporary_join?: boolean
  /** `aico-agent`: a chat on Aico's own agent, shown as a chat, not a terminal. */
  backend?: 'aico-agent' | null
  chat?: import('../chat').ChatSummary
  /** The remote host the session runs on; null on this computer. */
  host?: string | null
  /** Set while that host cannot be reached (`offline`, `connecting`, ...). */
  peer?: { state: string; since: number } | null
  /** The latest model switch to show on the session; null when none. */
  model_switch?: SessionModelSwitch | null
}

interface SessionListResponse {
  items: TerminalSession[]
  total: number
}

interface UseTerminalSessionsOptions {
  /** Kept for older callers. The server always lists all visible sessions. */
  includeDetached?: boolean
}

interface UpdateSessionRequest {
  name?: string
  display_order?: number
}

export interface DeleteSessionResult {
  deleted: boolean
  id: string
  next_session_id: string | null
  pane_id: string | null
  pane_deleted: boolean
  is_external: boolean
}

/** How often the session list (and its agent states) refreshes. */
export const SESSION_REFRESH_MS = 5_000

const jsonHeaders = { 'Content-Type': 'application/json' }

const updateSession = (sessionId: string, req: UpdateSessionRequest) =>
  apiFetch<TerminalSession>(`/api/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify(req),
  })

interface EndSessionRequest {
  sessionId: string
  /** "End, keep check-ins/waits": its check-ins and armed waits outlive the session. */
  keepCheckIns?: boolean
}

const deleteSession = ({ sessionId, keepCheckIns }: EndSessionRequest) =>
  apiFetch<DeleteSessionResult>(
    `/api/sessions/${sessionId}${keepCheckIns ? '?keepWakes=true' : ''}`,
    { method: 'DELETE' },
  )

const resetSession = (sessionId: string) =>
  apiFetch<TerminalSession>(`/api/sessions/${sessionId}/reset`, {
    method: 'POST',
  })

const resetAllSessions = () =>
  apiFetch<{ reset_count: number }>('/api/reset-all', { method: 'POST' })

/** Query keys shared across session and pane hooks. */
export const ACTIVE_PANES_QUERY_KEY = ['terminal-panes'] as const
export const DETACHED_PANES_QUERY_KEY = ['terminal-detached-panes'] as const
const SESSIONS_QUERY_KEY = ['terminal-sessions'] as const

export function useSessionsQueryKey() {
  const { email, role } = useAuthSession()
  return [...SESSIONS_QUERY_KEY, role, email] as const
}

export const invalidatePanesAndSessions = (
  queryClient: ReturnType<typeof useQueryClient>,
) => {
  queryClient.invalidateQueries({ queryKey: ACTIVE_PANES_QUERY_KEY })
  queryClient.invalidateQueries({ queryKey: DETACHED_PANES_QUERY_KEY })
  queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY })
}

/** Hook for managing terminal sessions with backend sync */
export function useTerminalSessions(_options?: UseTerminalSessionsOptions) {
  const queryClient = useQueryClient()
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY })

  const auth = useAuthSession()
  const sessionsKey = useSessionsQueryKey()
  const {
    data: sessions = [],
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: sessionsKey,
    enabled: auth.status === 'ready',
    queryFn: async ({ signal }) =>
      (await apiFetch<SessionListResponse>('/api/sessions', { signal })).items,
    // This read establishes whether Aico answers, even if the browser missed "online".
    networkMode: 'always',
    refetchOnReconnect: true,
    // Agent state (needs you, working, ...) changes without any web app
    // action, so keep the list fresh while the app is open.
    refetchInterval: SESSION_REFRESH_MS,
    refetchOnWindowFocus: true,
  })

  const updateMutation = useMutation({
    mutationFn: ({
      sessionId,
      ...request
    }: UpdateSessionRequest & { sessionId: string }) =>
      updateSession(sessionId, request),
    onSuccess: () => invalidatePanesAndSessions(queryClient),
  })

  const deleteMutation = useMutation({
    mutationFn: deleteSession,
    onSuccess: (_result, { sessionId }) => {
      // Unlisted at once: until the refetch lands, the ended session would
      // still be found as the one this browser had open and shown again.
      queryClient.setQueryData<TerminalSession[]>(sessionsKey, (old) =>
        old?.filter((session) => session.id !== sessionId),
      )
      invalidatePanesAndSessions(queryClient)
      // A kept check-in outlives the session it was set on.
      queryClient.invalidateQueries({ queryKey: ['kept-check-ins'] })
    },
  })

  const resetMutation = useMutation({
    mutationFn: resetSession,
    onMutate: () => queryClient.cancelQueries({ queryKey: sessionsKey }),
    onSuccess: (newSession, oldSessionId) => {
      queryClient.setQueryData<TerminalSession[]>(sessionsKey, (old) =>
        old
          ? [...old.filter((s) => s.id !== oldSessionId), newSession]
          : [newSession],
      )
    },
    onSettled: invalidate,
  })

  const resetAllMutation = useMutation({
    mutationFn: resetAllSessions,
    onSuccess: () => invalidatePanesAndSessions(queryClient),
  })

  const update = useCallback(
    (sessionId: string, updates: UpdateSessionRequest) =>
      updateMutation.mutateAsync({ sessionId, ...updates }),
    [updateMutation],
  )

  const remove = useCallback(
    (sessionId: string, options: { keepCheckIns?: boolean } = {}) =>
      deleteMutation.mutateAsync({ sessionId, ...options }),
    [deleteMutation],
  )

  const reset = useCallback(
    (sessionId: string) => resetMutation.mutateAsync(sessionId),
    [resetMutation],
  )

  const resetAll = useCallback(
    () => resetAllMutation.mutateAsync(),
    [resetAllMutation],
  )

  return {
    sessions:
      auth.status === 'ready' && !isPermanentRefusal(error) ? sessions : [],
    update,
    remove,
    reset,
    resetAll,
    isLoading,
    isError,
    error,
    isDeleting: deleteMutation.isPending,
    isResetting: resetMutation.isPending || resetAllMutation.isPending,
  }
}

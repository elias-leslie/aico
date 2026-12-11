'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { apiFetch } from '../api-fetch'
import { markCreatedHere } from '../created-here'
import {
  ACTIVE_PANES_QUERY_KEY,
  DETACHED_PANES_QUERY_KEY,
  invalidatePanesAndSessions,
  SESSION_REFRESH_MS,
  type TerminalSession,
} from './use-terminal-sessions'

export interface TerminalPane {
  id: string
  pane_type: 'project' | 'adhoc'
  project_id: string | null
  pane_order: number
  pane_name: string
  active_mode: string
  is_detached: boolean
  created_at: string | null
  /** The same full sessions the Sessions API returns. */
  sessions: TerminalSession[]
}

export interface PaneListResponse {
  items: TerminalPane[]
  total: number
}

interface CreatePaneRequest {
  pane_type: 'project' | 'adhoc'
  pane_name: string
  project_id?: string
  working_dir?: string
  agent_tool_slug?: string
  detached?: boolean
  /** A Tether peer to start the session on; absent for this computer. */
  host?: string
  /** The owner's name for the session that opens; absent: the project's. */
  session_name?: string
  /** Start the agent from a recap of this session (another tool's). */
  continue_from?: string
  /** Reopen this ended conversation of the agent's own tool. */
  resume_id?: string
  /** What the new agent is told first. */
  first_message?: string
}

interface UpdatePaneRequest {
  pane_name?: string
  active_mode?: string
}

interface PanePlacementOptions {
  detached?: boolean
  host?: string
  sessionName?: string
  continueFrom?: string
  resumeId?: string
  firstMessage?: string
}

const api = {
  fetchPanes: (): Promise<PaneListResponse> => apiFetch('/api/panes'),
  fetchDetachedPanes: (): Promise<PaneListResponse> =>
    apiFetch('/api/panes/detached'),
  createPane: async (request: CreatePaneRequest): Promise<TerminalPane> => {
    const pane = await apiFetch<TerminalPane>('/api/panes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    })
    markCreatedHere((pane.sessions ?? []).map((session) => session.id))
    return pane
  },
  updatePane: (
    paneId: string,
    request: UpdatePaneRequest,
  ): Promise<TerminalPane> =>
    apiFetch(`/api/panes/${paneId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  deletePane: async (paneId: string): Promise<void> => {
    await apiFetch(
      `/api/panes/${paneId}`,
      { method: 'DELETE' },
      'Failed to delete pane',
    )
  },
}

const ACTIVE_SESSIONS_QUERY_KEY = ['terminal-sessions', false] as const
const ALL_SESSIONS_QUERY_KEY = ['terminal-sessions', true] as const

/** A pane's sessions as full sessions, placed in the pane's project and
 * ordered as the pane lists them. */
export function paneSessionsAsSessions(pane: TerminalPane): TerminalSession[] {
  return pane.sessions.map((session, index) => ({
    ...session,
    user_id: null,
    project_id: pane.project_id,
    display_order: index,
    created_at: pane.created_at,
    last_accessed_at: pane.created_at,
  }))
}

/** Read the latest attached + detached panes directly from React Query cache. */
export function getCachedPanes(
  queryClient: ReturnType<typeof useQueryClient>,
  fallback: readonly TerminalPane[],
): TerminalPane[] {
  const attached =
    queryClient.getQueryData<PaneListResponse>(ACTIVE_PANES_QUERY_KEY)?.items ??
    fallback
  const detached =
    queryClient.getQueryData<PaneListResponse>(DETACHED_PANES_QUERY_KEY)
      ?.items ?? []
  return [...attached, ...detached]
}

const sortPanes = (items: TerminalPane[]) =>
  [...items].sort((a, b) => {
    if (a.pane_order !== b.pane_order) return a.pane_order - b.pane_order
    return (a.created_at ?? '').localeCompare(b.created_at ?? '')
  })

const upsertPane = (
  current: PaneListResponse | undefined,
  pane: TerminalPane,
): PaneListResponse => {
  const existingItems = current?.items ?? []
  const nextItems = existingItems.some((item) => item.id === pane.id)
    ? existingItems.map((item) => (item.id === pane.id ? pane : item))
    : [...existingItems, pane]

  return {
    ...current,
    items: sortPanes(nextItems),
    total: nextItems.length,
  }
}

const removePane = (
  current: PaneListResponse | undefined,
  paneId: string,
): PaneListResponse | undefined => {
  if (!current) return current
  const nextItems = current.items.filter((item) => item.id !== paneId)
  return {
    ...current,
    items: nextItems,
    total: nextItems.length,
  }
}

const syncPaneCaches = (
  qc: ReturnType<typeof useQueryClient>,
  pane: TerminalPane,
) => {
  if (pane.is_detached) {
    qc.setQueryData<PaneListResponse>(ACTIVE_PANES_QUERY_KEY, (current) =>
      removePane(current, pane.id),
    )
    qc.setQueryData<PaneListResponse>(DETACHED_PANES_QUERY_KEY, (current) =>
      upsertPane(current, pane),
    )
    return
  }

  qc.setQueryData<PaneListResponse>(ACTIVE_PANES_QUERY_KEY, (current) =>
    upsertPane(current, pane),
  )
  qc.setQueryData<PaneListResponse>(DETACHED_PANES_QUERY_KEY, (current) =>
    removePane(current, pane.id),
  )
}

const removePaneFromCaches = (
  qc: ReturnType<typeof useQueryClient>,
  paneId: string,
) => {
  qc.setQueryData<PaneListResponse>(ACTIVE_PANES_QUERY_KEY, (current) =>
    removePane(current, paneId),
  )
  qc.setQueryData<PaneListResponse>(DETACHED_PANES_QUERY_KEY, (current) =>
    removePane(current, paneId),
  )
}

const upsertSessions = (
  current: TerminalSession[] | undefined,
  sessions: TerminalSession[],
): TerminalSession[] => {
  const byId = new Map((current ?? []).map((session) => [session.id, session]))
  for (const session of sessions) {
    byId.set(session.id, session)
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.display_order !== b.display_order) {
      return a.display_order - b.display_order
    }
    return (a.created_at ?? '').localeCompare(b.created_at ?? '')
  })
}

const removeSessions = (
  current: TerminalSession[] | undefined,
  sessionIds: Set<string>,
): TerminalSession[] | undefined =>
  current?.filter((session) => !sessionIds.has(session.id))

const syncSessionCaches = (
  qc: ReturnType<typeof useQueryClient>,
  pane: TerminalPane,
) => {
  const sessions = paneSessionsAsSessions(pane)
  const sessionIds = new Set(sessions.map((session) => session.id))
  if (pane.is_detached) {
    qc.setQueryData<TerminalSession[]>(ACTIVE_SESSIONS_QUERY_KEY, (current) =>
      removeSessions(current, sessionIds),
    )
  } else {
    qc.setQueryData<TerminalSession[]>(ACTIVE_SESSIONS_QUERY_KEY, (current) =>
      upsertSessions(current, sessions),
    )
  }
  qc.setQueryData<TerminalSession[]>(ALL_SESSIONS_QUERY_KEY, (current) =>
    upsertSessions(current, sessions),
  )
}

const removePaneSessionsFromCaches = (
  qc: ReturnType<typeof useQueryClient>,
  paneId: string,
) => {
  const collectIds = (data: PaneListResponse | undefined) =>
    data?.items
      .find((pane) => pane.id === paneId)
      ?.sessions.map((session) => session.id) ?? []
  const sessionIds = new Set([
    ...collectIds(qc.getQueryData<PaneListResponse>(ACTIVE_PANES_QUERY_KEY)),
    ...collectIds(qc.getQueryData<PaneListResponse>(DETACHED_PANES_QUERY_KEY)),
  ])
  if (sessionIds.size === 0) return
  qc.setQueryData<TerminalSession[]>(ACTIVE_SESSIONS_QUERY_KEY, (current) =>
    removeSessions(current, sessionIds),
  )
  qc.setQueryData<TerminalSession[]>(ALL_SESSIONS_QUERY_KEY, (current) =>
    removeSessions(current, sessionIds),
  )
}

/** Failed and never loaded. React Query puts a query with no data back to
 * pending on every refetch, so isError alone would flicker. */
const failedWithoutData = (query: {
  data: unknown
  errorUpdateCount: number
}) => query.data === undefined && query.errorUpdateCount > 0

/** Whether the session list failed to load, and a way to ask again. */
export function usePaneListError() {
  const query = useQuery({
    queryKey: ACTIVE_PANES_QUERY_KEY,
    queryFn: api.fetchPanes,
    refetchInterval: SESSION_REFRESH_MS,
  })
  return {
    isError: failedWithoutData(query),
    retry: () => void query.refetch(),
  }
}

export function useTerminalPanes() {
  const queryClient = useQueryClient()

  // Pane sessions carry Tether's session names, which Aico can change at any
  // time: refresh at the session list's pace.
  const activeQuery = useQuery({
    queryKey: ACTIVE_PANES_QUERY_KEY,
    queryFn: api.fetchPanes,
    refetchInterval: SESSION_REFRESH_MS,
  })
  const detachedQuery = useQuery({
    queryKey: DETACHED_PANES_QUERY_KEY,
    queryFn: api.fetchDetachedPanes,
    refetchInterval: SESSION_REFRESH_MS,
  })
  const { data, isError, error } = activeQuery
  const detachedData = detachedQuery.data
  const loadFailed =
    failedWithoutData(activeQuery) || failedWithoutData(detachedQuery)

  const panes = data?.items ?? []
  const detachedPanes = detachedData?.items ?? []
  const allPanes = useMemo(
    () => [...panes, ...detachedPanes],
    [panes, detachedPanes],
  )

  const createMutation = useMutation({
    mutationFn: api.createPane,
    onSuccess: (pane) => {
      syncPaneCaches(queryClient, pane)
      syncSessionCaches(queryClient, pane)
      invalidatePanesAndSessions(queryClient)
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ paneId, ...req }: UpdatePaneRequest & { paneId: string }) =>
      api.updatePane(paneId, req),
    onSuccess: (pane) => {
      syncPaneCaches(queryClient, pane)
      syncSessionCaches(queryClient, pane)
      invalidatePanesAndSessions(queryClient)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: api.deletePane,
    onSuccess: (_result, paneId) => {
      removePaneSessionsFromCaches(queryClient, paneId)
      removePaneFromCaches(queryClient, paneId)
      invalidatePanesAndSessions(queryClient)
    },
  })

  const createProjectPane = useCallback(
    (
      name: string,
      projectId: string,
      workingDir?: string,
      agentToolSlug?: string,
      options?: PanePlacementOptions,
    ) =>
      createMutation.mutateAsync({
        pane_type: 'project',
        pane_name: name,
        project_id: projectId,
        working_dir: workingDir,
        agent_tool_slug: agentToolSlug,
        detached: options?.detached,
        host: options?.host,
        session_name: options?.sessionName,
        continue_from: options?.continueFrom,
        resume_id: options?.resumeId,
        first_message: options?.firstMessage,
      }),
    [createMutation],
  )

  const setActiveMode = useCallback(
    (paneId: string, mode: string) =>
      updateMutation.mutateAsync({ paneId, active_mode: mode }),
    [updateMutation],
  )

  const renamePane = useCallback(
    (paneId: string, newName: string) =>
      updateMutation.mutateAsync({ paneId, pane_name: newName }),
    [updateMutation],
  )

  const removePane = useCallback(
    (paneId: string) => deleteMutation.mutateAsync(paneId),
    [deleteMutation],
  )

  return {
    panes,
    detachedPanes,
    allPanes,
    // New sessions are detached panes: a link to one waits for both lists.
    isLoading:
      (activeQuery.isLoading || detachedQuery.isLoading) && !loadFailed,
    loadFailed,
    isError,
    error,
    createProjectPane,
    isCreating: createMutation.isPending,
    setActiveMode,
    renamePane,
    isUpdating: updateMutation.isPending,
    removePane,
    isDeleting: deleteMutation.isPending,
  }
}

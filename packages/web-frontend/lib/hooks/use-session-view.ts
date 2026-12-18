'use client'

import { useQueryClient } from '@tanstack/react-query'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConnectionStatus,
  TerminalHandle,
} from '@/components/terminal.types'
import { requestNewSession } from '@/lib/frame/new-session-request'
import { getAgentState } from '@/lib/utils/agent-state'
import {
  type ActiveSession,
  buildActiveSessions,
  getSlotSessionId,
  type ModeChoice,
  type SessionRef,
} from '@/lib/utils/slot'
import { useAgentPolling } from './use-agent-polling'
import { useAgentTools } from './use-agent-tools'
import { useAuthSession } from './use-auth-session'
import { useLocalStorageState } from './use-local-storage-state'
import { useMediaQuery } from './use-media-query'
import { useProjectSettings } from './use-project-settings'
import { useSessionShortcuts } from './use-session-shortcuts'
import { useTerminalActionHandlers } from './use-terminal-action-handlers'
import {
  getCachedPanes,
  type TerminalPane,
  useTerminalPanes,
} from './use-terminal-panes'
import {
  type DeleteSessionResult,
  invalidatePanesAndSessions,
  type TerminalSession,
  useTerminalSessions,
} from './use-terminal-sessions'
import { useTerminalSettings } from './use-terminal-settings'

/**
 * The session view's state: which session is open (the URL's `session`, else
 * the one this browser had open), the switcher's list, opening a project link,
 * starting, resetting and ending sessions, and the shell/agent switch.
 *
 * One session is on screen at a time; new sessions are created detached, so no
 * layout or pane limit applies.
 */

const LAST_ACTIVE_SESSION_KEY = 'aTerm:last-active-session-id'
const NEW_SESSION_MODAL = 'terminal-manager'
/** Time a new tmux session needs before its agent can start. */
const TMUX_INIT_DELAY_MS = 300

// ---------------------------------------------------------------------------
// Decisions (pure)
// ---------------------------------------------------------------------------

/** The remembered session id: JSON from current builds, a raw string from older ones. */
export function parsePersistedSessionId(
  storedValue: string | null,
): string | null {
  if (storedValue === null) return null
  try {
    const parsed = JSON.parse(storedValue)
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return storedValue
  }
}

/** The session to open: the link's, else the `project` link's, else the
 * remembered one; never one picked for the user. */
export function deriveActiveSessionId(
  sessions: TerminalSession[],
  urlSessionId: string | null,
  urlProjectId: string | null,
  persistedSessionId: string | null = null,
): string | null {
  if (sessions.length === 0) return null

  if (urlSessionId) {
    // A link names one session: open it or nothing, never another session in
    // its place (it may be someone else's, and opening it claims its size).
    return sessions.some((session) => session.id === urlSessionId)
      ? urlSessionId
      : null
  }

  // Picked without the user asking, so never a free-standing View (no web app
  // container shows it): that is another app's or agent's session. A remembered
  // one counts as unasked too: older builds remembered such a View they had
  // picked by themselves.
  const shown = sessions.filter((session) => !session.is_external)

  if (urlProjectId) {
    const projectSession = shown.find(
      (session) => session.project_id === urlProjectId,
    )
    if (projectSession) return projectSession.id
  }

  if (
    persistedSessionId &&
    shown.some((session) => session.id === persistedSessionId)
  ) {
    return persistedSessionId
  }

  // Never "the first session": it may be the owner's or another agent's, and
  // the URL sync would open it (claiming its size).
  return null
}

const createdTime = (session: TerminalSession) =>
  session.created_at ? new Date(session.created_at).getTime() : 0

/**
 * The session a project link opens: one of the user's own sessions in that
 * (enabled) project, never another app's or agent's; the project's current
 * mode first, then its shell, then its oldest. Null means start a new one.
 */
export function projectLinkSessionId(
  project: { id: string; mode: string } | undefined,
  sessions: TerminalSession[],
): string | null {
  if (!project) return null
  const own = sessions
    .filter(
      (session) => session.project_id === project.id && !session.is_external,
    )
    .sort((a, b) => createdTime(a) - createdTime(b))
  return (
    own.find((session) => session.mode === project.mode)?.id ??
    own.find((session) => session.mode === 'shell')?.id ??
    own[0]?.id ??
    null
  )
}

/** What a project link starts when the project has no session of the user's
 * own: only what the project is in (`shell` alone, or its agent), never a
 * shell plus the default agent beside it. */
export function projectLinkStartMode(
  project: { mode: string } | undefined,
): string | undefined {
  return project?.mode || undefined
}

/** A new pane's name: the project's, numbered when it already has panes. */
export function projectPaneName(
  projectId: string,
  panes: TerminalPane[],
): string {
  const existing = panes.filter((pane) => pane.project_id === projectId).length
  const name = projectId.charAt(0).toUpperCase() + projectId.slice(1)
  return existing === 0 ? name : `${name} [${existing + 1}]`
}

/** The session a just-created pane opens on: its mode's, else its shell. */
export function newPaneSessionId(pane: TerminalPane): string | undefined {
  return (
    pane.sessions.find((session) => session.mode === pane.active_mode)?.id ??
    pane.sessions.find((session) => session.mode === 'shell')?.id ??
    pane.sessions[0]?.id
  )
}

// Only the exact container showing this session is eligible. A project
// can have several, and a free-standing view belongs to none of them.
export function modeChangeTarget(
  session: ActiveSession,
  choice: ModeChoice,
  panes: TerminalPane[],
) {
  const pane = panes.find((p) => p.id === session.paneId)
  if (
    !pane ||
    !pane.sessions.some(
      (s) => s.id === session.sessionId && s.mode === session.mode,
    )
  )
    throw new Error('This session changed. Reopen it and try again.')
  if (typeof choice === 'string') {
    if (choice === 'shell' || pane.sessions.some((s) => s.mode === choice))
      return { kind: 'show', paneId: pane.id } as const
    if (!session.paneAgent && !pane.sessions.some((s) => s.mode !== 'shell'))
      return { kind: 'start', paneId: pane.id } as const
  } else if (choice.action === 'replace') {
    const agent = session.paneAgent
    if (
      agent?.generation &&
      agent.can_respawn &&
      pane.sessions.some(
        (s) =>
          s.id === agent.id &&
          s.mode === agent.mode &&
          s.generation === agent.generation &&
          s.can_respawn,
      )
    ) {
      const { id, mode, generation } = agent
      return {
        kind: 'replace',
        paneId: pane.id,
        replace: { id, mode, generation },
      } as const
    }
  }
  throw new Error('The agent changed. Check what’s running and try again.')
}

/** What the header says when switching shell/agent fails. */
export function modeSwitchFailure(
  toolName: string,
  error: unknown,
): { message: string } {
  const reason =
    error instanceof Error && error.message
      ? ` ${error.message.replace(/\.?$/, '.')}`
      : ''
  return { message: `Couldn’t switch to ${toolName}.${reason}` }
}

/** An agent needs starting unless it already runs or is starting. */
export function agentNeedsStart(
  state: ReturnType<typeof getAgentState>,
): boolean {
  return state !== 'running' && state !== 'starting'
}

/** After a session ends: its pane's other session (the backend names it),
 * else no session if it was the open one; never another pane, which may be
 * someone else's. */
export function afterSessionEnds(
  result: Pick<DeleteSessionResult, 'next_session_id'>,
  endedId: string,
  activeSessionId: string | null,
): { open: string } | 'clear' | 'stay' {
  if (result.next_session_id) return { open: result.next_session_id }
  return activeSessionId === endedId ? 'clear' : 'stay'
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function useSessionView({
  projectId,
  projectPath,
}: {
  projectId?: string
  projectPath?: string
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const { status, isCollaborator, permissions, workProjects } = useAuthSession()
  const isMobile = useMediaQuery(
    '(max-width: 767px), (hover: none) and (pointer: coarse)',
  )

  const {
    sessions,
    remove,
    reset,
    isLoading: sessionsLoading,
  } = useTerminalSessions({ includeDetached: true })
  const { projects, isLoading: projectsLoading } = useProjectSettings()
  const {
    allPanes: panes,
    isLoading: panesLoading,
    loadFailed: panesFailed,
    createProjectPane,
    setActiveMode,
    isCreating: isPaneCreating,
  } = useTerminalPanes()
  const { startAgent } = useAgentPolling()
  const { switchTool, agentTools } = useAgentTools()

  const isLoading = sessionsLoading || projectsLoading || panesLoading

  // --- The open session: the URL, else the remembered one -----------------
  const [persistedSessionId, setPersistedSessionId] = useLocalStorageState<
    string | null
  >(LAST_ACTIVE_SESSION_KEY, null)
  // The session lives in home's address (`/?session=`). On a page shown in
  // the left side (/status, /history?session=...) the query is the page's:
  // the open session is the remembered one, and switching keeps the address.
  const onHome = (pathname ?? '/') === '/'
  const urlSessionId = onHome ? searchParams.get('session') : null
  const urlProjectId = onHome ? searchParams.get('project') : null
  const searchParamsString = searchParams.toString()
  const latestParams = useCallback(
    () =>
      new URLSearchParams(
        typeof window !== 'undefined'
          ? window.location.search
          : searchParamsString,
      ),
    [searchParamsString],
  )

  const chosenSessionId = useMemo(
    () =>
      deriveActiveSessionId(
        sessions,
        // Off home the session the owner had open stays open, as if named
        // in the address (it was, on home).
        onHome ? urlSessionId : persistedSessionId,
        urlProjectId,
        persistedSessionId,
      ),
    [sessions, onHome, urlSessionId, urlProjectId, persistedSessionId],
  )
  const activeSessions = useMemo(
    () => buildActiveSessions(panes, sessions, projects, chosenSessionId),
    [panes, projects, sessions, chosenSessionId],
  )
  // Only a session the switcher lists is shown; nothing is picked for the user.
  const activeSessionId =
    chosenSessionId &&
    activeSessions.some((s) => (s.sessionId || null) === chosenSessionId)
      ? chosenSessionId
      : null

  // Older builds stored the id as a raw string.
  useEffect(() => {
    if (persistedSessionId !== null || typeof window === 'undefined') return
    const migrated = parsePersistedSessionId(
      window.localStorage.getItem(LAST_ACTIVE_SESSION_KEY),
    )
    if (migrated !== null) setPersistedSessionId(migrated)
  }, [persistedSessionId, setPersistedSessionId])

  useEffect(() => {
    if (!onHome || !chosenSessionId || urlSessionId === chosenSessionId) return
    const params = new URLSearchParams(searchParamsString)
    params.set('session', chosenSessionId)
    router.replace(`?${params.toString()}`, { scroll: false })
  }, [onHome, chosenSessionId, urlSessionId, searchParamsString, router])

  useEffect(() => {
    // Before the list arrives (or while it can't be read) nothing is chosen
    // yet: keep the remembered session rather than forget it.
    if (!chosenSessionId && sessions.length === 0) return
    setPersistedSessionId(chosenSessionId)
  }, [chosenSessionId, sessions.length, setPersistedSessionId])

  const switchToSession = useCallback(
    (sessionId: string) => {
      if (!onHome) return setPersistedSessionId(sessionId)
      const params = latestParams()
      params.set('session', sessionId)
      router.push(`?${params.toString()}`, { scroll: false })
    },
    [onHome, latestParams, router, setPersistedSessionId],
  )

  const clearActiveSession = useCallback(() => {
    if (!onHome) return setPersistedSessionId(null)
    const params = latestParams()
    params.delete('session')
    const query = params.toString()
    router.push(query ? `?${query}` : '?', { scroll: false })
  }, [onHome, latestParams, router, setPersistedSessionId])

  // The History API, not router.push: it updates the URL at once (Next syncs
  // it into useSearchParams), so the New session dialog closing right after,
  // which rewrites the URL from window.location, keeps it.
  const openNewSession = useCallback(
    (sessionId: string) => {
      if (!onHome) return setPersistedSessionId(sessionId)
      const params = latestParams()
      params.set('session', sessionId)
      if (typeof window !== 'undefined')
        window.history.pushState(null, '', `?${params.toString()}`)
      else router.push(`?${params.toString()}`, { scroll: false })
    },
    [onHome, latestParams, router, setPersistedSessionId],
  )

  // --- Starting sessions ---------------------------------------------------
  const createDetachedPane = useCallback(
    (
      paneName: string,
      targetProjectId: string,
      workingDir?: string,
      agentToolSlug?: string,
      host?: string,
      sessionName?: string,
      firstMessage?: string,
    ) =>
      createProjectPane(paneName, targetProjectId, workingDir, agentToolSlug, {
        detached: true,
        host,
        sessionName,
        firstMessage,
      }),
    [createProjectPane],
  )

  // A fresh project link uses the same host choices as New session. Only an
  // owner's explicit directory names a location on this machine.
  const startupKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!projectId) {
      startupKeyRef.current = null
      return
    }
    if (isLoading || isPaneCreating || panesFailed || status !== 'ready') return
    const startupKey = `${projectId}:${projectPath ?? ''}`
    if (startupKeyRef.current === startupKey) return
    startupKeyRef.current = startupKey

    const project = projects.find((p) => p.enabled && p.id === projectId)
    const existing = projectLinkSessionId(project, sessions)
    if (existing) {
      if (existing !== chosenSessionId) switchToSession(existing)
      return
    }
    if (isCollaborator || !projectPath) {
      if (
        project &&
        (!isCollaborator ||
          permissions?.interactiveTerminals ||
          workProjects?.includes(project.id))
      ) {
        // TerminalTabs subscribes later in this same mount.
        queueMicrotask(() => requestNewSession(projectId))
      }
      return
    }
    // A failed start is not retried: each retry would start sessions again.
    createDetachedPane(
      projectPaneName(projectId, panes),
      projectId,
      projectPath,
      projectLinkStartMode(project),
    )
      .then((pane) => {
        const target = newPaneSessionId(pane)
        if (target) switchToSession(target)
      })
      .catch((error) => {
        // eslint-disable-next-line no-console -- action error boundary
        console.error('Failed to start a session for the project link:', error)
      })
  }, [
    chosenSessionId,
    createDetachedPane,
    isCollaborator,
    isLoading,
    isPaneCreating,
    panes,
    panesFailed,
    permissions?.interactiveTerminals,
    workProjects,
    projectId,
    projectPath,
    projects,
    sessions,
    status,
    switchToSession,
  ])

  /** New session: a refused create (a host away, a project Tether won't
   * start) reaches the caller, which says why; what follows only logs. */
  const handleNewTerminalForProject = useCallback(
    async (
      targetProjectId: string,
      mode?: string,
      rootPath?: string | null,
      host?: string,
      name?: string,
      firstMessage?: string,
    ): Promise<void> => {
      let workingDir = rootPath
      // Only a local launch can use the hub's copy of a project path.
      if (workingDir === undefined && !host) {
        const project = projects.find(
          (p) => p.enabled && p.id === targetProjectId,
        )
        if (!project) return
        workingDir = project.root_path
      }
      // `shell` asks for a shell alone; no mode, for the project's default agent too.
      const pane = await createDetachedPane(
        projectPaneName(targetProjectId, panes),
        targetProjectId,
        workingDir ?? undefined,
        mode,
        host,
        name,
        firstMessage,
      )
      try {
        const targetMode = mode ?? pane.active_mode
        const target = pane.sessions.find((s) => s.mode === targetMode)
        if (!target) {
          // eslint-disable-next-line no-console -- action error boundary
          console.error('New pane missing session for mode:', targetMode)
          return
        }
        openNewSession(target.id)
        if (targetMode !== 'shell' && !target.temporary_join) {
          await delay(TMUX_INIT_DELAY_MS)
          await startAgent(target.id)
        }
      } catch (error) {
        // eslint-disable-next-line no-console -- action error boundary
        console.error('Failed to create project pane:', error)
      }
    },
    [projects, panes, createDetachedPane, openNewSession, startAgent],
  )

  // --- The open session's terminal ----------------------------------------
  const terminalRefs = useRef<Map<string, TerminalHandle>>(new Map())
  const [terminalStatuses, setTerminalStatuses] = useState<
    Map<string, ConnectionStatus>
  >(new Map())
  const { fontSize, setFontSize } = useTerminalSettings(
    sessions.find((session) => session.id === activeSessionId)?.project_id ??
      undefined,
  )

  const handleStatusChange = useCallback(
    (sessionId: string, status: ConnectionStatus) => {
      setTerminalStatuses((prev) =>
        prev.get(sessionId) === status
          ? prev
          : new Map(prev).set(sessionId, status),
      )
      // The owner or a remote host may have ended or unshared this run.
      // Refresh both lists without guessing which rows the viewer can see.
      if (status === 'session_dead' || status === 'access_denied')
        invalidatePanesAndSessions(queryClient)
    },
    [queryClient],
  )
  // The open session's terminal, else the first mounted one, so typing is
  // never dropped while the view catches up.
  const activeHandle = useCallback(
    () =>
      (activeSessionId
        ? terminalRefs.current.get(activeSessionId)
        : undefined) ?? terminalRefs.current.values().next().value,
    [activeSessionId],
  )
  const handleKeyboardInput = useCallback(
    (data: string) => activeHandle()?.sendInput(data),
    [activeHandle],
  )
  const handleKeyboardPaste = useCallback(
    (text: string) => void activeHandle()?.pasteInput(text),
    [activeHandle],
  )
  const setTerminalRef = useCallback(
    (sessionId: string, handle: TerminalHandle | null) =>
      handle
        ? terminalRefs.current.set(sessionId, handle)
        : terminalRefs.current.delete(sessionId),
    [],
  )

  // --- Switcher actions ----------------------------------------------------
  const handleSwitchSession = useCallback(
    (session: SessionRef) => {
      const sessionId = getSlotSessionId(session)
      if (sessionId) switchToSession(sessionId)
    },
    [switchToSession],
  )

  // Resets only the visible session (shell or agent, not both).
  const handleResetSession = useCallback(
    async (session: ActiveSession) => {
      const sessionId = session.sessionId || null
      if (!sessionId || !session.can.reset) return
      const newSession = await reset(sessionId)
      // The pane lists pick up the new session id.
      invalidatePanesAndSessions(queryClient)
      switchToSession(newSession.id)
    },
    [reset, switchToSession, queryClient],
  )

  const handleCloseSession = useCallback(
    async (
      session: ActiveSession,
      options: { keepCheckIns?: boolean } = {},
    ) => {
      const sessionId = session.sessionId || null
      if (!sessionId) return
      const next = afterSessionEnds(
        await remove(sessionId, options),
        sessionId,
        activeSessionId,
      )
      if (next === 'clear') clearActiveSession()
      else if (next !== 'stay') switchToSession(next.open)
    },
    [activeSessionId, clearActiveSession, remove, switchToSession],
  )

  // Shell <-> agent tool on a project session.
  const [isModeSwitching, setIsModeSwitching] = useState(false)
  const [modeSwitchError, setModeSwitchError] = useState<{
    message: string
  } | null>(null)
  const clearModeSwitchError = useCallback(() => setModeSwitchError(null), [])
  const handleModeSwitch = useCallback(
    async (session: ActiveSession, choice: ModeChoice) => {
      if (!session.canSwitchMode || isModeSwitching) return
      const mode = typeof choice === 'string' ? choice : choice.mode
      setIsModeSwitching(true)
      setModeSwitchError(null)
      try {
        if (typeof choice !== 'string' && choice.action === 'new') {
          await handleNewTerminalForProject(
            session.projectId,
            mode,
            session.workingDir,
            session.host,
          )
          return
        }
        const change = modeChangeTarget(
          session,
          choice,
          getCachedPanes(queryClient, panes),
        )
        const updated =
          change.kind === 'show'
            ? await setActiveMode(change.paneId, mode)
            : await switchTool({
                paneId: change.paneId,
                slug: mode,
                replace: change.kind === 'replace' ? change.replace : undefined,
              })
        const target = updated.sessions.find((s) => s.mode === mode)
        if (!target) throw new Error('This session is no longer available.')
        // Returning to a companion is navigation, never an implicit respawn.
        if (change.kind !== 'show' && agentNeedsStart(getAgentState(target)))
          await startAgent(target.id)
        switchToSession(target.id)
      } catch (error) {
        const name = agentTools.find((tool) => tool.slug === mode)?.name ?? mode
        setModeSwitchError(modeSwitchFailure(name, error))
      } finally {
        setIsModeSwitching(false)
      }
    },
    [
      agentTools,
      isModeSwitching,
      handleNewTerminalForProject,
      queryClient,
      panes,
      switchTool,
      setActiveMode,
      startAgent,
      switchToSession,
    ],
  )

  // --- New session dialog, kept in the `modal` URL param --------------------
  const [showTerminalManager, setShowTerminalManager] = useState(false)
  const urlModal = searchParams.get('modal')
  useEffect(() => {
    setShowTerminalManager(urlModal === NEW_SESSION_MODAL)
  }, [urlModal])
  const setModalParam = useCallback(
    (value: string | null) => {
      const params = latestParams()
      if (value === null) params.delete('modal')
      else params.set('modal', value)
      const query = params.toString()
      router.replace(`${pathname}${query ? `?${query}` : ''}`, {
        scroll: false,
      })
    },
    [latestParams, router, pathname],
  )
  const handleOpenTerminalManager = useCallback(() => {
    setShowTerminalManager(true)
    setModalParam(NEW_SESSION_MODAL)
  }, [setModalParam])
  const handleCloseTerminalManager = useCallback(() => {
    setShowTerminalManager(false)
    setModalParam(null)
  }, [setModalParam])

  useSessionShortcuts(activeSessions, activeSessionId, handleSwitchSession)
  const uploads = useTerminalActionHandlers({ terminalRefs, activeSessionId })

  return {
    isLoading,
    isMobile,
    sessions,
    activeSessions,
    activeSessionId,
    terminalStatuses,
    fontSize,
    setFontSize,
    setTerminalRef,
    handleStatusChange,
    handleKeyboardInput,
    handleKeyboardPaste,
    handleNewTerminalForProject,
    showTerminalManager,
    handleOpenTerminalManager,
    handleCloseTerminalManager,
    handleSwitchSession,
    handleResetSession,
    handleCloseSession,
    handleModeSwitch,
    isModeSwitching,
    modeSwitchError,
    clearModeSwitchError,
    ...uploads,
  }
}

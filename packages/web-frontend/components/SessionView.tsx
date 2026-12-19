'use client'

import { useRouter } from 'next/navigation'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ContinueNotice } from '@/components/ContinueNotice'
import { EmptySessionState } from '@/components/EmptySessionState'
import type { Reading } from '@/components/files/LinkedFile'
import { useImageViewer } from '@/components/files/useImageViewer'
import { useFrame } from '@/components/frame/FrameContext'
import { TerminalComponent, type TerminalHandle } from '@/components/Terminal'
import {
  ConnectionNotice,
  HostNotice,
  ModelSwitchNotice,
  SignInLinkNotice,
  SizeClaimedNotice,
  SizeHolderNotice,
  WatchModeNotice,
} from '@/components/TerminalNotice'
import type {
  AccessModeState,
  ConnectionStatus,
  HostAway,
} from '@/components/terminal.types'
import {
  OutputFindBar,
  UnifiedTerminalHeaderContent as UnifiedTerminalHeader,
} from '@/components/terminal-header'
import { isImagePath } from '@/lib/chat-images'
import {
  type FilesRequest,
  type OpenRequest,
  setFilesOpener,
} from '@/lib/files-opener'
import {
  type SessionInput,
  useReportSessionInput,
} from '@/lib/frame/session-input'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import {
  powerHost,
  signInToolOf,
  useSignInLink,
} from '@/lib/hooks/use-host-admin'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import { useDraftInsertion } from '@/lib/insert-chat'
import { openScaledPage } from '@/lib/render'
import {
  type ActiveSession,
  getShownSession,
  type ModeChoice,
  type SessionRef,
} from '@/lib/utils/slot'
import {
  resolveWorkbenchTab,
  type WorkbenchTab,
  workbenchHref,
} from '@/lib/workbench'
import {
  focusWorkbenchShell,
  isOutputFindKey,
  openDockedWorkbench,
  resolveModeSwitchAction,
  toggleDockedWorkbench,
  useOutputFindRequests,
  useWorkbenchDock,
  type WorkbenchChangesScope,
  workbenchSessionKey,
} from '@/lib/workbench-dock'
import { sessionJoinTarget } from './collab/SessionJoinPanel'

const LazyChatSession = lazy(() =>
  import('@/components/chat/ChatSession').then((mod) => ({
    default: mod.ChatSession,
  })),
)
const LazyLinkedFile = lazy(() =>
  import('@/components/files/LinkedFile').then((mod) => ({
    default: mod.LinkedFile,
  })),
)

function terminalInput(
  status: ConnectionStatus | undefined,
  away: HostAway | null,
  canType: boolean,
  access: AccessModeState | null,
): SessionInput {
  if (status === 'session_dead') return 'ended'
  if (status === 'access_denied') return 'unavailable'
  if (!status || status === 'connecting') return 'checking'
  if (status !== 'connected' || away) return 'offline'
  if (canType) return 'type'
  if (access?.mode === 'watch') return access.canJoin ? 'join' : 'watch'
  return 'checking'
}

/** How long "Now sized for this window" stays after Use here. */
const SIZE_CLAIMED_MS = 6000

/** The link bar for a sign-in session; mounted only for one, so the query runs only then. */
function SignInLink({ sessionId, tool }: { sessionId: string; tool: string }) {
  const link = useSignInLink(sessionId, true)
  const { enabledTools } = useAgentTools()
  if (!link.data) return null
  return (
    <SignInLinkNotice
      url={link.data}
      tool={enabledTools.find((t) => t.slug === tool)?.name ?? tool}
    />
  )
}

export interface SessionViewProps {
  sessions: ActiveSession[]
  activeSessionId?: string | null
  fontSize: TerminalFontSize
  isMobile?: boolean
  onTerminalRef?: (sessionId: string, handle: TerminalHandle | null) => void
  onStatusChange?: (sessionId: string, status: ConnectionStatus) => void
  onInputSessionChange?: (
    sessionId: string | null,
    temporaryJoin: boolean,
  ) => void
  terminalStatuses?: Map<string, ConnectionStatus>
  onSwitch?: (session: SessionRef) => void
  onFontSizeChange?: (size: TerminalFontSize) => void
  onReset?: (session: ActiveSession) => void
  onCloseSession?: (session: ActiveSession) => void
  onUpload?: (sessionId?: string) => void
  onFilePaste?: (
    file: File | File[],
    sessionId?: string,
  ) => void | Promise<void>
  onNewSession?: () => void
  onModeSwitch?: (
    session: ActiveSession,
    mode: ModeChoice,
  ) => void | Promise<void>
  isModeSwitching?: boolean
  onChatBack?: () => void
}

/**
 * One session at a time: its slim header (state badge, name, context fill,
 * where chip, Workbench toggle, menu) over its live view and floating Alt+F find bar.
 */
export function SessionView({
  sessions,
  activeSessionId,
  fontSize,
  isMobile = false,
  onTerminalRef,
  onStatusChange,
  onInputSessionChange,
  terminalStatuses,
  onSwitch,
  onFontSizeChange,
  onReset,
  onCloseSession,
  onUpload,
  onFilePaste,
  onNewSession,
  onModeSwitch,
  isModeSwitching,
  onChatBack,
}: SessionViewProps) {
  const frame = useFrame()
  const router = useRouter()
  const auth = useAuthSession()
  const { isCollaborator, multiUser, permissions, status: authStatus } = auth
  const viewChanges = !isCollaborator || permissions?.viewChanges === true
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const handleRef = useRef<TerminalHandle | null>(null)
  const session = getShownSession(sessions, activeSessionId)
  const sessionId = session?.sessionId || null
  const sessionKey = workbenchSessionKey(session)
  // Desktop docks the Workbench beside the session; phone (<560px / coarse) navigates full-screen.
  const canDock = frame ? frame.docked : !isMobile
  const dock = useWorkbenchDock(sessionKey, {
    isCollaborator,
    viewChanges,
    isPhone: !canDock,
  })
  // A sign-in session shows the link its tool printed as one tappable link.
  const signInTool = session
    ? signInToolOf(session.task ?? session.title)
    : null
  const chat = session?.chat === true
  const canSearchMessages =
    sessionId &&
    /^[0-9a-f]{8}$/.test(sessionId) &&
    authStatus === 'ready' &&
    !isCollaborator &&
    !session?.host &&
    session?.mode &&
    session.mode !== 'shell'
  const conversation = canSearchMessages
    ? {
        session: sessionId,
        tool: chat
          ? 'aico-agent'
          : session.mode === 'claude'
            ? 'claude-code'
            : session.mode,
      }
    : undefined

  // Close the floating find bar when switching sessions.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when session changes
  useEffect(() => {
    setFindOpen(false)
  }, [sessionId])

  const openFind = useCallback(() => {
    if (!sessionId || (chat && !canSearchMessages)) return
    setFindOpen(true)
    setFindFocusNonce((count) => count + 1)
  }, [chat, canSearchMessages, sessionId])

  useOutputFindRequests(openFind)

  // Fallback Alt+F listener when SessionView renders outside FrameProvider (e.g. unit tests).
  useEffect(() => {
    if (frame) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isOutputFindKey(event)) return
      event.preventDefault()
      event.stopPropagation()
      openFind()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [frame, openFind])

  const openPhoneWorkbench = useCallback(
    (
      tab?: WorkbenchTab,
      options?: {
        filesRequest?: FilesRequest | null
        changesScope?: WorkbenchChangesScope | null
      },
    ) => {
      const targetTab = resolveWorkbenchTab(tab, {
        isCollaborator,
        viewChanges,
        isPhone: true,
      })
      const filesReq = options?.filesRequest
      const href = workbenchHref(targetTab, {
        session: sessionId,
        project: options?.changesScope?.project ?? session?.projectId ?? null,
        host: options?.changesScope?.host ?? session?.host ?? null,
        branch: options?.changesScope?.branch ?? null,
        path: filesReq?.kind === 'path' ? filesReq.path : undefined,
        view:
          filesReq?.kind === 'shared'
            ? 'shared'
            : filesReq?.source
              ? 'source'
              : undefined,
        show: filesReq?.kind === 'shared' ? filesReq.showId : undefined,
      })
      router.push(href)
    },
    [
      viewChanges,
      isCollaborator,
      router,
      session?.host,
      session?.projectId,
      sessionId,
    ],
  )

  // Only directories and lists of shares need a file browser.
  const browseFiles = useCallback(
    (request: FilesRequest | null) => {
      if (isCollaborator) return
      if (canDock) {
        openDockedWorkbench(sessionKey, 'files', {
          filesRequest: request,
          filter: { isCollaborator: false, isPhone: false },
        })
        return
      }
      openPhoneWorkbench('files', { filesRequest: request })
    },
    [canDock, isCollaborator, openPhoneWorkbench, sessionKey],
  )

  const [reading, setReading] = useState<Reading | null>(null)
  const images = useImageViewer(sessionKey, isMobile)
  const showImageSet = images.show
  const showImages = useCallback(
    (request: Extract<OpenRequest, { kind: 'images' }>) => {
      const current = sessionId && !session?.host
      showImageSet({
        selected: request.selected,
        history: current && chat ? `aico-agent:${sessionId}` : undefined,
        session: current && !chat ? sessionId : undefined,
        mode: session?.mode,
        paths: current ? (handleRef.current?.getImagePaths?.() ?? []) : [],
      })
    },
    [chat, session?.host, session?.mode, sessionId, showImageSet],
  )
  const openImages = useMemo(
    () =>
      !session?.host && !isCollaborator
        ? () => showImages({ kind: 'images' })
        : undefined,
    [isCollaborator, session?.host, showImages],
  )
  const showFiles = (request: OpenRequest | null) => {
    if (isCollaborator) return
    if (request?.kind === 'images') return showImages(request)
    if (request?.kind !== 'path') return browseFiles(request)
    if (request.origin) {
      const { host, session: id } = request.origin
      const origin = sessions.find(
        (item) => item.host === host && item.sessionId === id,
      )
      setReading({
        ...request,
        remote: { host, sessionId: id ?? '', workingDir: origin?.workingDir },
      })
    } else if (request.terminal && session?.host && sessionId) {
      setReading({
        ...request,
        remote: {
          sessionId,
          host: session.host,
          workingDir: session.workingDir,
        },
      })
    } else if (!request.source && isImagePath(request.path)) {
      showImages({ kind: 'images', selected: request.path })
    } else if (request.source || !openScaledPage(request.path, request.page)) {
      setReading(request)
    }
  }
  const reader = !isCollaborator && (
    <>
      {images.viewer}
      {reading && (
        <Suspense fallback={null}>
          <LazyLinkedFile
            key={JSON.stringify([reading.remote, reading.path])}
            request={reading}
            onClose={() => setReading(null)}
            onFolder={(path) => {
              setReading(null)
              browseFiles({ kind: 'path', path })
            }}
          />
        </Suspense>
      )}
    </>
  )
  const showFilesRef = useRef(showFiles)
  showFilesRef.current = showFiles
  useEffect(() => {
    setFilesOpener((request) => showFilesRef.current(request))
    return () => setFilesOpener(null)
  }, [])

  const handleToggleWorkbench = useCallback(() => {
    if (canDock) {
      toggleDockedWorkbench(sessionKey, {
        filter: { isCollaborator, viewChanges, isPhone: false },
      })
      return
    }
    openPhoneWorkbench(dock.tab)
  }, [
    canDock,
    dock.tab,
    viewChanges,
    isCollaborator,
    openPhoneWorkbench,
    sessionKey,
  ])

  const handleOpenChanges = useCallback(
    (scope: WorkbenchChangesScope) => {
      if (canDock) {
        openDockedWorkbench(sessionKey, 'changes', {
          changesScope: {
            ...scope,
            workingDir: session?.workingDir,
            sessionHost: session?.host ?? null,
          },
          filter: { isCollaborator, viewChanges, isPhone: false },
        })
        return
      }
      openPhoneWorkbench('changes', { changesScope: scope })
    },
    [
      canDock,
      viewChanges,
      isCollaborator,
      openPhoneWorkbench,
      sessionKey,
      session?.workingDir,
      session?.host,
    ],
  )

  const handleOpenPreview = useCallback(
    (projectId: string) => {
      if (canDock) {
        openDockedWorkbench(sessionKey, 'preview', {
          filter: { isCollaborator, viewChanges, isPhone: false },
        })
        return
      }
      openPhoneWorkbench('preview', {
        changesScope: { project: projectId, host: session?.host ?? null },
      })
    },
    [
      canDock,
      viewChanges,
      isCollaborator,
      openPhoneWorkbench,
      session?.host,
      sessionKey,
    ],
  )

  // ModeToggle <-> Shell focus rule: on desktop, when Workbench is open on Shell,
  // choosing `shell` focuses the docked Shell tab instead of mounting a duplicate view.
  const handleModeSwitch = useCallback(
    (mode: ModeChoice) => {
      if (!session) return
      const action = resolveModeSwitchAction({
        targetMode: typeof mode === 'string' ? mode : mode.mode,
        canDock,
        dockOpen: dock.open,
        dockTab: dock.tab,
        session,
      })
      if (action.kind === 'focus-workbench-shell') {
        focusWorkbenchShell(sessionKey)
        return
      }
      return onModeSwitch?.(session, mode)
    },
    [canDock, dock.open, dock.tab, onModeSwitch, session, sessionKey],
  )

  const status = sessionId ? terminalStatuses?.get(sessionId) : undefined
  // Which view (session and redraw) has shown live output.
  const termKey = `${sessionId}:${refreshVersion}`
  const [connectedKey, setConnectedKey] = useState<string | null>(null)
  // Another device holds this session's shared size ("Viewing on …").
  const [sizeHolder, setSizeHolder] = useState<{
    key: string
    name: string
  } | null>(null)
  const onSizeHolderChange = useCallback(
    (name: string | null) =>
      setSizeHolder(name === null ? null : { key: termKey, name }),
    [termKey],
  )
  // Use here was pressed on this session: the bar confirms it for a while.
  const [claimedKey, setClaimedKey] = useState<string | null>(null)
  useEffect(() => {
    if (!claimedKey) return
    const timer = setTimeout(() => setClaimedKey(null), SIZE_CLAIMED_MS)
    return () => clearTimeout(timer)
  }, [claimedKey])
  // A remote session's host can't be reached right now.
  const [hostAway, setHostAway] = useState<(HostAway & { key: string }) | null>(
    null,
  )
  const onHostStateChange = useCallback(
    (away: HostAway | null) =>
      setHostAway(away === null ? null : { ...away, key: termKey }),
    [termKey],
  )
  // Server-enforced watch-only / interactive mode on shared sessions.
  const [accessMode, setAccessMode] = useState<
    (AccessModeState & { key: string }) | null
  >(null)
  const onAccessModeChange = useCallback(
    (access: AccessModeState | null) =>
      setAccessMode(access === null ? null : { ...access, key: termKey }),
    [termKey],
  )
  useEffect(() => {
    if (status === 'connected') setConnectedKey(termKey)
  }, [status, termKey])
  const refresh = useCallback(() => {
    setRefreshVersion((current) => current + 1)
    if (typeof window !== 'undefined') {
      requestAnimationFrame(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }
  }, [])

  const access = accessMode?.key === termKey ? accessMode : null
  const awayHere =
    !chat && hostAway?.key === termKey && status === 'connected'
      ? hostAway
      : null
  // Each connection to a shared hub starts with fresh permissions. Wait for
  // this terminal's own mode before offering input, even after a redraw.
  const closed = status === 'session_dead' || status === 'access_denied'
  const readOnly =
    closed ||
    access?.mode === 'watch' ||
    (authStatus === 'checking' && !access) ||
    (multiUser && !!sessionId && (status !== 'connected' || !access))
  const inputSession = !chat && !readOnly && !awayHere ? sessionId : null
  useReportSessionInput(
    chat ? null : sessionId,
    session?.liveGeneration,
    terminalInput(status, awayHere, !!inputSession, access),
  )
  const temporaryJoin = !!(session?.temporaryJoin || access?.temporaryJoin)
  const canManage = !readOnly && !temporaryJoin
  useDraftInsertion(
    session?.title || 'Session',
    inputSession && !isCollaborator && status === 'connected'
      ? async (text) => {
          const handle = handleRef.current
          if (!handle) return false
          await handle.pasteInput(` ${text} `)
          return handle.inputArrived()
        }
      : undefined,
    authStatus === 'ready' &&
      session?.mode &&
      session.mode !== 'shell' &&
      !signInTool
      ? inputSession
      : null,
    session?.liveGeneration,
  )
  useEffect(() => {
    onInputSessionChange?.(inputSession, temporaryJoin)
  }, [inputSession, temporaryJoin, onInputSessionChange])

  const handleTerminalRef = useCallback(
    (handle: TerminalHandle | null) => {
      handleRef.current = handle
      if (sessionId) onTerminalRef?.(sessionId, handle)
    },
    [onTerminalRef, sessionId],
  )
  const handleTerminalStatusChange = useCallback(
    (nextStatus: ConnectionStatus) => {
      if (sessionId) onStatusChange?.(sessionId, nextStatus)
    },
    [onStatusChange, sessionId],
  )
  const handleTerminalFilePaste = useCallback(
    (file: File | File[]) => {
      if (sessionId) void onFilePaste?.(file, sessionId)
    },
    [onFilePaste, sessionId],
  )
  const handleHeaderReset = useCallback(() => {
    if (session) onReset?.(session)
  }, [onReset, session])
  const handleHeaderClose = useCallback(() => {
    if (session) onCloseSession?.(session)
  }, [onCloseSession, session])
  const handleHeaderUpload = useCallback(() => {
    if (inputSession) onUpload?.(inputSession)
  }, [inputSession, onUpload])

  if (!session) {
    return (
      <>
        {reader}
        <EmptySessionState
          slots={sessions}
          onOpen={onSwitch}
          onNewSession={onNewSession}
          onFiles={isCollaborator ? undefined : () => showFiles(null)}
        />
      </>
    )
  }

  const findBar = (
    <OutputFindBar
      key={sessionKey}
      conversation={conversation}
      onMessage={(href) => (frame ? frame.open(href) : router.push(href))}
      isOpen={findOpen}
      focusNonce={findFocusNonce}
      onClose={() => setFindOpen(false)}
      isMobile={isMobile}
      onSearch={(query, options) =>
        handleRef.current?.search(query, options) ?? {
          query,
          totalMatches: 0,
          activeIndex: -1,
          found: false,
        }
      }
      onClearSearch={() => handleRef.current?.clearSearch()}
    />
  )

  const joinSession = closed
    ? undefined
    : sessionJoinTarget(auth, session, session.title)

  if (session.chat && sessionId)
    return (
      <>
        {reader}
        <Suspense fallback={null}>
          <LazyChatSession
            key={sessionId}
            id={sessionId}
            generation={session.liveGeneration}
            joinSession={joinSession}
            temporaryJoin={session.temporaryJoin === true}
            onFind={conversation ? openFind : undefined}
            findBar={conversation ? findBar : undefined}
            agentName={session.agentName}
            project={session.projectLabel}
            onBack={onChatBack}
            onImages={openImages && (images.resume ?? openImages)}
            reviewing={!!images.resume}
          />
        </Suspense>
      </>
    )

  const watchHere =
    !chat && !awayHere && access?.mode === 'watch' && status === 'connected'
      ? access
      : null
  const holderShown =
    !chat &&
    !awayHere &&
    !readOnly &&
    sizeHolder?.key === termKey &&
    status === 'connected'
  // Use here was pressed on this session and the size is this view's now.
  const claimedShown = !readOnly && !holderShown && claimedKey === termKey
  const sizeNotice = watchHere ? (
    <WatchModeNotice
      ownerName={watchHere.owner?.name ?? null}
      onJoin={
        watchHere.canJoin
          ? () => handleRef.current?.setInteractive?.(true)
          : undefined
      }
      isMobile={isMobile}
    />
  ) : holderShown ? (
    <SizeHolderNotice
      holder={sizeHolder.name}
      onUseHere={() => {
        handleRef.current?.claimSize()
        setClaimedKey(termKey)
      }}
      isMobile={isMobile}
    />
  ) : claimedShown ? (
    <SizeClaimedNotice
      onDismiss={() => setClaimedKey(null)}
      isMobile={isMobile}
    />
  ) : null

  return (
    <div className="h-full w-full" style={{ backgroundColor: 'var(--rim)' }}>
      {reader}
      <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
        <UnifiedTerminalHeader
          key={session.sessionId}
          session={session}
          joinSession={joinSession}
          isActive={true}
          fontSize={fontSize}
          onFontSizeChange={chat ? undefined : onFontSizeChange}
          onReset={
            onReset && session.can.reset && !chat && canManage
              ? handleHeaderReset
              : undefined
          }
          onCloseSession={
            onCloseSession && session.can.end && canManage
              ? handleHeaderClose
              : undefined
          }
          onRefresh={chat ? undefined : refresh}
          onUpload={
            onUpload && inputSession && canManage
              ? handleHeaderUpload
              : undefined
          }
          onOpenFind={sessionId && !chat ? openFind : undefined}
          onOpenImages={openImages}
          onResumeImages={!isCollaborator ? images.resume : undefined}
          onToggleWorkbench={handleToggleWorkbench}
          workbenchOpen={canDock && dock.open}
          onOpenChanges={handleOpenChanges}
          onOpenPreview={handleOpenPreview}
          onModeSwitch={
            onModeSwitch && canManage ? handleModeSwitch : undefined
          }
          isModeSwitching={isModeSwitching}
          isMobile={isMobile}
          connectionStatus={
            chat
              ? undefined
              : awayHere
                ? awayHere.state === 'connecting'
                  ? 'connecting'
                  : 'disconnected'
                : status
          }
        />

        {session.modelSwitch && (
          <ModelSwitchNotice
            key={session.modelSwitch.key}
            change={session.modelSwitch}
          />
        )}

        {!signInTool && !readOnly && !isCollaborator && (
          <ContinueNotice slot={session} />
        )}

        {signInTool && sessionId && !isCollaborator && (
          <SignInLink sessionId={sessionId} tool={signInTool} />
        )}

        {/* The size bar sits above the session, never over its output. */}
        {sizeNotice}

        {/* Ink session surface inside one steady frame-edge hairline */}
        <div
          className="relative mx-1 mb-1 min-h-0 min-w-0 flex-1 overflow-hidden rounded"
          style={{
            backgroundColor: 'var(--ink)',
            boxShadow: 'inset 0 0 0 1px var(--frame-edge)',
          }}
        >
          {sessionId && findBar}
          {sessionId && !chat && (
            <TerminalComponent
              key={`${sessionId}:${refreshVersion}`}
              ref={handleTerminalRef}
              sessionId={sessionId}
              sessionMode={session.mode}
              workingDir={session.workingDir || undefined}
              className="h-full"
              fontSize={fontSize}
              onStatusChange={handleTerminalStatusChange}
              onFilePaste={
                onFilePaste && inputSession
                  ? handleTerminalFilePaste
                  : undefined
              }
              onSizeHolderChange={onSizeHolderChange}
              onHostStateChange={onHostStateChange}
              onAccessModeChange={onAccessModeChange}
            />
          )}
          {sessionId && !chat && (
            <ConnectionNotice
              status={status}
              hasConnected={connectedKey === termKey}
              onReconnect={() => handleRef.current?.reconnect()}
              onNewSession={onNewSession}
            />
          )}
          {awayHere && (
            <HostNotice
              away={awayHere}
              onReconnect={() => handleRef.current?.reconnectHost()}
              onPowerOn={
                isCollaborator
                  ? undefined
                  : () => powerHost(awayHere.host, 'on')
              }
            />
          )}
        </div>
      </div>
    </div>
  )
}

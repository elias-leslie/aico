'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ContinueNotice } from '@/components/ContinueNotice'
import { ChatSession } from '@/components/chat/ChatSession'
import { EmptySessionState } from '@/components/EmptySessionState'
import { FilesDialog } from '@/components/files/FilesDialog'
import type { TerminalMode } from '@/components/ModeToggle'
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
import { UnifiedTerminalHeaderContent as UnifiedTerminalHeader } from '@/components/terminal-header'
import type { ProjectSource } from '@/lib/api/pane-files'
import { type FilesRequest, setFilesOpener } from '@/lib/files-opener'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import {
  powerHost,
  signInToolOf,
  useSignInLink,
} from '@/lib/hooks/use-host-admin'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import {
  type ActiveSession,
  filesSourceFor,
  getShownSession,
  type SessionRef,
} from '@/lib/utils/slot'
import { openFilesWindow } from '@/lib/workbench'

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
  terminalStatuses?: Map<string, ConnectionStatus>
  onSwitch?: (session: SessionRef) => void
  onFontSizeChange?: (size: TerminalFontSize) => void
  onReset?: (session: ActiveSession) => void
  onCloseSession?: (session: ActiveSession) => void
  onUpload?: (sessionId?: string) => void
  onFilePaste?: (file: File, sessionId?: string) => void | Promise<void>
  onNewSession?: () => void
  onModeSwitch?: (
    session: ActiveSession,
    mode: TerminalMode,
  ) => void | Promise<void>
  isModeSwitching?: boolean
  onChatBack?: () => void
}

/**
 * One session at a time: its bar (switcher, mode, search, files, menu) over
 * its live view.
 */
export function SessionView({
  sessions,
  activeSessionId,
  fontSize,
  isMobile = false,
  onTerminalRef,
  onStatusChange,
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
  const [refreshVersion, setRefreshVersion] = useState(0)
  // Files is open, on what it was asked to show.
  const [files, setFiles] = useState<{ request: FilesRequest | null } | null>(
    null,
  )
  const handleRef = useRef<TerminalHandle | null>(null)
  const session = getShownSession(sessions, activeSessionId)
  const sessionId = session?.sessionId || null
  // A sign-in session shows the link its tool printed as one tappable link.
  const signInTool = session
    ? signInToolOf(session.task ?? session.title)
    : null
  // Its container's folder, or (a standalone session) its own.
  const project: ProjectSource | null = session ? filesSourceFor(session) : null
  // Shares and clicked paths open in this view's Files.
  // With no session open they open on Home and Shared.
  // Files opens in the Workbench window; where that can't be (a phone, a blocked window,
  // a session on another host, whose files are not here) it opens in this view.
  const showFiles = (request: FilesRequest | null) => {
    const remote = !!session?.host
    const opened =
      !remote &&
      openFilesWindow({
        project: session?.projectId ?? null,
        session: sessionId,
        path: request?.kind === 'path' ? request.path : undefined,
        shared:
          request?.kind === 'shared' ? (request.showId ?? true) : undefined,
      })
    if (!opened) setFiles({ request })
  }
  const showFilesRef = useRef(showFiles)
  showFilesRef.current = showFiles
  useEffect(() => {
    setFilesOpener((request) => showFilesRef.current(request))
    return () => setFilesOpener(null)
  }, [])
  const sessionName = (prefix: string) => {
    const match = sessions.find((candidate) =>
      candidate.sessionId?.startsWith(prefix),
    )
    return match ? match.title : null
  }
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

  // One Files dialog for the session on screen, or, with none, for Home and Shared.
  const filesDialog = files && (
    <FilesDialog
      isOpen={true}
      project={sessionId ? project : null}
      request={files.request}
      onClose={() => setFiles(null)}
      onInsertPath={
        sessionId ? (path) => handleRef.current?.pasteInput(path) : undefined
      }
      sessionName={sessionName}
    />
  )

  if (!session) {
    return (
      <>
        <EmptySessionState
          slots={sessions}
          onOpen={onSwitch}
          onNewSession={onNewSession}
          onFiles={() => showFiles(null)}
        />
        {filesDialog}
      </>
    )
  }

  if (session.chat && sessionId)
    return <ChatSession key={sessionId} id={sessionId} onBack={onChatBack} />

  // A chat has no PTY to refit, search or type keys into.
  const chat = session.chat === true
  const awayHere =
    !chat && hostAway?.key === termKey && status === 'connected'
      ? hostAway
      : null

  const watchHere =
    !chat &&
    !awayHere &&
    accessMode?.key === termKey &&
    accessMode.mode === 'watch' &&
    status === 'connected'
      ? accessMode
      : null
  const holderShown =
    !chat &&
    !awayHere &&
    !watchHere &&
    sizeHolder?.key === termKey &&
    status === 'connected'
  // Use here was pressed on this session and the size is this view's now.
  const claimedShown = !watchHere && !holderShown && claimedKey === termKey
  const sizeNotice = watchHere ? (
    <WatchModeNotice
      ownerName={watchHere.owner?.name ?? null}
      onJoin={() => handleRef.current?.setInteractive?.(true)}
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
      <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
        <UnifiedTerminalHeader
          session={session}
          isActive={true}
          fontSize={fontSize}
          onFontSizeChange={chat ? undefined : onFontSizeChange}
          onReset={
            onReset && session.can.reset && !chat
              ? () => onReset(session)
              : undefined
          }
          onCloseSession={
            onCloseSession && session.can.end
              ? () => onCloseSession(session)
              : undefined
          }
          onRefresh={chat ? undefined : refresh}
          onFiles={sessionId && !chat ? () => showFiles(null) : undefined}
          onUpload={
            onUpload && !chat
              ? () => onUpload(sessionId ?? undefined)
              : undefined
          }
          onModeSwitch={
            onModeSwitch ? (mode) => onModeSwitch(session, mode) : undefined
          }
          isModeSwitching={isModeSwitching}
          isMobile={isMobile}
          searchAlwaysOpen={!isMobile}
          connectionStatus={
            chat
              ? undefined
              : awayHere
                ? awayHere.state === 'connecting'
                  ? 'connecting'
                  : 'disconnected'
                : status
          }
          onSearch={
            sessionId && !chat
              ? (query, options) =>
                  handleRef.current?.search(query, options) ?? {
                    query,
                    totalMatches: 0,
                    activeIndex: -1,
                    found: false,
                  }
              : undefined
          }
          onClearSearch={
            sessionId && !chat
              ? () => handleRef.current?.clearSearch()
              : undefined
          }
        />

        {session.modelSwitch && (
          <ModelSwitchNotice
            key={session.modelSwitch.key}
            change={session.modelSwitch}
          />
        )}

        {!signInTool && <ContinueNotice slot={session} />}

        {signInTool && sessionId && (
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
          {sessionId && chat && <ChatSession key={sessionId} id={sessionId} />}
          {sessionId && !chat && (
            <TerminalComponent
              key={`${sessionId}:${refreshVersion}`}
              ref={(handle) => {
                handleRef.current = handle
                onTerminalRef?.(sessionId, handle)
              }}
              sessionId={sessionId}
              sessionMode={session.mode}
              workingDir={session.workingDir || undefined}
              className="h-full"
              fontSize={fontSize}
              onStatusChange={(status) => onStatusChange?.(sessionId, status)}
              onFilePaste={
                onFilePaste
                  ? (file) => {
                      void onFilePaste(file, sessionId)
                    }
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
              onPowerOn={() => powerHost(awayHere.host, 'on')}
            />
          )}
        </div>
        {filesDialog}
      </div>
    </div>
  )
}

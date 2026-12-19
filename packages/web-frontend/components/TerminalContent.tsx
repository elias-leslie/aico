'use client'

import { clsx } from 'clsx'
import { useRouter } from 'next/navigation'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { publishShownSession } from '@/lib/frame/shown-session'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import {
  type ActiveSession,
  getShownSession,
  getSlotPanelId,
  getSlotSessionId,
  type SessionRef,
} from '@/lib/utils/slot'
import {
  defaultWorkbenchTab,
  sharedLinkTarget,
  workbenchHref,
} from '@/lib/workbench'
import {
  openDockedWorkbench,
  useWorkbenchDock,
  workbenchSessionKey,
} from '@/lib/workbench-dock'
import { SessionAsk } from './asks/SessionAsk'
import { TeamPresence } from './collab/TeamPresence'
import { useFrame } from './frame/FrameContext'
import { LeftSide } from './frame/LeftSide'
import { Panel } from './frame/Panel'
import { Rail } from './frame/Rail'
import { TerminalFileSection } from './terminal-content/TerminalFileSection'
import { TerminalMobileSection } from './terminal-content/TerminalMobileSection'
import type { TerminalContentProps } from './terminal-content/types'

const LazyWorkbenchDock = lazy(() =>
  import('./workbench/WorkbenchDock').then((mod) => ({
    default: mod.WorkbenchDock,
  })),
)

export type { TerminalContentProps }

/**
 * Renders the session content area with navigation frame, docked desktop Workbench,
 * file upload, active session ask, and phone native typing bar.
 */
export function TerminalContent(props: TerminalContentProps) {
  const router = useRouter()
  const frame = useFrame()
  if (!frame) return <TerminalContentBody {...props} />
  const shown = getShownSession(props.activeSessions, props.activeSessionId)
  return (
    <TeamPresence
      sessionProject={shown?.projectKey ?? shown?.projectId ?? null}
      viewing={
        shown?.sessionId && !frame.page
          ? shown.host
            ? shown.sessionId + '@' + shown.host
            : shown.sessionId
          : undefined
      }
      onSession={(id) => {
        const target = props.activeSessions.find(
          (item) => item.sessionId === id,
        )
        if (!frame.docked) frame.setSheetOpen(false)
        if (target && !frame.page) props.onSwitchSession(target)
        else router.push(`/?session=${encodeURIComponent(id)}`)
      }}
    >
      <TerminalContentBody {...props} />
    </TeamPresence>
  )
}

function TerminalContentBody({
  activeSessions,
  fontSize,
  setFontSize,
  isMobile,
  setTerminalRef,
  handleStatusChange,
  terminalStatuses,
  onSwitchSession,
  onResetSession,
  onCloseSession,
  handleOpenTerminalManager,
  handleUploadClick,
  onModeSwitch,
  isModeSwitching,
  fileInputRef,
  progress,
  isUploading,
  uploadError,
  clearUploadError,
  uploadDone,
  clearUploadDone,
  handleFileInputChange,
  handleFileSelect,
  sessions,
  activeSessionId,
  handleKeyboardInput,
  handleKeyboardPaste,
  className,
}: TerminalContentProps) {
  // A share notice's Open from before shares went quiet still leads to the share.
  useEffect(() => {
    const target = sharedLinkTarget(window.location.search)
    if (target) window.location.replace(target)
  }, [])
  const frame = useFrame()
  const router = useRouter()
  const { isCollaborator, permissions, workProjects } = useAuthSession()
  const viewChanges = !isCollaborator || permissions?.viewChanges === true
  const shown = getShownSession(activeSessions, activeSessionId)
  // A deep link or a session picked from the sheet shows that session.
  const setSheetOpen = frame?.setSheetOpen
  const onPage = !!frame?.page
  // Not on first render: a page opened by its link (/needs-you on a phone)
  // keeps its sheet open.
  const firstSession = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a new session only
  useEffect(() => {
    if (firstSession.current) {
      firstSession.current = false
      return
    }
    if (!onPage && activeSessionId) setSheetOpen?.(false)
  }, [activeSessionId])
  useShownSessionPublisher(shown)
  const canDock = frame?.docked === true
  const atFull = canDock && frame.tier === 'full'
  const dock = useWorkbenchDock(workbenchSessionKey(shown ?? null), {
    isCollaborator,
    viewChanges,
    isPhone: !canDock,
  })
  const select = useCallback(
    (session: SessionRef) => {
      onSwitchSession(session)
      if (frame && !frame.docked) frame.setSheetOpen(false)
      else if (atFull) frame?.setTier('panel')
    },
    [atFull, frame, onSwitchSession],
  )

  const openSessionInWorkbench = useCallback(
    (session: SessionRef) => {
      select(session)
      const sid = getSlotSessionId(session)
      const key = sid || getSlotPanelId(session)
      const project =
        session.type === 'project'
          ? session.projectId
          : (session.projectId ?? session.projectKey ?? null)
      if (canDock) {
        openDockedWorkbench(key, undefined, {
          filter: { isCollaborator, viewChanges, isPhone: false },
        })
        return
      }
      const tab = defaultWorkbenchTab({
        isCollaborator,
        viewChanges,
        isPhone: true,
      })
      router.push(
        workbenchHref(tab, {
          session: sid,
          project,
          host: session.host ?? null,
        }),
      )
    },
    [canDock, viewChanges, isCollaborator, router, select],
  )

  const newSession =
    !isCollaborator || permissions?.interactiveTerminals || workProjects?.length
      ? handleOpenTerminalManager
      : undefined
  const currentId = shown?.id
  // Never carry another session's input permissions across a switch.
  const [inputSession, setInputSession] = useState<string | null>(null)
  const [temporaryJoin, setTemporaryJoin] = useState(false)
  const setInputAccess = useCallback(
    (id: string | null, temporary: boolean) => {
      setInputSession(id)
      setTemporaryJoin(temporary)
    },
    [],
  )
  const canType = !!inputSession && inputSession === shown?.sessionId
  const canManage = canType && !temporaryJoin && !shown?.temporaryJoin

  return (
    <div
      className={clsx(
        'relative flex h-full min-h-0 min-w-0 overflow-visible',
        className,
      )}
    >
      <LeftSide
        onNewSession={newSession}
        rail={
          <Rail
            slots={activeSessions}
            currentId={currentId}
            onSelect={select}
            onNewSession={newSession}
          />
        }
        panel={
          <Panel
            slots={activeSessions}
            currentId={currentId}
            onSelect={select}
            onOpenWorkbench={openSessionInWorkbench}
          />
        }
      />
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-visible"
        // Both the phone sheet and Full cover a still-mounted session.
        inert={atFull || (!canDock && !!frame?.sheetOpen)}
        data-testid="session-side"
      >
        {/* The session, file upload input, and upload status toasts */}
        <TerminalFileSection
          activeSessions={activeSessions}
          fontSize={fontSize}
          setTerminalRef={setTerminalRef}
          handleStatusChange={handleStatusChange}
          terminalStatuses={terminalStatuses}
          onSwitchSession={onSwitchSession}
          onResetSession={onResetSession}
          onCloseSession={onCloseSession}
          setFontSize={setFontSize}
          handleOpenTerminalManager={handleOpenTerminalManager}
          handleUploadClick={handleUploadClick}
          onModeSwitch={onModeSwitch}
          isModeSwitching={isModeSwitching}
          fileInputRef={fileInputRef}
          progress={progress}
          isUploading={isUploading}
          uploadError={uploadError}
          clearUploadError={clearUploadError}
          uploadDone={uploadDone}
          clearUploadDone={clearUploadDone}
          handleFileInputChange={handleFileInputChange}
          handleFileSelect={handleFileSelect}
          activeSessionId={activeSessionId}
          isMobile={isMobile}
          canUpload={canManage}
          onInputSessionChange={setInputAccess}
          onChatBack={
            frame && !frame.docked ? () => frame.setSheetOpen(true) : undefined
          }
        />

        {/* The open session's question for the owner, above where you type */}
        {!isCollaborator && canType && (
          <SessionAsk sessionId={inputSession} className="order-3 flex-none" />
        )}

        {/* Phone typing, key row, and Capture/Upload triggers while a session is open */}
        {canType && shown && (
          <TerminalMobileSection
            sessions={sessions}
            activeSessionId={activeSessionId}
            handleKeyboardInput={handleKeyboardInput}
            handleKeyboardPaste={handleKeyboardPaste}
            handleFileSelect={(files) => handleFileSelect(files, inputSession)}
            onUploadClick={
              canManage
                ? () => handleUploadClick(shown.sessionId ?? undefined)
                : undefined
            }
            isMobile={isMobile}
          />
        )}
      </div>

      {/* Desktop right-side docked Workbench beside the active session */}
      {canDock && dock.open && (
        <Suspense fallback={null}>
          <LazyWorkbenchDock
            session={shown ?? null}
            allSessions={activeSessions}
            fontSize={fontSize}
            inert={atFull}
            onInsertPath={canType ? handleKeyboardPaste : undefined}
            onSwitchMainMode={
              canManage && shown
                ? (mode) => onModeSwitch(shown, mode)
                : undefined
            }
          />
        </Suspense>
      )}
    </div>
  )
}

/** Tell the frame which session is on screen, so leaving a page comes back to it. */
function useShownSessionPublisher(session: ActiveSession | null | undefined) {
  const sessionId = session?.sessionId || null
  useEffect(() => {
    publishShownSession(sessionId)
    return () => publishShownSession(null)
  }, [sessionId])
}

import { clsx } from 'clsx'
import { useEffect, useRef } from 'react'
import { publishShownSession } from '@/lib/frame/shown-session'
import {
  type ActiveSession,
  getShownSession,
  type SessionRef,
} from '@/lib/utils/slot'
import { sharedLinkTarget } from '@/lib/workbench'
import { SessionAsk } from './asks/SessionAsk'
import { useFrame } from './frame/FrameContext'
import { LeftSide } from './frame/LeftSide'
import { Panel } from './frame/Panel'
import { Rail } from './frame/Rail'
import { TerminalFileSection } from './terminal-content/TerminalFileSection'
import { TerminalMobileSection } from './terminal-content/TerminalMobileSection'
import type { TerminalContentProps } from './terminal-content/types'

export type { TerminalContentProps }

/**
 * Renders the session content area with navigation frame, file upload,
 * active session ask, and phone native typing bar.
 */
export function TerminalContent(props: TerminalContentProps) {
  return <TerminalContentBody {...props} />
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
  const shown = getShownSession(activeSessions, activeSessionId)
  // A deep link or a session picked from the sheet shows that session.
  const setSheetOpen = frame?.setSheetOpen
  // Not on first render: a page opened by its link (/needs-you on a phone)
  // keeps its sheet open.
  const firstSession = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: on a new session only
  useEffect(() => {
    if (firstSession.current) {
      firstSession.current = false
      return
    }
    setSheetOpen?.(false)
  }, [activeSessionId])
  useShownSessionPublisher(shown)
  const atFull = frame?.docked === true && frame.tier === 'full'
  const select = (session: SessionRef) => {
    onSwitchSession(session)
    if (frame && !frame.docked) frame.setSheetOpen(false)
    else if (atFull) frame?.setTier('panel')
  }
  const currentId = shown?.id
  // A chat has no terminal to type keys into.
  const chatShown = shown?.chat === true

  return (
    <div
      className={clsx(
        'relative flex h-full min-h-0 min-w-0 overflow-visible',
        className,
      )}
    >
      <LeftSide
        onNewSession={handleOpenTerminalManager}
        rail={
          <Rail
            slots={activeSessions}
            currentId={currentId}
            onSelect={select}
            onNewSession={handleOpenTerminalManager}
          />
        }
        panel={
          <Panel
            slots={activeSessions}
            currentId={currentId}
            onSelect={select}
          />
        }
      />
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-visible"
        // Full covers the session: it keeps its size underneath, out of reach.
        inert={atFull}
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
          onChatBack={
            frame && !frame.docked ? () => frame.setSheetOpen(true) : undefined
          }
        />

        {/* The open session's question for the owner, above where you type */}
        <SessionAsk
          sessionId={!chatShown && shown ? shown.sessionId || null : null}
          className="order-3 flex-none"
        />

        {/* Phone typing and key row, while a session is open */}
        {!chatShown && shown && (
          <TerminalMobileSection
            sessions={sessions}
            activeSessionId={activeSessionId}
            handleKeyboardInput={handleKeyboardInput}
            handleKeyboardPaste={handleKeyboardPaste}
            handleFileSelect={handleFileSelect}
            isMobile={isMobile}
          />
        )}
      </div>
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

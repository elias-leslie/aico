'use client'

import { clsx } from 'clsx'
import { Images, PanelsTopLeft } from 'lucide-react'
import { memo, useCallback, useState } from 'react'
import { captureQueueLeft, useCaptureQueue } from '@/lib/capture-queue'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useTerminalPanes } from '@/lib/hooks/use-terminal-panes'
import { useTerminalSessions } from '@/lib/hooks/use-terminal-sessions'
import { renameTarget } from '@/lib/utils/slot'
import { visibleWorkbenchTabs, workbenchTip } from '@/lib/workbench'
import { CaptureSheet } from '../capture/CaptureSheet'
import { TeamButton } from '../collab/TeamPresence'
import { useFrame } from '../frame/FrameContext'
import { SideEdgeButton, sideIsAway } from '../frame/SideEdgeButton'
import { ModeToggle } from '../ModeToggle'
import { PaneOverflowMenu } from '../PaneOverflowMenu'
import { ContextFillBadge } from './ContextFillBadge'
import { HeaderNameDisplay } from './HeaderNameDisplay'
import { PaneStatusBadge } from './PaneStatusBadge'
import { PreviewPill } from './PreviewPill'
import type { UnifiedTerminalHeaderProps } from './types'
import { WhereChip } from './WhereChip'

const CHECK_IN_SHELL_NOTE =
  'Only agent sessions can check in later. A shell can’t report back on its own.'

/**
 * Slim session header:
 * - Desktop: [ModeToggle?] [state badge] [name] [context fill] [where chip] …… [P3 preview slot] [Workbench toggle] [⋯]
 * - Phone:   [≡] [tool mark] [state dot] [name] …… [Workbench] [⋯] + slim checkout sub-strip
 * Standalone Files, Notes, Capture, and the always-open 260px search box are removed:
 * Files & Notes live 1 tap inside Workbench, Capture moves into `⋯` (desktop) and
 * the typing bar (phone), and Find in output opens via Alt+F or `⋯`.
 */
export const UnifiedTerminalHeaderContent = memo(
  function UnifiedTerminalHeaderContent({
    session,
    joinSession,
    isActive = false,
    fontSize,
    onFontSizeChange,
    onReset,
    onCloseSession,
    onRefresh,
    onUpload,
    onOpenFind,
    onOpenImages,
    onResumeImages,
    onToggleWorkbench,
    workbenchOpen = false,
    onOpenChanges,
    onOpenPreview,
    previewSlot,
    onModeSwitch,
    isModeSwitching = false,
    isMobile = false,
    connectionStatus,
  }: UnifiedTerminalHeaderProps) {
    const {
      enabledTools,
      isLoading: toolsLoading,
      isError: toolsFailed,
    } = useAgentTools()
    const frame = useFrame()
    const compact = isMobile || sideIsAway(frame)
    const [pickerFor, setPickerFor] = useState<string | null>(null)
    const agent = session.paneAgent
    // Never carry an open picker or confirmation across a change of launch.
    const pickerKey = [
      session.id,
      session.sessionId,
      session.liveGeneration,
      session.mode,
      agent?.id,
      agent?.generation,
      agent?.mode,
    ].join('/')
    const offerPicker =
      compact && session.canSwitchMode && !!session.paneId && !!onModeSwitch
    const { isCollaborator, permissions, publicHost } = useAuthSession()
    const viewChanges = !isCollaborator || permissions?.viewChanges === true
    const { renamePane } = useTerminalPanes()
    const { update: updateSession } = useTerminalSessions()
    const { items: captureItems } = useCaptureQueue()
    const [isRenaming, setIsRenaming] = useState(false)
    const [captureOpen, setCaptureOpen] = useState(false)

    const target = renameTarget(session)
    const canRename = !isCollaborator && target !== null
    const captureWaiting = captureQueueLeft(captureItems)
    const hasWorkbenchTabs =
      visibleWorkbenchTabs({ isCollaborator, viewChanges, isPhone: isMobile })
        .length > 0
    const wbTip = workbenchOpen
      ? 'Hide Workbench'
      : workbenchTip({ isCollaborator, viewChanges, isPhone: isMobile })

    const handleRename = useCallback(
      (newName: string) => {
        if (!target) return
        if (target.kind === 'session')
          updateSession(target.id, { name: newName })
        else renamePane(target.id, newName)
      },
      [renamePane, target, updateSession],
    )

    const showWhere = Boolean(session.projectId || session.host)
    const projectId = session.projectId
    const renderedPreviewSlot =
      previewSlot ??
      (projectId && onOpenPreview ? (
        <PreviewPill
          projectId={projectId}
          isMobile={isMobile}
          onOpen={() => onOpenPreview(projectId)}
        />
      ) : null)
    const hasSessionActions =
      offerPicker ||
      !!onOpenFind ||
      !isCollaborator ||
      !!onUpload ||
      !!onFontSizeChange ||
      !!onRefresh ||
      !!onReset ||
      !!onCloseSession ||
      canRename

    return (
      <>
        <div
          data-testid={`terminal-header-${session.id}`}
          className={clsx(
            '@container relative flex h-12 flex-shrink-0 items-center gap-1.5',
            isMobile ? 'pr-1 pl-1.5' : 'pr-1.5 pl-2.5',
          )}
        >
          <SideEdgeButton />

          {/* The session's tool mark; switches shell <-> agent on a project */}
          {session.canSwitchMode && onModeSwitch && (
            <ModeToggle
              key={pickerKey}
              session={session}
              onChange={onModeSwitch}
              isLoading={isModeSwitching}
              phone={
                compact
                  ? {
                      open: pickerFor === pickerKey,
                      close: () => setPickerFor(null),
                    }
                  : undefined
              }
              toolsLoading={toolsLoading}
              toolsFailed={toolsFailed}
              agentTools={enabledTools}
            />
          )}

          <PaneStatusBadge status={connectionStatus} compact={isMobile} />

          <div className="flex min-w-0 flex-[0_1_auto] items-center">
            <HeaderNameDisplay
              session={session}
              isActive={isActive}
              isMobile={isMobile}
              onRename={canRename ? handleRename : undefined}
              isEditing={isRenaming}
              onEditingChange={setIsRenaming}
              hideHostBadge={showWhere && !session.hostState}
            />
          </div>

          {!isCollaborator && (
            <ContextFillBadge
              sessionId={session.sessionId || null}
              mode={session.mode}
            />
          )}

          {!isMobile && showWhere && (
            <WhereChip
              session={session}
              onOpenChanges={viewChanges ? onOpenChanges : undefined}
              viewChanges={viewChanges}
            />
          )}

          <div className="min-w-1 flex-1" />

          <div className="flex flex-none items-center gap-1">
            {/* Preview pill slot before the Workbench toggle. */}
            {!isMobile && (
              <span data-slot="header-preview" className="contents">
                {renderedPreviewSlot}
              </span>
            )}

            {compact && <TeamButton compact />}
            {onResumeImages && (
              <button
                type="button"
                aria-label="Return to images"
                title="Return to images"
                className="lantern-icon-btn"
                style={{
                  color: 'var(--lantern)',
                  backgroundColor: 'rgb(var(--lantern-rgb) / 0.12)',
                }}
                onClick={onResumeImages}
              >
                <Images className="size-5" />
              </button>
            )}
            {onToggleWorkbench && hasWorkbenchTabs && (
              <button
                type="button"
                onClick={onToggleWorkbench}
                data-testid="header-workbench-toggle"
                aria-label={
                  isMobile
                    ? 'Workbench'
                    : workbenchOpen
                      ? 'Hide Workbench'
                      : 'Show Workbench'
                }
                aria-pressed={!isMobile ? workbenchOpen : undefined}
                title={wbTip}
                className={clsx('lantern-icon-btn', !isMobile && 'compact')}
                style={
                  !isMobile && workbenchOpen
                    ? {
                        color: 'var(--lantern)',
                        backgroundColor: 'rgb(var(--lantern-rgb) / 0.12)',
                      }
                    : undefined
                }
              >
                <PanelsTopLeft
                  className="h-[18px] w-[18px]"
                  strokeWidth={1.7}
                />
              </button>
            )}

            {hasSessionActions && (
              <PaneOverflowMenu
                key={pickerKey}
                onChooseMode={
                  offerPicker ? () => setPickerFor(pickerKey) : undefined
                }
                isModeSwitching={isModeSwitching}
                onFind={onOpenFind}
                onImages={onOpenImages}
                onCapture={
                  !isCollaborator ? () => setCaptureOpen(true) : undefined
                }
                captureWaiting={captureWaiting}
                onRename={canRename ? () => setIsRenaming(true) : undefined}
                linkSessionId={session.sessionId}
                joinSession={isCollaborator ? undefined : joinSession}
                publicHost={publicHost}
                checkInSessionId={
                  isCollaborator ? null : session.sessionId || null
                }
                checkInUnavailable={
                  session.mode === 'shell' ? CHECK_IN_SHELL_NOTE : undefined
                }
                onCloseSession={onCloseSession}
                onRefresh={onRefresh}
                onReset={onReset}
                onUpload={onUpload}
                fontSize={fontSize}
                onFontSizeChange={onFontSizeChange}
                isMobile={isMobile}
              />
            )}
          </div>
        </div>

        {/* Phone sub-strip for checkout where chip + Preview pill */}
        {isMobile && (showWhere || renderedPreviewSlot) && (
          <div
            data-testid="mobile-session-strip"
            className="flex flex-none items-center gap-1.5 overflow-x-auto px-2 pb-1.5"
            style={{
              borderBottom: '1px solid rgb(var(--glass-rgb) / 0.06)',
            }}
          >
            {showWhere && (
              <WhereChip
                session={session}
                isMobile
                onOpenChanges={viewChanges ? onOpenChanges : undefined}
                viewChanges={viewChanges}
              />
            )}
            <span data-slot="header-preview" className="contents">
              {renderedPreviewSlot}
            </span>
          </div>
        )}

        {captureOpen && <CaptureSheet open onOpenChange={setCaptureOpen} />}
      </>
    )
  },
)

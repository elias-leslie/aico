'use client'

import { clsx } from 'clsx'
import { Folder, StickyNote } from 'lucide-react'
import { memo, useCallback, useState } from 'react'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import { useTerminalPanes } from '@/lib/hooks/use-terminal-panes'
import { useTerminalSessions } from '@/lib/hooks/use-terminal-sessions'
import { renameTarget } from '@/lib/utils/slot'
import { openNotes, workbenchTip } from '@/lib/workbench'
import { CaptureLauncher } from '../capture/CaptureLauncher'
import { useFrame } from '../frame/FrameContext'
import { SideEdgeButton } from '../frame/SideEdgeButton'
import { ModeToggle } from '../ModeToggle'
import { PaneOverflowMenu } from '../PaneOverflowMenu'
import { ContextFillBadge } from './ContextFillBadge'
import { HeaderIconButton } from './HeaderIconButton'
import { HeaderNameDisplay } from './HeaderNameDisplay'
import { PaneSearchControl } from './PaneSearchControl'
import { PaneStatusBadge } from './PaneStatusBadge'
import type { UnifiedTerminalHeaderProps } from './types'

const CHECK_IN_SHELL_NOTE =
  'Only agent sessions can check in later. A shell can’t report back on its own.'

export const UnifiedTerminalHeaderContent = memo(
  function UnifiedTerminalHeaderContent({
    session,
    isActive = false,
    fontSize,
    onFontSizeChange,
    onReset,
    onCloseSession,
    onRefresh,
    onFiles,
    onUpload,
    onModeSwitch,
    isModeSwitching = false,
    isMobile = false,
    connectionStatus,
    searchAlwaysOpen = false,
    onSearch,
    onClearSearch,
  }: UnifiedTerminalHeaderProps) {
    const { enabledTools } = useAgentTools()
    const { renamePane } = useTerminalPanes()
    const { update: updateSession } = useTerminalSessions()
    const [isRenaming, setIsRenaming] = useState(false)
    // The title only where no list shows this session's row beside it: Rail,
    // a hidden side, a phone. Rename still opens the name field.
    const frame = useFrame()
    const listShowsRow = !!frame?.docked && frame.tier === 'panel'
    const target = renameTarget(session)
    const canRename = target !== null
    // Notes opens on the session's project; a session in no project opens All.
    const notesProject = session.projectId

    const handleRename = useCallback(
      (newName: string) => {
        if (!target) return
        if (target.kind === 'session')
          updateSession(target.id, { name: newName })
        else renamePane(target.id, newName)
      },
      [renamePane, target, updateSession],
    )
    const hasSessionActions =
      !!onUpload ||
      !!onFontSizeChange ||
      !!onRefresh ||
      !!onReset ||
      !!onCloseSession ||
      isMobile ||
      canRename

    return (
      <div
        data-testid={`terminal-header-${session.id}`}
        className={clsx(
          '@container relative flex h-12 flex-shrink-0 items-center gap-1',
          isMobile ? 'pr-1 pl-1.5' : 'pr-1.5 pl-2.5',
        )}
      >
        <SideEdgeButton />

        {/* The session's tool mark; switches shell <-> agent on a project */}
        {session.canSwitchMode && onModeSwitch && (
          <ModeToggle
            value={session.mode}
            onChange={onModeSwitch}
            disabled={isModeSwitching}
            isLoading={isModeSwitching}
            isMobile={isMobile}
            agentTools={enabledTools}
          />
        )}

        <div
          className={clsx(
            'flex min-w-0 flex-[0_1_auto] items-center',
            listShowsRow && !isRenaming && 'hidden',
          )}
        >
          <HeaderNameDisplay
            session={session}
            isActive={isActive}
            isMobile={isMobile}
            onRename={canRename ? handleRename : undefined}
            isEditing={isRenaming}
            onEditingChange={setIsRenaming}
          />
        </div>

        <PaneStatusBadge status={connectionStatus} compact={isMobile} />
        <ContextFillBadge
          sessionId={session.sessionId || null}
          mode={session.mode}
        />

        <div className="min-w-1 flex-1" />

        <div className="flex flex-none items-center gap-0.5">
          {onSearch && onClearSearch && (
            <PaneSearchControl
              onSearch={onSearch}
              onClearSearch={onClearSearch}
              isMobile={isMobile}
              alwaysOpen={searchAlwaysOpen}
            />
          )}

          {/* Notes opens on this session's project. Icon only under 760px; on a phone it is in the session menu, where the bar has no room for another 44px target. */}
          {!isMobile && (
            <button
              type="button"
              onClick={() => openNotes(notesProject)}
              title={workbenchTip()}
              aria-label="Notes"
              data-testid="header-notes"
              className="lantern-btn ghost"
              style={{ height: 34, padding: '0 10px' }}
            >
              <StickyNote className="h-4 w-4" strokeWidth={1.7} />
              <span className="hidden @min-[760px]:inline">Notes</span>
            </button>
          )}
          <CaptureLauncher variant={isMobile ? 'touch' : 'bar'} />

          {/* Icon only on a phone and when the session view is under 760px, so the bar fits. */}
          {onFiles &&
            (isMobile ? (
              <HeaderIconButton
                icon={
                  <Folder className="h-[18px] w-[18px]" strokeWidth={1.7} />
                }
                onClick={onFiles}
                tooltip="Files"
                isMobile={isMobile}
              />
            ) : (
              <button
                type="button"
                onClick={onFiles}
                title={workbenchTip()}
                aria-label="Files"
                className="lantern-btn ghost"
                style={{ height: 34, padding: '0 10px' }}
              >
                <Folder className="h-4 w-4" strokeWidth={1.7} />
                <span className="hidden @min-[760px]:inline">Files</span>
              </button>
            ))}

          {hasSessionActions && (
            <PaneOverflowMenu
              onRename={canRename ? () => setIsRenaming(true) : undefined}
              checkInSessionId={session.sessionId || null}
              checkInUnavailable={
                session.mode === 'shell' ? CHECK_IN_SHELL_NOTE : undefined
              }
              onCloseSession={onCloseSession}
              onRefresh={onRefresh}
              onReset={onReset}
              onUpload={onUpload}
              onNotes={isMobile ? () => openNotes(notesProject) : undefined}
              fontSize={fontSize}
              onFontSizeChange={onFontSizeChange}
              isMobile={isMobile}
            />
          )}
        </div>
      </div>
    )
  },
)

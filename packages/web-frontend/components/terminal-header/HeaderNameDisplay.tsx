'use client'

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { ActiveSession } from '@/lib/utils/slot'
import { CoordinatorBadge } from '../CoordinatorBadge'
import { useFrame } from '../frame/FrameContext'
import { HostBadge } from '../HostBadge'
import { SessionTitle } from '../SessionTitle'

interface HeaderNameDisplayProps {
  session: ActiveSession
  isActive: boolean
  isMobile: boolean
  onRename?: (newName: string) => void
  isEditing?: boolean
  onEditingChange?: (editing: boolean) => void
  /** Hide the inline host chip when the header's WhereChip already displays it. */
  hideHostBadge?: boolean
}

export const HeaderNameDisplay = memo(function HeaderNameDisplay({
  session,
  isActive,
  isMobile,
  onRename,
  isEditing = false,
  onEditingChange,
  hideHostBadge = false,
}: HeaderNameDisplayProps) {
  const name = session.title
  // The rail already marks coordinators and their lanes, and its width leaves the title little room.
  const frame = useFrame()
  const railShowing = frame?.docked === true && frame.tier === 'rail'
  // A session renamed in Tether renames its task; the project stays the
  // workspace's.
  const renameValue = session.can.rename ? (session.task ?? '') : name
  const textColor = isActive ? 'var(--bone)' : 'var(--mist)'

  const [editValue, setEditValue] = useState(renameValue)
  const inputRef = useRef<HTMLInputElement>(null)

  // Sync edit value when entering edit mode or when name changes
  useEffect(() => {
    if (isEditing) {
      setEditValue(renameValue)
      // Focus and select after render
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
  }, [isEditing, renameValue])

  const commitEdit = useCallback(() => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== renameValue) {
      onRename?.(trimmed)
    }
    onEditingChange?.(false)
  }, [editValue, renameValue, onRename, onEditingChange])

  const cancelEdit = useCallback(() => {
    setEditValue(renameValue)
    onEditingChange?.(false)
  }, [renameValue, onEditingChange])

  // Editing mode — inline input
  if (isEditing && onRename) {
    return (
      <input
        ref={inputRef}
        value={editValue}
        onChange={(e) => setEditValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commitEdit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            cancelEdit()
          }
          e.stopPropagation()
        }}
        onBlur={commitEdit}
        aria-label="Session name"
        className="h-8 max-w-[220px] rounded-md px-2"
        style={{
          color: 'var(--bone)',
          backgroundColor: 'rgb(var(--ink-rgb) / 0.86)',
          border: '1px solid var(--lantern)',
          outline: 'none',
          font: '450 15px/1.2 var(--font-display)',
          caretColor: 'var(--lantern)',
          minWidth: 60,
        }}
        spellCheck={false}
        autoComplete="off"
      />
    )
  }

  // The name; the connection chip beside it is the header's.
  return (
    <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
      {!railShowing && (
        <CoordinatorBadge badge={session.badge} dot={isMobile} />
      )}
      {!hideHostBadge && (
        <HostBadge host={session.host} state={session.hostState} />
      )}
      <span
        className="min-w-0 max-w-[320px] overflow-hidden px-1.5 py-0.5"
        style={{
          flexShrink: 100,
          color: textColor,
          font: '450 15px/1.2 var(--font-display)',
        }}
      >
        <SessionTitle
          agentName={session.agentName}
          name={name}
          task={session.task}
          project={
            session.projectLabel || session.projectKey || session.projectId
          }
        />
      </span>
    </span>
  )
})

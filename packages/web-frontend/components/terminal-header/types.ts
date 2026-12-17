import type { ReactNode } from 'react'
import type { JoinTarget } from '@/components/collab/SessionJoinPanel'
import type { ConnectionStatus } from '@/components/terminal.types'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import type { ActiveSession, ModeChoice } from '@/lib/utils/slot'
import type { WorkbenchChangesScope } from '@/lib/workbench-dock'

export interface UnifiedTerminalHeaderProps {
  session: ActiveSession
  joinSession?: JoinTarget
  isActive?: boolean
  /** Text size, stepped in the session menu */
  fontSize?: TerminalFontSize
  onFontSizeChange?: (size: TerminalFontSize) => void
  onReset?: () => void
  onCloseSession?: () => void
  onRefresh?: () => void
  onUpload?: () => void
  /** Open the floating output find bar (Alt+F or menu). */
  onOpenFind?: () => void
  onOpenImages?: () => void
  onResumeImages?: () => void
  /** Toggle docked Workbench (desktop) or open full-screen /workbench (phone). */
  onToggleWorkbench?: () => void
  /** Whether the docked Workbench is currently open for this session. */
  workbenchOpen?: boolean
  /** Open Workbench -> Changes scoped to the session checkout from the where chip. */
  onOpenChanges?: (scope: WorkbenchChangesScope) => void
  /** Open Workbench -> Preview for the session's project from the Preview pill. */
  onOpenPreview?: (projectId: string) => void
  /** Optional override for the Preview pill slot before Workbench toggle. */
  previewSlot?: ReactNode
  /** Callback for mode switch (shell <-> agent) - only for project sessions */
  onModeSwitch?: (mode: ModeChoice) => void | Promise<void>
  /** Whether mode switch is in progress */
  isModeSwitching?: boolean
  isMobile?: boolean
  connectionStatus?: ConnectionStatus
}

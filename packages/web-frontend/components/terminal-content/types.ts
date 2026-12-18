import type { RefObject } from 'react'
import type {
  ConnectionStatus,
  TerminalHandle,
} from '@/components/terminal.types'
import type { UploadDone } from '@/lib/hooks/use-terminal-action-handlers'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import type { ActiveSession, ModeChoice, SessionRef } from '@/lib/utils/slot'

export interface TerminalContentProps {
  // Session state
  activeSessions: ActiveSession[]
  fontSize: TerminalFontSize

  setFontSize: (size: TerminalFontSize) => void
  isMobile?: boolean

  // Handlers
  setTerminalRef: (sessionId: string, handle: TerminalHandle | null) => void
  handleStatusChange: (sessionId: string, status: ConnectionStatus) => void
  terminalStatuses: Map<string, ConnectionStatus>
  onSwitchSession: (session: SessionRef) => void
  onResetSession: (session: ActiveSession) => void
  onCloseSession: (session: ActiveSession) => void
  handleOpenTerminalManager?: () => void
  handleUploadClick: (sessionId?: string) => void
  onModeSwitch: (session: ActiveSession, mode: ModeChoice) => void
  isModeSwitching: boolean

  // File upload
  fileInputRef: RefObject<HTMLInputElement | null>
  progress: number
  isUploading: boolean
  uploadError: { message: string } | null
  clearUploadError?: () => void
  uploadDone?: UploadDone | null
  clearUploadDone?: () => void
  handleFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  handleFileSelect: (file: File | File[], targetSessionId?: string) => void

  // Phone typing
  sessions: Array<{ id: string }>
  activeSessionId?: string | null
  handleKeyboardInput: (input: string) => void
  /** Phone: text as one bracketed paste into the active session. */
  handleKeyboardPaste: (text: string) => void

  // Class name
  className?: string
}

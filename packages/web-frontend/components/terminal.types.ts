export interface TerminalProps {
  sessionId: string
  sessionMode?: string
  workingDir?: string
  className?: string
  onDisconnect?: () => void
  onStatusChange?: (status: ConnectionStatus) => void
  fontSize?: number
  isVisible?: boolean
  onFilePaste?: (file: File | File[], sessionId: string) => void | Promise<void>
  /** Another device holds the shared size: its name, or null when this view does. */
  onSizeHolderChange?: (holder: string | null) => void
  /** A remote session's host can't be reached: its name and why, or null
   * while the session is live. */
  onHostStateChange?: (away: HostAway | null) => void
  /** Watch-only / interactive mode on a shared session. */
  onAccessModeChange?: (access: AccessModeState | null) => void
}

export interface AccessModeState {
  mode: 'watch' | 'interactive'
  canJoin: boolean
  temporaryJoin?: boolean
  owner: { email: string; name: string } | null
}

export interface HostAway {
  host: string
  state: string
}

export type ConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error'
  | 'access_denied'
  | 'session_dead'
  | 'timeout'

export type TerminalSearchDirection = 'next' | 'previous'

export interface TerminalSearchOptions {
  direction?: TerminalSearchDirection
  reset?: boolean
}

export interface TerminalSearchResult {
  query: string
  totalMatches: number
  activeIndex: number
  found: boolean
}

export interface TerminalHandle {
  reconnect: () => void
  /** Take the shared size for this view ("Use here"). */
  claimSize: () => void
  /** Ask the server to attach again to a remote session's host now. */
  reconnectHost: () => void
  /** Switch a shared session between watch-only and interactive typing. */
  setInteractive?: (interactive: boolean) => void
  getContent: () => string
  /** Pictures still present in this session's loaded output, in reading order. */
  getImagePaths?: () => string[]
  sendInput: (data: string) => void
  /** Send text wrapped in bracketed paste sequences — needed for TUI apps like Claude Code */
  pasteInput: (data: string) => Promise<void>
  /** The same object while this view can type, null during Watch or disconnect. */
  uploadAccess?: () => object | null
  /** False when the server never answered: what was sent may not have arrived. */
  inputArrived: () => Promise<boolean>
  search: (
    query: string,
    options?: TerminalSearchOptions,
  ) => TerminalSearchResult
  clearSearch: () => void
  status: ConnectionStatus
}

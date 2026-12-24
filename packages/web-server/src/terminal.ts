// The web terminal: `WS /ws/:sessionId`, one tmux control-mode client
// (@aico/tether-client/term's ControlTerminal) per open socket, speaking the frames the web
// UI already speaks. The page sends text frames (typed input, or `{__ctrl:
// true, …}` JSON) or binary 0x01/0x02 frames; the server sends 0x01 pane text
// and 0x02 control JSON.
//
// A socket's first control message carries the viewer's size: the client
// starts at that size, or unsized (leaving the window's size to the other
// clients) when none arrives in time. Looking does not take the size: the
// socket claims the shared window size at attach only when nobody holds it yet
// (sizeAtAttach), and otherwise when the page sends `claim: true` (the owner
// typed, pasted or pressed Use here). Claims are labelled `{app: 'web',
// device}`; whenever the holder changes, the page gets a `size_holder` notice
// saying whether this socket holds it and, if not, which app and device does
// ("Viewing on …") and the session's size, which the page then shows.
//
// The page names its browser with a `viewer_id` (one per browser profile, all
// its tabs) in its first control message: a holder that is another socket of
// the same browser is flagged `same_browser`, so the window the owner is
// looking at takes the size back from their own other tab. An automated
// browser (an agent's headless or driven Chrome: its user agent, or the page's
// `automated` flag) never takes the size from a real view: it attaches
// unsized, and its claims count only while nobody holds the size or another
// automated view does. A real view opening a session an automated view holds
// takes it back.
//
// History: the page may ask for fewer history lines than the server's
// `historyLines` (`history_lines` in its first control message; the phone
// does), and for more later (`refresh: true` with `history_lines`, its Load
// earlier). After each seed the page gets `history: {lines, total}`: lines the
// seed carried and lines it could have. `refresh: 'screen'` repaints only the
// visible screen. Every read of the pane is logged with its cause.

import type { IncomingMessage } from 'node:http'
import {
  type SessionDescriptor,
  type TetherClient,
  TetherError,
  type TetherEvent,
  TetherUnavailable,
  type ViewerLabel,
} from '@aico/tether-client'
import {
  attachEnvironment,
  ControlTerminal,
  controlFrame,
  createSizeClaim,
  ownAttachTarget,
  parseViewerFrame,
  type ReseedReport,
  sizeAtAttach,
  streamToViewer,
  VIEWER_CREDIT_BYTES,
} from '@aico/tether-client/term'
import { WebSocket } from 'ws'
import type { SessionOwner } from './db'
import { hasDesktopOpener } from './desktop-file'
import { InputLine, type TakenLine } from './input-line'
import type { SessionControl } from './session-control'
import { isLocalDesktopRequest } from './team-files'
import { findSession } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  canViewSession,
  isOwnSession,
  type RequestUser,
  terminalInputAccess,
} from './users'

export const TERMINAL_PATH = /^\/ws\/([^/]+)$/
/** The close code the page treats as "this session is gone" (no reconnect). */
export const SESSION_DEAD_CODE = 4000
/** Closed because the user lacks permission for this project/session or their access changed. */
const ACCESS_DENIED_CODE = 4003
/** The page refreshes its identity and reconnects on this reason. */
const REFRESH_ACCESS = JSON.stringify({
  error: 'permissions_changed',
  message: 'Access permissions changed; reconnect to continue',
})
/** Closed for a reason the page retries ("service restart"). */
export const RECONNECT_CODE = 1012

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const VIEWER_ID = /^[A-Za-z0-9_-]{8,64}$/
const FIRST_MESSAGE_WAIT_MS = 5_000
const HEARTBEAT_MS = 30_000
const MAX_COLS = 512
const MAX_ROWS = 256

export interface Size {
  cols: number
  rows: number
}

export function terminalViewInput(
  user: RequestUser | undefined,
  session: { host: string | null; project_id?: string | null; owner_email?: string | null },
  hostAllowsInteractive: boolean,
  temporary: boolean,
  requireJoin = false,
) {
  const input = terminalInputAccess(user, session, hostAllowsInteractive, temporary)
  const ownerlessRemote = user?.role === 'owner' && session.host && !session.owner_email
  return input === 'type' && (requireJoin || ownerlessRemote) ? 'join' : input
}

/** What a socket uses of its control client (ControlTerminal fits; tests pass a fake). */
export type TerminalLink = Pick<
  ControlTerminal,
  | 'pid'
  | 'cols'
  | 'rows'
  | 'ready'
  | 'closed'
  | 'write'
  | 'paste'
  | 'reseed'
  | 'repaint'
  | 'setHistoryLines'
  | 'resize'
  | 'settleSize'
  | 'windowState'
  | 'kill'
  | 'refusedByHost'
  | 'onData'
  | 'onExit'
  | 'delivered'
>

export interface TerminalDeps {
  sessionControl?: SessionControl
  tether: TetherClient
  /** Marks the session's tab as just viewed. */
  touched(sessionId: string): void
  /** Who started the session (multi-user Collab hubs); null/omitted on single-owner hubs. */
  sessionOwner?(sessionId: string): SessionOwner | null
  /** Machine sharing applies only to terminals linked to a tab on this hub. */
  sessionLinked?(sessionId: string): boolean
  /** This hub's own host name (used for collaborator host allowlist checks on local sessions). */
  localHostName?: string
  /**
   * Explicitly override whether local sessions on this hub allow interactive collaborator shells.
   * Personal workstation hosts (`davion-sidarli`, `davion-gem`, `aico`) can never be enabled.
   */
  allowLocalInteractiveCollab?: boolean
  /** Optional raw human-activity callback (P6 time tracking; no-ops unless billing is enabled). */
  onActivity?(event: {
    projectId: string | null
    userEmail: string | null
    kind: 'ws_input' | 'ws_visible' | 'attention'
    sessionId: string
    /** Transient owner message for matching only. Never add this to activity metadata. */
    submitted?: string
  }): void
  /** The most history lines a seed carries (and the page's scrollback holds). */
  historyLines: number
  openLink?(
    argv: string[],
    env: Record<string, string>,
    size: Size | null,
    options: LinkOptions,
  ): TerminalLink
  /** The wait before remote reattach try `attempt`; tests shorten it. */
  retryDelay?(attempt: number): number
}

export interface LinkOptions {
  historyLines: number
  suppressSuspendCommands?: readonly string[]
  onReseed(report: ReseedReport): void
}

export type ClientMessage =
  | { kind: 'data'; text: string }
  | { kind: 'control'; message: Record<string, unknown> }

/**
 * A frame from the page. Text is input unless it is a JSON object with
 * `__ctrl: true` (typed JSON stays input); binary is a 0x01/0x02 frame.
 */
export function parseClientMessage(data: Buffer, isBinary: boolean): ClientMessage | null {
  if (isBinary) return parseViewerFrame(data)
  const text = data.toString('utf8')
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text) as unknown
      if (value && typeof value === 'object' && (value as Record<string, unknown>).__ctrl)
        return { kind: 'control', message: value as Record<string, unknown> }
    } catch {
      // Not JSON: input like any other text.
    }
  }
  return text ? { kind: 'data', text } : null
}

// A terminal can report focus immediately on restoring DECSET 1004. These
// reports and query replies travel on the same wire as keystrokes. Only
// discount complete report-only frames, never a frame containing actual input.
function terminalReportsOnly(text: string): boolean {
  if (text[0] !== '\x1b') return false
  // Focus, cursor, device attributes/status, window, mode and keyboard reports.
  const csi = /\[(?:[IO]|\??\d+;\d+R|[?>=][\d;]+c|\??\d+n|\d+(?:;\d+)*t|\??\d+;\d+\$y|\?\d+u)/y
  let at = 0
  while (at < text.length) {
    if (text[at++] !== '\x1b') return false
    csi.lastIndex = at
    if (csi.test(text)) {
      at = csi.lastIndex
      continue
    }
    // OSC (e.g. colour) and DCS (e.g. terminal state) end in BEL or ST.
    if (text[at] !== ']' && text[at] !== 'P') return false
    while (at < text.length && text[at] !== '\x07' && text[at] !== '\x1b') at++
    if (text[at] === '\x07') at++
    else if (text.startsWith('\x1b\\', at)) at += 2
    else return false
  }
  return true
}

const clamp = (value: number, max: number) => Math.min(max, Math.max(1, Math.trunc(value)))

/** A resize message's size (clamped), or null when it is malformed. */
export function sizeOf(message: Record<string, unknown>): Size | null {
  const resize = message.resize as Record<string, unknown> | undefined
  if (!resize || typeof resize !== 'object') return null
  const { cols, rows } = resize
  if (typeof cols !== 'number' || typeof rows !== 'number') return null
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null
  return { cols: clamp(cols, MAX_COLS), rows: clamp(rows, MAX_ROWS) }
}

/** A `history_lines` request, clamped to what the server carries; null when absent or malformed. */
export function historyLinesOf(message: Record<string, unknown>, max: number): number | null {
  const lines = message.history_lines
  if (typeof lines !== 'number' || !Number.isFinite(lines)) return null
  return Math.min(max, Math.max(0, Math.trunc(lines)))
}

/** One journal line per read of the pane, so how often and why can be counted. */
export function reseedLogLine(
  sessionId: string,
  report: ReseedReport,
  compressed: boolean,
): string {
  return [
    `[aico-web] reseed session=${sessionId}`,
    `wire=${compressed ? 'deflate' : 'raw'}`,
    `reason=${report.reason}`,
    `kind=${report.kind}`,
    `bytes=${report.seedBytes}`,
    `history=${report.historyLines}/${report.historySize}`,
    `readMs=${report.readMs}`,
    `sinceInputMs=${report.sinceInputMs}`,
  ].join(' ')
}

/** An agent's headless Chrome: it may watch a session but never takes its size. */
function isAutomatedViewer(userAgent: string | undefined): boolean {
  return /HeadlessChrome\//.test(userAgent ?? '')
}

/** The page's browser id from its first control message, or null. */
function viewerIdOf(message: Record<string, unknown>): string | null {
  const id = message.viewer_id
  return typeof id === 'string' && VIEWER_ID.test(id) ? id : null
}

/** "Chrome on Android": how other views name this device in "Viewing on …". */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser'
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'Mac'
            : /Linux|X11/.test(ua)
              ? 'Linux'
              : null
  return os ? `${browser} on ${os}` : browser
}

interface View {
  /** The page's browser (viewer_id); null when it sent none. */
  browser: string | null
  /** An agent's automated browser. */
  automated: boolean
  /** This socket's tmux client pid; null while it has no link. */
  pid(): number | null
  sizeHeld(clientPid: number, viewer: ViewerLabel | null, size: Size | null): void
  ended(): void
  close(code: number, reason: string): void
  /** The remote host the session runs on; null on this computer. */
  host: string | null
  /** The hub's link to that host changed state. */
  peer(state: string): void
  /** The hub's link to that host is back: attach again if the link is gone. */
  resync(): void
}

/** Reattach tries after a remote link drops while its host still counts as
 * up; then the socket waits for the hub's resync (or the page's Reconnect). */
const REMOTE_RETRIES = 6
const REMOTE_RETRY_BASE_MS = 1_000
const REMOTE_RETRY_CAP_MS = 30_000
/** A link that stayed up this long starts its retries from the first again. */
const REMOTE_STABLE_MS = 30_000

/** Capped exponential backoff, jittered to 50–150% so sockets don't retry in step. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(REMOTE_RETRY_CAP_MS, REMOTE_RETRY_BASE_MS * 2 ** attempt)
  return Math.round(base * (0.5 + random()))
}

const defaultOpenLink = (
  argv: string[],
  env: Record<string, string>,
  size: Size | null,
  options: LinkOptions,
): TerminalLink =>
  new ControlTerminal(argv, env, size, { ...options, creditBytes: VIEWER_CREDIT_BYTES })

interface SharedSocket {
  id: string
  email: string
  host: string | undefined
  project: SessionDescriptor['projectId']
  generation: SessionDescriptor['generation']
  recheck(): void
}

export class TerminalHub {
  private readonly views = new Map<string, Set<View>>()
  private readonly socketsByEmail = new Map<string, Map<WebSocket, string>>()
  private readonly sharedSockets = new Map<WebSocket, SharedSocket>()
  private readonly openLink: NonNullable<TerminalDeps['openLink']>

  constructor(private readonly deps: TerminalDeps) {
    this.openLink = deps.openLink ?? defaultOpenLink
  }

  /** Close every open socket (the server is stopping). */
  stop(): void {
    for (const views of this.views.values())
      for (const view of views) view.close(1001, 'server stopping')
  }

  /** Close every open terminal socket for `email` so revoked/changed permissions apply immediately. */
  disconnectUser(email: string, sessionId?: string): number {
    if (!sessionId) this.deps.sessionControl?.clearUser(email)
    const key = email.trim().toLowerCase()
    const sockets = this.socketsByEmail.get(key)
    if (!sockets || sockets.size === 0) return 0
    let closed = 0
    for (const [socket, id] of sockets) {
      if (sessionId && id !== sessionId) continue
      // Denied connections may still be completing their close handshake.
      if (socket.readyState !== WebSocket.OPEN) continue
      try {
        socket.close(ACCESS_DENIED_CODE, REFRESH_ACCESS)
        closed += 1
      } catch {
        // Socket already closed.
      }
    }
    return closed
  }

  /** A separate grant on one terminal can still be valid when a machine share ends. */
  disconnectMachine(email: string, host: string, project: string): void {
    const key = email.trim().toLowerCase()
    for (const share of this.sharedSockets.values()) {
      if (share.email === key && share.host === host && share.project === project) share.recheck()
    }
  }

  /** A standing grant can cover the next run. The old socket never follows it. */
  private checkSharedRun(id: string, updated?: SessionDescriptor): void {
    for (const [ws, share] of this.sharedSockets) {
      if (share.id !== id || ws.readyState !== WebSocket.OPEN) continue
      if (
        !updated ||
        (updated.generation && updated.generation !== share.generation) ||
        (updated.projectId !== undefined && updated.projectId !== share.project) ||
        (updated.host !== undefined && (updated.host || this.deps.localHostName) !== share.host)
      )
        ws.close(ACCESS_DENIED_CODE, 'This shared session changed')
    }
  }

  get openCount(): number {
    let count = 0
    for (const views of this.views.values()) count += views.size
    return count
  }

  /** One Tether event (size holders, ended sessions) for the open sockets; the server's stream feeds it. */
  event(event: TetherEvent): void {
    if (event.type === 'peer.state' || event.type === 'peer.resync') {
      const host = typeof event.data.host === 'string' ? event.data.host : null
      if (!host) return
      if (event.type === 'peer.state' && typeof event.data.state === 'string')
        this.deps.sessionControl?.machineState(host, event.data.state)
      for (const views of this.views.values())
        for (const view of views) {
          if (view.host !== host) continue
          if (event.type === 'peer.resync') view.resync()
          else if (typeof event.data.state === 'string') view.peer(event.data.state)
        }
      return
    }
    if (event.type === 'session.updated' || event.type === 'session.created') {
      const session = event.data.session as SessionDescriptor | undefined
      if (session) {
        const updated =
          typeof event.data.host === 'string' ? { ...session, host: event.data.host } : session
        this.deps.sessionControl?.observe(updated)
        if (!updated.peer) this.checkSharedRun(updated.id, updated)
      }
      return
    }
    const id = typeof event.data.id === 'string' ? event.data.id : null
    if (id && event.type === 'session.ended') {
      this.deps.sessionControl?.end(id)
      this.checkSharedRun(id)
    }
    const views = id ? this.views.get(id) : undefined
    if (!views) return
    if (event.type === 'session.resized' && typeof event.data.clientPid === 'number') {
      const viewer = (event.data.viewer as ViewerLabel | undefined) ?? null
      const { cols, rows } = event.data
      const size =
        typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0
          ? { cols, rows }
          : null
      for (const view of views) view.sizeHeld(event.data.clientPid, viewer, size)
    } else if (event.type === 'session.ended') {
      for (const view of views) view.ended()
    }
  }

  private add(id: string, view: View): void {
    const views = this.views.get(id) ?? new Set<View>()
    views.add(view)
    this.views.set(id, views)
  }

  /** Another open socket of the same browser holds the session's size with
   * this tmux client. */
  private sameBrowser(id: string, view: View, holderPid: number | undefined): boolean {
    if (!view.browser || holderPid === undefined) return false
    for (const other of this.views.get(id) ?? [])
      if (other !== view && other.browser === view.browser && other.pid() === holderPid) return true
    return false
  }

  /** An open automated socket's tmux client holds the session's size. */
  private heldByAutomated(id: string, holderPid: number | undefined): boolean {
    if (holderPid === undefined) return false
    for (const other of this.views.get(id) ?? [])
      if (other.automated && other.pid() === holderPid) return true
    return false
  }

  private remove(id: string, view: View): void {
    const views = this.views.get(id)
    views?.delete(view)
    if (views?.size === 0) this.views.delete(id)
  }

  /** Serve one upgraded socket for `sessionId` until either side closes. */
  async serve(
    ws: WebSocket,
    req: IncomingMessage,
    sessionId: string,
    user: RequestUser,
    expiresAt: number | null,
  ): Promise<void> {
    const { tether } = this.deps
    const viewer: ViewerLabel = { app: 'web', device: deviceLabel(req.headers['user-agent']) }
    let automated = isAutomatedViewer(req.headers['user-agent'])
    const requestedMode = new URL(req.url ?? '/', 'http://localhost').searchParams.get('mode')
    const dead = (message: string) =>
      ws.close(SESSION_DEAD_CODE, JSON.stringify({ error: 'session_dead', message }))
    if (!SESSION_ID.test(sessionId)) return dead('Invalid session id')

    ws.on('error', () => {})
    // Check the signed deadline on each frame too: a busy event loop can delay the heartbeat.
    const validSocket = () => {
      if (ws.readyState !== WebSocket.OPEN) return false
      if (expiresAt === null || Date.now() < expiresAt) return true
      ws.close(ACCESS_DENIED_CODE, REFRESH_ACCESS)
      return false
    }
    if (!validSocket()) return
    let open = true
    let leaveJoin: (() => void) | undefined
    let cleanup = () => {}
    let alive = true
    const userKey = user?.email ? user.email.trim().toLowerCase() : null
    if (userKey) {
      const set = this.socketsByEmail.get(userKey) ?? new Map<WebSocket, string>()
      set.set(ws, sessionId)
      this.socketsByEmail.set(userKey, set)
    }
    // Wake at expiry even if idle, using the socket's existing heartbeat timer.
    let beat: NodeJS.Timeout
    const scheduleBeat = () => {
      const delay =
        expiresAt === null ? HEARTBEAT_MS : Math.min(HEARTBEAT_MS, expiresAt - Date.now())
      beat = setTimeout(() => {
        if (!validSocket()) return
        // An early expiry wake isn't a full heartbeat interval to answer the last ping.
        if (delay < HEARTBEAT_MS) return scheduleBeat()
        if (!alive) return ws.terminate()
        alive = false
        ws.ping()
        scheduleBeat()
      }, delay)
    }
    scheduleBeat()
    ws.on('pong', () => {
      alive = true
    })
    ws.on('close', () => {
      open = false
      leaveJoin?.()
      this.sharedSockets.delete(ws)
      clearTimeout(beat)
      if (userKey) {
        const set = this.socketsByEmail.get(userKey)
        set?.delete(ws)
        if (set?.size === 0) this.socketsByEmail.delete(userKey)
      }
      cleanup()
    })

    // Messages that arrive before the client exists wait here.
    const early: ClientMessage[] = []
    let dispatch: ((message: ClientMessage) => void) | null = null
    let firstArrived = () => {}
    const first = new Promise<void>((resolve) => {
      firstArrived = resolve
    })
    ws.on('message', (data, isBinary) => {
      if (!dispatch && !validSocket()) return
      const buffer = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data)
      const message = parseClientMessage(buffer, isBinary)
      if (!message) return
      if (dispatch) dispatch(message)
      else {
        early.push(message)
        firstArrived()
      }
    })

    let descriptor: SessionDescriptor | null
    try {
      descriptor = await findSession(tether, sessionId)
    } catch (error) {
      if (open) ws.close(1011, unavailable(error))
      return
    }
    if (!descriptor) return dead('Session not found')
    if (!open || !validSocket()) return
    const owner =
      this.deps.sessionControl?.terminalOwner(sessionId) ??
      this.deps.sessionOwner?.(sessionId) ??
      null
    if (!canAccessProject(user, descriptor.projectId)) {
      ws.close(
        ACCESS_DENIED_CODE,
        JSON.stringify({ error: 'session_dead', message: 'Access to this project is not granted' }),
      )
      return
    }
    const sessionHost = typeof descriptor.host === 'string' ? descriptor.host : null
    const isCollab = Boolean(user?.multiUser && user.role !== 'owner')
    const sharedTarget = {
      id: sessionId,
      generation: descriptor.generation,
      continuityGeneration: descriptor.continuityGeneration,
      continuityPending: descriptor.continuityPending,
      host: sessionHost,
      project_id: descriptor.projectId,
      owner_email: owner?.email,
      status: descriptor.status,
      is_root: !!descriptor.rootRequestId,
      is_alive: !!descriptor.available && descriptor.status === 'running',
      is_external: !isCollab || !this.deps.sessionLinked?.(sessionId),
      peer: descriptor.peer ?? null,
    }
    const temporary =
      !sharedTarget.peer && this.deps.sessionControl?.allows(user, sharedTarget) === true
    const hostAccess = canAccessHost(user, sessionHost, this.deps.localHostName)
    if (!hostAccess && !temporary) {
      ws.close(
        ACCESS_DENIED_CODE,
        JSON.stringify({ error: 'session_dead', message: 'Access to this host is not granted' }),
      )
      return
    }
    const validRun = (run: string) => {
      if (!validSocket()) return false
      if (
        !temporary ||
        (run === sharedTarget.generation && this.deps.sessionControl?.allows(user, sharedTarget))
      )
        return true
      ws.close(ACCESS_DENIED_CODE, 'This session is no longer shared')
      return false
    }
    if (temporary && userKey) {
      this.sharedSockets.set(ws, {
        id: sessionId,
        email: userKey,
        host: sessionHost || this.deps.localHostName,
        project: descriptor.projectId,
        generation: descriptor.generation,
        recheck: () => validRun(sharedTarget.generation ?? ''),
      })
    }
    if (
      !temporary &&
      !canViewSession(user, descriptor.projectId, owner?.email, owner?.machineScoped)
    ) {
      ws.close(
        ACCESS_DENIED_CODE,
        JSON.stringify({
          error: 'session_dead',
          reason: 'session_hidden',
          message: 'Owner sessions are hidden for this collaborator',
        }),
      )
      return
    }
    const hostAllowsInteractive = canCollaboratorInteractOnHost(user, sessionHost, {
      localHostName: this.deps.localHostName,
      allowLocalInteractiveCollab: this.deps.allowLocalInteractiveCollab,
    })
    // Standing permissions never allow workstation input. Only an owner grant
    // for this exact run can enable Join there, rechecked by validRun on every frame.
    if (isCollab && requestedMode === 'join' && !hostAllowsInteractive && !temporary) {
      ws.close(
        ACCESS_DENIED_CODE,
        JSON.stringify({
          error: 'session_dead',
          reason: 'personal_host',
          message: 'Interactive join is not allowed on this personal host',
        }),
      )
      return
    }
    const input = terminalViewInput(
      user,
      sharedTarget,
      hostAllowsInteractive,
      temporary,
      !hostAccess,
    )
    const canInteract = input !== 'watch'
    // Ctrl+V makes these programs read the clipboard where they run. The
    // browser must be on that desktop as its owner, even after a reconnect.
    const nativeImagePaste =
      !sessionHost &&
      !descriptor.peer &&
      (!owner || isOwnSession(user, owner.email)) &&
      (descriptor.tool === 'codex' || descriptor.tool === 'claude-code') &&
      isLocalDesktopRequest({ req, user }) &&
      hasDesktopOpener()
    let readOnly =
      !canInteract || requestedMode === 'watch' || (requestedMode !== 'join' && input === 'join')
    if (!validRun(sharedTarget.generation ?? '')) return
    ws.send(
      controlFrame({ __ctrl: true, transport: 'control', history_lines: this.deps.historyLines }),
    )
    const sendAccessMode = (joinRefused?: 'personal_host' | 'not_allowed') => {
      if (!validSocket()) return
      leaveJoin?.()
      if ((temporary || input === 'join') && !readOnly && userKey && sharedTarget.generation)
        leaveJoin = this.deps.sessionControl?.joinedTerminal(
          userKey,
          sessionId,
          sharedTarget.generation,
          validSocket,
        )
      ws.send(
        controlFrame({
          __ctrl: true,
          access_mode: readOnly ? 'watch' : 'interactive',
          can_join: canInteract,
          ...(!readOnly && nativeImagePaste ? { native_image_paste: true } : {}),
          ...(temporary ? { temporary_join: true } : {}),
          ...(owner ? { session_owner: owner } : {}),
          ...(joinRefused ? { join_refused: joinRefused } : {}),
        }),
      )
    }
    if (user?.multiUser || readOnly || owner !== null || nativeImagePaste) sendAccessMode()
    let waitTimer: NodeJS.Timeout | undefined
    await Promise.race([
      first,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, FIRST_MESSAGE_WAIT_MS)
      }),
    ])
    clearTimeout(waitTimer)
    if (!open || !validRun(sharedTarget.generation ?? '')) return

    let size: Size | null = null
    let browser: string | null = null
    // History lines this page's seeds carry: what it asked for, else all.
    let historyLines = this.deps.historyLines
    for (const message of early) {
      if (message.kind !== 'control') continue
      size = sizeOf(message.message) ?? size
      browser = viewerIdOf(message.message) ?? browser
      historyLines = historyLinesOf(message.message, this.deps.historyLines) ?? historyLines
      if (message.message.automated === true) automated = true
    }
    // An automated browser or read-only watch socket attaches unsized, as an observer does.
    if (automated || readOnly) size = null

    // A session on a remote host can lose its link (the host went down, or
    // ssh dropped) while this socket stays open: the page then shows the
    // host's state and this socket attaches again when the host is back.
    const host = typeof descriptor.host === 'string' ? descriptor.host : null
    let link: TerminalLink | null = null
    let generation = descriptor.generation ?? ''
    let detach = () => {}
    let claimed = false
    // An automated socket may claim: nobody holds the size, an automated
    // view does, or this one does. A read-only watch socket never claims.
    let mayClaim = !automated && !readOnly
    let lastNotice = ''
    let lastHostState = ''
    let retries = 0
    let retryTimer: NodeJS.Timeout | undefined
    let attaching = false
    // Agent sessions on this machine only: a shell may be asking for a password.
    const line = !host && descriptor.tool !== 'shell' ? new InputLine() : null
    const remember = (taken: TakenLine, state: 'sent' | 'typed') => {
      void Promise.resolve()
        .then(() =>
          tether.recordInput(sessionId, {
            text: taken.text,
            state,
            ...(taken.approx ? { approx: true as const } : {}),
          }),
        )
        .catch(() => {})
    }
    const rememberTyped = () => {
      const taken = line?.take()
      if (taken) remember(taken, 'typed')
    }
    const isCurrent = () => open && link !== null && !link.closed && validRun(generation)
    const hostState = (state: string) => {
      if (!open || !host || state === lastHostState || !validRun(generation)) return
      lastHostState = state
      ws.send(controlFrame({ __ctrl: true, host_state: { host, state } }))
    }
    const notice = (
      here: boolean,
      label: ViewerLabel | null,
      held: Size | null = null,
      holderPid?: number,
    ) => {
      const holder = {
        here,
        viewer: here ? viewer : label,
        ...(!here && held ? { size: { cols: held.cols, rows: held.rows } } : {}),
        ...(!here && this.sameBrowser(sessionId, view, holderPid) ? { same_browser: true } : {}),
      }
      const key = JSON.stringify(holder)
      if (!isCurrent() || key === lastNotice) return
      lastNotice = key
      ws.send(controlFrame({ __ctrl: true, size_holder: holder }))
    }
    /** Drop the link (if any) and show why: the host cannot be reached. */
    const waitForHost = (state: string) => {
      clearTimeout(retryTimer)
      retryTimer = undefined
      const current = link
      link = null
      detach()
      detach = () => {}
      current?.kill()
      hostState(state)
    }
    /** A remote link dropped with the host still up: try again, jittered and bounded. */
    const retryRemote = () => {
      if (!open) return
      if (retries >= REMOTE_RETRIES) return hostState('disconnected')
      hostState('connecting')
      const delay = (this.deps.retryDelay ?? retryDelay)(retries)
      retries += 1
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void attach()
      }, delay)
    }
    let claim: () => Promise<void> = async () => {}
    const claimWhenReady = () => {
      const current = link
      if (current) void current.ready.then(() => (!readOnly && isCurrent() ? claim() : undefined))
    }

    const attach = async (): Promise<void> => {
      if (!open || attaching || isCurrent() || !validRun(generation)) return
      attaching = true
      try {
        await attachOnce()
      } finally {
        attaching = false
      }
    }
    const attachOnce = async (): Promise<void> => {
      let target: ReturnType<typeof ownAttachTarget>
      try {
        target = ownAttachTarget(await tether.attach(sessionId), process.env, host)
      } catch (error) {
        if (!open) return
        if (host && error instanceof TetherError && error.code === 'host_unavailable')
          return waitForHost(hostStateOf(error.body.state))
        if (
          error instanceof TetherError &&
          (error.status === 404 || error.code === 'workload_unavailable')
        )
          return dead('Session is not running')
        if (host && lastHostState) return retryRemote()
        ws.close(1011, unavailable(error))
        return
      }
      if (!open || !validRun(target.generation)) return

      const current = this.openLink(target.argv, attachEnvironment(target), size, {
        historyLines,
        suppressSuspendCommands: target.suppressSuspendCommands,
        onReseed: (report) => {
          console.log(
            reseedLogLine(sessionId, report, ws.extensions.includes('permessage-deflate')),
          )
          if (report.kind === 'repaint' || !open || link !== current || !validRun(generation))
            return
          ws.send(
            controlFrame({
              __ctrl: true,
              history: {
                lines: report.historyLines,
                total: Math.max(0, Math.min(report.historySize, this.deps.historyLines)),
                ...(report.historyGrid ? { grid: report.historyGrid } : {}),
              },
            }),
          )
        },
      })
      link = current
      generation = target.generation
      this.deps.touched(sessionId)
      if (!automated) {
        this.deps.onActivity?.({
          projectId: descriptor.projectId ?? null,
          userEmail: user?.email ?? null,
          kind: 'ws_visible',
          sessionId,
        })
      }
      lastNotice = ''
      const attachedAt = Date.now()
      claim = createSizeClaim({
        tether,
        id: sessionId,
        generation: () => generation,
        link: current,
        viewer,
        isCurrent,
        refresh: async () => {
          const latest = await findSession(tether, sessionId)
          if (latest?.generation && validRun(latest.generation)) generation = latest.generation
        },
        applied: (changed) => {
          notice(true, viewer)
          if (changed && isCurrent()) current.settleSize()
        },
      })
      detach = streamToViewer(current, {
        send: (frame, done) => {
          if (validRun(generation)) ws.send(frame, { binary: true }, done)
          else done()
        },
        // The control client exited: when the session's process did too (the
        // shell's `exit`), say the session ended so the page stops retrying.
        // A remote link tries again here; a local one has the page reconnect.
        close: () => {
          if (link !== current) return
          rememberTyped()
          if (host && current.refusedByHost) {
            // The host's sshd has no room for another session: retrying at
            // once cannot help, so say so and wait for Reconnect.
            link = null
            retries = REMOTE_RETRIES
            return hostState('refused')
          }
          void sessionGone(tether, sessionId).then((gone) => {
            if (!open || link !== current) return
            if (gone) return dead('Session ended')
            if (!host) return ws.close(RECONNECT_CODE, 'reattach')
            link = null
            if (Date.now() - attachedAt >= REMOTE_STABLE_MS) retries = 0
            retryRemote()
          })
        },
      })
      void current.ready.then(() => {
        if (link !== current || !open) return
        hostState('live')
      })
      if (claimed) claimWhenReady()
      else {
        // Nobody holds the size yet: this sized viewer takes it. Otherwise
        // say who holds it and at what size, unless this socket claims anyway.
        void current.ready.then(async () => {
          if (claimed || !isCurrent() || link !== current) return
          const at = await sizeAtAttach({
            tether,
            id: sessionId,
            generation: () => generation,
            link: current,
          })
          if (claimed || !isCurrent() || link !== current) return
          const fromAutomated = this.heldByAutomated(sessionId, at.holder?.clientPid)
          if (automated) mayClaim = at.claim || fromAutomated
          // An unsized socket (an observer) never claims; a real view takes
          // the size from an automated one.
          if (!readOnly && (at.claim || fromAutomated) && current.cols > 0) {
            claimed = true
            void claim()
          } else if (at.holder)
            notice(
              at.holder.clientPid === current.pid,
              at.holder.viewer,
              at.size,
              at.holder.clientPid,
            )
          else if (at.size) notice(false, null, at.size)
        })
      }
    }

    const view: View = {
      browser,
      automated,
      pid: () => link?.pid ?? null,
      sizeHeld: (clientPid, label, held) => {
        if (!link) return
        // Another client took the size: a reattach no longer claims it back.
        if (clientPid !== link.pid) claimed = false
        if (automated)
          mayClaim = clientPid === link.pid || this.heldByAutomated(sessionId, clientPid)
        notice(clientPid === link.pid, label, held, clientPid)
      },
      ended: () => {
        if (open) dead('Session ended')
      },
      close: (code, reason) => ws.close(code, reason),
      host,
      peer: (state) => {
        if (state === 'connected') return
        waitForHost(state)
      },
      resync: () => {
        if (isCurrent()) return
        clearTimeout(retryTimer)
        retryTimer = undefined
        retries = 0
        void attach()
      },
    }
    this.add(sessionId, view)
    cleanup = () => {
      this.remove(sessionId, view)
      clearTimeout(retryTimer)
      detach()
      rememberTyped()
    }

    // An automated socket's claim while it may not claim: the real holder may
    // have left since (closing claims nothing), so ask again before ignoring it.
    let rechecking = false
    const recheck = async (message: Record<string, unknown>) => {
      const current = link
      if (!current || rechecking) return
      rechecking = true
      try {
        const at = await sizeAtAttach({
          tether,
          id: sessionId,
          generation: () => generation,
          link: current,
        })
        if (link !== current || !isCurrent()) return
        if (!at.claim && !this.heldByAutomated(sessionId, at.holder?.clientPid)) return
        mayClaim = true
        handle({ kind: 'control', message })
      } finally {
        rechecking = false
      }
    }

    const handle = (message: ClientMessage) => {
      if (!validRun(generation)) return
      const control = message.kind === 'control' ? message.message : null
      if (control && typeof control.interactive === 'boolean') {
        const nextReadOnly = !canInteract ? true : !control.interactive
        if (nextReadOnly !== readOnly) {
          readOnly = nextReadOnly
          if (readOnly) {
            claimed = false
            size = null
          }
          mayClaim = !automated && !readOnly
          sendAccessMode()
        } else if (!canInteract && control.interactive) {
          sendAccessMode(!hostAllowsInteractive ? 'personal_host' : 'not_allowed')
        }
        if (readOnly) return
      }
      if (!automated && control && 'attention' in control && control.attention === true)
        this.deps.onActivity?.({
          projectId: descriptor.projectId ?? null,
          userEmail: user?.email ?? null,
          sessionId,
          kind: 'attention',
        })
      if (readOnly) {
        if (control?.probe === true && ws.readyState === WebSocket.OPEN) {
          ws.send(controlFrame({ __ctrl: true, pong: true, live: isCurrent() && link !== null }))
          if (!automated) {
            this.deps.onActivity?.({
              projectId: descriptor.projectId ?? null,
              userEmail: user?.email ?? null,
              kind: 'ws_visible',
              sessionId,
            })
          }
        }
        if (control?.reconnect === true && !isCurrent()) {
          retries = 0
          void attach()
          return
        }
        if (!isCurrent() || !link || !control) return
        if (control.refresh === 'screen') link.repaint()
        else if (control.refresh) {
          const more = historyLinesOf(control, this.deps.historyLines)
          if (more !== null) {
            historyLines = more
            link.setHistoryLines(more)
          }
          link.reseed()
        }
        return
      }
      // Before the live-link check: what's dropped below is what most needs keeping.
      if (message.kind === 'data') {
        const lines = line?.feed(message.text) ?? []
        for (const sent of lines) remember(sent, 'sent')
        if (!automated && message.text && !terminalReportsOnly(message.text)) {
          const exact = lines.length === 1 && !lines[0].approx
          this.deps.onActivity?.({
            projectId: descriptor.projectId ?? null,
            userEmail: user?.email ?? null,
            kind: 'ws_input',
            sessionId,
            ...(lines.length && !readOnly && user?.role !== 'collaborator'
              ? { submitted: exact ? lines[0].text : '' }
              : {}),
          })
        }
      } else if (typeof control?.paste === 'string' && control.paste) {
        line?.paste(control.paste)
        if (!automated) {
          this.deps.onActivity?.({
            projectId: descriptor.projectId ?? null,
            userEmail: user?.email ?? null,
            kind: 'ws_input',
            sessionId,
          })
        }
      }
      if (automated && !mayClaim && control?.claim === true && isCurrent())
        return void recheck(control)
      // An automated browser sizes and claims only when that takes nothing
      // from a real view.
      const sizing = control !== null && mayClaim
      if (sizing && 'resize' in control) size = sizeOf(control) ?? size
      // A claim made while the host is away applies once a link is back.
      if (sizing && control.claim === true) claimed = true
      // The page came back to the foreground and asks whether this socket
      // still carries frames: answer even while the host is away.
      if (control?.probe === true && ws.readyState === WebSocket.OPEN) {
        ws.send(controlFrame({ __ctrl: true, pong: true, live: isCurrent() && link !== null }))
        if (!automated) {
          this.deps.onActivity?.({
            projectId: descriptor.projectId ?? null,
            userEmail: user?.email ?? null,
            kind: 'ws_visible',
            sessionId,
          })
        }
      }
      if (control?.reconnect === true && !isCurrent()) {
        // The page's Reconnect: try once more now.
        retries = 0
        void attach()
        return
      }
      if (!isCurrent() || !link) return
      if (message.kind === 'data') {
        link.write(message.text)
        return
      }
      if (!control) return
      if (sizing && 'resize' in control && size) link.resize(size.cols, size.rows)
      if (sizing && control.claim === true) claimWhenReady()
      if (typeof control.paste === 'string' && control.paste) link.paste(control.paste)
      if (control.refresh === 'screen') link.repaint()
      else if (control.refresh) {
        const more = historyLinesOf(control, this.deps.historyLines)
        if (more !== null) {
          historyLines = more
          link.setHistoryLines(more)
        }
        link.reseed()
      }
    }

    if (host && descriptor.peer) waitForHost(descriptor.peer.state)
    else await attach()
    if (!open) return
    dispatch = handle
    for (const message of early.splice(0)) handle(message)
  }
}

/** A `host_unavailable` refusal's state, as the page shows it. */
function hostStateOf(value: unknown): string {
  return value === 'powered_off' || value === 'identity_changed' || value === 'connecting'
    ? value
    : 'offline'
}

/** The session no longer runs: Tether doesn't know it, it ended, or its pane has no workload. */
async function sessionGone(tether: TetherClient, sessionId: string): Promise<boolean> {
  try {
    const session = await findSession(tether, sessionId)
    return !session || (session.status as string) === 'ended'
  } catch (error) {
    return (
      error instanceof TetherError &&
      (error.status === 410 || error.code === 'workload_unavailable')
    )
  }
}

function unavailable(error: unknown): string {
  if (!(error instanceof TetherUnavailable) && !(error instanceof TetherError))
    console.error('[aico-web] terminal attach failed:', error)
  return 'Tether unavailable'
}

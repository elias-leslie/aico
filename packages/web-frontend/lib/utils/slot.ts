/**
 * Unified UI session model (`ActiveSession`) and the one mapper from backend
 * panes and sessions to the flat model used by session views, headers, and P2's
 * docked Workbench.
 *
 * Replaces the old 4-type sprawl (`ProjectSlot`, `AdHocSlot`, `PaneBasedSlot`,
 * `AdHocPaneSlot`). Every object produced by `fromPane`, `fromSession`, or
 * `buildActiveSessions` has one flat canonical shape (`id`, `sessionId`,
 * `title`, `mode`, `workingDir`, `projectId`, `canSwitchMode`, `paneId`,
 * `companions`, `isExternal`, `can`).
 *
 * Deprecated `TerminalSlot` / `PaneSlot` / `ProjectSlot` / `AdHocSlot` aliases
 * and `getSlot*` helpers remain exported at the bottom strictly for sibling
 * sidebar/asks modules until they migrate directly to `ActiveSession`.
 */

import type { ProjectSetting } from '@/lib/hooks/use-project-settings'
import type { TerminalPane } from '@/lib/hooks/use-terminal-panes'
import type {
  SessionCheckIn,
  SessionModelSwitch,
  TerminalSession,
} from '@/lib/hooks/use-terminal-sessions'
import {
  type CoordinatorBadgeInfo,
  getCoordinatorBadge,
} from './coordinator-badge'

/** A plain slug can only show an existing session or start the first agent. */
export type ModeChoice = string | { action: 'new' | 'replace'; mode: string }

/** What the UI offers on a session, from the backend's `can_*` flags. */
export interface SessionCapabilities {
  /** Rename the session in Tether (otherwise a rename names its container). */
  rename: boolean
  /** Reset (respawn) the session. Never offered on a free-standing View. */
  reset: boolean
  /** End the session. */
  end: boolean
}

/** Another live session running beside the active one in the same container
 * (e.g. a Shell beside an agent, directly addressable by P2's Workbench). */
export interface SessionCompanion {
  sessionId: string
  mode: string
}

/** Shared display and metadata fields carried by every session in the UI. */
interface SessionMetadata {
  agentName?: string | null
  viewers?: string[]
  /** The active run, which may be the shell beside a different paneAgent. */
  liveGeneration?: string
  inputAccess?: TerminalSession['input_access']
  temporaryJoin?: boolean
  /** Tether's name alone (the rename input), without the project. */
  task?: string | null
  /** Display name shared by the project list and active session header. */
  projectLabel?: string | null
  /** The id of the project the session belongs to (`project_id`); null when none. */
  projectKey?: string | null
  /** What a working agent is doing now, one short line; absent when not working. */
  doing?: string | null
  /** Coordinator or lane chip, as Aico shows it. */
  badge?: CoordinatorBadgeInfo | null
  /** Pending check-ins, oldest first. */
  checkIns?: SessionCheckIn[]
  /** Coordinator lineage (the session list folds teams, nested by launcher). */
  coordinator?: boolean
  coordinatorId?: string | null
  parentId?: string | null
  /** When the session (or its container) began: the session list's order. */
  createdAt?: string | null
  can: SessionCapabilities
  /** An Aico chat: the view shows its transcript, not a terminal. */
  chat?: boolean
  chatSummary?: import('../chat').ChatSummary
  /** The remote host the session runs on; absent on this computer. */
  host?: string
  /** Why that host cannot be reached right now (`offline`, ...); absent when live. */
  hostState?: string
  /** The agent's model changed or a refusal paused it; absent when not. */
  modelSwitch?: SessionModelSwitch
  /** The header shows the session title (`Project — Task`) in place of the
   * project switcher. */
  showsSessionTitle: boolean
  /** Optional explicit UI id override (used for standalone session entries). */
  slotId?: string
  /** Backing container/pane id when managed by a web app container. */
  paneId?: string
  /** The launch a tool change would replace, even when Shell is in front. */
  paneAgent?: Pick<
    TerminalSession,
    'id' | 'mode' | 'generation' | 'can_respawn'
  >
  /** Modes of companion live sessions (read by sidebar/end-dialog helpers). */
  alsoRunning?: string[]
}

/** Canonical shallow fields present on every `ActiveSession`. */
interface ActiveSessionCore extends SessionMetadata {
  /** Unique UI key (`pane-<paneId>`, `session-<sessionId>`, `project-<id>`, or `adhoc-<id>`). */
  id: string
  /** Active backend session id (`null` only for an empty project container). */
  sessionId: string | null
  /** Display title (Tether name, container name, or project-prefixed name). */
  title: string
  /** Current mode / tool slug (`'shell'`, `'claude-code'`, `'codex'`, ...). */
  mode: string
  /** Working directory, if known. */
  workingDir: string | null
  /** Project id if associated with a project; null when unscoped. */
  projectId: string | null
  /** True when the session belongs to a project context that supports mode switching. */
  canSwitchMode: boolean
  /** Other live sessions running beside the active one in the same container. */
  companions: SessionCompanion[]
  /** True for a free-standing View not owned by a container here. */
  isExternal: boolean
}

/**
 * Unified UI model for an active or listed session.
 *
 * Canonical code reads `id`, `sessionId`, `title`, `mode`, `workingDir`,
 * `projectId`, `canSwitchMode`, `paneId`, `companions`, `isExternal`, and `can`
 * directly with zero wrapper checks. The legacy project/adhoc bridge fields are
 * populated on the same flat object so unmigrated sidebar/notice components
 * consume `ActiveSession` directly without conversion layers.
 */
export type ActiveSession =
  | (ActiveSessionCore & {
      type: 'project'
      canSwitchMode: true
      projectId: string
      projectName: string
      rootPath: string | null
      activeMode: string
      activeSessionId: string | null
    })
  | (ActiveSessionCore & {
      type: 'adhoc'
      canSwitchMode: false
      sessionId: string
      name: string
      sessionMode?: string
    })

export type SessionTitleOptions =
  | { place: 'pane'; paneName: string }
  | { place: 'free' | 'unloaded'; projectName?: string }

/** A Tether session's name is Tether's (Aico shows the same one). The only
 * place the UI reads `source`, and only for titles, never for permissions. */
function ownerTitled(session: Pick<TerminalSession, 'source'>): boolean {
  return session.source === 'tether'
}

/** The project-prefix rule for a free-standing session: prefix the project
 * name unless the session's own name already carries it. */
function freeSessionTitle(
  session: Pick<TerminalSession, 'name' | 'project_id'>,
  projectName?: string,
): string {
  if (!session.project_id) return session.name
  if (session.name === session.project_id) {
    return projectName ?? session.project_id
  }
  return projectName &&
    session.name !== projectName &&
    !session.name.startsWith(`${projectName} · `) &&
    !session.name.startsWith(`${projectName} - `)
    ? `${projectName} · ${session.name}`
    : session.name
}

/**
 * The title a session shows. A Tether session keeps Tether's name everywhere
 * (the backend fills in the workspace name when it has none). Otherwise: in a
 * container, the container's name; free-standing, the project-prefix rule;
 * linked to an unloaded container, the project's name.
 */
export function sessionTitle(
  session: Pick<TerminalSession, 'name' | 'project_id' | 'source'>,
  options: SessionTitleOptions,
): string {
  if (ownerTitled(session)) return session.name
  switch (options.place) {
    case 'pane':
      return options.paneName
    case 'free':
      return freeSessionTitle(session, options.projectName)
    case 'unloaded':
      return options.projectName ?? session.name
  }
}

const NO_CAPABILITIES: SessionCapabilities = {
  rename: false,
  reset: false,
  end: false,
}

function sessionMetadata(
  session: TerminalSession | undefined,
  canSwitchMode: boolean,
): SessionMetadata {
  if (!session) {
    return { can: NO_CAPABILITIES, showsSessionTitle: false }
  }
  const badge = getCoordinatorBadge(session)
  return {
    ...(session.is_alive && session.generation
      ? { liveGeneration: session.generation }
      : {}),
    ...(session.temporary_join ? { temporaryJoin: true } : {}),
    ...(session.input_access ? { inputAccess: session.input_access } : {}),
    agentName: session.agent_name,
    viewers: session.viewers,
    task: session.task,
    projectLabel: session.project_name ?? null,
    projectKey: session.project_id ?? null,
    ...(session.doing ? { doing: session.doing } : {}),
    badge,
    checkIns: session.check_ins ?? [],
    coordinator: session.is_coordinator === true,
    coordinatorId: session.coordinator_id ?? null,
    parentId: session.parent_id ?? null,
    createdAt: session.created_at,
    ...(session.backend === 'aico-agent'
      ? { chat: true, chatSummary: session.chat }
      : {}),
    ...(session.host ? { host: session.host } : {}),
    ...(session.host && session.peer?.state
      ? { hostState: session.peer.state }
      : {}),
    ...(session.model_switch ? { modelSwitch: session.model_switch } : {}),
    can: {
      rename: session.can_rename,
      // A free-standing View never offers Reset: closing it only detaches.
      reset: session.can_respawn && !session.is_external,
      end: session.can_end,
    },
    showsSessionTitle:
      (canSwitchMode && !!session.is_root) ||
      (ownerTitled(session) && (!!session.task || !!badge)),
  }
}

interface BuildActiveSessionInput {
  id: string
  slotId?: string
  paneId?: string
  projectId: string | null
  canSwitchMode: boolean
  session: TerminalSession | undefined
  title: string
  mode: string
  sessionMode?: string
  paneAgent?: SessionMetadata['paneAgent']
  companions?: SessionCompanion[]
  isExternal: boolean
  createdAt?: string | null
}

/** Single unified builder for `ActiveSession`. */
function createActiveSession(input: BuildActiveSessionInput): ActiveSession {
  const {
    id,
    slotId,
    paneId,
    projectId,
    canSwitchMode,
    session,
    title,
    mode,
    sessionMode,
    companions = [],
    isExternal,
    createdAt,
  } = input
  const meta = sessionMetadata(session, canSwitchMode)
  const workingDir = session?.working_dir ?? null
  const alsoRunning = companions.map((c) => c.mode)
  const shared = {
    ...meta,
    paneAgent: input.paneAgent,
    ...(slotId ? { slotId } : {}),
    ...(paneId ? { paneId } : {}),
    ...(alsoRunning.length > 0 ? { alsoRunning } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    id,
    title,
    mode,
    workingDir,
    companions,
    isExternal,
  }

  if (canSwitchMode && projectId) {
    const sessionId = session?.id ?? null
    return {
      ...shared,
      type: 'project',
      canSwitchMode: true,
      projectId,
      projectName: title,
      rootPath: workingDir,
      activeMode: mode,
      activeSessionId: sessionId,
      sessionId,
    }
  }

  return {
    ...shared,
    type: 'adhoc',
    canSwitchMode: false,
    projectId,
    sessionId: session?.id ?? '',
    name: title,
    sessionMode: sessionMode ?? session?.mode,
  }
}

export interface FromSessionOptions {
  /** `project` needs the session's `project_id`. */
  as: 'project' | 'adhoc'
  place: 'free' | 'unloaded'
  projectName?: string
  slotId?: string
}

/** Map a standalone backend session (no container loaded here) to `ActiveSession`. */
export function fromSession(
  session: TerminalSession,
  options: FromSessionOptions,
): ActiveSession {
  const canSwitchMode = options.as === 'project' && Boolean(session.project_id)
  const id =
    options.slotId ??
    (canSwitchMode ? `project-${session.project_id}` : `adhoc-${session.id}`)
  return createActiveSession({
    id,
    slotId: options.slotId,
    projectId: session.project_id ?? null,
    canSwitchMode,
    session,
    title: sessionTitle(session, {
      place: options.place,
      projectName: options.projectName,
    }),
    mode: session.mode,
    sessionMode: session.mode,
    isExternal: options.place === 'free',
  })
}

/** Map a backend container (`TerminalPane`) and its companion sessions to `ActiveSession`. */
export function fromPane(pane: TerminalPane): ActiveSession {
  const isProject = pane.pane_type === 'project' && Boolean(pane.project_id)
  const activeSession = isProject
    ? (pane.sessions.find((s) => s.mode === pane.active_mode) ??
      pane.sessions.find((s) => s.mode === 'shell') ??
      pane.sessions[0])
    : pane.sessions[0]
  const companions: SessionCompanion[] = isProject
    ? pane.sessions
        .filter((s) => s.id !== activeSession?.id && s.is_alive !== false)
        .map((s) => ({ sessionId: s.id, mode: s.mode }))
    : []
  const title = activeSession
    ? sessionTitle(activeSession, { place: 'pane', paneName: pane.pane_name })
    : pane.pane_name

  return createActiveSession({
    id: `pane-${pane.id}`,
    paneId: pane.id,
    paneAgent: pane.sessions.find(
      (s) => s.mode !== 'shell' && s.is_alive !== false,
    ),
    projectId: isProject
      ? pane.project_id
      : (activeSession?.project_id ?? null),
    canSwitchMode: isProject,
    session: activeSession,
    title,
    mode: activeSession?.mode ?? pane.active_mode ?? 'shell',
    sessionMode: activeSession?.mode,
    companions,
    isExternal: false,
    // Keep the container's start time so toggling shell/agent never reorders rows.
    createdAt: isProject
      ? pane.created_at
      : (pane.created_at ?? activeSession?.created_at),
  })
}

/**
 * Every session the switcher lists: container-backed sessions first, then each
 * session no container shows (another app's/agent's View or an unloaded session).
 */
export function buildActiveSessions(
  panes: readonly TerminalPane[],
  sessions: readonly TerminalSession[],
  projects: readonly Pick<ProjectSetting, 'id' | 'name' | 'root_path'>[],
  chosenSessionId?: string | null,
): ActiveSession[] {
  const projectNames = new Map(projects.map((p) => [p.id, p.name]))
  const coveredIds = new Set(
    panes.flatMap((pane) => pane.sessions.map((session) => session.id)),
  )
  const standalone = sessions
    .filter((session) => !coveredIds.has(session.id))
    .map((session) =>
      fromSession(session, {
        as: session.project_id ? 'project' : 'adhoc',
        place: session.is_external ? 'free' : 'unloaded',
        projectName: session.project_id
          ? projectNames.get(session.project_id)
          : undefined,
        slotId: `session-${session.id}`,
      }),
    )
  // A shared link picks a live companion in this browser only. Never change
  // the pane's saved mode (the other viewer may be using its shell).
  const rows = panes.flatMap((pane) => {
    // Watchers cannot change the owner's pane mode. Give a temporarily shared
    // companion its own row even if the other tool is currently in front.
    if (pane.sessions.some((s) => s.temporary_join)) {
      const regular = pane.sessions.filter((s) => !s.temporary_join)
      const shared = pane.sessions
        .filter((s) => s.temporary_join)
        .map((session) =>
          fromSession(session, {
            as: 'adhoc',
            place: 'unloaded',
            slotId: `session-${session.id}`,
          }),
        )
      return regular.length
        ? [fromPane({ ...pane, sessions: regular }), ...shared]
        : shared
    }
    const chosen =
      chosenSessionId && pane.pane_type === 'project'
        ? pane.sessions.find(
            (s) => s.id === chosenSessionId && s.is_alive !== false,
          )
        : undefined
    return fromPane(chosen ? { ...pane, active_mode: chosen.mode } : pane)
  })
  const all = [...rows, ...standalone]
  for (const slot of all) {
    const id = slot.projectKey ?? slot.projectId
    if (id) {
      slot.projectLabel =
        projectNames.get(id) || slot.projectLabel?.trim() || id
    } else if (slot.chat && slot.workingDir && !slot.host) {
      // Native chats carry only a directory. Use its closest registered parent
      // for display and grouping, without changing the session's launch target.
      let best = 0
      for (const project of projects) {
        const root = project.root_path?.replace(/\/+$/, '')
        if (!root || root.length <= best) continue
        if (
          slot.workingDir === root ||
          slot.workingDir.startsWith(root + '/')
        ) {
          slot.projectKey = project.id
          slot.projectLabel = project.name
          best = root.length
        }
      }
    }
  }
  return all
}

/**
 * The active session on screen, or the first container-owned session when none
 * is explicitly chosen (`undefined`); `null` shows none (e.g. a link to a gone session).
 */
export function getShownSession(
  sessions: readonly ActiveSession[],
  activeSessionId?: string | null,
): ActiveSession | undefined {
  if (activeSessionId === null) return undefined
  // A stale link must not attach to another person's session or another host.
  if (activeSessionId)
    return sessions.find((s) => s.sessionId === activeSessionId)
  return sessions.find((s) => Boolean(s.paneId))
}

/** Where a header rename writes: Tether when the backend allows it, else its container. */
export function renameTarget(
  session: Pick<ActiveSession, 'can' | 'sessionId' | 'paneId'>,
): { kind: 'session'; id: string } | { kind: 'pane'; id: string } | null {
  const sessionId = session.sessionId || null
  if (session.can.rename && sessionId) {
    return { kind: 'session', id: sessionId }
  }
  if (session.paneId) {
    return { kind: 'pane', id: session.paneId }
  }
  return null
}

/** Where Files opens for a session: its container folder if backed by one, else the session's own. */
export function filesSourceFor(
  session: Pick<ActiveSession, 'paneId' | 'sessionId'>,
):
  | { kind: 'pane'; paneId: string }
  | { kind: 'session'; sessionId: string }
  | null {
  if (session.paneId) return { kind: 'pane', paneId: session.paneId }
  const sessionId = session.sessionId || null
  return sessionId ? { kind: 'session', sessionId } : null
}

// ============================================================================
// Compatibility exports for sibling modules outside this seam
// (components/frame/*, components/asks/*, SessionList, ContinueNotice,
//  EmptySessionState, use-session-attention, use-session-shortcuts)
// ============================================================================

/** @deprecated Use `SessionCapabilities`. */
export type SlotCapabilities = SessionCapabilities

/** @deprecated Use `ActiveSession`. */
export interface ProjectSlot extends SessionMetadata {
  type: 'project'
  projectId: string
  projectName: string
  rootPath: string | null
  activeMode: string
  activeSessionId: string | null
  id?: string
  sessionId?: string | null
  title?: string
  mode?: string
  workingDir?: string | null
  canSwitchMode?: true
  companions?: SessionCompanion[]
  isExternal?: boolean
}

/** @deprecated Use `ActiveSession`. */
export interface AdHocSlot extends SessionMetadata {
  type: 'adhoc'
  sessionId: string
  name: string
  workingDir: string | null
  sessionMode?: string
  isExternal?: boolean
  id?: string
  title?: string
  mode?: string
  projectId?: string | null
  canSwitchMode?: false
  companions?: SessionCompanion[]
}

/** @deprecated Use `ActiveSession`. */
export type TerminalSlot = ProjectSlot | AdHocSlot

/** @deprecated Use `ActiveSession` (check `session.paneId`). */
export type PaneSlot = TerminalSlot & { paneId: string }

/** Union accepting either a canonical `ActiveSession` or a legacy `TerminalSlot` from unmigrated callers. */
export type SessionRef = ActiveSession | TerminalSlot

/** @deprecated Read `session.sessionId` on `ActiveSession`. */
export function getSlotSessionId(slot: SessionRef): string | null {
  if (slot.type === 'project') {
    return slot.activeSessionId
  }
  return slot.sessionId
}

/** @deprecated Read `session.id` on `ActiveSession`. */
export function getSlotPanelId(slot: SessionRef): string {
  if (slot.id) return slot.id
  if (slot.slotId) return slot.slotId
  if (slot.paneId) return `pane-${slot.paneId}`
  if (slot.type === 'project') return `project-${slot.projectId}`
  return `adhoc-${slot.sessionId}`
}

/** @deprecated Read `session.title` on `ActiveSession`. */
export function getSlotName(slot: SessionRef): string {
  if (slot.title !== undefined) return slot.title
  return slot.type === 'project' ? slot.projectName : slot.name
}

/** @deprecated Read `Boolean(session.paneId)` on `ActiveSession`. */
export function isPaneSlot(slot: SessionRef): slot is PaneSlot {
  return typeof slot.paneId === 'string' && slot.paneId.length > 0
}

// Sessions in the shape the web UI reads (the Python backend's
// session response, kept field for field), and what the UI may do to each.
// Every session is a Tether session; Tether words the title and badge.

import { agentName } from '@aico/shared/agent-name'
import { type SessionDescriptor, wakeClock } from '@aico/tether-client'
import type { Link, SessionOwner } from './db'
import { HttpError } from './tether'

export const SHELL_MODE = 'shell'

export type AgentState = 'not_started' | 'starting' | 'running' | 'stopped' | 'error'

const ACTIVITY = new Set(['working', 'idle', 'blocked', 'unknown'])
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

export interface WebSession {
  agent_name?: string
  id: string
  name: string
  task: string | null
  /** The project it belongs to, by name, when the name does not already say it; null otherwise. */
  project_name: string | null
  badge: { kind: string; text: string; color: string } | null
  is_coordinator: boolean
  coordinator_id: string | null
  /** The session that launched this one (a lane of the same coordinator, or the coordinator). */
  parent_id: string | null
  user_id: null
  project_id: string | null
  working_dir: string | null
  display_order: number
  mode: string
  session_number: number
  is_alive: boolean
  created_at: string | null
  last_accessed_at: string | null
  agent_state: AgentState
  claude_state: AgentState
  tmux_session_name: string | null
  tmux_session_id: string | null
  tmux_pane_id: string | null
  tmux_socket: string | null
  tmux_source: 'tether'
  tmux_source_label: 'Tether'
  /** No tab of this app shows it (a session another app started). */
  is_external: boolean
  is_root: boolean
  /** Pending check-ins, oldest first; `time` reads `5:30 PM` (weekday when not today). */
  check_ins: { id: string; due_at: number; time: string }[]
  /** It has armed waits (on another session, a job...): End can keep them with its check-ins. */
  has_waits: boolean
  /** Open owner asks from this session; a blocking one means it needs the owner. */
  asks: {
    id: string
    question: string
    blocking: boolean
    created_at: number
    owner_only?: boolean
  }[]
  is_legacy: false
  source: 'tether'
  origin: string | null
  status: string | null
  generation: string | null
  continuityGeneration?: string
  continuityPending?: boolean
  pane_id: string | null
  activity: string
  activity_previous: string
  activity_at: number | null
  activity_detail: string | null
  /** What a working agent is doing now, one short line (the tool it runs, the file it edits, or its
   * last sentence); null when it is not working or nothing is known. */
  doing: string | null
  /** When the owner last had it open in any browser or the phone app (ms), or null. */
  seen_at: number | null
  can_rename: boolean
  can_respawn: boolean
  can_end: boolean
  /** This viewer's default terminal mode. Joining changes only the active connection. */
  input_access?: 'type' | 'join' | 'watch'
  /** Show this shared run independently of the owner’s chosen pane mode. */
  temporary_join?: boolean
  /** Launched under a machine grant. Attribution alone grants no access. */
  machine_scoped?: boolean
  /** The remote host the session runs on; null on this computer. */
  host: string | null
  /** Set while that host cannot be reached: the session is shown as last seen. */
  peer: { state: string; since: number } | null
  /** Tether's `modelSwitch`: the agent's model changed (a refusal fallback,
   * a substituted model, a pick in the window) or a refusal paused it; null
   * when there is nothing to show. */
  model_switch: ModelSwitch | null
  /** Multi-user hub attribution: who started this session, when recorded. */
  visibility?: SessionDescriptor['visibility']
  needs_you_inbox?: 'personal' | 'team' | 'unassigned' | 'hidden'
  owner_email?: string | null
  owner_name?: string | null
}

export type ModelSwitchKind = 'refusal' | 'substituted' | 'changed' | 'paused'

export interface ModelSwitch {
  /** A new key is a new switch. */
  key: string
  kind: ModelSwitchKind
  /** The model before; for `paused`, the model that was refused. */
  from: string
  /** The model now (for `paused`, the same as `from`). */
  to: string
  /** The refusal's category (`cyber`), else null. */
  category: string | null
  /** When it switched (ms). */
  at: number
  /** Tether stopped the turn on the fallback model. */
  stopped: boolean
  /** The project's HEAD (short) once looked at, else null. */
  commit: string | null
  /** A commit or changed file since the switch; null when unknown. */
  worktree_changed: boolean | null
  /** The worktree has been looked at. */
  checked: boolean
  /** The prompt to rewind to (Claude), else null. */
  rewind_to: string | null
}

/** Tether's lifecycle status as the UI's agent badge. */
export function agentStateFor(mode: string, status: string | null): AgentState {
  if (status === 'pending') return 'starting'
  if (status === 'uncertain') return 'error'
  if (mode === SHELL_MODE) return 'not_started'
  return status === 'running' ? 'running' : 'not_started'
}

const iso = (ms: unknown): string | null =>
  typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : null

const activity = (value: unknown): string =>
  typeof value === 'string' && ACTIVITY.has(value) ? value : 'unknown'

function badgeOf(descriptor: SessionDescriptor): WebSession['badge'] {
  const badge = descriptor.badge
  if (!badge || typeof badge !== 'object') return null
  const { kind, text, color } = badge
  if (kind !== 'coordinator' && kind !== 'child') return null
  if (typeof text !== 'string' || !text.trim()) return null
  if (typeof color !== 'string' || !HEX_COLOR.test(color)) return null
  return { kind, text, color }
}

const SWITCH_KINDS = new Set<string>(['refusal', 'substituted', 'changed', 'paused'])

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null

/** Tether's `modelSwitch`, checked field by field; null when it is not one. */
function modelSwitchOf(value: unknown): ModelSwitch | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  const key = text(v.key)
  const from = text(v.from)
  const to = text(v.to)
  if (!key || !from || !to || typeof v.kind !== 'string' || !SWITCH_KINDS.has(v.kind)) return null
  return {
    key,
    kind: v.kind as ModelSwitchKind,
    from,
    to,
    category: text(v.category),
    at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
    stopped: v.stopped === true,
    commit: text(v.commit),
    worktree_changed: typeof v.worktreeChanged === 'boolean' ? v.worktreeChanged : null,
    checked: v.checked === true,
    rewind_to: text(v.rewindTo),
  }
}

/** Tether's `waitingOn` (apiVersion 12) names the session's oldest armed wait,
 * else its own check-in (`a check-in at 5:30 PM`, `a check-in that is due`). */
function hasArmedWait(descriptor: SessionDescriptor): boolean {
  const waitingOn = (descriptor as { waitingOn?: unknown }).waitingOn
  return typeof waitingOn === 'string' && !!waitingOn && !waitingOn.startsWith('a check-in')
}

/** Tether's title is `Project — Task`. The session's name is what its owner typed, used as is; the
 * project goes beside it, never in front of it. A session named only by its project keeps that name. */
export function nameAndProject(
  title: string | undefined,
  task: string | null,
): { name: string | undefined; project: string | null } {
  if (!title || !task) return { name: title, project: null }
  const at = title.indexOf(` — ${task}`)
  if (at < 0) return { name: title, project: null }
  return { name: title.slice(at + 3), project: at > 0 ? title.slice(0, at) : null }
}

export function fromTether(
  descriptor: SessionDescriptor,
  link: Link | null,
  seenAt: number | null = null,
  owner: SessionOwner | null = null,
): WebSession {
  const mode = descriptor.tool || SHELL_MODE
  const status = typeof descriptor.status === 'string' ? descriptor.status : null
  const title = descriptor.displayTitle?.trim()
  // The typed name, else what the tool calls the conversation, else its first prompt (Tether words it).
  const typed = typeof descriptor.name === 'string' ? descriptor.name.trim() || null : null
  const task = (typeof descriptor.taskName === 'string' ? descriptor.taskName.trim() : '') || typed
  const { name, project } = nameAndProject(title, task)
  const state = agentStateFor(mode, status)
  const isRoot = !!descriptor.rootRequestId
  const tmux = descriptor.tmux ?? ({} as Partial<SessionDescriptor['tmux']>)
  return {
    id: descriptor.id,
    agent_name: agentName(descriptor.id, mode),
    name: name || descriptor.label || descriptor.id,
    project_name: project,
    task,
    badge: badgeOf(descriptor),
    is_coordinator: descriptor.coordinator === true,
    coordinator_id: typeof descriptor.coordinatorId === 'string' ? descriptor.coordinatorId : null,
    parent_id: typeof descriptor.parentId === 'string' ? descriptor.parentId : null,
    user_id: null,
    project_id: descriptor.projectId ?? null,
    working_dir: descriptor.projectRoot ?? null,
    display_order: link?.display_order ?? 0,
    mode,
    session_number: 1,
    is_alive: true,
    created_at: iso(descriptor.createdAt),
    last_accessed_at: link?.last_accessed_at ?? null,
    agent_state: state,
    claude_state: state,
    tmux_session_name: tmux.sessionName ?? null,
    tmux_session_id: tmux.sessionId ?? null,
    tmux_pane_id: tmux.paneId ?? null,
    tmux_socket: tmux.socket ?? null,
    tmux_source: 'tether',
    tmux_source_label: 'Tether',
    is_external: link === null,
    is_root: isRoot,
    check_ins: (descriptor.wakes ?? []).map((wake) => ({
      id: wake.id,
      due_at: wake.dueAt,
      time: wakeClock(wake.dueAt),
    })),
    has_waits: hasArmedWait(descriptor),
    asks: (descriptor.asks ?? []).map((ask) => ({
      id: ask.id,
      question: ask.question,
      blocking: ask.blocking === true,
      ...(ask.owner_only && { owner_only: true }),
      created_at: ask.createdAt,
    })),
    is_legacy: false,
    source: 'tether',
    origin: descriptor.origin ?? null,
    status,
    generation: descriptor.generation ?? null,
    ...(descriptor.continuityGeneration && {
      continuityGeneration: descriptor.continuityGeneration,
    }),
    ...(descriptor.continuityPending && { continuityPending: true }),
    pane_id: link?.pane_id ?? null,
    activity: activity(descriptor.state),
    activity_previous: activity(descriptor.statePrevious),
    activity_at: typeof descriptor.stateAt === 'number' ? descriptor.stateAt : null,
    activity_detail: typeof descriptor.stateDetail === 'string' ? descriptor.stateDetail : null,
    doing:
      typeof descriptor.doing === 'string' && descriptor.doing.trim() ? descriptor.doing : null,
    seen_at: seenAt,
    can_rename: true,
    can_respawn: !isRoot,
    can_end: true,
    host: typeof descriptor.host === 'string' ? descriptor.host : null,
    peer:
      descriptor.peer && typeof descriptor.peer.state === 'string'
        ? { state: descriptor.peer.state, since: descriptor.peer.since }
        : null,
    model_switch: modelSwitchOf((descriptor as { modelSwitch?: unknown }).modelSwitch),
    ...(descriptor.visibility && { visibility: descriptor.visibility }),
    ...(owner ? { owner_email: owner.email, owner_name: owner.name } : {}),
    ...(owner?.machineScoped && { machine_scoped: true }),
  }
}

/** Code-point order, as the Python backend sorted (not the locale's). */
export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Numbers each project's sessions of one mode by age (1, 2, …), as the UI labels them. */
export function numberSessions(sessions: WebSession[]): void {
  const counters = new Map<string, number>()
  const byAge = [...sessions].sort((a, b) => byText(a.created_at ?? '', b.created_at ?? ''))
  for (const session of byAge) {
    const key = `${session.project_id ?? ''}\0${session.mode}`
    const next = (counters.get(key) ?? 0) + 1
    counters.set(key, next)
    session.session_number = next
  }
}

export function sortSessions(sessions: WebSession[]): WebSession[] {
  return sessions.sort(
    (a, b) => a.display_order - b.display_order || byText(a.created_at ?? '', b.created_at ?? ''),
  )
}

/** A root runs one launch: it is never respawned here (start a new root instead). */
export function requireRespawnable(session: WebSession): void {
  if (session.is_root)
    throw new HttpError(409, 'A root session runs one launch; start a new root instead')
}

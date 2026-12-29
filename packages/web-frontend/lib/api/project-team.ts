import { apiFetch } from '../api-fetch'

export interface TeamProject {
  roomId: string
  id: string
  name: string
  supportRepo?: boolean
  online: number
  unread: number
  latestId: string | null
  notified?: boolean
}

export interface TeamMember {
  id: string
  name: string
  state: 'online' | 'away' | 'offline'
  focus: string | null
  lastSeen: number | null
  sessions: { id: string; name: string; state: 'working' | 'blocked' }[]
}

export interface TeamFile {
  id: string
  name: string
  type: string
  size: number
  desktop?: boolean
}

export interface TeamMessage {
  id: string
  author: string
  name: string
  agent?: string
  canRetract?: boolean
  agentRole?: string
  agentTarget?: { agent: string; agentRole: string; host?: string }
  agentDelivery?: 'queued' | 'delivered' | 'read' | 'dropped' | 'unknown'
  agentWaiting?: 'busy' | 'input'
  text: string
  attachments: TeamFile[]
  remoteFiles?: { count: number; urls: string[] }
  state: 'local' | 'saved' | 'published' | 'applied'
  at: number
  unread: boolean
  notified: boolean
  mentions: string[]
}

export interface Team {
  roomId: string
  revision: string
  retractions?: number
  unchanged?: boolean
  older: boolean
  localHistory: boolean
  enabled: boolean
  canSend: boolean
  canAskAgent?: boolean
  me: string
  remote: boolean
  relay?: 'connected' | 'fallback'
  lastSyncAt?: number | null
  desktopOpen?: boolean
  maxFileBytes?: number
  members: TeamMember[]
  messages: TeamMessage[]
  unread: number
  heartbeatMs: number
}

export type TeamAction =
  | {
      action: 'heartbeat'
      viewing?: string
      viewFocused?: boolean
      viewId: string
      active: boolean
      focus?: string
      roomId?: string
      knownRevision?: string
    }
  | { action: 'leave'; viewId: string }
  | { action: 'retract'; roomId: string; id: string }
  | { action: 'read'; roomId: string; ids: string[] }
  | ((
      | { action: 'send' }
      | { action: 'ask-agent'; target: TeamAgentTarget; context?: string }
    ) & {
      roomId: string
      id: string
      text: string
      attachments: string[]
      notify: string[]
    })

type TeamAgentSession = {
  host?: string
  requestOnly?: boolean
  id: string
  name: string
  generation: string
  agent?: string
  agentRole?: string
}
export type TeamAgentTarget =
  | { kind: 'session'; id: string; generation: string; host?: string }
  | { kind: 'fresh'; host?: string; tool?: string }

const teamPath = (project: string) =>
  `/api/projects/${encodeURIComponent(project)}/team`

export const teamFileUrl = (project: string, id: string) =>
  `${teamPath(project)}/files/${encodeURIComponent(id)}`

export function teamAgents(
  project: string,
  roomId: string,
  signal?: AbortSignal,
) {
  return apiFetch<{
    sessions: TeamAgentSession[]
    canStart: boolean
    startOn?: string[]
    launchTools?: { host?: string; tools: string[] }[]
    localHost?: string
  }>(
    `${teamPath(project)}/agents?${new URLSearchParams({ roomId })}`,
    { signal, cache: 'no-store' },
    'Couldn’t read project agents.',
  )
}

export async function teamProjects(signal: AbortSignal) {
  const data = await apiFetch<{ projects: TeamProject[] }>('/api/team/unread', {
    signal,
    cache: 'no-store',
  })
  return data.projects
}

export function teamAction(
  project: string,
  body: TeamAction,
  signal?: AbortSignal,
) {
  return apiFetch<Team>(
    teamPath(project),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: body.action === 'leave',
      signal,
    },
    'Couldn’t update project chat.',
  )
}

export function teamHistory(
  project: string,
  roomId: string,
  local: boolean,
  before?: string,
  topic?: string,
) {
  const params = new URLSearchParams({ roomId })
  if (local) params.set('local', '1')
  if (topic) params.set('topic', topic)
  if (before) params.set('before', before)
  return apiFetch<Pick<Team, 'messages' | 'older'>>(
    `${teamPath(project)}/history?${params}`,
    { cache: 'no-store' },
  )
}

export function uploadTeamFile(project: string, file: File, roomId: string) {
  const body = new FormData()
  body.append('file', file)
  return apiFetch<TeamFile>(
    `${teamPath(project)}/files?roomId=${encodeURIComponent(roomId)}`,
    { method: 'POST', body },
    'Couldn’t upload the file.',
  )
}

export function openTeamFileInApp(project: string, id: string) {
  return apiFetch<{ host: string }>(
    `${teamFileUrl(project, id)}/open-in-app`,
    { method: 'POST' },
    'Couldn’t open this file in its default app. Open it in the browser or use Download.',
  )
}

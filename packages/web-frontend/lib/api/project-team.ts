import { apiFetch } from '../api-fetch'

export interface TeamProject {
  id: string
  name: string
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
}

export interface TeamMessage {
  id: string
  author: string
  name: string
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
  enabled: boolean
  canSend: boolean
  me: string
  remote: boolean
  members: TeamMember[]
  messages: TeamMessage[]
  unread: number
  heartbeatMs: number
}

export type TeamAction =
  | { action: 'heartbeat'; viewId: string; active: boolean; focus?: string }
  | { action: 'leave'; viewId: string }
  | { action: 'read'; ids: string[] }
  | {
      action: 'send'
      id: string
      text: string
      attachments: string[]
      notify: string[]
    }

const teamPath = (project: string) =>
  `/api/projects/${encodeURIComponent(project)}/team`

export const teamFileUrl = (project: string, id: string) =>
  `${teamPath(project)}/files/${encodeURIComponent(id)}`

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

export function uploadTeamFile(project: string, file: File) {
  const body = new FormData()
  body.append('file', file)
  return apiFetch<TeamFile>(
    `${teamPath(project)}/files`,
    { method: 'POST', body },
    'Couldn’t upload the file.',
  )
}

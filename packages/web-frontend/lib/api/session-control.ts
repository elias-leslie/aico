import { apiFetch } from '../api-fetch'

export interface JoinableSession {
  id: string
  generation: string
  name: string
  project: string
  host: string
  granted: boolean
}

export interface SessionControlList {
  sessions: JoinableSession[]
  unavailable?: boolean
}

export type JoinDuration = 15 | 60 | null

export interface SessionCollaborator {
  email: string
  name: string
  granted: boolean
  expiresAt: number | null
}

export function listSessionCollaborators(id: string, signal: AbortSignal) {
  return apiFetch<{
    generation: string
    collaborators: SessionCollaborator[]
  }>(`/api/sessions/${encodeURIComponent(id)}/session-control`, {
    cache: 'no-store',
    signal,
  })
}

const sessionPath = (email: string) =>
  `/api/collab/users/${encodeURIComponent(email)}/session-control`

export function listSessionControl(email: string, signal: AbortSignal) {
  return apiFetch<SessionControlList>(sessionPath(email), {
    cache: 'no-store',
    signal,
  })
}

export function setSessionControl(
  email: string,
  { id, generation }: Pick<JoinableSession, 'id' | 'generation'>,
  grant: boolean,
  minutes?: JoinDuration,
) {
  return apiFetch<{ updated: true }>(sessionPath(email), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, generation, grant, minutes }),
  })
}

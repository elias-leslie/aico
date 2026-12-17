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
  { id, generation }: JoinableSession,
  grant: boolean,
) {
  return apiFetch<{ updated: true }>(sessionPath(email), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, generation, grant }),
  })
}

import type {
  TeamRequest,
  ThreadAction,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { apiFetch } from '../api-fetch'
import type { DesignList } from './designs'

export type PlanDiscussion =
  | { action: 'thread'; id: string }
  | { action: 'plan' | 'ask' | 'reference' | 'request' | 'link'; plan: string }

export async function fetchTeamRequests(signal: AbortSignal) {
  const data = await apiFetch<{ requests: TeamRequest[] }>(
    '/api/team/requests',
    { signal, cache: 'no-store' },
    'Couldn’t load Team requests.',
  )
  return data.requests
}

export function projectDesigns(project: string, signal: AbortSignal) {
  return apiFetch<DesignList>(
    '/api/mockups?' + new URLSearchParams({ project }),
    { signal, cache: 'no-store' },
    'Couldn’t load project designs.',
  )
}

export function teamThreads(
  project: string,
  action?: ThreadAction,
  signal?: AbortSignal,
) {
  return apiFetch<ThreadSnapshot>(
    '/api/projects/' + encodeURIComponent(project) + '/team/threads',
    action
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action),
        }
      : { signal, cache: 'no-store' },
    action
      ? 'Couldn’t save the change to Team.'
      : 'Couldn’t load Team threads.',
  )
}

import { useQuery } from '@tanstack/react-query'
import { fetchTeamRequests } from '@/lib/api/team-threads'
import { isPermanentRefusal } from '@/lib/api-fetch'
import { retryAuthSession, useAuthSession } from './use-auth-session'
import { SESSION_REFRESH_MS } from './use-terminal-sessions'

/** Only explicit outstanding requests for this viewer, across authorized rooms. */
export function useTeamRequests() {
  const auth = useAuthSession()
  const enabled = auth.status === 'ready'
  const query = useQuery({
    queryKey: ['team-requests', auth.email, auth.role],
    queryFn: ({ signal }) => fetchTeamRequests(signal),
    enabled,
    retry: false,
    gcTime: 0,
    refetchInterval: (q) =>
      isPermanentRefusal(q.state.error) ? false : SESSION_REFRESH_MS,
  })
  const data =
    enabled && !isPermanentRefusal(query.error) ? query.data : undefined
  return {
    requests: data ?? [],
    teamOnly: !enabled,
    isCollaborator: auth.isCollaborator,
    known: data !== undefined && !query.isError,
    failed: query.isError || auth.status === 'failed',
    refetch: enabled ? query.refetch : retryAuthSession,
  }
}

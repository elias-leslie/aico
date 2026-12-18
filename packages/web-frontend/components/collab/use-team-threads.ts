'use client'

import type { ThreadAction } from '@aico/shared/team-threads'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { teamThreads } from '@/lib/api/team-threads'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'

export function useTeamThreads(
  project: string | undefined,
  heartbeatMs?: number,
) {
  const auth = useAuthSession()
  const client = useQueryClient()
  const key = ['team-threads', project, auth.email, auth.role]
  const enabled = !!project && auth.status === 'ready'
  const query = useQuery({
    queryKey: key,
    enabled,
    queryFn: ({ signal }) => teamThreads(project!, undefined, signal),
    networkMode: 'always',
    retry: false,
    refetchInterval: (q) =>
      isPermanentRefusal(q.state.error) ? false : heartbeatMs,
    refetchOnMount: false,
    gcTime: 0,
  })
  const update = useMutation({
    mutationKey: key,
    mutationFn: (action: ThreadAction) => teamThreads(project!, action),
    networkMode: 'always',
    retry: false,
    async onSuccess(next) {
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData(key, next)
      void client.invalidateQueries({ queryKey: ['team-requests'] })
      void client.invalidateQueries({
        queryKey: ['project-team', auth.email ?? auth.role, project],
      })
    },
    async onError(error) {
      if (error instanceof ApiError && [401, 403, 409].includes(error.status))
        await query.refetch()
    },
  })
  const snapshot =
    enabled && !isPermanentRefusal(query.error) ? query.data : undefined
  return { query, update, snapshot }
}

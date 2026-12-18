'use client'

import { planItems } from '@aico/shared/project-plan'
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useMemo, useSyncExternalStore } from 'react'
import { projectRecords, type RecordAction } from '@/lib/api/project-records'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'

const subscribe = (listener: () => void) => onlineManager.subscribe(listener)
const online = () => onlineManager.isOnline() && navigator.onLine

// Same viewer-scoped snapshot as Shared. Team already subscribes to server events.
// Only the outer observer supplies a refresh interval.
export function usePlanRecords(
  project: string | undefined,
  heartbeatMs?: number,
) {
  const auth = useAuthSession()
  const client = useQueryClient()
  const live = useSyncExternalStore(subscribe, online, () => true)
  const key = ['project-records', project, auth.email]
  const enabled = !!project && auth.status === 'ready'
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => projectRecords(project!, undefined, signal),
    enabled,
    networkMode: 'always',
    retry: false,
    refetchOnMount: false,
    refetchInterval: (q) =>
      live && !isPermanentRefusal(q.state.error) ? heartbeatMs : false,
    gcTime: 0,
  })
  const update = useMutation({
    mutationKey: key,
    mutationFn: (action: RecordAction) => projectRecords(project!, action),
    networkMode: 'always',
    retry: false,
    async onSuccess(next, action) {
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData(key, next)
      if ('kind' in action && action.kind === 'milestone') {
        void client.invalidateQueries({ queryKey: ['projects', 'overview'] })
        void client.invalidateQueries({ queryKey: ['team-threads', project] })
      }
    },
    async onError(error) {
      if (error instanceof ApiError && [401, 403, 409].includes(error.status))
        await query.refetch()
    },
  })
  const snapshot =
    enabled && !isPermanentRefusal(query.error) ? query.data : undefined
  const items = useMemo(
    () => planItems(snapshot?.records ?? []),
    [snapshot?.records],
  )
  return {
    query,
    snapshot,
    update,
    live,
    items,
    openCount: items.filter((item) => !item.done || item.conflict).length,
  }
}

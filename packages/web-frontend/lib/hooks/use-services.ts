'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  changeService,
  fetchProjectServices,
  fetchServices,
  type ServiceChange,
  type Services,
} from '../api/services'

const servicesKey = ['projects', 'services'] as const

function useDirectory(projectId: string | undefined, all: boolean) {
  const client = useQueryClient()
  const queryKey = [...servicesKey, { projectId, all }]
  const read = (fresh: boolean) =>
    projectId
      ? fetchProjectServices(projectId, { all, fresh })
      : fetchServices({ all, fresh })
  const query = useQuery<Services>({
    queryKey,
    queryFn: () => read(false),
    refetchInterval: 30_000,
    retry: false,
  })
  // Refresh bypasses the server cache just once, keeping the last reading on error.
  const refresh = () =>
    client
      .fetchQuery({
        queryKey,
        queryFn: () => read(true),
        staleTime: 0,
        retry: false,
      })
      .catch(() => undefined)
  return { ...query, refresh }
}

export const useServices = (all: boolean) => useDirectory(undefined, all)
export const useProjectServices = (id: string, archived = false) =>
  useDirectory(id, archived)

export function useServiceChange(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (change: ServiceChange) => changeService(projectId, change),
    retry: false,
    onSettled: () => client.invalidateQueries({ queryKey: servicesKey }),
  })
}

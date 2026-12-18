'use client'

import {
  type UseQueryResult,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { isPermanentRefusal } from '../api-fetch'
import {
  fetchOverview,
  fetchPlan,
  fetchProject,
  fetchTimeline,
  type PlanDocument,
  type PowerAction,
  type ProjectSettingsPatch,
  patchProjectRoadmap,
  patchProjectSettings,
  postPower,
  type RoadmapEditOp,
  type RoadmapEditResult,
} from '../projects'

/** Places and counts move on their own; both reads refresh at these paces. */
const OVERVIEW_POLL_MS = 30_000
export const DETAIL_POLL_MS = 15_000

export function useProjectOverview(live = true) {
  return useQuery({
    queryKey: ['projects', 'overview'],
    queryFn: fetchOverview,
    refetchInterval: live ? OVERVIEW_POLL_MS : false,
    staleTime: live ? 0 : OVERVIEW_POLL_MS,
    refetchOnWindowFocus: true,
    retry: 1,
  })
}

export function useProjectDetail(id: string) {
  return useQuery({
    queryKey: ['projects', 'detail', id],
    queryFn: () => fetchProject(id),
    refetchInterval: DETAIL_POLL_MS,
    retry: 1,
  })
}

/** Git days, newest first; each page asks for the commits before the last one shown. */
export function useProjectTimeline(id: string) {
  return useInfiniteQuery({
    queryKey: ['projects', 'timeline', id],
    queryFn: ({ pageParam }) => fetchTimeline(id, pageParam || undefined),
    initialPageParam: '',
    getNextPageParam: (page) => {
      if (page.end) return undefined
      return page.next ?? page.days.at(-1)?.commits.at(-1)?.sha
    },
    retry: 1,
  })
}

/** One plan document; read when its sheet opens. */
export function usePlan(
  id: string,
  path: string,
): UseQueryResult<PlanDocument> {
  return useQuery({
    queryKey: ['projects', 'plan', id, path],
    queryFn: () => fetchPlan(id, path),
    retry: (count, error) => count < 1 && !isPermanentRefusal(error),
  })
}

export function usePower(
  id: string,
  index: number,
  machineKey?: string,
  guestId?: number,
) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (action: PowerAction) =>
      postPower(id, index, action, machineKey, guestId),
    onSettled: () => client.invalidateQueries({ queryKey: ['projects'] }),
  })
}

export function useUpdateProjectSettings(id: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (patch: ProjectSettingsPatch) =>
      patchProjectSettings(id, patch),
    onSuccess: (detail) => {
      client.setQueryData(['projects', 'detail', id], detail)
      void client.invalidateQueries({ queryKey: ['projects', 'overview'] })
      void client.invalidateQueries({ queryKey: ['terminal-projects'] })
      void client.invalidateQueries({ queryKey: ['projects', 'services'] })
    },
  })
}

export function useEditRoadmap(id: string) {
  const client = useQueryClient()
  return useMutation<RoadmapEditResult, Error, RoadmapEditOp>({
    mutationFn: (edit) => patchProjectRoadmap(id, edit),
    onSuccess: (result) => {
      client.setQueryData(['projects', 'detail', id], result.detail)
      void client.invalidateQueries({ queryKey: ['projects', 'overview'] })
      void client.invalidateQueries({ queryKey: ['projects', 'timeline', id] })
    },
  })
}

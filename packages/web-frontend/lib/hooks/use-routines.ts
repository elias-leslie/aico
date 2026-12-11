'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '../api-fetch'
import { markMachinesOff, type Routine } from '../routines'
import { useStatus } from './use-status'

const ROUTINES_QUERY_KEY = ['routines']
const POLL_MS = 30_000
/** While one is running, or a Run now is on its way, the list is read this often. */
const BUSY_POLL_MS = 4_000

export type RoutineAction = 'run' | 'pause' | 'resume'

/** GET /api/routines: every routine, read often while one is running. */
export function useRoutines() {
  const { view } = useStatus()
  const query = useQuery({
    queryKey: ROUTINES_QUERY_KEY,
    queryFn: async () =>
      (
        await apiFetch<{ routines: Routine[] }>(
          '/api/routines',
          undefined,
          'Couldn’t load routines',
        )
      ).routines,
    refetchInterval: (q) =>
      q.state.data?.some((routine) => routine.running) ? BUSY_POLL_MS : POLL_MS,
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const off = new Set(
    view?.rows
      .filter((row) => row.kind === 'machine' && row.shown === 'off')
      .map((row) => row.machine),
  )
  return {
    routines: query.data ? markMachinesOff(query.data, off) : null,
    loading: query.isPending,
    failed: !query.data && query.isError,
    stale: !!query.data && query.isError,
    error: query.error instanceof Error ? query.error.message : '',
    refetch: query.refetch,
    refreshing: query.isFetching,
  }
}

/** Run now, Pause and Resume for one routine at a time; `message` is the server's word or the failure. */
export function useRoutineAction() {
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: ({ kind, action }: { kind: string; action: RoutineAction }) =>
      apiFetch<{ message: string }>(
        `/api/routines/${action}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind }),
        },
        'Couldn’t reach Aico',
      ),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ROUTINES_QUERY_KEY })
      // Run now is picked up at the scheduler's next tick; read again once it has had it.
      setTimeout(
        () => client.invalidateQueries({ queryKey: ROUTINES_QUERY_KEY }),
        6_000,
      )
    },
  })
  return {
    act: (kind: string, action: RoutineAction) =>
      mutation.mutate({ kind, action }),
    pending: mutation.isPending ? mutation.variables : null,
    error: mutation.isError ? mutation.error.message : '',
    failedFor: mutation.isError ? mutation.variables : null,
    done: mutation.isSuccess ? mutation.variables : null,
  }
}

export interface RoutineLog {
  ok: boolean
  truncated: boolean
  lines: string[]
}

/** The last lines of a routine's output (aico routines log), read on the machine that runs it. */
export function readRoutineLog(kind: string): Promise<RoutineLog> {
  return apiFetch<RoutineLog>(
    '/api/routines/log',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind }),
    },
    'Couldn’t read the log',
  )
}

export interface RoutineSchedulePatch {
  at?: string
  on?: string | null
  every_min?: number
  tz?: string | null
}

/** PATCH /api/routines/:kind: update the schedule of a registered routine. */
export function useUpdateRoutine() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      kind,
      patch,
    }: {
      kind: string
      patch: RoutineSchedulePatch
    }) =>
      apiFetch<{ message: string }>(
        `/api/routines/${encodeURIComponent(kind)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
        'Couldn’t update the schedule',
      ),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ROUTINES_QUERY_KEY })
    },
  })
}

/** DELETE /api/routines/:kind: remove a registered routine. */
export function useDeleteRoutine() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (kind: string) =>
      apiFetch<{ message: string }>(
        `/api/routines/${encodeURIComponent(kind)}`,
        { method: 'DELETE' },
        'Couldn’t remove the routine',
      ),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ROUTINES_QUERY_KEY })
    },
  })
}

'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { apiFetch } from '../api-fetch'
import type { ProjectSetting } from './use-project-settings'

/** A Tether peer a session can run on, and whether it can be reached now. */
export interface HostChoice {
  name: string
  hostname?: string | null
  state:
    | 'connected'
    | 'connecting'
    | 'offline'
    | 'powered_off'
    | 'identity_changed'
  /** When the host entered this state (ms since the epoch). */
  since?: number | null
  /** Sessions running there. */
  sessions?: number
  /** Why the link is down, when Tether knows. */
  error?: string | null
  /** A start in progress, or why the last one failed. */
  wake?: HostWake | null
  /** Aico has a way to power it off; null or absent: not known, so offered. */
  canSleep?: boolean | null
  canWake?: boolean
  /** A separately administered Aico hub, not a managed workstation. */
  peerHub?: boolean
}

export interface HostWake {
  state: 'starting' | 'failed'
  step?: 'powering_on' | 'connecting' | 'checking_services' | null
  since?: number | null
  error?: string | null
}

/** How often the list refreshes while a host is starting. */
const HOSTS_STARTING_POLL_MS = 2_000
const HOSTS_REFRESH_MS = 10_000

export const isStarting = (host: HostChoice) => host.wake?.state === 'starting'

export const WAKE_STEP_LABELS = {
  powering_on: 'powering on',
  connecting: 'connecting',
  checking_services: 'checking services',
} as const

/** What a create waiting on a host shows: `Starting agent-work… connecting`. */
export function startingLabel(host: HostChoice | undefined): string | null {
  if (!host || !isStarting(host)) return null
  const step = host.wake?.step ? WAKE_STEP_LABELS[host.wake.step] : null
  return `Starting ${host.hostname || host.name}…${step ? ` ${step}` : ''}`
}

export const HOST_STATE_LABELS: Record<HostChoice['state'], string> = {
  connected: '',
  connecting: 'connecting',
  offline: 'offline',
  powered_off: 'powered off',
  identity_changed: 'changed',
}

export interface HostRoster {
  hostname?: string | null
  items: HostChoice[]
  order?: string[]
  orderUnavailable?: boolean
  bestAvailable?: boolean
  ranked?: { host: string; projects: string[]; measured: boolean }[]
  unlinked?: string[]
  /** Independent Aico sites. Only the destination can authorize a session. */
  browserHubs?: { host: string; origin: string; project: string }[]
  /** Restricted to these live machine grants when present. */
  work?: { host: string; project: string; expiresAt: number | null }[]
}

/** The launch picker uses an account-specific roster, separate from host administration. */
export function useHosts(enabled = true, watch = false, account?: string) {
  const client = useQueryClient()
  const scoped = account !== undefined
  // The dialogs can stay mounted while closed. Reattach on every open so
  // isFetchedAfterMount waits for a new roster before offering cached choices.
  const queryKey = scoped
    ? ['session-hosts', enabled ? account : null]
    : ['hosts']
  // A start already has a fixed destination. Keep checking wake progress
  // without polling every other machine for spare CPU and memory.
  const roster = watch
    ? '/api/session-hosts?placement=1&rank=0'
    : '/api/session-hosts?placement=1'
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiFetch<HostRoster>(
        scoped ? roster : '/api/hosts',
        { signal },
        'Couldn’t load hosts',
      ),
    enabled,
    staleTime: scoped ? 0 : HOSTS_REFRESH_MS,
    refetchInterval: (current) =>
      watch || current.state.data?.items.some(isStarting)
        ? HOSTS_STARTING_POLL_MS
        : scoped
          ? HOSTS_REFRESH_MS
          : false,
  })
  // Keep the launch target visible on the same query through wake polls. If
  // the picker stays open after a start, replace any in-flight lightweight
  // poll with a full read. Never merge old rankings into a newer roster.
  const watching = useRef<string | undefined>(undefined)
  const { refetch } = query
  useEffect(() => {
    if (
      enabled &&
      !watch &&
      account !== undefined &&
      watching.current === account
    )
      void refetch()
    watching.current = enabled && watch ? account : undefined
  }, [enabled, watch, account, refetch])
  const isLoading =
    query.isLoading ||
    (scoped && query.isFetching && !query.isFetchedAfterMount)
  return {
    hostname: query.data?.hostname ?? undefined,
    hosts: query.data?.items ?? [],
    order: query.data?.order ?? [],
    orderUnavailable: query.data?.orderUnavailable === true,
    bestAvailable: query.data?.bestAvailable === true,
    ranked:
      watch || isLoading || query.isError ? [] : (query.data?.ranked ?? []),
    unlinked: query.data?.unlinked ?? [],
    browserHubs: query.data?.browserHubs ?? [],
    work: query.data?.work,
    saveOrder: async (order: string[], bestAvailable = false) => {
      const updated = await apiFetch<HostRoster>(
        '/api/session-hosts',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            order,
            ...(bestAvailable && { bestAvailable }),
          }),
        },
        'Couldn’t save the preferred order',
      )
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, updated)
    },
    isLoading,
    isError: query.isError,
    refetch,
  }
}

/** The projects on a remote `host`, for a session started there; idle for
 * this computer. Fails while the host can't be reached. */
export function useHostProjects(host: string | undefined) {
  const query = useQuery({
    queryKey: ['host-projects', host],
    queryFn: () =>
      apiFetch<ProjectSetting[]>(
        `/api/projects?host=${encodeURIComponent(host ?? '')}`,
        undefined,
        `Couldn’t load projects on ${host}`,
      ),
    enabled: host !== undefined,
    staleTime: 30_000,
    retry: false,
  })
  return {
    projects: query.data ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  }
}

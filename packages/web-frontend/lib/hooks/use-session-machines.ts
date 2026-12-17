'use client'

import { useMemo } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import {
  HOST_STATE_LABELS,
  type HostChoice,
  type HostRoster,
  useHosts,
} from '@/lib/hooks/use-hosts'
import { useMachineGuests } from '@/lib/hooks/use-machine-guests'

export interface SessionMachine {
  name: string
  label: string
  detail?: string
  state: HostChoice['state'] | 'unlinked'
  canWake?: boolean
  wake?: HostChoice['wake']
}

export function machineStatus(machine: SessionMachine): string {
  if (machine.state === 'unlinked') return 'Not linked'
  if (machine.state === 'identity_changed') return 'Identity changed'
  if (machine.state === 'connected') return machine.detail ?? 'Online'
  if (machine.wake?.state === 'failed') return 'Last start failed'
  if (machine.wake?.state === 'starting') return 'Starting…'
  if (machine.canWake && machine.state !== 'connecting')
    return 'Starts on demand'
  return HOST_STATE_LABELS[machine.state]
}

/** A project link or selection is binding. A remembered project is only a preference. */
export function bestMachine(
  ranked: NonNullable<HostRoster['ranked']>,
  project?: string | null,
  remembered?: string | null,
) {
  const id = project ?? remembered
  const match =
    id && ranked.find((candidate) => candidate.projects.includes(id))
  return match || (project ? undefined : ranked[0])
}

/** Use the first viable choice, never silently add another machine to the order. */
export function preferredMachine(
  order: string[],
  hosts: HostRoster['items'],
  local?: string,
) {
  if (!order.length)
    return (
      local ??
      (hosts.length === 1 && hosts[0].state !== 'identity_changed'
        ? hosts[0].name
        : null)
    )
  return (
    order.find((name) => {
      if (name === local) return true
      const peer = hosts.find((host) => host.name === name)
      return (
        peer?.state === 'connected' ||
        (peer?.canWake &&
          peer.wake?.state !== 'failed' &&
          (peer.state === 'powered_off' || peer.state === 'offline'))
      )
    }) ?? null
  )
}

function validHubs(hubs: HostRoster['browserHubs']) {
  if (!Array.isArray(hubs)) return []
  return hubs.filter((hub) => {
    if (!hub?.project || !hub.host) return false
    try {
      const url = new URL(hub.origin)
      return (
        url.protocol === 'https:' &&
        url.origin === hub.origin &&
        !url.port &&
        url.hostname.startsWith(hub.host + '.')
      )
    } catch {
      return false
    }
  })
}

/** The picker and the sidebar always show the same personal launch destinations. */
export function useSessionMachines(open: boolean, starting = false) {
  const auth = useAuthSession()
  const identified = auth.status === 'ready'
  const owner = identified && !auth.isCollaborator
  const roster = useHosts(
    open && identified,
    starting,
    `${auth.role}:${auth.email ?? ''}`,
  )
  const usableRoster = identified && !roster.isError && !roster.isLoading
  const hosts = usableRoster ? roster.hosts : []
  const localName = usableRoster ? roster.hostname : undefined
  const { guests } = useMachineGuests(false, open && owner && !!localName)
  const browserHubs = useMemo(
    () => (usableRoster ? validHubs(roster.browserHubs) : []),
    [usableRoster, roster.browserHubs],
  )
  // Check the full roster before filtering links by project. Switching
  // projects must never turn a browser bookmark into a launch candidate.
  const opensSeparately = (name: string) =>
    roster.unlinked.includes(name) &&
    browserHubs.some((hub) => hub.host === name)
  const machines: SessionMachine[] = [
    ...(localName
      ? [{ name: localName, label: localName, state: 'connected' as const }]
      : []),
    ...hosts.map((item) => ({ ...item, label: item.hostname || item.name })),
    ...(usableRoster
      ? roster.unlinked
          .filter((name) => !opensSeparately(name))
          .map((name) => ({
            name,
            label: name,
            state: 'unlinked' as const,
          }))
      : []),
  ]
  for (const machine of machines) {
    const guest =
      owner &&
      guests?.find(
        (g) => g.machine === machine.label || g.machine === machine.name,
      )
    if (guest)
      machine.detail = `${guest.kind === 'ct' ? 'CT' : 'VM'} ${guest.vmid}${guest.node ? ` on ${guest.node}` : ''}`
    else if (machine.name === localName) machine.detail = 'Serving this page'
  }
  return {
    ...roster,
    auth,
    identified,
    owner,
    usableRoster,
    hosts,
    localName,
    machines,
    browserHubs,
    opensSeparately,
    browserOnly: !localName && !hosts.length && browserHubs.length > 0,
  }
}

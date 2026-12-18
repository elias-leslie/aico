'use client'

import { useAuthSession } from '@/lib/hooks/use-auth-session'
import {
  HOST_STATE_LABELS,
  type HostChoice,
  type HostRoster,
  useHosts,
} from '@/lib/hooks/use-hosts'
import { useMachineGuests } from '@/lib/hooks/use-machine-guests'
import { machineSite } from '@/lib/machines'

export interface SessionMachine {
  name: string
  label: string
  detail?: string
  location?: string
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

/** An authorized but unlinked preference keeps its place until the user
 * picks a different machine. It says nothing about the VM's power state. */
export function preferredMachine(
  order: string[],
  hosts: HostRoster['items'],
  local: string | undefined,
  unlinked: string[],
) {
  if (!order.length)
    return (
      local ??
      (!unlinked.length &&
      hosts.length === 1 &&
      hosts[0].state !== 'identity_changed'
        ? hosts[0].name
        : null)
    )
  return (
    order.find((name) => {
      if (name === local || unlinked.includes(name)) return true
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
  const unlinked = usableRoster ? roster.unlinked : []
  const localName = usableRoster ? roster.hostname : undefined
  const { guests } = useMachineGuests(false, open && owner && !!localName)
  const machines: SessionMachine[] = [
    ...(localName
      ? [{ name: localName, label: localName, state: 'connected' as const }]
      : []),
    ...hosts.map((item) => ({ ...item, label: item.hostname || item.name })),
    ...unlinked.map((name) => ({
      name,
      label: name,
      state: 'unlinked' as const,
    })),
  ]
  const ranks = new Map(roster.order.map((name, index) => [name, index]))
  machines.sort(
    (a, b) =>
      (ranks.get(a.name) ?? ranks.size) - (ranks.get(b.name) ?? ranks.size),
  )
  for (const machine of machines) {
    const guest =
      owner &&
      guests?.find(
        (g) => g.machine === machine.label || g.machine === machine.name,
      )
    machine.location = machineSite(
      machine.label,
      guest ? guest.node : undefined,
    )?.location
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
    unlinked,
    localName,
    machines,
  }
}

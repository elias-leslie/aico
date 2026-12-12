// Proxmox is the authority on a disconnected guest's power state. A missing or
// failed reading must never turn a broken link into a healthy one.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { StatusRow } from '@aico/status'
import type { HostEntry } from './hosts'
import { guestConfig, isUpid, PveError, type PveRequest, setOnboot } from './proxmox'
import { type FleetSettings, fleetFile } from './settings'

const isTemplate = (value: unknown) => value === true || value === 1 || value === '1'

export function parseGuestPower(value: unknown): Map<string, string> {
  if (!Array.isArray(value)) throw new Error('Proxmox guest list must be an array')
  const power = new Map<string, string>()
  const names = new Set<string>()
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      !['qemu', 'lxc'].includes(row.type) ||
      isTemplate(row.template) ||
      typeof row.name !== 'string'
    )
      continue
    if (names.has(row.name)) {
      power.delete(row.name)
      continue
    }
    names.add(row.name)
    if (row.status === 'running' || row.status === 'stopped') power.set(row.name, row.status)
  }
  return power
}
/** Power of every named guest, from the Proxmox API. A failed reading throws. */
export async function guestPower(call: PveRequest): Promise<Map<string, string>> {
  return parseGuestPower(await call('GET', '/cluster/resources?type=vm'))
}
/**
 * Adds down peers Proxmox doesn't list (the workstation, seen from the standby): their hosts entry's
 * `status` command says. A command that fails or isn't there says nothing.
 */
export async function withHostPower(
  guests: ReadonlyMap<string, string>,
  down: readonly string[],
  hosts: readonly HostEntry[],
  timeoutMs: number,
): Promise<Map<string, string>> {
  const power = new Map(guests)
  await Promise.all(
    hosts
      .filter((host) => host.status && down.includes(host.name) && !guests.has(host.name))
      .map(async (host) => {
        const [command, ...args] = host.status as string[]
        const output = await new Promise<string | null>((resolve) =>
          execFile(command as string, args, { timeout: timeoutMs }, (error, stdout) =>
            resolve(error ? null : stdout),
          ),
        )
        if (output !== null)
          power.set(host.name, new RegExp(host.statusOff).test(output) ? 'stopped' : 'running')
      }),
  )
  return power
}

/** `peerStatusRow`'s power when the last reading said stopped and power can't be read any more. */
export const POWER_UNREAD_OFF = 'unread-off'

export function peerStatusRow(
  settings: Pick<FleetSettings, 'machine' | 'deadMs'>,
  peer: { name: string; connected: boolean; lastSeen: number | null },
  role: string | undefined,
  power: string | undefined,
  startedAt: number,
  /** When this peer was first read as running after being off: its link has had only since then. */
  runningSince = 0,
): StatusRow {
  const off = Boolean(role) && !peer.connected && power === 'stopped'
  const unread = Boolean(role) && !peer.connected && power === POWER_UNREAD_OFF
  return {
    id: `fleet/${settings.machine}/${peer.name}`,
    what: `Link to ${peer.name}`,
    kind: 'machine',
    machine: peer.name,
    state: peer.connected ? 'ok' : off ? 'off' : 'warn',
    meaning: !role
      ? 'Not on the allowlist. Connection refused.'
      : peer.connected
        ? `Approved ${role}. Connected to ${peer.name}.`
        : off
          ? `${peer.name} is off. Its link will connect when it starts.`
          : unread
            ? `${peer.name} was off when last checked, and its power can't be read now.`
            : peer.lastSeen
              ? `Disconnected from ${peer.name}. Reconnecting.`
              : `Waiting for ${peer.name} to connect.`,
    ...(peer.lastSeen ? { last_run: new Date(peer.lastSeen).toISOString() } : {}),
    // Machine rows require a reporting deadline; Status exempts off rows from late.
    next_run: new Date(
      (unread ? Date.now() : Math.max(peer.lastSeen ?? startedAt, runningSince)) + settings.deadMs,
    ).toISOString(),
    actions: [{ kind: 'detail', ref: 'tether hosts' }],
  }
}

/** One Proxmox guest as the cluster lists it. */
export interface Guest {
  vmid: number
  type: 'qemu' | 'lxc'
  node: string
  name: string
  status: string
  /** Seconds since it started; 0 when stopped. */
  uptime: number
  /** Memory it is given, in bytes; 0 when Proxmox did not say. */
  maxmem: number
  /** CPUs it is given; 0 when Proxmox did not say. */
  maxcpu: number
  /** A template, not a machine. */
  template: boolean
  /** Proxmox's start-at-boot setting (`onboot`); undefined when it could not be read. */
  onboot?: boolean
}

export function parseGuests(value: unknown): Guest[] {
  if (!Array.isArray(value)) throw new Error('Proxmox guest list must be an array')
  const guests: Guest[] = []
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      !['qemu', 'lxc'].includes(row.type) ||
      !Number.isInteger(row.vmid) ||
      typeof row.node !== 'string'
    )
      continue
    guests.push({
      vmid: row.vmid,
      type: row.type,
      node: row.node,
      name: typeof row.name === 'string' ? row.name : '',
      status: typeof row.status === 'string' ? row.status : 'unknown',
      uptime: Number(row.uptime) || 0,
      maxmem: Number(row.maxmem) || 0,
      maxcpu: Number(row.maxcpu) || 0,
      template: isTemplate(row.template),
    })
  }
  return guests
}

/** `onboot` from one guest's config: absent means Proxmox's default, off. */
export function onbootOf(config: Record<string, unknown>): boolean {
  return Number(config.onboot) === 1
}

/** Every guest and its power state from the Proxmox API. Each carries its `onboot`; a guest whose
 * config cannot be read stays unknown (undefined), never off. */
export async function listGuests(call: PveRequest): Promise<Guest[]> {
  const guests = parseGuests(await call('GET', '/cluster/resources?type=vm'))
  return await Promise.all(
    guests.map(async (guest) => {
      if (guest.template) return guest
      try {
        return { ...guest, onboot: onbootOf(await guestConfig(call, guest)) }
      } catch {
        return guest
      }
    }),
  )
}

/**
 * The power actions the Machines page may ask for: start, a clean shutdown and a clean reboot,
 * and a hard stop that the page offers only after a clean shutdown or reboot failed.
 */
export const GUEST_ACTIONS = ['start', 'shutdown', 'reboot', 'stop'] as const
export type GuestAction = (typeof GUEST_ACTIONS)[number]

/** Queue one power action and return its task id (null when Proxmox gave none); Proxmox runs the
 * task and callers watch the guest's state and `guestTask`. A refusal (permission, bad state)
 * throws, so a failed request is never reported as done. */
export async function guestAction(
  call: PveRequest,
  guest: Pick<Guest, 'vmid' | 'type' | 'node'> & { template?: boolean },
  action: GuestAction,
): Promise<string | null> {
  if (guest.template) throw new PveError('Templates cannot be powered.')
  if (!(GUEST_ACTIONS as readonly string[]).includes(action))
    throw new Error(`No guest action ${action}`)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(guest.node)) throw new PveError('Bad Proxmox node name')
  if (guest.type !== 'qemu' && guest.type !== 'lxc') throw new PveError('Bad Proxmox guest type')
  const task = await call(
    'POST',
    `/nodes/${guest.node}/${guest.type}/${guest.vmid}/status/${action}`,
  )
  return isUpid(task) ? task : null
}

/** How a queued task stands: still running, finished well, or failed with Proxmox's exit status. */
export type GuestTask = { state: 'running' | 'ok' } | { state: 'failed'; reason: string }

export async function guestTask(
  call: PveRequest,
  guest: Pick<Guest, 'node'>,
  task: string,
): Promise<GuestTask> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(guest.node)) throw new PveError('Bad Proxmox node name')
  const status = (await call(
    'GET',
    `/nodes/${guest.node}/tasks/${encodeURIComponent(task)}/status`,
  )) as { status?: string; exitstatus?: string } | null
  if (status?.status !== 'stopped') return { state: 'running' }
  return status.exitstatus === 'OK'
    ? { state: 'ok' }
    : { state: 'failed', reason: status.exitstatus ?? 'unknown' }
}

export async function setGuestOnboot(
  call: PveRequest,
  guest: Pick<Guest, 'vmid' | 'type' | 'node'> & { template?: boolean },
  on: boolean,
): Promise<void> {
  if (guest.template) throw new PveError('Templates cannot start at boot.')
  await setOnboot(call, guest, on)
}

/** Whether this machine controls Proxmox (`"proxmox": true` in fleet.json): it holds a scoped
 * Proxmox login. */
export function proxmoxFrom(env: NodeJS.ProcessEnv, read = readFileSync): boolean {
  try {
    const value = JSON.parse(String(read(fleetFile(env), 'utf8'))) as { proxmox?: unknown }
    return value.proxmox === true
  } catch {
    return false
  }
}

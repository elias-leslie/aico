import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseToml } from '@aico/checks'
import type { AssetState, StatusAsset } from '@aico/shared/status-assets'
import { compareMachineReports, type ShownRow } from '@aico/status'
import type { Project } from '@aico/tasks'
import type { MachineGuest, MachinesService } from './machines'

type Inventory = ReturnType<MachinesService['guests']>
type RecordValue = Record<string, unknown>

export interface DeclaredAsset {
  id: string
  kind: string
  vmid?: number
  aliases: string[]
  holdsData: boolean
  isBackup: boolean
  backupSources: string[]
  role?: string
}

interface HostSteward {
  declared: DeclaredAsset[]
  discovered: RecordValue[]
  remoteDrive: RecordValue[]
  at?: string
}

const object = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const id = /^[a-z0-9][a-z0-9._-]{0,99}$/
const names = (value: unknown): string[] =>
  list(value).filter((name): name is string => typeof name === 'string' && id.test(name))
const vmId = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 999_999_999
    ? value
    : undefined

async function readRecord(path: string, parse: (text: string) => unknown) {
  try {
    return object(parse(await readFile(path, 'utf8')))
  } catch {
    return {}
  }
}

/** Assets persist in the runner's check state. assets.json is the older seed file. */
export async function readHostSteward(env: NodeJS.ProcessEnv): Promise<HostSteward> {
  const directory = env.HOST_STEWARD_DATA || '/usr/local/lib/host-steward/host_steward/data'
  const [config, state] = await Promise.all([
    readRecord(join(directory, 'assets.toml'), parseToml),
    readRecord(env.HOST_STEWARD_STATE || '/var/lib/host-steward/state.json', JSON.parse),
  ])
  const assets = object(object(state.checks).assets)
  const discovery = Array.isArray(assets.discovered)
    ? assets
    : await readRecord(env.HOST_STEWARD_ASSETS || '/var/lib/host-steward/assets.json', JSON.parse)
  const declared = list(config.assets).flatMap((value) => {
    const raw = object(value)
    if (typeof raw.id !== 'string' || !id.test(raw.id) || typeof raw.kind !== 'string') return []
    return [
      {
        id: raw.id,
        kind: raw.kind,
        vmid: vmId(raw.vmid),
        aliases: [...names(raw.hosts), ...names(raw.names)],
        holdsData: raw.data === true,
        isBackup: raw.backup_copy === true,
        backupSources: names(raw.backup_targets),
        role: typeof raw.role === 'string' ? raw.role : undefined,
      },
    ]
  })
  const last = discovery === assets ? object(state.last_run).assets : undefined
  const at = typeof last === 'number' && last > 0 ? new Date(last * 1000) : undefined
  return {
    declared,
    remoteDrive: list(object(object(state.checks).backups).remote_drive).map(object),
    discovered: list(discovery.discovered).map(object),
    at: at && Number.isFinite(at.getTime()) ? at.toISOString() : undefined,
  }
}

function power(guest: MachineGuest): { state: AssetState; detail: string } {
  if (guest.busy || guest.state === 'starting')
    return { state: 'pending', detail: 'Proxmox is changing the guest’s power state.' }
  if (guest.failed) return { state: 'failed', detail: 'The last Proxmox power action failed.' }
  if (guest.state === 'running')
    return { state: 'ok', detail: 'Proxmox reports the guest running.' }
  // Places already accounted for owner stops, planned outages and declared intent.
  if (guest.state === 'stopped')
    return { state: 'off', detail: 'Proxmox reports the guest stopped.' }
  if (guest.state === 'down')
    return { state: 'warn', detail: 'Proxmox reports the guest stopped. It is expected to be on.' }
  return { state: 'unknown', detail: 'The guest’s power state is unavailable.' }
}

const reportTime = (row: ShownRow) =>
  row.shown === 'off' ? (row.shown_since ?? row.updated_at) : (row.last_run ?? row.updated_at)

function usePower(guest: MachineGuest, asOf: string | null, heartbeat?: ShownRow): boolean {
  if (guest.busy || guest.state === 'starting' || guest.failed || !heartbeat) return true
  if (guest.state === 'unknown') return false
  if (guest.state === 'running') {
    // A later poll cannot prove a reboot or repair an unhealthy heartbeat.
    if (heartbeat.shown === 'off') return (guest.since ?? '') > reportTime(heartbeat)
    if (heartbeat.shown !== 'ok') return false
  }
  return (asOf ?? '') > reportTime(heartbeat)
}

export function machineInventory(
  steward: HostSteward,
  inventory: Inventory | undefined,
  rows: readonly ShownRow[],
  projects: readonly Project[],
  here: string,
) {
  const machines = new Map<string, StatusAsset>()
  const aliases = new Map<string, string>()
  const vmids = new Map<number, string>()
  const guestHosts = new Map<string, string>()
  const heartbeats = new Map<string, ShownRow>()
  const projectNames = new Map<number, string[]>()
  for (const project of projects)
    for (const place of project.runtime)
      if (place.id && place.machine)
        projectNames.set(place.id, [...(projectNames.get(place.id) ?? []), place.machine])
  for (const row of rows) {
    if (row.kind !== 'machine') continue
    const prior = heartbeats.get(row.machine)
    if (!prior || compareMachineReports(row, prior) < 0) heartbeats.set(row.machine, row)
  }
  const pve = steward.declared.find((asset) => asset.role === 'pve')?.id
  const put = (
    key: string,
    names: string[],
    options: {
      vmid?: number
      declaration?: DeclaredAsset
      seen?: boolean
      template?: boolean
    } = {},
  ) => {
    const { vmid, declaration, seen, template } = options
    const assetId = `machine:${key}`
    const guest = inventory?.items.find((item) => vmid === item.vmid)
    const allNames = [
      ...new Set([
        key,
        ...names,
        ...(guest ? [guest.machine] : []),
        ...(vmid ? (projectNames.get(vmid) ?? []) : []),
      ]),
    ]
    const heartbeat = allNames
      .map((name) => heartbeats.get(name))
      .filter((row): row is ShownRow => !!row)
      .sort(compareMachineReports)[0]
    const host = inventory?.hosts.find((host) => allNames.includes(host.machine))
    const observedHost = host?.state === 'running' || host?.state === 'stopped'
    const fromGuest =
      guest && inventory && !inventory.failure && usePower(guest, inventory.asOf, heartbeat)
    let state: AssetState = 'unknown'
    let detail = seen
      ? 'Discovered by host-steward. No current power report.'
      : 'No current power report.'
    let source = declaration
      ? 'host-steward registry'
      : seen
        ? 'host-steward discovery'
        : 'Project registry'
    let reportedAt = seen ? steward.at : undefined
    if (template || declaration?.kind === 'template') {
      state = 'off'
      detail = 'Proxmox template.'
    } else if (fromGuest) {
      const observation = power(guest)
      state = observation.state
      detail = observation.detail
      source = 'Proxmox'
      reportedAt = inventory.asOf ?? undefined
    } else if (heartbeat) {
      state = heartbeat.shown
      detail =
        state === 'off'
          ? 'The machine is off.'
          : heartbeat.unknown_why === 'back'
            ? 'Waiting for the machine to report after startup.'
            : state === 'ok'
              ? 'The machine is reporting.'
              : 'The machine’s latest Status report needs attention.'
      source = 'Status'
      reportedAt = reportTime(heartbeat)
    } else if (observedHost) {
      state = host.state === 'running' ? 'ok' : 'off'
      source = 'Machine roster'
      detail = state === 'ok' ? 'The host is reachable.' : 'The host is off.'
      reportedAt = host.since ?? undefined
    }
    const name = declaration?.id ?? allNames.slice(1).find((alias) => id.test(alias)) ?? key
    const node = guest?.node || pve
    machines.set(assetId, {
      id: assetId,
      kind: declaration?.kind === 'endpoint' ? 'endpoint' : 'machine',
      label: vmid ? `${name} (${vmid})` : name,
      group: 'Machines',
      source,
      state,
      detail,
      reportedAt,
      expected: state !== 'off' ? heartbeat?.next_run : undefined,
      lastFailure: fromGuest
        ? guest.failed?.at
        : heartbeat?.state === 'failed'
          ? heartbeat.last_run
          : undefined,
    })
    for (const alias of allNames) aliases.set(alias, assetId)
    if (vmid) vmids.set(vmid, assetId)
    if (vmid && node) guestHosts.set(assetId, node)
  }

  for (const asset of steward.declared)
    put(asset.id, asset.aliases, {
      vmid: asset.vmid,
      declaration: asset,
      seen: !!asset.vmid && steward.discovered.some((guest) => vmId(guest.vmid) === asset.vmid),
    })
  for (const guest of steward.discovered) {
    const vmid = vmId(guest.vmid)
    if (!vmid || vmids.has(vmid)) continue
    const names = typeof guest.name === 'string' && id.test(guest.name) ? [guest.name] : []
    put(`pve-${vmid}`, names, {
      vmid,
      seen: true,
      template: guest.template === true,
    })
  }
  for (const guest of inventory?.items ?? []) {
    if (!vmids.has(guest.vmid)) put(`pve-${guest.vmid}`, [guest.machine], { vmid: guest.vmid })
  }
  for (const project of projects)
    for (const place of project.runtime) {
      const machine = place.machine ?? (place.kind === 'host' ? here : undefined)
      if (place.id) {
        const known = vmids.get(place.id)
        if (known && machine) aliases.set(machine, known)
        else if (!known) put(`pve-${place.id}`, machine ? [machine] : [], { vmid: place.id })
      } else if (machine && !aliases.has(machine)) put(machine, [])
    }
  for (const machine of [
    ...heartbeats.keys(),
    ...(inventory?.hosts ?? []).map((host) => host.machine),
  ])
    if (!aliases.has(machine)) put(machine, [])
  for (const [assetId, host] of guestHosts) {
    const asset = machines.get(assetId)
    const dependency = aliases.get(host)
    if (asset && dependency && dependency !== assetId) asset.dependsOn = [dependency]
  }
  return { assets: machines, aliases, vmids }
}

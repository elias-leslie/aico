// OS-agnostic VM provider interface shared by Proxmox (`davion-gem`), macOS
// Lima (`aico-lima-host`), and any future native host backend.
//
// Preserves the "off is just off" invariant: a stopped guest or powered-off
// host reports `'stopped'` (or throws a typed unavailable error that callers
// map to `off`/`unread-off`), never a false failure.

import { type Guest, guestPower, parseGuestPower } from './power'
import type { PveRequest } from './proxmox'

export type VmProviderKind = 'proxmox' | 'lima' | 'native'

export type GuestPowerState = 'running' | 'stopped'

export interface ManagedGuest {
  name: string
  provider: VmProviderKind
  status: GuestPowerState
  cpus: number
  memoryBytes: number
  diskBytes: number
  /** Provider-specific identifier (Proxmox vmid, Lima instance name, etc.). */
  id: string
  /** Optional architecture or guest type (`qemu`, `lxc`, `aarch64`, `x86_64`). */
  detail?: string
}

export interface VmSnapshot {
  tag: string
  createdAt: string
  sizeBytes?: number
}

export interface VmProvider {
  readonly kind: VmProviderKind
  /** Inventory of guests visible to this provider. */
  listGuests(): Promise<ManagedGuest[]>
  /** Power state keyed by guest name (`running` | `stopped`). */
  guestPower(): Promise<Map<string, GuestPowerState>>
  start(name: string): Promise<void>
  stop(name: string): Promise<void>
  clone?(
    template: string,
    name: string,
    options?: { cpus?: number; memoryGiB?: number },
  ): Promise<void>
  listSnapshots?(name: string): Promise<VmSnapshot[]>
  createSnapshot?(name: string, tag: string): Promise<VmSnapshot>
  rollbackSnapshot?(name: string, tag: string): Promise<void>
  deleteSnapshot?(name: string, tag: string): Promise<void>
}

export interface ProxmoxProviderOptions {
  call: PveRequest
  /** Wait for a Proxmox UPID task to complete (optional in tests). */
  waitTask?: (node: string, upid: string) => Promise<void>
}

/** Wraps Aico's existing scoped Proxmox HTTP API behind the shared `VmProvider` contract. */
export class ProxmoxVmProvider implements VmProvider {
  readonly kind = 'proxmox' as const

  constructor(private readonly options: ProxmoxProviderOptions) {}

  private async rawGuests(): Promise<Guest[]> {
    const rows = await this.options.call('GET', '/cluster/resources?type=vm')
    if (!Array.isArray(rows)) throw new Error('Proxmox guest list must be an array')
    return rows
      .filter(
        (row): row is Record<string, unknown> =>
          Boolean(row) &&
          typeof row === 'object' &&
          ['qemu', 'lxc'].includes(String((row as Record<string, unknown>).type)) &&
          typeof (row as Record<string, unknown>).name === 'string' &&
          Number.isInteger((row as Record<string, unknown>).vmid),
      )
      .map((row) => ({
        vmid: Number(row.vmid),
        type: row.type === 'lxc' ? 'lxc' : 'qemu',
        node: String(row.node ?? ''),
        name: String(row.name),
        status: String(row.status ?? 'stopped'),
        uptime: Number(row.uptime ?? 0),
        maxmem: Number(row.maxmem ?? 0),
        maxcpu: Number(row.maxcpu ?? 0),
        template: Number(row.template ?? 0) === 1,
      }))
  }

  async listGuests(): Promise<ManagedGuest[]> {
    const guests = await this.rawGuests()
    return guests
      .filter((g) => !g.template)
      .map((g) => ({
        name: g.name,
        provider: 'proxmox',
        status: g.status === 'running' ? 'running' : 'stopped',
        cpus: g.maxcpu,
        memoryBytes: g.maxmem,
        diskBytes: 0,
        id: String(g.vmid),
        detail: g.type,
      }))
  }

  async guestPower(): Promise<Map<string, GuestPowerState>> {
    const raw = await guestPower(this.options.call)
    const out = new Map<string, GuestPowerState>()
    for (const [name, status] of raw) {
      if (status === 'running' || status === 'stopped') out.set(name, status)
    }
    return out
  }

  private async findGuest(name: string): Promise<Guest> {
    const guests = await this.rawGuests()
    const match = guests.find((g) => !g.template && g.name === name)
    if (!match) throw new Error(`Unknown Proxmox guest ${name}`)
    return match
  }

  async start(name: string): Promise<void> {
    const guest = await this.findGuest(name)
    const upid = await this.options.call(
      'POST',
      `/nodes/${encodeURIComponent(guest.node)}/${guest.type}/${guest.vmid}/status/start`,
    )
    if (typeof upid === 'string' && this.options.waitTask) {
      await this.options.waitTask(guest.node, upid)
    }
  }

  async stop(name: string): Promise<void> {
    const guest = await this.findGuest(name)
    const upid = await this.options.call(
      'POST',
      `/nodes/${encodeURIComponent(guest.node)}/${guest.type}/${guest.vmid}/status/shutdown`,
    )
    if (typeof upid === 'string' && this.options.waitTask) {
      await this.options.waitTask(guest.node, upid)
    }
  }
}

export { parseGuestPower }

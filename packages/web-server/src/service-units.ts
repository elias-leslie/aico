import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { proxmoxConfig } from '@aico/fleet/proxmox'
import type { Project } from '@aico/tasks'
import { type MachinesService, type registerMachineRoutes, SERVICES_FRESH_MS } from './machines'
import { identityOf, type Scope, UNIT } from './service-identity'

export type Inventory = ReturnType<MachinesService['guests']>
export interface Observation {
  machine: string
  unit: string
  scope: Scope
  state: string
  sub?: string
  fileState?: string
  label?: string
  adapter?: 'local' | 'peer'
}
export type Operation = 'start' | 'stop' | 'restart' | 'enable' | 'disable'
type Execute = (command: string, args: string[]) => Promise<string>
type Fleet = ReturnType<typeof registerMachineRoutes>

const options = ['--no-ask-password', '--no-pager', '--type=service,socket,timer', '--output=json']
// Transient Tether session servers and one-shot deploy units are internal runtime plumbing, not project services.
const INTERNAL_TRANSIENT_UNIT = /^aico-(?:tmux-server|deploy)-/
function parse(text: string): Record<string, string>[] {
  const rows = JSON.parse(text)
  if (!Array.isArray(rows)) throw new Error('Invalid unit list')
  return rows
}

async function snapshot(
  machine: string,
  scope: Scope,
  run: Execute,
  local = false,
): Promise<Observation[]> {
  const args = scope === 'user' ? ['--user', ...options] : options
  const [loaded, files] = await Promise.all([
    run('systemctl', [...args, 'list-units', '--all']).then(parse),
    run('systemctl', [...args, 'list-unit-files']).then(parse),
  ])
  const units = new Map<string, Observation>()
  for (const { unit_file: unit, state: fileState } of files) {
    if (!UNIT.test(unit) || INTERNAL_TRANSIENT_UNIT.test(unit) || fileState === 'alias') continue
    units.set(unit, { unit, machine, scope, state: 'inactive', fileState })
  }
  for (const { unit, load, active, sub } of loaded) {
    if (!UNIT.test(unit) || INTERNAL_TRANSIENT_UNIT.test(unit) || load === 'not-found') continue
    const fileState = units.get(unit)?.fileState
    units.set(unit, {
      unit,
      machine,
      scope,
      state: active,
      sub,
      fileState: load === 'masked' ? 'masked' : fileState,
    })
  }
  return [...units.values()].map((row) =>
    local && row.fileState && !row.fileState.startsWith('masked')
      ? { ...row, adapter: 'local' }
      : row,
  )
}

const execute = promisify(execFile)
export class ServiceUnits {
  private local?: { at: number; result: Promise<PromiseSettledResult<Observation[]>[]> }
  private remote = new Map<string, { at: number; vmid?: number; rows: Observation[] | null }>()
  private polling = false
  private readonly run: Execute
  constructor(
    private readonly here: string,
    private readonly fleet: Fleet,
    timeoutMs: number,
    private readonly pollMs: number,
    run?: Execute,
    private readonly now = Date.now,
  ) {
    this.run =
      run ?? (async (bin, args) => (await execute(bin, args, { timeout: timeoutMs })).stdout)
  }

  // Run only from the background poll, never on a request. Only the configured hypervisor
  // receives SSH. Neither guest names nor project-supplied shell commands reach it.
  async poll(inventory: Inventory, projects: Project[]) {
    const node = proxmoxConfig.node
    if (
      this.polling ||
      inventory.failure ||
      !inventory.hosts.some((h) => h.machine === node && h.state === 'running')
    )
      return
    this.polling = true
    try {
      // Peers report through their authenticated link. Do not also inspect them as guests.
      const fleet = await this.fleet.readUnits(false, inventory).catch(() => [])
      const placements = new Map(
        projects.map((p) => {
          const identity = identityOf(p)
          return [identity.guestId, identity] as const
        }),
      )
      const targets = inventory.items.filter(
        (g) =>
          g.node === node &&
          g.machine !== this.here &&
          !fleet.some((peer) => peer.machine === g.machine) &&
          g.state === 'running' &&
          !g.busy &&
          (placements.has(g.vmid) ||
            projects.some((p) => p.id === g.machine) ||
            g.projects.length > 0),
      )
      const next: typeof this.remote = new Map()
      await Promise.allSettled(
        [undefined, ...targets].map(async (guest) => {
          const machine = guest?.machine ?? node
          if (guest && !Number.isSafeInteger(guest.vmid)) return
          const prefix = !guest
            ? []
            : guest.kind === 'ct'
              ? ['pct', 'exec', String(guest.vmid), '--']
              : ['qm', 'guest', 'exec', String(guest.vmid), '--']
          const at = this.now()
          next.set(machine, { at, vmid: guest?.vmid, rows: null })
          const deployment = guest && placements.get(guest.vmid)
          const user =
            deployment && !deployment.invalid && deployment.guestKind === guest?.kind
              ? deployment.guestUser
              : undefined
          const manager = user
            ? [
                'runuser',
                '-u',
                user.name,
                '--',
                'env',
                `XDG_RUNTIME_DIR=/run/user/${user.uid}`,
                `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${user.uid}/bus`,
              ]
            : []
          const rows = await snapshot(machine, user ? 'user' : 'system', async (bin, args) => {
            const output = await this.run('ssh', [
              '-o',
              'BatchMode=yes',
              '-o',
              'StrictHostKeyChecking=yes',
              node,
              ...prefix,
              ...manager,
              bin,
              ...args,
            ])
            if (guest?.kind !== 'vm') return output
            const result = JSON.parse(output)
            if (result.exitcode !== 0) throw new Error('Guest units unavailable')
            return result['out-data']
          })
          next.set(machine, { at, vmid: guest?.vmid, rows })
        }),
      )
      this.remote = next
    } finally {
      this.polling = false
    }
  }

  async read(inventory: Inventory, fresh: boolean) {
    const now = this.now()
    if (!this.local || fresh || now - this.local.at > SERVICES_FRESH_MS)
      this.local = {
        at: now,
        result: Promise.allSettled(
          (['user', 'system'] as const).map((scope) => snapshot(this.here, scope, this.run, true)),
        ),
      }
    const { at, result } = this.local
    const [local, peers] = await Promise.all([
      result,
      this.fleet.readUnits(fresh, inventory).catch(() => null),
    ])
    const rows = local.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
    const stale = new Set<string>()
    if (local.some((r) => r.status === 'rejected')) stale.add(this.here)
    if (!peers) {
      // A failed fleet read leaves running peers unverified unless a fresh snapshot covers them.
      for (const peer of [...inventory.hosts, ...inventory.items]) {
        if (peer.machine === this.here || peer.state !== 'running' || ('busy' in peer && peer.busy))
          continue
        stale.add(peer.machine)
      }
    }
    for (const peer of peers ?? []) {
      if (!peer.units) {
        stale.add(peer.machine)
        continue
      }
      for (const unit of peer.units) {
        if (!UNIT.test(unit.unit)) continue
        const scope = unit.scope ?? 'user'
        // list-unit-files may only contain the template for a running instance.
        if (peer.machine === this.here) {
          const localUnit = rows.find(
            (r) => r.unit === unit.unit && r.scope === scope && r.machine === this.here,
          )
          if (localUnit && !localUnit.fileState && unit.fileState) {
            localUnit.fileState = unit.fileState
            localUnit.adapter = 'local'
          }
          continue
        }
        rows.push({
          ...unit,
          machine: peer.machine,
          scope,
          adapter: unit.scope ? 'peer' : undefined,
        })
      }
    }
    for (const [machine, entry] of this.remote) {
      const guest = inventory.items.find((g) => g.machine === machine)
      if (entry.vmid !== guest?.vmid || (guest && (guest.state !== 'running' || guest.busy)))
        continue
      if (peers?.some((peer) => peer.machine === machine)) continue
      if (
        !entry.rows ||
        now - entry.at > 2 * this.pollMs ||
        Date.parse(guest?.since ?? '') > entry.at
      ) {
        stale.add(machine)
        continue
      }
      if (!peers && machine !== this.here) stale.delete(machine)
      rows.push(...entry.rows)
    }
    return { rows, stale, at }
  }

  async change(row: Observation, action: Operation) {
    try {
      if (row.adapter === 'peer' && row.machine !== this.here)
        await this.fleet.power(['unit', action, row.scope, row.unit, row.machine])
      else if (row.adapter === 'local' && row.machine === this.here) {
        const args = ['--no-ask-password', action, row.unit]
        if (row.scope === 'user') await this.run('systemctl', ['--user', ...args])
        else await this.run('sudo', ['-n', 'systemctl', ...args])
      } else throw new Error('No unit adapter')
    } finally {
      this.local = undefined
      this.fleet.invalidate()
    }
  }
}

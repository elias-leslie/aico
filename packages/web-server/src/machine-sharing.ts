// Grants stay on the issuing hub. Work adds new project sessions to Join,
// without changing Users, Fleet or anyone's login.
import { randomUUID } from 'node:crypto'
import type { MachineShare, WebStore } from './db'
import { objectBody, type RequestContext, type Router, requiredString } from './http'
import { HttpError } from './tether'
import type { RequestUser, UserDirectory } from './users'

export type SharingRoster = {
  hostname?: string
  machineFingerprint?: string
  items: { name: string; hostname?: string | null; state: string; machineFingerprint?: string }[]
}

interface Machine {
  host: string
  hostname: string
  machineFingerprint: string
  online: boolean
  choiceId: string
}
interface Choice {
  host: string
  hostname: string
  email: string
  name: string
  project: string
  choiceId: string
  alreadyLaunches: boolean
}
export interface SharingOptions {
  users: UserDirectory
  store: WebStore
  now: () => number
  roster: () => Promise<SharingRoster>
  projects: () => string[]
  disconnect: (email: string, host: string, project: string) => void
}

function machines(roster: SharingRoster, previous: Map<string, Machine>, local?: string) {
  const result = new Map<string, Machine>()
  const add = (
    host: string,
    hostname: string | null | undefined,
    machineFingerprint: string | undefined,
    online: boolean,
  ) => {
    if (
      !host.startsWith('collab-') ||
      !hostname ||
      !machineFingerprint ||
      !/^[a-f0-9]{64}$/.test(machineFingerprint)
    )
      return
    // Lima can qualify the name of the Ubuntu guest. Never infer an identity
    // from a configured alias alone.
    const name = hostname.toLowerCase().split('.')[0]
    if (name !== host && name !== 'lima-' + host) return
    // An open picker must never authorize a same-named replacement. Keep
    // the VM fingerprint private and send a per-machine choice ID instead.
    const old = previous.get(host)
    const choiceId =
      old?.machineFingerprint === machineFingerprint && old.hostname === hostname
        ? old.choiceId
        : randomUUID()
    result.set(host, { host, hostname, machineFingerprint, online, choiceId })
  }
  if (local) add(local, roster.hostname, roster.machineFingerprint, true)
  for (const peer of roster.items) {
    if (
      peer.name === local ||
      peer.state === 'identity_changed' ||
      peer.hostname === roster.hostname ||
      peer.machineFingerprint === roster.machineFingerprint
    )
      continue
    add(peer.name, peer.hostname, peer.machineFingerprint, peer.state === 'connected')
  }
  return result
}

function matches(a: Choice | MachineShare, b: Pick<Choice, 'host' | 'email' | 'project'>) {
  return a.host === b.host && a.email === b.email && a.project === b.project
}

export class MachineSharing {
  private readonly grants = new Map<string, MachineShare>()
  private machines = new Map<string, Machine>()
  private timer?: ReturnType<typeof setTimeout>
  private revision = 0
  private refreshing?: Promise<boolean>
  private stopped = false

  constructor(
    private readonly options: SharingOptions,
    private readonly local: string | undefined,
    private readonly eligible: (user: RequestUser, project: string, host: string) => boolean,
  ) {
    for (const grant of options.store.machineShares()) this.grants.set(grant.id, grant)
    this.expire()
    if (this.grants.size) void this.refresh()
  }

  private remove(grant: MachineShare) {
    this.grants.delete(grant.id)
    this.revision++
    this.options.disconnect(grant.email, grant.host, grant.project)
    this.options.store.deleteMachineShare(grant.id)
  }

  private expire() {
    clearTimeout(this.timer)
    const now = this.options.now()
    let next = Infinity
    for (const grant of this.grants.values()) {
      if (grant.expiresAt === null) continue
      if (grant.expiresAt <= now) this.remove(grant)
      else next = Math.min(next, grant.expiresAt)
    }
    // Node timers only accept a signed 32-bit delay.
    if (Number.isFinite(next))
      this.timer = setTimeout(() => this.expire(), Math.min(next - now, 0x7fffffff)).unref()
  }

  stop() {
    this.stopped = true
    this.refreshing = undefined
    clearTimeout(this.timer)
    this.machines.clear()
  }

  clearUser(email: string) {
    this.revision++
    for (const grant of this.grants.values()) {
      if (grant.email === email || grant.grantor === email) this.remove(grant)
    }
  }

  private owner(email: string) {
    const result = this.options.users.resolve({ viaCloudflare: true, email })
    return result.ok && result.user.multiUser && result.user.role === 'owner'
  }

  private choices(): Choice[] {
    const choices: Choice[] = []
    const projects = this.options.projects()
    for (const { email, name, role } of this.options.users.list()) {
      if (role !== 'collaborator') continue
      const result = this.options.users.resolve({ viaCloudflare: true, email })
      if (!result.ok) continue
      for (const { host, hostname, choiceId } of this.machines.values()) {
        for (const project of projects) {
          if (this.eligible(result.user, project, host))
            choices.push({
              host,
              hostname,
              email,
              name,
              project,
              choiceId,
              alreadyLaunches: result.user.permissions.interactiveTerminals,
            })
        }
      }
    }
    return choices
  }

  // Disallow immediately, before a replacement connection can accept input.
  machineState(host: string, state: unknown) {
    this.refreshing = undefined
    const machine = this.machines.get(host)
    if (state === 'connected') {
      if (this.grants.size) void this.refresh()
      return
    }
    if (machine) machine.online = false
    if (state === 'identity_changed') this.machines.delete(host)
    for (const grant of this.grants.values()) {
      if (grant.host !== host) continue
      if (state === 'identity_changed') this.remove(grant)
      else this.options.disconnect(grant.email, host, grant.project)
    }
  }

  refresh() {
    if (this.stopped) return Promise.resolve(false)
    if (this.refreshing) return this.refreshing
    // Concurrent launches can share a read. A peer event or stop invalidates it
    // immediately, even if its replacement hasn't finished yet.
    const pending: Promise<boolean> = this.options
      .roster()
      .catch(() => null)
      .then((roster) => {
        if (this.refreshing !== pending) return false
        this.refreshing = undefined
        this.applyRoster(roster)
        return true
      })
    this.refreshing = pending
    return pending
  }

  private applyRoster(roster: SharingRoster | null) {
    const previous = this.machines
    this.machines = roster ? machines(roster, previous, this.local) : new Map()
    const choices = this.choices()
    for (const grant of this.grants.values()) {
      const machine = this.machines.get(grant.host)
      if (
        !this.owner(grant.grantor) ||
        (roster &&
          (grant.hostname !== machine?.hostname ||
            grant.machineFingerprint !== machine?.machineFingerprint ||
            !choices.some((choice) => matches(grant, choice))))
      ) {
        this.remove(grant)
      } else if (previous.get(grant.host)?.online && !machine?.online) {
        this.options.disconnect(grant.email, grant.host, grant.project)
      }
    }
  }

  async reconcile() {
    if (this.grants.size) await this.refresh()
  }

  private active(grant: MachineShare) {
    const machine = this.machines.get(grant.host)
    return (
      machine?.online &&
      grant.machineFingerprint === machine.machineFingerprint &&
      (grant.expiresAt === null || grant.expiresAt > this.options.now())
    )
  }

  work(user: RequestUser) {
    const email = user.email?.toLowerCase()
    return [...this.grants.values()].filter(
      (grant) =>
        grant.scope === 'work' &&
        grant.email === email &&
        this.active(grant) &&
        this.eligible(user, grant.project, grant.host),
    )
  }

  // Synchronous for WebSocket frames. The timer closes idle viewers too.
  allows(email: string, owner: string, host: string, project: string) {
    for (const grant of this.grants.values()) {
      if (
        matches(grant, { email, host, project }) &&
        (grant.grantor === owner || (grant.scope === 'work' && email === owner)) &&
        this.active(grant)
      )
        return true
    }
    return false
  }

  register(router: Router) {
    const handle = async (ctx: RequestContext) => {
      if (!this.options.users.enabled && ctx.req.method === 'GET')
        return { choices: [], grants: [] }
      const grantor = ctx.user?.email?.toLowerCase()
      if (!grantor || !this.owner(grantor)) throw new HttpError(403, 'Sign in as a hub owner')
      const content = () => ({
        choices: this.choices(),
        grants: [...this.grants.values()]
          .filter((grant) => grant.grantor === grantor)
          .map(({ machineFingerprint: _fingerprint, ...publicGrant }) => publicGrant),
      })
      this.expire()
      const revision = this.revision
      const body = ctx.req.method === 'PUT' ? objectBody(await ctx.body()) : null
      // Stop sharing is local even when Tether is unavailable.
      if (body && 'revoke' in body) {
        const grant = this.grants.get(requiredString(body, 'revoke'))
        if (grant?.grantor !== grantor)
          throw new HttpError(409, 'Sharing changed. Refresh the list.')
        this.remove(grant)
        return content()
      }
      const current = await this.refresh()
      if (!body) return content()
      const email = requiredString(body, 'email').trim().toLowerCase()
      const host = requiredString(body, 'host')
      const project = requiredString(body, 'project')
      const scope = body.scope === undefined ? 'join' : body.scope
      if (scope !== 'join' && scope !== 'work')
        throw new HttpError(422, 'Choose Join or Work access')
      const { minutes } = body
      const grantedAt = this.options.now()
      const expiresAt = typeof minutes === 'number' ? grantedAt + minutes * 60_000 : null
      if (
        minutes !== null &&
        (typeof minutes !== 'number' ||
          minutes <= 0 ||
          !Number.isSafeInteger(minutes) ||
          !Number.isSafeInteger(expiresAt))
      )
        throw new HttpError(422, 'Choose a whole number of minutes or until revoked')
      if (!current || revision !== this.revision || !this.owner(grantor))
        throw new HttpError(409, 'Permissions changed. Refresh before sharing.')
      const choice = this.choices().find((c) => matches(c, { email, host, project }))
      const machine = this.machines.get(host)
      if (!choice || !machine)
        throw new HttpError(403, 'That machine, project or person is unavailable')
      if ((scope === 'work' || body.choiceId !== undefined) && body.choiceId !== machine.choiceId)
        throw new HttpError(409, 'This machine changed. Refresh before sharing.')
      if (scope === 'work' && choice.alreadyLaunches)
        throw new HttpError(
          409,
          'They already have permission to start sessions. Refresh before sharing.',
        )
      const grant: MachineShare = {
        id: randomUUID(),
        grantor,
        email,
        host,
        hostname: choice.hostname,
        machineFingerprint: machine.machineFingerprint,
        project,
        scope,
        grantedAt,
        expiresAt,
      }
      this.options.store.setMachineShare(grant)
      for (const old of this.grants.values()) {
        if (old.grantor === grantor && matches(old, grant)) this.grants.delete(old.id)
      }
      this.grants.set(grant.id, grant)
      this.revision++
      // A downgrade to Join removes access to the recipient's own agents.
      this.options.disconnect(email, host, project)
      this.expire()
      return content()
    }
    const path = '/api/collab/machine-sharing'
    router.on('GET', path, handle, { ownerOnly: true })
    router.on('PUT', path, handle, { ownerOnly: true })
  }
}

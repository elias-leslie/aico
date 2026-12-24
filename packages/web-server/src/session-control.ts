// A temporary Join belongs to one run of an existing session. It never becomes a
// user permission, travels with a project, or grants the HTTP session management API.
import type { SessionDescriptor } from '@aico/tether-client'
import type { WebStore } from './db'
import { objectBody, type Router, requiredString } from './http'
import { tetherCall } from './lifecycle'
import { MachineSharing, type SharingOptions } from './machine-sharing'
import type { WebSession } from './sessions'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  type InteractiveHostBoundary,
  type RequestUser,
  sessionVisibilityFor,
  type UserDirectory,
} from './users'

type Target = Pick<
  WebSession,
  | 'id'
  | 'generation'
  | 'continuityGeneration'
  | 'continuityPending'
  | 'project_id'
  | 'host'
  | 'owner_email'
> &
  Partial<Pick<WebSession, 'is_root' | 'is_external' | 'is_alive' | 'peer' | 'status'>>
type Share = {
  id: string
  generation: string
  continuityGeneration?: string
  project: string | null
  host: string
  owner: string | null
  name: string
}

type Grant = Share & { email: string; expiresAt: number | null }
const grantKey = (id: string, email: string) => JSON.stringify([id, email.toLowerCase()])
type Change = (email: string, id: string) => void

export type ControlDescriptor = Partial<Omit<SessionDescriptor, 'status'>> & {
  status: string
  host?: string | null
}

export class SessionControl {
  private readonly grants = new Map<string, Grant>()
  private readonly joined = new Set<{
    email: string
    id: string
    generation: string
    active: () => boolean
  }>()
  private readonly listeners = new Set<Change>()
  private listChats?: () => Promise<ControlDescriptor[]>
  private now = Date.now
  private timer?: ReturnType<typeof setTimeout>

  private readonly revisions = new Map<string, number>()
  private grantStore?: WebStore

  private persist() {
    this.grantStore?.setSessionState('join', JSON.stringify([...this.grants.values()]))
  }

  private machines?: MachineSharing
  private terminalStore?: WebStore

  constructor(private readonly boundary: InteractiveHostBoundary) {}

  registerMachines(router: Router, options: SharingOptions) {
    this.terminalStore = options.store
    this.machines = new MachineSharing(
      options,
      this.boundary.localHostName,
      (user, project, host) => this.eligible(user, project, host),
    )
    this.machines.register(router)
  }

  terminalOwner(id: string) {
    return this.terminalStore?.sessionOwner(id, true)
  }

  machineState(host: string, state: unknown) {
    this.machines?.machineState(host, state)
  }

  refreshMachines() {
    return this.machines?.reconcile()
  }

  // Only expose the recipient's destinations, never the grant or machine key.
  work(user: RequestUser | undefined) {
    if (!user?.multiUser || user.role !== 'collaborator' || user.permissions.interactiveTerminals)
      return []
    return (this.machines?.work(user) ?? []).map(({ host, project, expiresAt }) => ({
      host,
      project,
      expiresAt,
    }))
  }

  // Bind every create in a pane to the same grant, including the agent after
  // its shell. Recheck after slow lookups and just before dispatch to Tether.
  authorizeLaunch(user: RequestUser, project: string, host: string) {
    const machines = this.machines
    const grant = machines?.work(user).find((g) => g.host === host && g.project === project)
    if (!machines || !grant)
      throw new HttpError(403, 'This project and machine are not shared for new sessions.')
    return async () => {
      if (!(await machines.refresh()) || !machines.work(user).includes(grant))
        throw new HttpError(403, 'Sharing changed. Check which machines are available.')
    }
  }

  registerChats(list: () => Promise<ControlDescriptor[]>) {
    this.listChats = list
  }

  hasChatGrant(email: string, id?: string) {
    for (const grant of this.grants.values()) {
      if (
        grant.email === email.toLowerCase() &&
        (!id || grant.id === id) &&
        grant.generation.startsWith('chat:') &&
        (grant.expiresAt === null || grant.expiresAt > this.now())
      )
        return true
    }
    return false
  }

  onChange(listener: Change) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private changed(email: string, id: string) {
    this.revisions.set(email, (this.revisions.get(email) ?? 0) + 1)
    for (const listener of this.listeners) listener(email, id)
  }

  private expire() {
    clearTimeout(this.timer)
    const now = this.now()
    let next = Infinity
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt === null) continue
      if (grant.expiresAt > now) {
        next = Math.min(next, grant.expiresAt)
        continue
      }
      this.grants.delete(key)
      this.persist()
      this.changed(grant.email, grant.id)
    }
    if (Number.isFinite(next))
      this.timer = setTimeout(() => this.expire(), Math.min(next - now, 0x7fff_ffff)).unref()
  }

  stop() {
    clearTimeout(this.timer)
    this.grants.clear()
    this.joined.clear()
    this.listeners.clear()
    this.machines?.stop()
  }

  // An offer to Join alone cannot upload a file. Keep the identity of this
  // period of input so a later rejoin cannot finish an earlier upload.
  joinedTerminal(email: string, id: string, generation: string, active: () => boolean) {
    const input = { email, id, generation, active }
    this.joined.add(input)
    return () => this.joined.delete(input)
  }

  // Presence only. The upload route also checks the current grant.
  joinedInput(user: RequestUser | undefined, session: Target) {
    if (!user?.email) return null
    for (const input of this.joined) {
      if (
        input.email === user.email.toLowerCase() &&
        input.id === session.id &&
        input.generation === session.generation &&
        input.active()
      )
        return input
    }
    return null
  }

  private eligible(user: RequestUser, project: string, host: string) {
    return (
      user.multiUser &&
      user.role === 'collaborator' &&
      host.startsWith('collab-') &&
      canAccessProject(user, project) &&
      canAccessHost(user, host, this.boundary.localHostName) &&
      canCollaboratorInteractOnHost(user, host, this.boundary) &&
      !(user.permissions.interactiveTerminals && sessionVisibilityFor(user, project) === 'join')
    )
  }

  // A single run can be shared even where standing interactive access is disabled.
  private canOffer(user: RequestUser, row: Share) {
    return (
      user.multiUser &&
      user.role === 'collaborator' &&
      canAccessProject(user, row.project) &&
      row.owner !== user.email?.toLowerCase() &&
      // A terminal exception is valid for this live run only. The recipient
      // never becomes a member of the host. Chat keeps its own host policy.
      (row.generation.startsWith('chat:')
        ? canAccessHost(user, row.host, this.boundary.localHostName)
        : !canAccessHost(user, row.host, this.boundary.localHostName) ||
          !canCollaboratorInteractOnHost(user, row.host, this.boundary) ||
          !user.permissions.interactiveTerminals ||
          sessionVisibilityFor(user, row.project) !== 'join')
    )
  }

  allows(user: RequestUser | undefined, session: Target): boolean {
    if (!user?.email) return false
    const email = user.email.toLowerCase()
    const grant = this.grants.get(grantKey(session.id, email))
    const host = session.host || this.boundary.localHostName
    const owner = session.owner_email?.toLowerCase()
    if (
      this.machines &&
      owner &&
      host &&
      session.project_id &&
      session.generation &&
      !session.generation.startsWith('chat:') &&
      session.is_alive &&
      session.status === 'running' &&
      session.is_root === false &&
      session.is_external === false &&
      !session.peer &&
      this.eligible(user, session.project_id, host) &&
      this.machines.allows(email, owner, host, session.project_id)
    )
      return true
    return (
      !!grant &&
      grant.email === email &&
      (grant.expiresAt === null || grant.expiresAt > this.now()) &&
      !!session.is_alive &&
      session.status === 'running' &&
      !session.peer &&
      !session.continuityPending &&
      !!session.generation &&
      (session.continuityGeneration ?? session.generation) ===
        (grant.continuityGeneration ?? grant.generation) &&
      session.project_id === grant.project &&
      host === grant.host &&
      (owner ?? null) === grant.owner &&
      this.canOffer(user, grant)
    )
  }

  clearUser(email: string) {
    const key = email.toLowerCase()
    for (const grant of this.grants.values()) {
      if (grant.email === key) this.end(grant.id, key)
    }
    this.machines?.clearUser(key)
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1)
  }

  end(id: string, email?: string) {
    for (const [key, grant] of this.grants) {
      if (grant.id !== id || (email && grant.email !== email)) continue
      this.grants.delete(key)
      this.persist()
      this.changed(grant.email, id)
    }
  }

  // A replacement can reuse the same id without an intervening end event.
  observe(session: Partial<ControlDescriptor>) {
    const { id, generation } = session
    if (!id || !generation || session.peer || session.continuityPending) return
    for (const grant of this.grants.values()) {
      if (
        grant.id === id &&
        ((grant.continuityGeneration ?? grant.generation) !==
          (session.continuityGeneration ?? generation) ||
          (session.projectId !== undefined && grant.project !== session.projectId) ||
          (session.host !== undefined &&
            grant.host !== (session.host || this.boundary.localHostName)) ||
          (session.status !== undefined && session.status !== 'running'))
      )
        return this.end(id)
      if (grant.id === id && grant.generation !== generation) {
        grant.continuityGeneration ??= grant.generation
        grant.generation = generation
        this.persist()
      }
    }
  }

  register(
    router: Router,
    options: {
      users: UserDirectory
      store: WebStore
      tether: { listSessions(): Promise<ControlDescriptor[]> }
      disconnect: Change
      now?: () => number
    },
  ) {
    const path = '/api/collab/users/:email/session-control'
    const { users, store, tether, disconnect } = options
    this.now = options.now ?? Date.now
    this.onChange(disconnect)
    const collaborator = (email: string) => {
      const result = users.resolve({ email, viaCloudflare: true })
      if (!result.ok || !result.user.multiUser || result.user.role !== 'collaborator')
        throw new HttpError(404, 'Choose a current collaborator')
      return result.user
    }
    // A persistent offer never restores a connected socket, an in-flight
    // upload or a general user permission. Each attach rechecks current policy.
    this.grantStore = store
    const saved: Grant[] = JSON.parse(store.meta('session_join') ?? '[]')
    for (const grant of saved) {
      const resolved = users.resolve({ email: grant.email, viaCloudflare: true })
      if (
        resolved.ok &&
        this.canOffer(resolved.user, grant) &&
        (grant.expiresAt === null || grant.expiresAt > this.now())
      )
        this.grants.set(grantKey(grant.id, grant.email), grant)
    }
    if (saved.length !== this.grants.size) this.persist()
    this.expire()
    const live = async () => {
      const [sessions, chats] = await Promise.all([
        tetherCall(() => tether.listSessions()),
        this.listChats?.() ?? [],
      ])
      this.expire()
      const rows = new Map<string, Share>()
      const owners = store.sessionOwners(true)
      const seen = new Set<string>()
      for (const session of [...sessions, ...chats]) {
        const { id, generation } = session
        if (!id) continue
        if (seen.has(id)) {
          rows.delete(id)
          this.end(id)
          continue
        }
        seen.add(id)
        const host = session.host || this.boundary.localHostName
        this.observe(session)
        if (
          !generation ||
          session.continuityPending ||
          !host ||
          !session.available ||
          session.status !== 'running' ||
          session.peer
        )
          continue
        const owner = owners.get(id)?.email?.toLowerCase() ?? null
        for (const grant of this.grants.values()) {
          if (grant.id === id && grant.owner !== owner) this.end(id)
        }
        rows.set(id, {
          id,
          generation,
          continuityGeneration: session.continuityGeneration,
          project: session.projectId ?? null,
          host,
          owner,
          name: session.name?.trim() || session.displayTitle?.trim() || session.label || id,
        })
      }
      return rows
    }

    router.on(
      'GET',
      '/api/sessions/:sessionId/session-control',
      async (ctx) => {
        const id = ctx.params.sessionId
        const rows = await live()
        const row = rows.get(id)
        if (!row) throw new HttpError(409, 'This session is no longer available to share.')
        const collaborators = users.list().flatMap(({ role, email, name }) => {
          if (role !== 'collaborator' || !this.canOffer(collaborator(email), row)) return []
          const grant = this.grants.get(grantKey(id, email))
          const granted = !!grant
          return [{ email, name, granted, expiresAt: granted ? grant.expiresAt : null }]
        })
        return { generation: row.generation, collaborators }
      },
      { ownerOnly: true },
    )

    router.on(
      'GET',
      path,
      async (ctx) => {
        const email = ctx.params.email.trim().toLowerCase()
        const current = await live().catch(() => null)
        const user = collaborator(email)
        const rows = new Map<string, Share>()
        for (const [id, row] of current ?? []) {
          if (!this.grants.has(grantKey(id, email)) && this.canOffer(user, row)) rows.set(id, row)
        }
        // Stop sharing must still work if the machine is disconnected.
        for (const grant of this.grants.values()) {
          if (grant.email === email) rows.set(grant.id, grant)
        }
        return {
          ...(!current && { unavailable: true }),
          sessions: Array.from(rows.values(), ({ id, generation, name, project, host }) => ({
            id,
            generation,
            name,
            project: project ?? '',
            host,
            granted: this.grants.has(grantKey(id, email)),
          })),
        }
      },
      { ownerOnly: true },
    )

    router.on(
      'POST',
      path,
      async (ctx) => {
        const email = ctx.params.email.trim().toLowerCase()
        const revision = this.revisions.get(email)
        const body = objectBody(await ctx.body())
        const id = requiredString(body, 'id')
        const generation = requiredString(body, 'generation')
        if (typeof body.grant !== 'boolean')
          throw new HttpError(422, 'Choose Allow or Stop sharing')
        if (body.grant) {
          const row = (await live()).get(id)
          if (revision !== this.revisions.get(email))
            throw new HttpError(409, 'Permissions changed. Refresh before sharing.')
          if (
            !row ||
            row.generation !== generation ||
            !this.canOffer(collaborator(email), row) ||
            this.grants.has(grantKey(id, email))
          )
            throw new HttpError(409, 'Sharing has changed. Refresh the list.')
          const minutes = body.minutes ?? null
          const expiresAt = typeof minutes === 'number' ? this.now() + minutes * 60_000 : null
          if (
            minutes !== null &&
            (typeof minutes !== 'number' ||
              minutes <= 0 ||
              !Number.isSafeInteger(minutes) ||
              !Number.isSafeInteger(expiresAt))
          )
            throw new HttpError(422, 'Choose whole minutes or until this session ends.')
          this.grants.set(grantKey(id, email), { ...row, email, expiresAt })
          this.persist()
          this.changed(email, id)
          this.expire()
        } else {
          const grant = this.grants.get(grantKey(id, email))
          if (grant?.email !== email || grant.generation !== generation)
            throw new HttpError(409, 'Sharing has changed. Refresh the list.')
          this.end(id, email)
        }
        return { updated: true }
      },
      { ownerOnly: true },
    )
  }
}

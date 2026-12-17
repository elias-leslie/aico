// A temporary Join belongs to one run of an existing terminal. It never becomes a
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

type Target = Pick<WebSession, 'id' | 'generation' | 'project_id' | 'host' | 'owner_email'> &
  Partial<Pick<WebSession, 'is_root' | 'is_external' | 'is_alive' | 'peer' | 'status'>>
type Share = {
  id: string
  generation: string
  project: string
  host: string
  owner: string | null
  name: string
}

export type ControlDescriptor = Partial<Omit<SessionDescriptor, 'status'>> & {
  status: string
  host?: string | null
}

export class SessionControl {
  private readonly grants = new Map<string, Map<string, Share>>()

  private readonly revisions = new Map<string, number>()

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

  stop() {
    this.machines?.stop()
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

  allows(user: RequestUser | undefined, session: Target): boolean {
    if (!user?.email) return false
    const email = user.email.toLowerCase()
    const grant = this.grants.get(email)?.get(session.id)
    const host = session.host || this.boundary.localHostName
    const owner = session.owner_email?.toLowerCase()
    if (
      this.machines &&
      owner &&
      host &&
      session.project_id &&
      session.generation &&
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
      session.generation === grant.generation &&
      session.project_id === grant.project &&
      host === grant.host &&
      (owner ?? null) === grant.owner &&
      this.eligible(user, grant.project, grant.host)
    )
  }

  clearUser(email: string) {
    const key = email.toLowerCase()
    this.grants.delete(key)
    this.machines?.clearUser(key)
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1)
  }

  end(id: string) {
    for (const grants of this.grants.values()) grants.delete(id)
  }

  // A replacement can reuse the same id without an intervening end event.
  observe(session: Partial<ControlDescriptor>, disconnect: (email: string, id: string) => void) {
    const { id, generation } = session
    if (!id || !generation || session.peer) return
    for (const [email, grants] of this.grants) {
      const grant = grants.get(id)
      if (!grant) continue
      if (
        grant.generation === generation &&
        (session.projectId === undefined || grant.project === session.projectId) &&
        (session.host === undefined || grant.host === (session.host || this.boundary.localHostName))
      )
        continue
      grants.delete(id)
      disconnect(email, id)
    }
  }

  register(
    router: Router,
    options: {
      users: UserDirectory
      store: WebStore
      tether: { listSessions(): Promise<ControlDescriptor[]> }
      disconnect: (email: string, id: string) => void
    },
  ) {
    const path = '/api/collab/users/:email/session-control'
    const { users, store, tether, disconnect } = options
    const choices = async (email: string, caller: RequestUser | undefined, listing = false) => {
      const sessions = await tetherCall(() => tether.listSessions()).catch((error) => {
        if (listing) return null
        throw error
      })
      const result = users.resolve({ email, viaCloudflare: true })
      if (!result.ok || !result.user.multiUser || result.user.role !== 'collaborator')
        throw new HttpError(404, 'Choose a current collaborator')
      if (!sessions) return null
      const rows = new Map<string, Share>()
      const owners = store.sessionOwners(true)
      const linked = new Set(store.listLinks().map((link) => link.session_id))
      for (const session of sessions) {
        const { id, generation, projectId: project } = session
        const host = session.host || this.boundary.localHostName
        this.observe(session, disconnect)
        if (
          !id ||
          !linked.has(id) ||
          !generation ||
          !project ||
          !host ||
          session.rootRequestId ||
          !session.available ||
          session.status !== 'running' ||
          session.peer ||
          !this.eligible(result.user, project, host)
        )
          continue
        const owner = owners.get(id)?.email?.toLowerCase() ?? null
        if (owner && owner !== caller?.email?.toLowerCase()) continue
        rows.set(id, {
          id,
          generation,
          project,
          host,
          owner,
          name: session.name?.trim() || session.displayTitle?.trim() || session.label || id,
        })
      }
      return rows
    }

    router.on(
      'GET',
      path,
      async (ctx) => {
        const email = ctx.params.email.trim().toLowerCase()
        const current = await choices(email, ctx.user, true)
        const rows = current ?? new Map<string, Share>()
        const grants = this.grants.get(email)
        // A temporarily disconnected VM must still have a working Stop sharing button.
        for (const grant of grants?.values() ?? []) rows.set(grant.id, grant)
        return {
          ...(!current && { unavailable: true }),
          sessions: Array.from(rows.values(), ({ owner: _owner, ...row }) => ({
            ...row,
            granted: !!grants?.has(row.id),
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
          const row = (await choices(email, ctx.user))?.get(id)
          if (revision !== this.revisions.get(email))
            throw new HttpError(409, 'Permissions changed. Refresh before sharing.')
          if (!row || row.generation !== generation)
            throw new HttpError(
              409,
              'This session is no longer available to share. Refresh the list.',
            )
          const grants = this.grants.get(email) ?? new Map<string, Share>()
          grants.set(id, row)
          this.grants.set(email, grants)
        } else {
          const grants = this.grants.get(email)
          if (grants?.get(id)?.generation !== generation)
            throw new HttpError(409, 'Sharing has changed. Refresh the list.')
          grants.delete(id)
        }
        this.revisions.set(email, (this.revisions.get(email) ?? 0) + 1)
        disconnect(email, id)
        return { updated: true }
      },
      { ownerOnly: true },
    )
  }
}

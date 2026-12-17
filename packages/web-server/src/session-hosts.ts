import type { TetherClient } from '@aico/tether-client'
import type { WebStore } from './db'
import { objectBody, type RequestContext, type Router } from './http'
import { tetherCall } from './lifecycle'
import { HttpError } from './tether'
import {
  canAccessHost,
  canCollaboratorInteractOnHost,
  type InteractiveHostBoundary,
  type RequestUser,
  type UserDirectory,
} from './users'

type Roster = Awaited<ReturnType<TetherClient['hostRoster']>>

interface SessionHostDeps extends InteractiveHostBoundary {
  users?: () => UserDirectory | undefined
  tether: TetherClient
  store: WebStore
}

/** Only the live roster can be a launch target. A grant may precede a fleet link. */
export function sessionHosts(
  roster: Roster,
  user: RequestUser | undefined,
  boundary: InteractiveHostBoundary,
) {
  const { localHostName } = boundary
  const localNames = new Set([
    'local',
    localHostName?.toLowerCase(),
    roster.hostname?.toLowerCase(),
  ])
  const canInteract = (name: string | null) => canCollaboratorInteractOnHost(user, name, boundary)
  const isPeer = (name: string) => !localNames.has(name.toLowerCase()) && canInteract(name)
  const localAllowed =
    canAccessHost(user, null, localHostName) &&
    canInteract(null) &&
    (!roster.hostname || canInteract(roster.hostname))
  const peers = roster.items.filter(
    ({ name, hostname }) =>
      canAccessHost(user, name, localHostName) && isPeer(name) && (!hostname || isPeer(hostname)),
  )
  return { hostname: localAllowed && localHostName ? localHostName : null, peers, isPeer }
}

export function registerSessionHostRoutes(
  router: Router,
  deps: SessionHostDeps,
  requireInteractive: (user?: RequestUser) => void,
) {
  const { users, tether, store } = deps
  const handle = async (ctx: RequestContext) => {
    let user = ctx.user
    if (ctx.params.email) {
      const directory = users?.()
      const target = directory?.enabled
        ? directory.resolve({ viaCloudflare: true, email: ctx.params.email })
        : null
      if (!target?.ok) throw new HttpError(404, 'Unknown account')
      user = target.user
    }
    requireInteractive(user)
    const write = ctx.req.method === 'PUT'
    const placement = write || !!ctx.params.email || ctx.query.get('placement') === '1'
    const roster = await tetherCall(() => tether.hostRoster())
    const choices = sessionHosts(roster, user, deps)
    const owner = !user?.multiUser || user.role === 'owner'
    const hostname = placement && owner ? roster.hostname || choices.hostname : choices.hostname
    const items = choices.peers.map(({ name, state, canWake, hostname, wake }) => ({
      name,
      state,
      canWake,
      ...(placement && owner && { hostname, wake }),
      ...(placement && !owner && wake && { wake: { state: wake.state } }),
    }))
    if (!placement) return { hostname, items }

    // Do not turn an excluded peer into a missing one. This includes both its
    // configured name and the hostname last verified by Tether.
    const known = new Set(
      roster.items.flatMap(({ name, hostname }) => [name.toLowerCase(), hostname?.toLowerCase()]),
    )
    const grants = user?.permissions.hosts
    const unlinked =
      !owner && Array.isArray(grants)
        ? grants.filter((name) => choices.isPeer(name) && !known.has(name.toLowerCase()))
        : []
    const names = new Map<string, string>()
    if (hostname) names.set(hostname.toLowerCase(), hostname)
    for (const { name } of items) names.set(name.toLowerCase(), name)
    for (const name of unlinked) names.set(name.toLowerCase(), name)
    // A saved physical machine may be remote after switching to the standby.
    const physicalNames = new Map<string, string>()
    for (const peer of choices.peers) {
      const alias = peer.hostname?.toLowerCase()
      if (alias && !names.has(alias) && (owner || canAccessHost(user, alias))) {
        names.set(alias, peer.name)
        if (owner) physicalNames.set(peer.name, alias)
      }
    }
    const account = user?.multiUser ? user.email?.trim().toLowerCase() : 'local'
    if (!account) throw new HttpError(403, 'Missing account')
    const raw = write ? objectBody(await ctx.body()).order : store.sessionHostOrder(account)
    if (!Array.isArray(raw)) throw new HttpError(422, 'Expected a list of machines')
    const selected = new Set<string>()
    for (const value of raw) {
      const name = typeof value === 'string' ? names.get(value.toLowerCase()) : undefined
      if (!name || selected.has(name)) {
        if (write) throw new HttpError(422, 'Choose each permitted machine at most once')
        continue
      }
      selected.add(name)
    }
    const order = [...selected]
    if (write)
      store.setSessionHostOrder(
        account,
        order.map((name) => physicalNames.get(name) ?? name),
      )
    // An inaccessible order is distinct from never having chosen one. Don't
    // reveal any revoked names, or substitute a machine outside that order.
    return {
      hostname,
      items,
      order,
      unlinked,
      ...(raw.length && !order.length ? { orderUnavailable: true } : {}),
    }
  }
  for (const method of ['GET', 'PUT']) {
    router.on(method, '/api/session-hosts', handle, { collaborator: true })
    router.on(method, '/api/collab/users/:email/session-hosts', handle, { ownerOnly: true })
  }
}

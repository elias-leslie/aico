import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TetherClient } from '@aico/tether-client'
import { sessionLatencyScaleMs } from './config'
import type { WebStore } from './db'
import { objectBody, type RequestContext, type Router } from './http'
import { tetherCall } from './lifecycle'
import { browserHubs } from './maintenance-link'
import type { SessionControl } from './session-control'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  type InteractiveHostBoundary,
  type RequestUser,
  type UserDirectory,
} from './users'

type Roster = Awaited<ReturnType<TetherClient['hostRoster']>>

// The preference and order sync as a single list. This prefix cannot be a
// hostname and older hubs safely skip it when reading an ordered list.
const BEST_AVAILABLE = '@best-available'

interface PlacementReading {
  projects: { id: string }[]
  // Older peers return their usual project list with no capacity reading.
  capacity?: { cpu: number; memory: number } | 'busy' | null
}

/** Read each permitted, online machine over its existing link. Time the
 * same exchange for the local socket too. No power or launch requests. */
async function rankMachines(
  tether: TetherClient,
  candidates: string[],
  local: string | null,
  permitted: (host: string, project: string) => boolean,
) {
  const scaleMs = sessionLatencyScaleMs()
  const readings = await Promise.all(
    candidates.map(async (host) => {
      const query = new URLSearchParams({ placement: '1' })
      if (host !== local) query.set('host', host)
      const start = performance.now()
      try {
        const { body } = await tether.request<PlacementReading>('GET', `/v1/projects?${query}`)
        const ms = performance.now() - start
        const { capacity } = body
        if (capacity === 'busy') return null
        const projects = body.projects
          .map(({ id }) => id)
          .filter((id) => typeof id === 'string' && id && permitted(host, id))
        if (!projects.length) return null
        // Discount the geometric mean of spare CPU and RAM gradually, so
        // a near-zero loopback time cannot overwhelm a large capacity gap.
        let score = 0
        if (capacity && Number.isFinite(capacity.cpu) && Number.isFinite(capacity.memory)) {
          if (capacity.cpu <= 0 || capacity.memory <= 0) return null
          score = Math.sqrt(capacity.cpu * capacity.memory) / (1 + ms / scaleMs)
        }
        return { host, projects, score }
      } catch {
        // A failed read cannot establish that a project exists on this host.
        return null
      }
    }),
  )
  // Stable sort preserves the user's order on ties and for older peers.
  // The browser receives permitted project IDs, never raw machine telemetry.
  return readings
    .filter((row) => row !== null)
    .sort((a, b) => b.score - a.score)
    .map(({ host, projects, score }) => ({ host, projects, measured: score > 0 }))
}

interface SessionHostDeps extends InteractiveHostBoundary {
  publicHost?: string | null
  users?: () => UserDirectory | undefined
  sessionControl?: SessionControl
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
    const scoped =
      user?.multiUser && user.role === 'collaborator' && !user.permissions.interactiveTerminals
    if (!scoped || !deps.sessionControl?.work(user).length) requireInteractive(user)
    const write = ctx.req.method === 'PUT'
    const placement = write || !!ctx.params.email || ctx.query.get('placement') === '1'
    const roster = await tetherCall(() => tether.hostRoster())
    const choices = sessionHosts(roster, user, deps)
    const work = scoped ? (deps.sessionControl?.work(user) ?? []) : undefined
    if (work) {
      if (!work.length) requireInteractive(user)
      if (!work.some((g) => g.host === choices.hostname)) choices.hostname = null
      choices.peers = choices.peers.filter(
        (peer) => peer.state === 'connected' && work.some((g) => g.host === peer.name),
      )
    }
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
      !owner && !work && Array.isArray(grants)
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
    const input = write ? objectBody(await ctx.body()) : null
    if (input?.bestAvailable !== undefined && typeof input.bestAvailable !== 'boolean')
      throw new HttpError(422, 'Best available must be on or off')
    const raw = input ? input.order : store.sessionHostOrder(account)
    if (!Array.isArray(raw)) throw new HttpError(422, 'Expected a list of machines')
    const bestAvailable = input ? input.bestAvailable === true : raw[0] === BEST_AVAILABLE
    const orderValues = !input && bestAvailable ? raw.slice(1) : raw
    const selected = new Set<string>()
    for (const value of orderValues) {
      const name = typeof value === 'string' ? names.get(value.toLowerCase()) : undefined
      if (!name || selected.has(name)) {
        if (write) throw new HttpError(422, 'Choose each permitted machine at most once')
        continue
      }
      selected.add(name)
    }
    const order = [...selected]
    if (write) {
      const saved = order.map((name) => physicalNames.get(name) ?? name)
      if (bestAvailable) saved.unshift(BEST_AVAILABLE)
      store.setSessionHostOrder(account, saved)
    }
    const orderUnavailable = orderValues.length > 0 && !order.length
    const online = new Set([
      ...(hostname ? [hostname] : []),
      ...items.filter((item) => item.state === 'connected').map((item) => item.name),
    ])
    const ranked =
      bestAvailable && !orderUnavailable && (write || ctx.query.get('rank') !== '0')
        ? await rankMachines(
            tether,
            order.length ? order.filter((name) => online.has(name)) : [...online],
            hostname,
            (host, project) =>
              canAccessProject(user, project) &&
              (!work || work.some((g) => g.host === host && g.project === project)),
          )
        : []
    // Never probe an independent hub, include it in rankings or send the
    // current session there. The destination authenticates each visit.
    const links =
      user?.email && !ctx.params.email
        ? browserHubs(join(homedir(), '.config/aico/browser-hubs.json'), user.email).filter(
            ({ host, project, origin }) =>
              origin !== 'https://' + deps.publicHost &&
              choices.isPeer(host) &&
              (!work || work.some((grant) => grant.host === host && grant.project === project)) &&
              canAccessHost(user, host) &&
              canAccessProject(user, project),
          )
        : []
    // An inaccessible order is distinct from never having chosen one. Don't
    // reveal any revoked names, or substitute a machine outside that order.
    return {
      hostname,
      items,
      order,
      unlinked,
      ...(links.length && { browserHubs: links }),
      ...(work && { work }),
      ...(orderUnavailable && { orderUnavailable: true }),
      ...(bestAvailable && { bestAvailable, ranked }),
    }
  }
  for (const method of ['GET', 'PUT']) {
    router.on(method, '/api/session-hosts', handle, { collaborator: true })
    router.on(method, '/api/collab/users/:email/session-hosts', handle, { ownerOnly: true })
  }
}

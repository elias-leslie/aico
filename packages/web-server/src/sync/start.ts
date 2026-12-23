import { HttpError } from '../tether'
// Wires sync into the server: the unix-socket listener, the pull loop, the
// local-write nudge, and the Hosts status route.

import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { fingerprint } from '@aico/fleet/identity'
import { peerRequest } from '@aico/fleet/peer-http'
import { type FleetSettings, lanAddress, readSettings } from '@aico/fleet/settings'
import { type FleetRole, readPins } from '@aico/fleet/trust'
import type { NotesStore } from '@aico/notes/db'
import { syncPeers } from '@aico/tether-client'
import type { WebConfig } from '../config'
import type { WebStore } from '../db'
import type { Router } from '../http'
import { normalizeSlug } from '../previews'
import {
  canAccessHost,
  canAccessProject,
  canViewSession,
  isReservedForAnother,
  loadUsersConfig,
  type RequestUser,
  UserDirectory,
  type UsersConfig,
} from '../users'
import {
  createCollaboratorWebFilter,
  isCollabSyncPeer,
  type PeerReleaseSnapshot,
  type PeerSyncPolicy,
  resolvePeerDatabases,
  SYNC_DATABASES,
  type SyncDatabase,
  type SyncHandle,
  type SyncRowFilter,
} from './engine'
import { type LoopSyncPeer, SyncLoop } from './loop'
import { cursorHost, unixPeer } from './peer'
import { createSyncServer, listenUnix } from './server'

export interface Sync {
  loop: SyncLoop
  teamPeers(id: string, repo: number): { name: string; pin: string; read: () => Promise<unknown> }[]
  stop(): void
}

/** Extract `peerHub: true` host names from hosts.json text so sync treats them as collab peers. */
function peerHubNamesFromHosts(text: string): Set<string> {
  const names = new Set<string>()
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return names
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.peerHub === true && typeof rec.name === 'string' && rec.name.trim()) {
        names.add(rec.name.trim().toLowerCase())
      }
    }
  } catch {
    // Unparseable hosts.json leaves no extra peerHub markers.
  }
  return names
}

/** Build the resolved per-peer database allowlist map from fleet settings, hosts.json, and pins. */
export function buildSyncPeerPolicies(input: {
  localHostName: string
  fleetPeers: readonly FleetSettings['peers'][number][]
  hostsText?: string
  pinRoles?: ReadonlyMap<string, FleetRole>
}): Map<string, SyncDatabase[]> {
  const hostPeerHubs = input.hostsText ? peerHubNamesFromHosts(input.hostsText) : new Set<string>()
  const resolved = new Map<string, SyncDatabase[]>()
  for (const peer of input.fleetPeers) {
    const key = peer.name.trim().toLowerCase()
    if (!key) continue
    const policy: PeerSyncPolicy = {
      name: peer.name,
      wan: peer.wan === true || !lanAddress(peer.endpoint.address),
      peerHub: peer.peerHub === true || hostPeerHubs.has(key),
      databases: peer.databases,
      personal: peer.personal,
      role: input.pinRoles?.get(key),
    }
    resolved.set(key, resolvePeerDatabases(policy, { localHostName: input.localHostName }))
  }
  return resolved
}

interface PeerAccess {
  peerName: string
  localHostName: string
  peerPolicy: PeerSyncPolicy | null | undefined
  store: Pick<WebStore, 'listCollabInvites'>
  usersConfig: UsersConfig | null
}

function pairedUsers(input: PeerAccess): RequestUser[] {
  const key = input.peerName.trim().toLowerCase()
  const policy = input.peerPolicy
  if (!key || policy?.role !== 'collaborator' || policy.name.trim().toLowerCase() !== key) return []
  const matching = input.store
    .listCollabInvites()
    .filter(
      (inv) => inv.enrolled_device && `collab-${normalizeSlug(inv.enrolled_device, 28)}` === key,
    )
  const paired = matching.filter((inv) => inv.status === 'paired')
  // The issuing hub binds a device by its approved enrollment. The joining
  // hub binds the issuer's aliases to its specific peer in the install bundle.
  // Never infer a peer from whoever happens to be in users.json.
  const emails = matching.length
    ? paired.map((inv) => inv.email)
    : policy.peerHub && input.localHostName.startsWith('collab-') && key.startsWith('collab-')
      ? policy.syncUsers
      : undefined
  if (!emails?.length || paired.length > 1) return []
  const directory = new UserDirectory(input.usersConfig)
  const users: RequestUser[] = []
  for (const email of emails) {
    const identity = directory.resolve({ viaCloudflare: true, email })
    if (!identity.ok || identity.user.role !== 'collaborator') return []
    const user = identity.user
    if (paired.length && !user.permissions.linkPeerHub) return []
    if (!canAccessHost(user, input.localHostName) || isReservedForAnother(user, key)) return []
    users.push(user)
  }
  return users
}

/**
 * Resolve row-level filtering for a sync peer on `set`.
 * - Mutually trusted personal LAN `'full'` owner hubs return `undefined` (full `web.db` sync).
 * - Collaborator/WAN/peerHub peers receive a strict `SyncRowFilter` on `web` that excludes
 *   billing tables (`time_entries`, `project_expenses`, `invoices`), strips `billing_*` columns
 *   from `project_settings`, and restricts rows strictly to projects granted to that collaborator.
 */
export function resolvePeerRowFilter(
  input: PeerAccess & { set: SyncDatabase },
): SyncRowFilter | undefined {
  if (input.set !== 'web') return undefined
  const key = input.peerName.trim().toLowerCase()
  if (key && input.peerPolicy && !isCollabSyncPeer(input.peerPolicy, input.localHostName))
    return undefined
  const users = pairedUsers(input)
  const [first] = users
  if (!first) return createCollaboratorWebFilter({ allowedProjects: [] })
  return createCollaboratorWebFilter({
    allowedProjects: first.permissions.projects,
    collaboratorEmail: users.length === 1 ? first.email : null,
    peerHost: key,
    users,
  })
}

/** Mail grants no terminal access. Check visibility only for a peer initiating contact. */
export async function coordinationAccess(
  input: PeerAccess & {
    store: Pick<WebStore, 'listCollabInvites' | 'sessionOwner'>
    tetherSocket: string
    idleMs: number
  },
  project: string,
  target?: string,
): Promise<boolean> {
  const { peerName: peer, peerPolicy: policy, localHostName, usersConfig } = input
  if (
    !policy ||
    policy.name !== peer ||
    !resolvePeerDatabases(policy, { localHostName }).includes('web')
  )
    return false
  let users: RequestUser[]
  if (policy.role === 'worker' && peer.startsWith('collab-')) {
    // A hosted guest is dedicated to one user. This gives it no additional sync grants.
    const email = usersConfig?.dedicatedHosts?.[peer]
    if (!email || !target) return false
    const identity = new UserDirectory(usersConfig).resolve({ viaCloudflare: true, email })
    if (
      !identity.ok ||
      identity.user.role !== 'collaborator' ||
      !canAccessHost(identity.user, peer)
    )
      return false
    users = [identity.user]
  } else {
    users = pairedUsers(input)
  }
  if (!users.length || !users.every((user) => canAccessProject(user, project))) return false
  if (!target) return true
  if (!users.every((user) => canAccessHost(user, localHostName))) return false
  // The local-only hop keeps the lookup on this host, even on a routing hub.
  const answer = await peerRequest(
    input.tetherSocket,
    'GET',
    '/v1/sessions/' + encodeURIComponent(target),
    undefined,
    input.idleMs,
  ).catch(() => null)
  if (answer?.status !== 200 || !answer.body || typeof answer.body !== 'object') return false
  const session = answer.body as Record<string, unknown>
  if (
    session.id !== target ||
    session.host ||
    session.projectId !== project ||
    session.status !== 'running' ||
    session.available !== true
  )
    return false
  const owner = input.store.sessionOwner(target)?.email
  return users.every((user) => canViewSession(user, project, owner))
}

/**
 * Resolve inbound allowed databases for `peerName` against the configured peer policy map.
 *
 * - Named peer present in `policies`: its resolved database list (collab/WAN peers are always `['web']`).
 * - Unknown named peer: `[]` (fail closed).
 * - Unnamed request (`''`, e.g. legacy `/sync/hello` without `?peer=`): intersection of all
 *   configured peers' allowed sets (so any hub with a collab/WAN peer NEVER exposes `notes`
 *   or `notify` to an unnamed request, while personal-LAN-only hubs keep rolling-upgrade compat).
 */
export function allowedDatabasesForPeer(
  peerName: string,
  policies: ReadonlyMap<string, readonly SyncDatabase[]>,
  localHostName: string,
): SyncDatabase[] {
  const key = peerName.trim().toLowerCase()
  const isCollabHub = localHostName.trim().toLowerCase().startsWith('collab-')
  if (key) {
    const allowed = policies.get(key)
    if (!allowed) return []
    return isCollabHub ? allowed.filter((db) => db === 'web') : [...allowed]
  }
  if (policies.size === 0) return []
  let shared: SyncDatabase[] = isCollabHub ? ['web'] : [...SYNC_DATABASES]
  for (const allowed of policies.values()) {
    shared = shared.filter((db) => allowed.includes(db))
  }
  return shared
}

function readPinRoles(allowlistPath: string): Map<string, FleetRole> {
  const roles = new Map<string, FleetRole>()
  try {
    for (const pin of readPins(allowlistPath)) {
      roles.set(pin.name.trim().toLowerCase(), pin.role)
    }
  } catch {
    // Missing or unreadable allowlist leaves no pin roles (defaults fail-closed to ['web']).
  }
  return roles
}

function readLiveSyncPolicies(
  config: WebConfig,
  env: NodeJS.ProcessEnv = process.env,
): {
  hostsText: string
  policies: Map<string, SyncDatabase[]>
  peerPolicies: Map<string, PeerSyncPolicy>
  usersConfig: UsersConfig | null
} {
  let hostsText = ''
  try {
    hostsText = readFileSync(config.sync.hostsFile, 'utf8')
  } catch {
    hostsText = ''
  }
  let usersConfig: UsersConfig | null = null
  try {
    usersConfig = loadUsersConfig(config.usersFile)
  } catch {
    usersConfig = null
  }
  try {
    const settings = readSettings(env, config.tetherSocket)
    if (!settings) {
      return { hostsText, policies: new Map(), peerPolicies: new Map(), usersConfig }
    }
    const pinRoles = readPinRoles(settings.allowlist)
    const hostPeerHubs = hostsText ? peerHubNamesFromHosts(hostsText) : new Set<string>()
    const peerPolicies = new Map<string, PeerSyncPolicy>()
    for (const peer of settings.peers) {
      const key = peer.name.trim().toLowerCase()
      if (!key) continue
      peerPolicies.set(key, {
        name: peer.name,
        wan: peer.wan === true || !lanAddress(peer.endpoint.address),
        peerHub: peer.peerHub === true || hostPeerHubs.has(key),
        databases: peer.databases,
        personal: peer.personal,
        syncUsers: peer.syncUsers,
        role: pinRoles.get(key),
      })
    }
    const policies = buildSyncPeerPolicies({
      localHostName: config.hostName,
      fleetPeers: settings.peers,
      hostsText,
      pinRoles,
    })
    return { hostsText, policies, peerPolicies, usersConfig }
  } catch {
    return { hostsText, policies: new Map(), peerPolicies: new Map(), usersConfig }
  }
}

export function liveTeamRole(config: WebConfig, peer: string): FleetRole | undefined {
  const policy = readLiveSyncPolicies(config).peerPolicies.get(peer)
  if (
    !policy?.role ||
    (policy.role === 'collaborator' &&
      (!policy.peerHub || !policy.wan || policy.personal || policy.databases?.length !== 0))
  )
    return
  return policy.role
}

// An approved incoming peer has a Fleet sync channel even on an isolated hub
// with no terminal host registry. It must never become a shell destination.
export function discoverSyncPeers(
  hostsText: string,
  policies: ReadonlyMap<string, PeerSyncPolicy>,
  socket: string,
) {
  const hosts = syncPeers(hostsText, process.env, process.getuid?.())
  const incoming = [...policies.values()]
    .filter((peer) => peer.peerHub && peer.role === 'collaborator')
    .map(({ name }) => ({ name, sync: socket }))
  const extra = syncPeers(JSON.stringify(incoming), process.env, process.getuid?.())
  return [...hosts, ...extra.filter((peer) => !hosts.some((host) => host.name === peer.name))]
}

export function startSync(options: {
  config: WebConfig
  store: WebStore
  notes: NotesStore
  blobsDir: string
  /** The notification list, when this Aico keeps one. */
  notify?: SyncHandle
  /** This Aico stands in for a primary (AICO_PRIMARY_HOST). */
  standby?: boolean
  log?: (message: string) => void
  guestTeam?: (name: string, role: FleetRole, body: unknown) => Promise<unknown>
  team?: (name: string, pin: string, id: string, repo: number) => unknown
  /** Optional cheap cached provider for sanitized release metadata advertised on `/sync/hello`. */
  releaseSnapshot?: () => PeerReleaseSnapshot | null | undefined
}): Sync {
  const { config, store, notes, blobsDir, notify, standby } = options
  const log = options.log ?? ((message) => console.log(`[aico-web] sync ${message}`))
  const peers = (): LoopSyncPeer[] => {
    try {
      const { hostsText, policies, peerPolicies, usersConfig } = readLiveSyncPolicies(
        config,
        process.env,
      )
      if (policies.size === 0) return []
      return discoverSyncPeers(hostsText, peerPolicies, config.sync.socket)
        .filter((peer) => policies.has(peer.name.toLowerCase()))
        .map((peer) => {
          const key = peer.name.toLowerCase()
          const peerPolicy = peerPolicies.get(key)
          return {
            ...peer,
            databases: policies.get(key) ?? ['web'],
            rowFilter: (set) =>
              resolvePeerRowFilter({
                peerName: peer.name,
                set,
                localHostName: config.hostName,
                peerPolicy,
                store,
                usersConfig,
              }),
          }
        })
    } catch {
      return []
    }
  }
  function teamPins() {
    const pins = new Map<string, string>()
    try {
      const settings = readSettings(process.env, config.tetherSocket)
      if (settings)
        for (const pin of readPins(settings.allowlist))
          pins.set(pin.name, fingerprint(pin.publicKey))
    } catch {
      return new Map<string, string>()
    }
    return pins
  }
  const loop = new SyncLoop({
    notes: notes.syncHandle(),
    web: store.syncHandle(),
    ...(notify ? { notify } : {}),
    blobsDir,
    peers,
    connect: (peer) => unixPeer(peer.socket, { idleMs: config.sync.idleMs, fleetPeer: peer.name }),
    now: Date.now,
    buildId: config.buildId,
    tombstoneMs: config.sync.tombstoneMs,
    maxAheadMs: config.sync.maxAheadMs,
    blobGraceMs: config.sync.blobGraceMs,
    intervalMs: config.sync.intervalMs,
    watchMs: config.sync.watchMs,
    log,
  })
  const server: Server = createSyncServer({
    hostName: config.hostName,
    buildId: config.buildId,
    handles: [notes.syncHandle(), store.syncHandle(), ...(notify ? [notify] : [])],
    standby,
    blobsDir,
    now: Date.now,
    nudged: () => loop.nudged(),
    requireAuthenticatedPeer: true,
    releaseSnapshot: options.releaseSnapshot,
    coordinationAccess: (peer, project, target) => {
      const { peerPolicies, usersConfig } = readLiveSyncPolicies(config)
      return coordinationAccess(
        {
          peerName: peer,
          peerPolicy: peerPolicies.get(peer),
          localHostName: config.hostName,
          store,
          usersConfig,
          tetherSocket: config.tetherSocket,
          idleMs: config.sync.idleMs,
        },
        project,
        target,
      )
    },
    guestTeam:
      options.guestTeam &&
      (async (peer, body) => {
        const role = liveTeamRole(config, peer)
        if (!role) throw new HttpError(403, 'Team peer unavailable.')
        return options.guestTeam?.(peer, role, body)
      }),
    team:
      options.team &&
      ((name, id, repo) => {
        const pin = teamPins().get(name)
        // The Fleet name owns the grants and key. Only the records lookup
        // uses the corresponding Aico host name.
        return options.team?.(cursorHost(name), pin ?? '', id, repo)
      }),
    allowedDatabases: (peer) => {
      const { policies } = readLiveSyncPolicies(config, process.env)
      return allowedDatabasesForPeer(peer, policies, config.hostName)
    },
    rowFilter: (peer, set) => {
      const { peerPolicies, usersConfig } = readLiveSyncPolicies(config, process.env)
      return resolvePeerRowFilter({
        peerName: peer,
        set,
        localHostName: config.hostName,
        peerPolicy: peerPolicies.get(peer.trim().toLowerCase()),
        store,
        usersConfig,
      })
    },
  })
  listenUnix(server, config.sync.socket).then(
    () => log(`listening on ${config.sync.socket}`),
    (error) => log(`cannot listen on ${config.sync.socket}: ${(error as Error).message}`),
  )
  loop.start()
  return {
    loop,
    teamPeers(id, repo) {
      const pins = teamPins()
      return peers().flatMap((peer) => {
        const filter = peer.rowFilter?.('web')
        const pin = pins.get(peer.name)
        if (!pin || !peer.databases?.includes('web') || (filter && !filter.allowProject?.(id)))
          return []
        return [
          {
            name: cursorHost(peer.name),
            pin,
            read: () =>
              unixPeer(peer.socket, { idleMs: config.sync.idleMs, fleetPeer: peer.name }).team(
                id,
                repo,
              ),
          },
        ]
      })
    },
    stop() {
      loop.stop()
      server.close()
      server.closeAllConnections()
    },
  }
}

/** `GET /api/sync/status`: each peer that syncs, for the Hosts sheet. */
export function registerSyncRoutes(router: Router, loop: SyncLoop): void {
  router.on('GET', '/api/sync/status', () => ({ items: loop.status() }))
}

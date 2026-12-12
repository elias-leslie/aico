// Wires sync into the server: the unix-socket listener, the pull loop, the
// local-write nudge, and the Hosts status route.

import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { type FleetSettings, lanAddress, readSettings } from '@aico/fleet/settings'
import { type FleetRole, readPins } from '@aico/fleet/trust'
import type { NotesStore } from '@aico/notes/db'
import { syncPeers } from '@aico/tether-client'
import type { WebConfig } from '../config'
import type { WebStore } from '../db'
import type { Router } from '../http'
import { normalizeSlug } from '../previews'
import { loadUsersConfig, resolvePermissions, type UsersConfig } from '../users'
import {
  createCollaboratorWebFilter,
  isCollabSyncPeer,
  type PeerSyncPolicy,
  resolvePeerDatabases,
  SYNC_DATABASES,
  type SyncDatabase,
  type SyncHandle,
  type SyncRowFilter,
} from './engine'
import { type LoopSyncPeer, SyncLoop } from './loop'
import { unixPeer } from './peer'
import { createSyncServer, listenUnix } from './server'

export interface Sync {
  loop: SyncLoop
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

/**
 * Resolve row-level filtering for a sync peer on `set`.
 * - Mutually trusted personal LAN `'full'` owner hubs return `undefined` (full `web.db` sync).
 * - Collaborator/WAN/peerHub peers receive a strict `SyncRowFilter` on `web` that excludes
 *   billing tables (`time_entries`, `project_expenses`, `invoices`), strips `billing_*` columns
 *   from `project_settings`, and restricts rows strictly to projects granted to that collaborator.
 */
export function resolvePeerRowFilter(input: {
  peerName: string
  set: SyncDatabase
  localHostName: string
  peerPolicy: PeerSyncPolicy | null | undefined
  store: Pick<WebStore, 'listCollabInvites'>
  usersConfig: UsersConfig | null
}): SyncRowFilter | undefined {
  if (input.set !== 'web') return undefined
  const key = input.peerName.trim().toLowerCase()
  if (!key) return createCollaboratorWebFilter({ allowedProjects: [] })
  if (!input.peerPolicy) return createCollaboratorWebFilter({ allowedProjects: [] })
  if (!isCollabSyncPeer(input.peerPolicy, input.localHostName)) return undefined

  const invites = input.store.listCollabInvites()
  const matchedInvite = invites.find((inv) => {
    if (inv.status === 'revoked') return false
    const enrolled = inv.enrolled_device ? `collab-${normalizeSlug(inv.enrolled_device, 28)}` : null
    const slug = inv.device_slug ? `collab-${normalizeSlug(inv.device_slug, 28)}` : null
    return enrolled === key || slug === key
  })

  if (matchedInvite) {
    const email = matchedInvite.email.trim().toLowerCase()
    const liveUser = input.usersConfig?.users.find((u) => u.email.toLowerCase() === email)
    if (!liveUser) {
      // Removed from users.json: fail closed with zero projects.
      return createCollaboratorWebFilter({ allowedProjects: [], collaboratorEmail: email })
    }
    const perms = resolvePermissions(liveUser.role, liveUser.permissions)
    return createCollaboratorWebFilter({
      allowedProjects: perms.projects,
      collaboratorEmail: liveUser.email,
    })
  }

  // Symmetric collaborator hub joined via bundle (no outbound invites, single collaborator entry for remote owner).
  if (invites.length === 0 && input.usersConfig) {
    const collaborators = input.usersConfig.users.filter((u) => u.role === 'collaborator')
    if (collaborators.length === 1) {
      const remote = collaborators[0]
      if (remote) {
        const perms = resolvePermissions(remote.role, remote.permissions)
        return createCollaboratorWebFilter({
          allowedProjects: perms.projects,
          collaboratorEmail: remote.email,
        })
      }
    }
  }

  // Fail closed when collaborator project grants cannot be positively resolved.
  return createCollaboratorWebFilter({ allowedProjects: [] })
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
}): Sync {
  const { config, store, notes, blobsDir, notify, standby } = options
  const log = options.log ?? ((message) => console.log(`[aico-web] sync ${message}`))
  const loop = new SyncLoop({
    notes: notes.syncHandle(),
    web: store.syncHandle(),
    ...(notify ? { notify } : {}),
    blobsDir,
    peers: (): LoopSyncPeer[] => {
      try {
        const { hostsText, policies, peerPolicies, usersConfig } = readLiveSyncPolicies(
          config,
          process.env,
        )
        if (!hostsText || policies.size === 0) return []
        return syncPeers(hostsText, process.env, process.getuid?.())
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
    },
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

import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir, hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { machineName } from './identity'

export const FLEET_SYNC_DATABASES = ['web', 'notes', 'notify'] as const
export type FleetSyncDatabase = (typeof FLEET_SYNC_DATABASES)[number]

export interface Endpoint {
  address: string
  port: number
}
export interface FleetSettings {
  machine: string
  stateDir: string
  allowlist: string
  listen: Endpoint
  peers: {
    name: string
    endpoint: Endpoint
    tools?: string[]
    hardware?: string
    /** Explicit WAN peer (e.g. Cloudflare TCP tunnel hostname or Tailnet CGNAT IP); still pinned by Ed25519 TLS. */
    wan?: boolean
    /** Independent collaborator hub (symmetric peer-to-peer federation). */
    peerHub?: boolean
    /** One-way WAN reachability: true initiates, false accepts. Omitted keeps name ordering. */
    dial?: boolean
    /** Inviting hub's owner aliases, resolved against this hub's live collaborator grants. */
    syncUsers?: string[]
    /** Explicit personal LAN standby peer (eligible for full 3-DB sync on LAN). */
    personal?: boolean
    /** Explicit sync database allowlist ('web' | 'notes' | 'notify'). Collab/WAN peers are always capped to ['web']. */
    databases?: FleetSyncDatabase[]
  }[]
  /** Optional label for the physical computer this machine runs on. Peers with the same label
   * share a computer (a VM beside this one, say); containers need none, they share this kernel. */
  hardware?: string
  /** This machine holds a scoped Proxmox API login (Aico Logins) and may read guest power;
   * guest names match fleet names. */
  proxmox?: boolean
  mode?: 'full' | 'worker'
  /** Route a managed guest's Team tools to this Fleet manager instead of local records. */
  teamHub?: string
  updatePins?: string
  controlSocket: string
  jobsSocket?: string
  syncSocket: string
  peerRoot: string
  stableMs?: number
  maxChannels?: number
  bufferBytes?: number
  retryMinMs: number
  retryMaxMs: number
  deadMs: number
  statusMs: number
  /** How long a Proxmox guest power reading is reused (default 60 s). */
  powerCacheMs?: number
  /** A reading older than this no longer says a guest is off, when reads keep failing. */
  powerStaleMs?: number
  /** Timeout for one guest power reading (default 10 s). */
  powerTimeoutMs?: number
  /** How long a dropped link, or a machine just read as started, may take to connect before its row reads as down (default 2 min). */
  linkSettleMs?: number
  statusUrl: string
}

/** Literal LAN addresses only: no DNS rebinding, wildcard, public IPv4 or IPv6. */
export function lanAddress(address: string): boolean {
  if (isIP(address) !== 4) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

const WAN_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** Explicit WAN peer endpoint: LAN/loopback (e.g. cloudflared access tcp), CGNAT 100.64/10, or lowercase DNS hostname. */
export function wanAddress(address: string): boolean {
  if (lanAddress(address)) return true
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 100 && b >= 64 && b <= 127
  }
  return address.length <= 253 && WAN_HOSTNAME.test(address)
}
export function localAddress(address: string): boolean {
  return (
    lanAddress(address) &&
    Object.values(networkInterfaces())
      .flat()
      .some((entry) => entry?.address === address)
  )
}

export function fleetFile(env: NodeJS.ProcessEnv): string {
  return (
    env.AICO_FLEET_CONFIG ||
    join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'aico', 'fleet.json')
  )
}

/** Configuration is deployment data. Absence leaves a standalone machine. */
export function readSettings(env: NodeJS.ProcessEnv, controlSocket: string): FleetSettings | null {
  let raw: string
  try {
    raw = readFileSync(fleetFile(env), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const value = JSON.parse(raw) as FleetSettings
  const endpoint = (e: Endpoint, wan = false) =>
    e &&
    (wan ? wanAddress(e.address) : lanAddress(e.address)) &&
    Number.isInteger(e.port) &&
    e.port > 0 &&
    e.port <= 65535
  if (
    !endpoint(value.listen) ||
    !Array.isArray(value.peers) ||
    value.peers.some(
      (peer) =>
        (peer.wan !== undefined && typeof peer.wan !== 'boolean') ||
        !endpoint(peer.endpoint, peer.wan === true),
    )
  )
    throw new Error(
      'Fleet endpoints must be literal LAN addresses (or explicit wan peer addresses)',
    )
  // At boot the network can come up after the service: a retry fixes this one, unlike the error above.
  if (!localAddress(value.listen.address))
    throw new Error(
      `Waiting for this machine's LAN address ${value.listen.address}: it isn't assigned yet`,
    )
  if (value.proxmox !== undefined && typeof value.proxmox !== 'boolean')
    throw new Error('Fleet proxmox must be true or false')
  if (
    value.teamHub !== undefined &&
    !value.peers.some((p) => p.name === value.teamHub && p.peerHub && p.wan)
  )
    throw new Error('Team hub must name a configured WAN peer hub')
  const peerRoot = join(
    env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`,
    'aico',
    'fleet',
  )
  if (value.peerRoot !== peerRoot)
    throw new Error('Fleet proxies must use the Aico fleet runtime directory')
  const machine = machineName(hostname())
  if (value.machine !== machine)
    throw new Error('Fleet machine must be this machine’s lower-cased short hostname')
  if (!value.stateDir || !value.allowlist || !value.syncSocket || !value.peerRoot)
    throw new Error('Fleet paths are required')
  if (value.mode !== undefined && value.mode !== 'full' && value.mode !== 'worker')
    throw new Error('Fleet mode must be full or worker')
  const label = /^[a-z0-9][a-z0-9._-]{0,62}$/
  if (
    [value.hardware, ...value.peers.map((peer) => peer.hardware)].some(
      (name) => name !== undefined && (typeof name !== 'string' || !label.test(name)),
    )
  )
    throw new Error('Fleet hardware labels must be short lower-case names')
  if (
    value.peers.some(
      (peer) =>
        (peer.peerHub !== undefined && typeof peer.peerHub !== 'boolean') ||
        (peer.personal !== undefined && typeof peer.personal !== 'boolean'),
    )
  )
    throw new Error('Fleet peer peerHub and personal flags must be true or false')
  if (
    value.peers.some(
      (peer) =>
        peer.syncUsers !== undefined &&
        (!peer.peerHub ||
          !Array.isArray(peer.syncUsers) ||
          peer.syncUsers.some(
            (email) => typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
          )),
    )
  )
    throw new Error('Fleet syncUsers must be collaborator emails on a peer hub')
  if (
    value.peers.some(
      (peer) =>
        peer.dial !== undefined && (!peer.wan || !peer.peerHub || typeof peer.dial !== 'boolean'),
    )
  )
    throw new Error('Fleet dial must be true or false on a WAN peer hub')
  if (
    value.peers.some(
      (peer) =>
        peer.databases !== undefined &&
        (!Array.isArray(peer.databases) ||
          peer.databases.some(
            (db) =>
              typeof db !== 'string' || !(FLEET_SYNC_DATABASES as readonly string[]).includes(db),
          )),
    )
  )
    throw new Error('Fleet peer databases must be a list of web, notes, or notify')
  if (
    value.peers.some(
      (peer) =>
        peer.tools !== undefined &&
        (!Array.isArray(peer.tools) ||
          peer.tools.some(
            (tool) => typeof tool !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(tool),
          )),
    )
  )
    throw new Error('Invalid fleet tool grants')
  if (
    [value.retryMinMs, value.retryMaxMs, value.deadMs, value.statusMs].some(
      (n) => !Number.isSafeInteger(n) || n <= 0,
    ) ||
    value.retryMaxMs < value.retryMinMs
  )
    throw new Error('Fleet retry, silence and Status intervals must be positive')
  for (const key of [
    'stableMs',
    'maxChannels',
    'bufferBytes',
    'powerCacheMs',
    'powerStaleMs',
    'powerTimeoutMs',
    'linkSettleMs',
  ] as const) {
    const n = value[key]
    if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0))
      throw new Error(`Invalid fleet ${key}`)
  }
  const status = new URL(value.statusUrl)
  if (status.protocol !== 'http:' || status.hostname !== '127.0.0.1')
    throw new Error('Fleet Status writer must use loopback HTTP')
  return { ...value, controlSocket }
}

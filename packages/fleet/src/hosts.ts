// The hosts registry (docs/plans/remote-hosts.md "Hosts registry"):
// `~/.config/tether/hosts.json` lists the remote Tethers this hub federates
// with their placement and power settings. It is data, validated here; a
// missing file means no peers, which is exactly a standalone Tether.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'

export interface HostEntry {
  /** Registry name: the `host` field on descriptors and the link unit's instance. */
  name: string
  /** An ssh Host alias (never an address). */
  ssh: string
  /** The remote Tether's control socket. */
  socket: string
  /** The remote Aico's sync socket (`$XDG_RUNTIME_DIR/aico/sync.sock` there), forwarded to
   * `<peerDir>/sync.sock` by the fleet link; null: this host does not sync. */
  sync: string | null
  /** The command that powers the host on: run by a create, never by the link. */
  wake: string[] | null
  /** The command that powers the host off (the Hosts panel's power control). */
  sleep: string[] | null
  /** A read-only command that says whether the host is powered on, e.g.
   * `st vm status 200`; asked only while the link is down. */
  status: string[] | null
  /** What in `status`'s output means powered off (a regular expression). */
  statusOff: string
  /** URLs a create checks on the host before it is sent there (forwarded
   * health routes), e.g. `http://127.0.0.1:3002/api/health`. */
  health: string[]
  /** How long a create waits for the host to come up and answer. */
  wakeTimeoutSec: number
  /** The remote Tether's state directory, when it is not `~/.local/state/tether`. */
  stateDir: string | null
  /** Minutes a powered-on host with a `sleep` command may sit with no sessions before the hub
   * powers it off (src/hub/idle-off.ts); 0 keeps it on. */
  idleOffMin: number
  /** Independent collaborator hub (symmetric peer-to-peer federation): never auto-updated by this hub. */
  peerHub?: boolean
}

export interface HostsLoad {
  hosts: HostEntry[]
  /** One plain line per entry (or the file) that was not usable. */
  errors: string[]
  /** False when the file as a whole could not be read or parsed (often a
   * half-written save): the hub then keeps the hosts it already has. */
  readable: boolean
  /** Names of entries that are listed but not usable right now: the hub keeps
   * a running peer of that name instead of dropping it. */
  held: string[]
  /** There was no file (no hosts, though maybe only for a moment). */
  missing?: boolean
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
/** `local` is this computer and `auto` asks placement to pick a host. */
const RESERVED = new Set(['local', 'auto'])
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const FIELDS = new Set([
  'name',
  'ssh',
  'socket',
  'sync',
  'wake',
  'sleep',
  'status',
  'statusOff',
  'health',
  'wakeTimeoutSec',
  'stateDir',
  'idleOffMin',
  'forwards',
  'peerHub',
])
/** A loopback URL on the host: safe to pass through the remote shell unquoted. */
const HEALTH_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}(\/[A-Za-z0-9._~/-]*)?$/
export const DEFAULT_WAKE_TIMEOUT_SEC = 240
/** The plan's rule (docs/plans/remote-hosts.md "Power"): 15 idle minutes. */
export const DEFAULT_IDLE_OFF_MIN = 15
/** How `st vm status` says a VM is off ("VM 200 (agent-work): stopped | …"). */
export const DEFAULT_STATUS_OFF = '\\bstopped\\b'
/** sockaddr_un's sun_path limit, less the terminating NUL. */
const MAX_SOCKET_BYTES = 107

/** `$TETHER_HOSTS_FILE`, else `$XDG_CONFIG_HOME/tether/hosts.json`. */
export function hostsFilePath(env: NodeJS.ProcessEnv): string {
  if (env.TETHER_HOSTS_FILE) return env.TETHER_HOSTS_FILE
  const configRoot = env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), '.config')
  return join(configRoot, 'tether', 'hosts.json')
}

/** `$XDG_RUNTIME_DIR/aico/fleet/<name>`: the link’s local proxy sockets. */
export function peerDir(env: NodeJS.ProcessEnv, uid: number | undefined, name: string): string {
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid ?? process.getuid?.() ?? 0}`
  return join(runtime, 'aico', 'fleet', name)
}

function absolutePath(value: unknown): string | null {
  if (typeof value !== 'string' || !isAbsolute(value) || normalize(value) !== value) return null
  return /[\s\0]/.test(value) ? null : value
}

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

/** An optional argv list: null when absent, false when malformed. */
function argv(value: unknown): string[] | null | false {
  if (value === undefined || value === null) return null
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((arg) => typeof arg !== 'string' || !arg || arg.includes('\0'))
  )
    return false
  return value as string[]
}

/** An entry's name when it is a valid one, so a bad entry can still hold its peer. */
function entryName(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const name = (value as Record<string, unknown>).name
  return typeof name === 'string' && NAME.test(name) && !RESERVED.has(name) ? name : null
}

/** One entry, or why it is not usable. Unknown fields are ignored (a newer
 * Tether's fields must not drop the host from an older one): see `unknownFields`. */
function parseEntry(value: unknown, index: number): HostEntry | string {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return `entry ${index} is not an object`
  const raw = value as Record<string, unknown>
  const { name, ssh } = raw
  if (typeof name !== 'string' || !NAME.test(name) || RESERVED.has(name))
    return `entry ${index}: name must be 1-32 of a-z, 0-9, '-', and not local or auto`
  if (typeof ssh !== 'string' || !ALIAS.test(ssh) || IPV4.test(ssh))
    return `${name}: ssh must be an ssh Host alias, not an address`
  const socket = absolutePath(raw.socket)
  if (!socket || Buffer.byteLength(socket) > MAX_SOCKET_BYTES)
    return `${name}: socket must be an absolute path`
  let sync: string | null = null
  if (raw.sync !== undefined && raw.sync !== null) {
    sync = absolutePath(raw.sync)
    if (!sync || Buffer.byteLength(sync) > MAX_SOCKET_BYTES)
      return `${name}: sync must be an absolute path`
  }
  const wake = argv(raw.wake)
  if (wake === false) return `${name}: wake must be a non-empty argv list`
  const sleep = argv(raw.sleep)
  if (sleep === false) return `${name}: sleep must be a non-empty argv list`
  const status = argv(raw.status)
  if (status === false) return `${name}: status must be a non-empty argv list`
  let statusOff = DEFAULT_STATUS_OFF
  if (raw.statusOff !== undefined) {
    if (typeof raw.statusOff !== 'string' || !raw.statusOff || !compiles(raw.statusOff))
      return `${name}: statusOff must be a regular expression`
    statusOff = raw.statusOff
  }
  let health: string[] = []
  if (raw.health !== undefined) {
    if (
      !Array.isArray(raw.health) ||
      raw.health.some((url) => typeof url !== 'string' || !HEALTH_URL.test(url))
    )
      return `${name}: health must be a list of http://127.0.0.1:<port>/<path> URLs`
    health = [...new Set(raw.health as string[])]
  }
  let wakeTimeoutSec = DEFAULT_WAKE_TIMEOUT_SEC
  if (raw.wakeTimeoutSec !== undefined) {
    const value = raw.wakeTimeoutSec
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > 1_800)
      return `${name}: wakeTimeoutSec must be whole seconds, 10-1800`
    wakeTimeoutSec = value
  }
  let stateDir: string | null = null
  if (raw.stateDir !== undefined && raw.stateDir !== null) {
    stateDir = absolutePath(raw.stateDir)
    if (!stateDir) return `${name}: stateDir must be an absolute path`
  }
  let idleOffMin = DEFAULT_IDLE_OFF_MIN
  if (raw.idleOffMin !== undefined) {
    const value = raw.idleOffMin
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1_440)
      return `${name}: idleOffMin must be whole minutes, 0-1440 (0 keeps the host on)`
    idleOffMin = value
  }
  if (raw.forwards !== undefined && !forwardPorts(raw.forwards))
    return `${name}: forwards must be a list of ports 1-65535`
  if (raw.peerHub !== undefined && typeof raw.peerHub !== 'boolean')
    return `${name}: peerHub must be true or false`
  return {
    name,
    ssh,
    socket,
    sync,
    wake,
    sleep,
    status,
    statusOff,
    health,
    wakeTimeoutSec,
    stateDir,
    idleOffMin,
    ...(raw.peerHub === true ? { peerHub: true } : {}),
  }
}

/** A `forwards` list of loopback ports, or null when it is malformed. */
function forwardPorts(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  const ports = value.filter(
    (port): port is number =>
      typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535,
  )
  return ports.length === value.length ? [...new Set(ports)] : null
}

/** The ports this machine lends to `host` (`forwards` in its hosts.json entry): the host may reach
 * them on this machine's loopback through the fleet link (packages/fleet/src/fleet.ts). Read from the
 * file on each ask, so an edit takes effect without a restart; none when the file or entry is
 * missing or unusable. */
export function hostForwards(path: string, host: string): number[] {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(value)) return []
    for (const item of value) {
      const raw = item as Record<string, unknown> | null
      if (raw?.name === host) return forwardPorts(raw.forwards ?? []) ?? []
    }
  } catch {
    // A missing or half-written file lends nothing.
  }
  return []
}

function unknownFields(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.keys(value).filter((key) => !FIELDS.has(key))
}

/** Validate the registry's JSON text. Bad entries are skipped with a reason
 * (their names are `held`); a duplicate name keeps the first entry. */
export function parseHosts(text: string): HostsLoad {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { hosts: [], errors: ['hosts.json is not valid JSON'], readable: false, held: [] }
  }
  if (!Array.isArray(value))
    return { hosts: [], errors: ['hosts.json must be a list'], readable: false, held: [] }
  const hosts: HostEntry[] = []
  const errors: string[] = []
  const held: string[] = []
  value.forEach((item, index) => {
    const entry = parseEntry(item, index)
    const extra = unknownFields(item)
    if (extra.length)
      errors.push(
        `${entryName(item) ?? `entry ${index}`}: ignoring unknown fields ${extra.join(', ')}`,
      )
    if (typeof entry === 'string') {
      errors.push(entry)
      const name = entryName(item)
      if (name && !held.includes(name)) held.push(name)
    } else if (hosts.some((host) => host.name === entry.name))
      errors.push(`${entry.name}: duplicate name; the first entry is used`)
    else hosts.push(entry)
  })
  return {
    hosts,
    errors,
    readable: true,
    held: held.filter((name) => !hosts.some((host) => host.name === name)),
  }
}

/** Read the registry. A missing file is no hosts and no error. */
export function loadHosts(path: string): HostsLoad {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { hosts: [], errors: [], readable: true, held: [], missing: true }
    return {
      hosts: [],
      errors: [`hosts.json could not be read: ${(error as Error).message}`],
      readable: false,
      held: [],
    }
  }
  return parseHosts(text)
}

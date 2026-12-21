// Public pins and consumed owner approvals. Only the enrollment CLI writes them.
import { createPublicKey } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { writeFileDurable } from '@aico/shared/durable-file'
import { enrollmentCode, publicKeyOf, validName } from './identity'

export type FleetRole = 'full' | 'worker' | 'collaborator'

/** Internal HTTP header bound by Fleet to the TLS-authenticated peer name on forwarded sync channels. */
export const FLEET_PEER_HEADER = 'x-aico-fleet-peer'
export const TEAM_AGENT_ROUTE = '/sync/team-agent'

export interface Pin {
  name: string
  publicKey: string
  role: FleetRole
  /** The receiving guest grants this pinned machine session control as the guest user. */
  manage?: { guest: string; expiresAt: number | null }
}

export const collabGuest = /^collab-[a-z0-9][a-z0-9-]{0,24}$/

function management(value: unknown, role: FleetRole, name: string): Pin['manage'] {
  if (value === undefined) return undefined
  if (role !== 'collaborator' || !value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid guest management grant')
  const { guest, expiresAt } = value as Record<string, unknown>
  if (
    Object.keys(value).length !== 2 ||
    typeof guest !== 'string' ||
    guest === name ||
    !collabGuest.test(guest) ||
    (expiresAt !== null &&
      (typeof expiresAt !== 'number' ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= 0 ||
        !Number.isFinite(new Date(expiresAt).getTime())))
  )
    throw new Error('Invalid guest management grant')
  return { guest, expiresAt }
}

export interface PeerRoleContext {
  machine: string
  peers: readonly {
    name: string
    peerHub?: boolean
    wan?: boolean
    personal?: boolean
  }[]
}

/**
 * Effective authorization role for a pinned peer on this machine.
 * Collaborator/WAN/peerHub peers (unless explicitly marked `personal: true`) are
 * always constrained to `'collaborator'`, even if an older allowlist still says `'full'`.
 */
export function effectivePeerRole(
  pin: Pin | undefined,
  settings: PeerRoleContext,
): FleetRole | undefined {
  if (!pin) return undefined
  if (pin.role === 'collaborator') return 'collaborator'
  if (pin.name !== settings.machine) {
    const peer = settings.peers.find((entry) => entry.name === pin.name)
    if (peer && (peer.peerHub === true || peer.wan === true) && peer.personal !== true) {
      return 'collaborator'
    }
  }
  return pin.role
}
export interface Allowlist {
  pins: Pin[]
  usedAskIds: string[]
}
export function parsePins(value: unknown): Pin[] {
  if (!Array.isArray(value)) throw new Error('Fleet pins must be a list')
  const names = new Set<string>()
  const keys = new Set<string>()
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid fleet pin')
    const { name, publicKey, role, manage } = entry as Record<string, unknown>
    if (
      typeof name !== 'string' ||
      !validName(name) ||
      typeof publicKey !== 'string' ||
      (role !== 'full' && role !== 'worker' && role !== 'collaborator')
    )
      throw new Error('Invalid fleet pin or role')
    if (
      publicKeyOf(
        createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }),
      ) !== publicKey
    )
      throw new Error('Invalid fleet public key')
    if (names.has(name) || keys.has(publicKey)) throw new Error('Duplicate fleet identity')
    names.add(name)
    keys.add(publicKey)
    const grant = management(manage, role, name)
    return { name, publicKey, role, ...(grant && { manage: grant }) }
  })
}
export function parseAllowlist(value: unknown): Allowlist {
  const list = value as Allowlist | null
  if (
    !list ||
    !Array.isArray(list.usedAskIds) ||
    list.usedAskIds.some((id) => typeof id !== 'string' || !id) ||
    new Set(list.usedAskIds).size !== list.usedAskIds.length
  )
    throw new Error('Fleet allowlist requires used approval ids')
  return { pins: parsePins(list.pins), usedAskIds: [...list.usedAskIds] }
}
function checkedStat(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022)
    throw new Error('Fleet allowlist must be root-owned and not writable by other users')
  return stat
}
export function readAllowlist(path: string): Allowlist {
  checkedStat(path)
  return parseAllowlist(JSON.parse(readFileSync(path, 'utf8')))
}
export function readPins(path: string): Pin[] {
  return readAllowlist(path).pins
}
/** Frames use memory; the existing Status interval checks for file replacement.
 * An invalid or missing replacement revokes cached trust until it is repaired. */
export class PinCache {
  private stamp = ''
  private pins: Pin[] = []
  constructor(
    private readonly path: string,
    private readonly read = readPins,
    private readonly stat = checkedStat,
  ) {}
  get = (): Pin[] => this.pins
  refresh(): void {
    try {
      const stat = this.stat(this.path)
      const stamp = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}:${stat.mode}`
      if (stamp === this.stamp) return
      this.pins = this.read(this.path)
      this.stamp = stamp
    } catch (error) {
      this.stamp = ''
      this.pins = []
      throw error
    }
  }
}
/** Approval ids survive revocation: an old yes cannot re-enroll a removed key. */
export function addApprovedPin(list: Allowlist, pin: Pin, askId: string): Allowlist {
  if (!askId || list.usedAskIds.includes(askId)) throw new Error('Owner approval was already used')
  const current = list.pins.find((entry) => entry.name === pin.name)
  if (current && current.publicKey !== pin.publicKey)
    throw new Error('Revoke the old key before enrolling a replacement')
  return parseAllowlist({
    pins: [...list.pins.filter((entry) => entry.name !== pin.name), pin],
    usedAskIds: [...list.usedAskIds, askId],
  })
}
export function approvePin(path: string, pin: Pin, code: string, askId: string): void {
  if (process.getuid?.() !== 0) throw new Error('Fleet approval requires root')
  if (enrollmentCode(pin.name, pin.publicKey) !== code)
    throw new Error('Enrollment code does not match')
  const next = addApprovedPin(readAllowlist(path), pin, askId)
  // Root's umask must not lock the running Tether user out of all peers.
  const mode = checkedStat(path).mode & 0o644
  writeFileDurable(path, `${JSON.stringify(next, null, 2)}\n`, { mode, exactMode: true })
}

// UI-first Collaborator Invites, Permissions & Peer Hub Onboarding.
//
// Admin (owner) routes:
//   GET    /api/collab                  users, invites, projects, hub identity, CF status
//   POST   /api/collab/invites          create invite + grant immediate browser access + sync CF
//   PATCH  /api/collab/users/:email     live-edit collaborator permissions / role
//   DELETE /api/collab/users/:email     revoke collaborator (users.json, CF policy, fleet pin)
//   DELETE /api/collab/invites/:id      revoke an invite
//   POST   /api/collab/invites/:id/approve  1-click Approve & Pair an enrolled peer hub
//
// Collaborator invite routes (verified Gmail matching invite.email, or owner):
//   GET    /api/invites/:id             onboarding status, granted projects, setup state
//   POST   /api/invites/:id/setup       choose OS/VM/device/domain -> tailored Agent Prompt
//   GET    /api/invites/:id/bundle      authenticated no-store download of join bundle JSON
//   POST   /api/invites/:id/enroll      submit peer Ed25519 enrollment string -> awaits owner Approve

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { collabGuest } from '@aico/fleet/trust'
import type { Registry } from '@aico/tasks'
import type { CollabCloudflareClient } from './collab-cloudflare'
import {
  checkPeerOperations,
  collabReleaseStatus,
  collabReleaseStatusWithLiveOp,
  dispatchCollabReleaseOp,
  dispatchPeerReleaseUpdate,
  type LinkedPeersResponse,
  listLinkedPeerReleases,
  type SyncPeerLike,
  type SystemdRunner,
  setAicoReleaseMode,
  type TetherHostLike,
  wakeQueuedCollabInstall,
} from './collab-release'
import {
  type CollabStateSync,
  type CollabStateSyncConfigPatch,
  type CollabStateSyncStatus,
  DEFAULT_AGE_KEY_LOGIN_NAME,
  DEFAULT_PAT_LOGIN_NAME,
  DEFAULT_STATE_BRANCH,
  DEFAULT_SYNC_INTERVAL_SECONDS,
  normalizePersonId,
} from './collab-state-sync'
import type { CollabInviteRow, WebStore } from './db'
import { guestReleaseReader, registerGuestReleases } from './guest-releases'
import { objectBody, optionalString, RAW, type Router, requiredString, sendJson } from './http'
import type { SharingRoster } from './machine-sharing'
import { registerMaintenance } from './maintenance'
import { baseDomainFromHost, normalizeSlug } from './previews'
import type { ControlDescriptor, SessionControl } from './session-control'
import { HttpError } from './tether'
import {
  isPersonalWorkstationHost,
  isSessionVisibility,
  PERSONAL_WORKSTATION_HOSTS,
  type RequestUser,
  type ResolvedUserPermissions,
  resolvePermissions,
  type SessionVisibility,
  saveUsersConfig,
  type UserDirectory,
  type UserPermissions,
  type UserRecord,
  type UserRole,
} from './users'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const ED25519_PUB_PATTERN = /^[A-Za-z0-9+/=]{40,120}$/
const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000
const WAN_FORWARDER_PORT_MIN = 17449
const WAN_FORWARDER_PORT_MAX = 17499

/**
 * Explicit least-privilege defaults applied when an owner creates a new collaborator invite
 * without passing an explicit `permissions` object. Omitted/corrupt stored records always
 * fail closed via `resolvePermissions` (`false` / `'hidden'` / `[]`).
 */
const DEFAULT_COLLAB_INVITE_PERMISSIONS: ResolvedUserPermissions = Object.freeze({
  projects: [],
  hosts: [],
  interactiveTerminals: false,
  managePreviews: false,
  linkPeerHub: true,
  viewChanges: true,
  reviewChanges: true,
  yourSessions: 'hidden',
  yourSessionsByProject: Object.freeze({}),
})

type OnboardingOs = 'macos' | 'linux' | 'windows'
type OnboardingVmMode = 'fresh_vm' | 'existing_vm' | 'direct'

export interface HubFleetIdentity {
  name: string
  role: 'full' | 'worker' | 'collaborator'
  publicKey: string
  code?: string
}

export interface CollabRouteOptions {
  readGuestSnapshot?: (host: string) => Promise<unknown>
  readGuestTools?: () => Promise<string[]>
  addReports?: (linked: LinkedPeersResponse) => void
  store: WebStore
  users: UserDirectory
  usersFile: string
  registry: Registry
  hostName: string
  publicHost: string | null
  accessTeamDomain: string | null
  accessAudiences?: Readonly<Record<string, string>>
  sessionControl?: SessionControl
  onSessionControlChanged?: (email: string, id: string) => void
  onMachineSharingChanged?: (email: string, host: string, project: string) => void
  cloudflare: CollabCloudflareClient
  fleetAllowlistPath?: string
  fleetConfigPath?: string
  /** Optional home directory override for release state/pin paths (tests). */
  homeDir?: string
  /** Optional Aico state/data dir for read-only team baseline receipt inspection. */
  dataDir?: string
  /** True when this hub runs as a standby (AICO_PRIMARY_HOST). */
  standby?: boolean
  /** Optional hosts.json path for linked peer release resolution. */
  hostsFile?: string
  /** Optional Tether client for live local busy-session counts and federated host state. */
  tether?: {
    listSessions(): Promise<ControlDescriptor[]>
    hosts(): Promise<TetherHostLike[]>
    hostRoster?(options?: { machineFingerprints?: boolean }): Promise<SharingRoster>
  }
  /** Optional SyncLoop view for linked peer release snapshots. */
  syncLoop?: { status(): SyncPeerLike[] }
  /** Optional installed commit override (tests/production). */
  installedCommit?: string | null
  /** Optional trusted updater path override (tests). */
  updaterPath?: string
  /** Optional trusted peer-release.sh path override (tests). */
  peerReleaseScriptPath?: string
  /** Optional injectable systemd-run runner (tests). */
  runSystemd?: SystemdRunner
  /** Optional injectable unit-liveness check (tests). */
  isUnitActive?: (unit: string) => Promise<boolean>
  /** Optional callback fired when local release mode/pin/op changes (e.g. invalidate hello snapshot cache). */
  onReleaseChanged?: () => void
  /** Optional Option 2 private `aico-collab-state` syncer for owner status/config endpoints. */
  collabStateSync?: CollabStateSync
  /** Optional reader for this hub's public Ed25519 fleet identity. */
  readHubIdentity?: () => Promise<HubFleetIdentity | null> | HubFleetIdentity | null
  /** Optional callback fired when a user's permissions change or access is revoked (e.g. close active terminal sockets). */
  onUserChanged?: (email: string) => void
  now?: () => number
}

interface CollabInviteView {
  id: string
  email: string
  name: string
  role: UserRole
  permissions: UserPermissions
  deviceSlug: string | null
  domainMode: 'host' | 'custom'
  customDomain: string | null
  peerHostname: string | null
  fleetHostname: string | null
  previewHostname: string | null
  tunnelProvisioned: boolean
  accessAud: string | null
  status: CollabInviteRow['status']
  expired: boolean
  enrolledOs: string | null
  enrolledVmMode: string | null
  enrolledDevice: string | null
  enrolledPublicKey: string | null
  enrolledCode: string | null
  inviteUrl: string
  createdByEmail: string | null
  createdAt: string
  expiresAt: string
  updatedAt: string
}

function parseInvitePermissions(row: CollabInviteRow): ResolvedUserPermissions {
  try {
    return resolvePermissions(
      row.role,
      JSON.parse(row.permissions_json) as Partial<UserPermissions>,
    )
  } catch {
    return resolvePermissions(row.role)
  }
}

function parsePermissionsInput(
  role: UserRole,
  raw: unknown,
  base?: ResolvedUserPermissions,
): ResolvedUserPermissions {
  if (role === 'owner' || raw === undefined || raw === null) return resolvePermissions(role, base)
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(422, 'permissions must be an object')
  }
  const obj = raw as Record<string, unknown>
  let projects: 'all' | string[] = base ? base.projects : []
  if (obj.projects !== undefined) {
    if (obj.projects === 'all') {
      projects = 'all'
    } else {
      if (!Array.isArray(obj.projects)) {
        throw new HttpError(422, 'permissions.projects must be "all" or an array of project ids')
      }
      projects = []
      for (const item of obj.projects) {
        if (typeof item !== 'string' || !PROJECT_ID_PATTERN.test(item.trim().toLowerCase())) {
          throw new HttpError(422, `Invalid project id "${String(item)}"`)
        }
        projects.push(item.trim().toLowerCase())
      }
    }
  }
  let hosts: 'all' | string[] = base ? base.hosts : []
  if (obj.hosts !== undefined) {
    if (obj.hosts === 'all') {
      hosts = 'all'
    } else {
      if (!Array.isArray(obj.hosts)) {
        throw new HttpError(422, 'permissions.hosts must be "all" or an array of host names')
      }
      hosts = []
      for (const item of obj.hosts) {
        if (typeof item !== 'string' || !HOST_NAME_PATTERN.test(item.trim().toLowerCase())) {
          throw new HttpError(422, `Invalid host "${String(item)}"`)
        }
        hosts.push(item.trim().toLowerCase())
      }
    }
  }
  const flag = (
    key:
      | 'interactiveTerminals'
      | 'managePreviews'
      | 'linkPeerHub'
      | 'viewChanges'
      | 'reviewChanges',
  ): boolean => {
    const val = obj[key]
    if (val === undefined) return base ? base[key] : false
    if (typeof val !== 'boolean') throw new HttpError(422, `permissions.${key} must be boolean`)
    return val
  }
  let yourSessions: SessionVisibility = base ? base.yourSessions : 'hidden'
  if (obj.yourSessions !== undefined) {
    if (!isSessionVisibility(obj.yourSessions)) {
      throw new HttpError(422, 'permissions.yourSessions must be "hidden", "watch", or "join"')
    }
    yourSessions = obj.yourSessions
  }
  let yourSessionsByProject: Record<string, SessionVisibility> = base
    ? { ...base.yourSessionsByProject }
    : {}
  if (obj.yourSessionsByProject !== undefined) {
    if (
      !obj.yourSessionsByProject ||
      typeof obj.yourSessionsByProject !== 'object' ||
      Array.isArray(obj.yourSessionsByProject)
    ) {
      throw new HttpError(422, 'permissions.yourSessionsByProject must be an object')
    }
    yourSessionsByProject = {}
    for (const [proj, vis] of Object.entries(
      obj.yourSessionsByProject as Record<string, unknown>,
    )) {
      const normalized = proj.trim().toLowerCase()
      if (!PROJECT_ID_PATTERN.test(normalized)) {
        throw new HttpError(422, `Invalid project id "${proj}" in yourSessionsByProject`)
      }
      if (vis === null) continue
      if (!isSessionVisibility(vis)) {
        throw new HttpError(
          422,
          `permissions.yourSessionsByProject.${proj} must be "hidden", "watch", or "join"`,
        )
      }
      yourSessionsByProject[normalized] = vis
    }
  }
  return resolvePermissions(role, {
    projects,
    hosts,
    interactiveTerminals: flag('interactiveTerminals'),
    managePreviews: flag('managePreviews'),
    linkPeerHub: flag('linkPeerHub'),
    viewChanges: flag('viewChanges'),
    reviewChanges: flag('reviewChanges'),
    yourSessions,
    yourSessionsByProject,
  })
}

function hubBaseUrl(publicHost: string | null): string {
  return publicHost ? `https://${publicHost}` : 'http://127.0.0.1:3002'
}

function hubFleetHostname(publicHost: string | null, hostName: string): string | null {
  const domain = baseDomainFromHost(publicHost)
  if (!domain) return null
  const suffix = hostName.replace(/^collab-/, '')
  return `fleet-${normalizeSlug(suffix, 36)}.${domain}`
}

function suggestDeviceSlug(name: string, deviceHint?: string | null): string {
  if (deviceHint?.trim()) {
    return normalizeSlug(deviceHint.replace(/^collab-/i, ''), 28)
  }
  const first = normalizeSlug(name.split(/\s+/)[0] || 'member', 14)
  return `${first}-dev`
}

function toInviteView(
  row: CollabInviteRow,
  publicHost: string | null,
  nowMs: number,
  livePermissions?: UserPermissions,
): CollabInviteView {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    permissions: livePermissions ?? parseInvitePermissions(row),
    deviceSlug: row.device_slug,
    domainMode: row.domain_mode,
    customDomain: row.custom_domain,
    peerHostname: row.peer_hostname,
    fleetHostname: row.fleet_hostname,
    previewHostname: row.preview_hostname,
    tunnelProvisioned: Boolean(row.tunnel_id),
    accessAud: row.access_aud,
    status: row.status,
    expired: Date.parse(row.expires_at) < nowMs,
    enrolledOs: row.enrolled_os,
    enrolledVmMode: row.enrolled_vm_mode,
    enrolledDevice: row.enrolled_device,
    enrolledPublicKey: row.enrolled_public_key,
    enrolledCode: row.enrolled_code,
    inviteUrl: `${hubBaseUrl(publicHost)}/invite?id=${encodeURIComponent(row.id)}`,
    createdByEmail: row.created_by_email,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  }
}

/** Build a tailored, copy-paste-ready setup prompt for the collaborator's own coding agent. */
function buildAgentSetupPrompt(input: {
  invite: CollabInviteView
  hubUrl: string
  hubName: string
  hubFleetHost: string | null
  hubPublicKey: string | null
  os: OnboardingOs
  vmMode: OnboardingVmMode
  deviceSlug: string
  domainMode: 'host' | 'custom'
  customDomain: string | null
  projects: { id: string; name: string; repoUrl?: string | null }[]
  bundleFilename: string
  bundleAvailable: boolean
}): string {
  const peerName = `collab-${input.deviceSlug}`
  const osLabel = input.os === 'macos' ? 'macOS' : input.os === 'windows' ? 'Windows' : 'Linux'
  const freshMac = input.os === 'macos' && input.vmMode === 'fresh_vm'
  const canPair = input.hubName.startsWith('collab-') && input.hubPublicKey && input.hubFleetHost
  const vmPlan =
    input.os === 'macos'
      ? input.vmMode === 'existing_vm'
        ? `Use my existing Linux VM on macOS (ask me which VM/SSH host if not obvious), verify Ubuntu/Debian with systemd + Node 22 + tmux, and keep my macOS home directory unmounted/isolated.`
        : `Check for Git, Node 22+ and Lima on the Mac (brew install lima node). The join script creates the isolated Ubuntu VM "${peerName}" with no host mounts or SSH agent forwarding.`
      : input.os === 'windows'
        ? input.vmMode === 'existing_vm'
          ? `Use my existing WSL2 / Linux VM (verify systemd=true in /etc/wsl.conf, Node 22+, tmux) and isolate collab work under ~/workspaces/projects.`
          : `Set up a fresh Ubuntu 24.04 WSL2 distro (or Hyper-V Linux VM) named "${peerName}" with systemd enabled, Node 22+, tmux, caddy, and cloudflared.`
        : input.vmMode === 'fresh_vm'
          ? `Provision a fresh isolated Ubuntu 24.04 Linux VM named "${peerName}" (Proxmox, multipass, or libvirt) with Node 22+, tmux, caddy, and cloudflared.`
          : input.vmMode === 'existing_vm'
            ? `Use my existing Linux VM (verify systemd, Node 22+, tmux, caddy, cloudflared) and set its hostname to "${peerName}".`
            : `Install directly on this Linux host under user-level systemd (verify Node 22+, tmux, caddy, cloudflared).`

  const domainNote =
    input.domainMode === 'custom'
      ? `I am bringing my own domain/Cloudflare tunnel (${input.customDomain || 'confirm the domain'}). Use manual setup for my hostname, tunnel and Cloudflare Access audience. Do not print credentials.`
      : input.bundleAvailable
        ? `Use the downloaded file without displaying or committing its contents. ${freshMac ? 'Run this in the checkout on the Mac. The script copies the committed source and bundle into the VM.' : 'Transfer the file privately into the Linux environment first and use its path there.'} Run ./scripts/collab-join.sh --bundle ~/Downloads/${input.bundleFilename}`
        : `My hub hostname will be https://${input.invite.peerHostname || `${peerName}.summitflow.dev`}. Ask me for the Cloudflare Tunnel token from the hub admin if ~/Downloads/${input.bundleFilename} is not present.`

  const projectLines =
    input.projects.length > 0
      ? input.projects
          .map((p) => `- ${p.name} (id: ${p.id}${p.repoUrl ? `, repo: ${p.repoUrl}` : ''})`)
          .join('\n')
      : '- Ask me which project repos to clone into ~/workspaces/projects/'

  return [
    `Set up my independent Collab Aico peer hub ("${peerName}") to collaborate with ${input.hubName} (${input.hubUrl}).`,
    ``,
    `My environment: ${osLabel} (${input.vmMode.replace('_', ' ')}).`,
    ``,
    `Steps to complete:`,
    `1. VM / host prep: ${vmPlan}`,
    `2. Use the agreed Aico checkout ${freshMac ? 'on the Mac, outside the VM' : 'inside Linux'}. ${input.bundleAvailable ? 'Run scripts/collab-join.sh from the repository root with the saved bundle.' : 'Follow the manual setup. Do not run scripts/collab-join.sh without a join bundle.'}`,
    `3. Domain & tunnel config: ${domainNote}`,
    `4. Register these shared projects in Aico (aico projects register ...):`,
    projectLines,
    `5. Keep my personal AI subscriptions (Claude, Codex, Antigravity, Gemini) strictly local inside this environment (localOnly: true — never replicate them).`,
    canPair
      ? `6. Paste the aico-peer:... output from collab-join.sh back into ${input.invite.inviteUrl} for approval. Verify connectivity separately.`
      : '6. Open http://localhost:3002 for local work. Use the original shared workspace in the browser for collaboration. This hub does not pair with the VM.',
    ...(canPair
      ? [
          ``,
          `Reference (remote hub to peer with):`,
          `- Hub: ${input.hubName} (${input.hubUrl})`,
          `- Fleet endpoint: ${input.hubFleetHost} (via local cloudflared access tcp forwarder)`,
          `- Remote Ed25519 public key: ${input.hubPublicKey}`,
        ]
      : []),
  ].join('\n')
}

function decodePairingPayload(raw: string): {
  deviceSlug: string
  publicKey: string
  dial?: boolean
  code?: string
  os?: string
  vmMode?: string
  customDomain?: string
} {
  const trimmed = raw.trim()
  const encoded = trimmed.startsWith('aico-peer:') ? trimmed.slice('aico-peer:'.length) : trimmed
  let parsed: unknown
  try {
    const jsonText = encoded.startsWith('{')
      ? encoded
      : Buffer.from(encoded, 'base64url').toString('utf8')
    parsed = JSON.parse(jsonText)
  } catch {
    throw new HttpError(422, 'Could not decode pairing string (expected aico-peer:... or JSON)')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(422, 'Pairing payload must be an object')
  }
  const obj = parsed as Record<string, unknown>
  const rawName = String(obj.deviceSlug ?? obj.name ?? '').trim()
  const publicKey = String(obj.publicKey ?? '').trim()
  if (!rawName) throw new HttpError(422, 'Pairing payload is missing deviceSlug/name')
  if (!ED25519_PUB_PATTERN.test(publicKey)) {
    throw new HttpError(422, 'Pairing payload has an invalid Ed25519 publicKey')
  }
  const deviceSlug = normalizeSlug(rawName.replace(/^collab-/i, ''), 28)
  return {
    deviceSlug,
    publicKey,
    dial: obj.dial === true,
    code:
      typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim().slice(0, 40) : undefined,
    os: typeof obj.os === 'string' ? obj.os.trim() : undefined,
    vmMode: typeof obj.vmMode === 'string' ? obj.vmMode.trim() : undefined,
    customDomain: typeof obj.customDomain === 'string' ? obj.customDomain.trim() : undefined,
  }
}

function readJsonOr<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  renameSync(tmp, path)
}

function pinFleetPeer(
  allowlistPath: string,
  name: string,
  publicKey: string,
  role: 'collaborator' | 'full' | 'worker' = 'collaborator',
): { pinned: boolean; note: string } {
  try {
    const doc = existsSync(allowlistPath)
      ? JSON.parse(readFileSync(allowlistPath, 'utf8'))
      : { pins: [], usedAskIds: [] }
    if (
      !Array.isArray(doc.pins) ||
      (doc.usedAskIds !== undefined && !Array.isArray(doc.usedAskIds))
    ) {
      throw new Error('Invalid fleet allowlist')
    }
    const pins = [...doc.pins]
    const idx = pins.findIndex((p) => p.name === name)
    if (idx >= 0) {
      const existing = pins[idx]
      if (existing.manage !== undefined)
        return { pinned: false, note: 'The manager key cannot be reused for web sync.' }
      if (existing.publicKey !== publicKey || existing.role !== role)
        throw new Error('Verify the existing Fleet identity before replacing it.')
      // The root-owned allowlist may already have been updated by tether fleet approve.
      return { pinned: true, note: `Verified existing ${role} identity for ${name}` }
    }
    if (pins.some((pin) => pin.publicKey === publicKey))
      throw new Error('This Fleet identity already belongs to another machine.')
    const entry = { name, publicKey, role }
    pins.push(entry)
    writeJsonAtomic(allowlistPath, { usedAskIds: [], ...doc, pins }, 0o644)
    return { pinned: true, note: `Pinned ${name} (${role}) in ${allowlistPath}` }
  } catch (error) {
    return {
      pinned: false,
      note: `Could not approve ${name}. ${(error as Error).message} Use tether fleet enroll and tether fleet approve on the inviting hub, then retry.`,
    }
  }
}

/**
 * Migrate any existing collaborator-associated pins that were saved with role `'full'`
 * down to `'collaborator'` so paired collaborator hubs never retain full fleet authority.
 */
export function reconcileCollaboratorPins(
  allowlistPath: string,
  fleetConfigPath: string,
  store: Pick<WebStore, 'listCollabInvites'>,
  localHostName: string,
): { downgraded: string[] } {
  try {
    if (!existsSync(allowlistPath)) return { downgraded: [] }
    const doc = readJsonOr<{
      pins?: { name: string; publicKey: string; role: string }[]
      usedAskIds?: string[]
    }>(allowlistPath, {})
    if (!Array.isArray(doc.pins) || doc.pins.length === 0) return { downgraded: [] }

    const localLower = localHostName.trim().toLowerCase()
    const collabPeers = new Set<string>()
    for (const inv of store.listCollabInvites()) {
      if (inv.enrolled_device) {
        const peer = `collab-${normalizeSlug(inv.enrolled_device, 28)}`
        if (peer !== localLower) collabPeers.add(peer)
      }
      if (inv.device_slug) {
        const peer = `collab-${normalizeSlug(inv.device_slug, 28)}`
        if (peer !== localLower) collabPeers.add(peer)
      }
    }
    const fleetDoc = readJsonOr<{ peers?: unknown[] }>(fleetConfigPath, {})
    if (Array.isArray(fleetDoc.peers)) {
      for (const rawPeer of fleetDoc.peers) {
        if (!rawPeer || typeof rawPeer !== 'object' || Array.isArray(rawPeer)) continue
        const peer = rawPeer as Record<string, unknown>
        const name = typeof peer.name === 'string' ? peer.name.trim().toLowerCase() : ''
        if (!name || name === localLower || peer.personal === true) continue
        if (peer.peerHub === true || peer.wan === true) collabPeers.add(name)
      }
    }
    if (collabPeers.size === 0) return { downgraded: [] }

    const downgraded: string[] = []
    const nextPins = doc.pins.map((pin) => {
      if (
        pin &&
        typeof pin.name === 'string' &&
        collabPeers.has(pin.name.trim().toLowerCase()) &&
        pin.role !== 'collaborator'
      ) {
        downgraded.push(pin.name)
        return { ...pin, role: 'collaborator' }
      }
      return pin
    })
    if (downgraded.length === 0) return { downgraded: [] }
    writeJsonAtomic(allowlistPath, { ...doc, pins: nextPins }, 0o644)
    return { downgraded }
  } catch {
    return { downgraded: [] }
  }
}

function unpinFleetPeer(allowlistPath: string, name: string): boolean {
  try {
    if (!existsSync(allowlistPath)) return false
    const doc = readJsonOr<{ pins?: { name: string }[] }>(allowlistPath, {})
    if (!Array.isArray(doc.pins)) return false
    const next = doc.pins.filter((p) => p.name !== name)
    if (next.length === doc.pins.length) return false
    writeJsonAtomic(allowlistPath, { ...doc, pins: next }, 0o644)
    return true
  } catch {
    return false
  }
}

export interface FleetForwarderInfo {
  unitName: string
  localPort: number
  tunnelHostname: string
  command: string
  systemdUnit: string
}

export interface UpsertFleetWanPeerResult {
  updated: boolean
  note: string
  localPort?: number
  tunnelHostname?: string
  forwarder?: FleetForwarderInfo
}

function peerEndpointPort(peer: Record<string, unknown>): number | null {
  const endpoint = peer.endpoint
  if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) return null
  const { address, port } = endpoint as Record<string, unknown>
  if (
    address === '127.0.0.1' &&
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= WAN_FORWARDER_PORT_MIN &&
    port <= WAN_FORWARDER_PORT_MAX
  ) {
    return port
  }
  return null
}

function allocateWanForwarderPort(peers: Record<string, unknown>[], peerName: string): number {
  const existing = peers.find((p) => p.name === peerName)
  const existingPort = existing ? peerEndpointPort(existing) : null
  if (existingPort !== null) return existingPort
  const used = new Set<number>()
  for (const peer of peers) {
    if (peer.name === peerName) continue
    const port = peerEndpointPort(peer)
    if (port !== null) used.add(port)
  }
  for (let port = WAN_FORWARDER_PORT_MIN; port <= WAN_FORWARDER_PORT_MAX; port += 1) {
    if (!used.has(port)) return port
  }
  throw new Error(
    `No unused local forwarder port available in ${WAN_FORWARDER_PORT_MIN}..${WAN_FORWARDER_PORT_MAX}`,
  )
}

function buildCloudflaredForwarder(
  peerName: string,
  fleetHostname: string,
  localPort: number,
): FleetForwarderInfo {
  const unitName = `cloudflared-fleet-${normalizeSlug(peerName, 36)}.service`
  const command = `cloudflared access tcp --hostname ${fleetHostname} --url 127.0.0.1:${localPort}`
  const systemdUnit = [
    '[Unit]',
    `Description=cloudflared TCP forwarder for fleet peer ${peerName}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=/usr/bin/${command}`,
    'Restart=always',
    'RestartSec=5s',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n')
  return {
    unitName,
    localPort,
    tunnelHostname: fleetHostname,
    command,
    systemdUnit,
  }
}

// A manager can have a pending or revoked pin. Never restore web sync by
// re-approving an invite for its deliberately restricted route.
function readWebSyncConfig(fleetConfigPath: string, peerName: string) {
  const doc: Record<string, unknown> = existsSync(fleetConfigPath)
    ? JSON.parse(readFileSync(fleetConfigPath, 'utf8'))
    : {}
  if (
    !doc ||
    Array.isArray(doc) ||
    typeof doc !== 'object' ||
    (doc.peers !== undefined && !Array.isArray(doc.peers))
  ) {
    throw new Error('Invalid fleet configuration')
  }
  const peers = (doc.peers ?? []) as Record<string, unknown>[]
  if (
    peers.some(
      (p) =>
        p.name === peerName &&
        (p.personal === true ||
          (p.databases !== undefined &&
            (!Array.isArray(p.databases) || !p.databases.includes('web')))),
    )
  )
    throw new HttpError(
      409,
      'A separate machine link already uses this name. Web sync was left off.',
    )
  return { doc, peers }
}

export function upsertFleetWanPeer(
  fleetConfigPath: string,
  peerName: string,
  fleetHostname: string,
  peerDials = false,
): UpsertFleetWanPeerResult {
  try {
    const { doc, peers } = readWebSyncConfig(fleetConfigPath, peerName)
    const localPort = allocateWanForwarderPort(peers, peerName)
    const entry = {
      name: peerName,
      endpoint: { address: '127.0.0.1', port: localPort },
      wan: true,
      peerHub: true,
      ...(peerDials ? { dial: false } : {}),
      databases: ['web'] as const,
      tunnelHostname: fleetHostname,
    }
    const idx = peers.findIndex((p) => p.name === peerName)
    if (idx >= 0) peers[idx] = { ...peers[idx], ...entry }
    else peers.push(entry)
    writeJsonAtomic(fleetConfigPath, { ...doc, peers }, 0o600)
    if (peerDials) return { updated: true, note: `Waiting for ${peerName} to connect.` }
    const forwarder = buildCloudflaredForwarder(peerName, fleetHostname, localPort)
    return {
      updated: true,
      note: `Added WAN peerHub ${peerName} on 127.0.0.1:${localPort} (${fleetHostname}) in ${fleetConfigPath}`,
      localPort,
      tunnelHostname: fleetHostname,
      forwarder,
    }
  } catch (error) {
    return {
      updated: false,
      note: `Could not update ${fleetConfigPath} (${(error as Error).message})`,
    }
  }
}

function removeFleetWanPeer(fleetConfigPath: string, peerName: string): boolean {
  try {
    if (!existsSync(fleetConfigPath)) return false
    const doc = readJsonOr<Record<string, unknown>>(fleetConfigPath, {})
    if (!Array.isArray(doc.peers)) return false
    const peers = doc.peers as Record<string, unknown>[]
    const next = peers.filter((p) => p.name !== peerName)
    if (next.length === peers.length) return false
    writeJsonAtomic(fleetConfigPath, { ...doc, peers: next }, 0o600)
    return true
  } catch {
    return false
  }
}

function canAccessInvite(user: RequestUser | undefined, invite: CollabInviteRow): boolean {
  if (!user) return true
  if (user.role === 'owner') return true
  return Boolean(user.email && user.email.toLowerCase() === invite.email.toLowerCase())
}

export function registerCollabRoutes(router: Router, options: CollabRouteOptions) {
  const { store, users, usersFile, registry, hostName, publicHost, cloudflare } = options
  if (options.tether && options.onSessionControlChanged)
    options.sessionControl?.register(router, {
      users,
      store,
      tether: options.tether,
      disconnect: options.onSessionControlChanged,
      now: options.now,
    })
  const now = options.now ?? Date.now
  const home = options.homeDir ?? (process.env.HOME || homedir())
  const allowlistPath = options.fleetAllowlistPath || '/etc/aico/fleet-peers.json'
  const fleetConfigPath = options.fleetConfigPath || join(home, '.config', 'aico', 'fleet.json')
  const defaultDomain = cloudflare.domain || baseDomainFromHost(publicHost) || 'summitflow.dev'
  const hubSlug = normalizeSlug(hostName.replace(/^collab-/i, ''), 28)
  reconcileCollaboratorPins(allowlistPath, fleetConfigPath, store, hostName)

  const requirePeerName = (deviceSlug: string) => {
    if (deviceSlug === hubSlug) {
      throw new HttpError(409, `Device slug "${deviceSlug}" cannot match this hub’s own name`)
    }
    const name = `collab-${normalizeSlug(deviceSlug, 28)}`
    if (!collabGuest.test(name)) {
      throw new HttpError(422, 'Choose a device name of up to 25 letters, digits or hyphens.')
    }
    if (Object.hasOwn(users.dedicatedHosts, name)) {
      throw new HttpError(
        409,
        'That name belongs to a dedicated VM. Choose a different device name.',
      )
    }
    return name
  }

  const livePermissionsFor = (row: CollabInviteRow): UserPermissions => {
    const liveUser = users.list().find((u) => u.email.toLowerCase() === row.email.toLowerCase())
    if (liveUser) return resolvePermissions(liveUser.role, liveUser.permissions)
    return parseInvitePermissions(row)
  }

  const listAvailableProjects = () =>
    registry
      .list()
      .filter((p) => p.retired_at === null)
      .map((p) => ({ id: p.id, name: p.name, rootPath: p.root_path }))
      .sort((a, b) => a.name.localeCompare(b.name))

  const roster = options.tether?.hostRoster?.bind(options.tether)
  if (roster && !options.standby) {
    registerGuestReleases(router, {
      invites: () => store.listCollabInvites(),
      localHostName: hostName,
      dedicatedHosts: () => users.dedicatedHosts,
      roster: () => roster({ machineFingerprints: true }),
      resolve: users.resolve.bind(users),
    })
  } else if (options.standby) {
    router.on('GET', '/api/collab/my-releases', () => ({ hosts: [], standby: true }), {
      collaborator: true,
    })
  }
  if (options.standby)
    router.on(
      'GET',
      '/api/collab/machine-sharing',
      () => ({ choices: [], grants: [], standby: true }),
      { ownerOnly: true },
    )
  else if (roster && options.onMachineSharingChanged)
    options.sessionControl?.registerMachines(router, {
      users,
      store,
      now,
      roster: () => roster({ machineFingerprints: true }),
      projects: () => listAvailableProjects().map(({ id }) => id),
      disconnect: options.onMachineSharingChanged,
    })

  const listAvailableHosts = (): string[] => {
    const hosts = new Set<string>()
    const localLower = hostName.trim().toLowerCase()
    const isExcludedPrimary = (candidate: string) =>
      PERSONAL_WORKSTATION_HOSTS.has(candidate) ||
      (!localLower.startsWith('collab-') && candidate === localLower)

    if (localLower.startsWith('collab-') && HOST_NAME_PATTERN.test(localLower)) {
      hosts.add(localLower)
    }

    const fleetDoc = readJsonOr<{ peers?: unknown[] }>(fleetConfigPath, {})
    if (Array.isArray(fleetDoc.peers)) {
      for (const rawPeer of fleetDoc.peers) {
        if (!rawPeer || typeof rawPeer !== 'object' || Array.isArray(rawPeer)) continue
        const peer = rawPeer as Record<string, unknown>
        const name = typeof peer.name === 'string' ? peer.name.trim().toLowerCase() : ''
        if (!name || !HOST_NAME_PATTERN.test(name) || isExcludedPrimary(name)) continue
        if (name.startsWith('collab-') || peer.peerHub === true || peer.wan === true) {
          hosts.add(name)
        }
      }
    }

    for (const row of store.listCollabInvites()) {
      if (row.status === 'revoked') continue
      const perms = livePermissionsFor(row)
      if (Array.isArray(perms.hosts)) {
        for (const h of perms.hosts) {
          const normalized = h.trim().toLowerCase()
          if (HOST_NAME_PATTERN.test(normalized) && !isExcludedPrimary(normalized)) {
            hosts.add(normalized)
          }
        }
      }
      if (row.enrolled_device) {
        const peerName = `collab-${normalizeSlug(row.enrolled_device, 28)}`
        if (HOST_NAME_PATTERN.test(peerName) && !isExcludedPrimary(peerName)) {
          hosts.add(peerName)
        }
      }
    }

    for (const user of users.list()) {
      if (user.role === 'owner') continue
      if (Array.isArray(user.permissions?.hosts)) {
        for (const h of user.permissions.hosts) {
          const normalized = h.trim().toLowerCase()
          if (HOST_NAME_PATTERN.test(normalized) && !isExcludedPrimary(normalized)) {
            hosts.add(normalized)
          }
        }
      }
    }

    return [...hosts].sort((a, b) => a.localeCompare(b))
  }

  const persistUsers = (nextUsers: UserRecord[]) => {
    const config = { users: nextUsers, dedicatedHosts: users.dedicatedHosts }
    saveUsersConfig(usersFile, config)
    users.replace(config)
  }

  const checkExplicitHostGrants = (email: string, permissions: UserPermissions) => {
    if (!Array.isArray(permissions.hosts)) return
    for (const host of permissions.hosts) {
      if (Object.hasOwn(users.dedicatedHosts, host) && users.dedicatedHosts[host] !== email) {
        throw new HttpError(409, `Host ${host} is dedicated to another collaborator.`)
      }
    }
  }

  const ensureOwnerSeeded = (currentUser?: RequestUser): UserRecord[] => {
    const existing = users.list()
    if (existing.length > 0) return existing
    if (!currentUser?.email) {
      throw new HttpError(
        400,
        'Configure at least one owner email in users.json before creating invites from localhost',
      )
    }
    return [{ email: currentUser.email, name: currentUser.name || 'Owner', role: 'owner' }]
  }

  const stateSyncStatus = (): CollabStateSyncStatus =>
    options.collabStateSync
      ? options.collabStateSync.status()
      : {
          state: 'unconfigured',
          configured: false,
          repoUrl: null,
          branch: DEFAULT_STATE_BRANCH,
          personId: normalizePersonId(hostName),
          patLoginName: DEFAULT_PAT_LOGIN_NAME,
          patConfigured: false,
          ageKeyLoginName: DEFAULT_AGE_KEY_LOGIN_NAME,
          ageKeyConfigured: false,
          ageRecipientsCount: 0,
          intervalSeconds: DEFAULT_SYNC_INTERVAL_SECONDS,
          lastSyncAt: null,
          lastPullAt: null,
          lastPushAt: null,
          pendingPush: false,
          detail: 'Not configured · local only',
          watermarks: {},
        }

  // -- Owner management endpoints --------------------------------------------

  router.on(
    'GET',
    '/api/collab',
    async () => {
      reconcileCollaboratorPins(allowlistPath, fleetConfigPath, store, hostName)
      const hubIdentity = options.readHubIdentity ? await options.readHubIdentity() : null
      const nowMs = now()
      return {
        multiUserEnabled: users.enabled,
        hub: {
          name: hostName,
          url: hubBaseUrl(publicHost),
          publicHost,
          domain: defaultDomain,
          fleetHostname: hubFleetHostname(publicHost, hostName),
          identity: hubIdentity,
          browserSignInConfigured: Boolean(
            users.enabled &&
              publicHost &&
              options.accessTeamDomain &&
              Object.hasOwn(options.accessAudiences ?? {}, publicHost) &&
              options.accessAudiences?.[publicHost],
          ),
          personalHost: isPersonalWorkstationHost(hostName),
          interactiveCollabAllowed:
            !isPersonalWorkstationHost(hostName) &&
            hostName.trim().toLowerCase().startsWith('collab-'),
        },
        cloudflare: {
          configured: cloudflare.configured,
          domain: cloudflare.domain,
        },
        collabStateSync: stateSyncStatus(),
        projects: listAvailableProjects(),
        availableHosts: listAvailableHosts(),
        dedicatedHosts: users.dedicatedHosts,
        users: users.list(),
        invites: store
          .listCollabInvites()
          .map((row) => toInviteView(row, publicHost, nowMs, livePermissionsFor(row))),
      }
    },
    { ownerOnly: true },
  )

  const countLocalBusySessions = async (failClosed: boolean): Promise<number> => {
    if (!options.tether) return 0
    try {
      const items = await options.tether.listSessions()
      return items.filter((item) => !item.host && item.status !== 'ended').length
    } catch {
      if (failClosed) {
        throw new HttpError(503, 'Cannot verify live Tether sessions')
      }
      return 0
    }
  }

  const readReleaseStatus = async (checkLiveOp = false) => {
    const busySessions = await countLocalBusySessions(false)
    const statusOptions = {
      hostName,
      standby: options.standby,
      dataDir: options.dataDir,
      busySessions,
      installedCommit: options.installedCommit,
      isUnitActive: options.isUnitActive,
    }
    return checkLiveOp
      ? collabReleaseStatusWithLiveOp(home, statusOptions)
      : collabReleaseStatus(home, statusOptions)
  }

  const maintenance = registerMaintenance(router, {
    home,
    host: hostName,
    users,
    now,
    standby: options.standby,
    publicHost,
    teamDomain: options.accessTeamDomain,
    audiences: options.accessAudiences,
    release: () => readReleaseStatus(true),
    tools: options.readGuestTools ?? (async () => []),
    dispatch: async (action, digest, authorize) => {
      const busySessions = await countLocalBusySessions(true)
      authorize()
      await dispatchCollabReleaseOp(action, {
        authorize,
        home,
        hostName,
        standby: options.standby,
        dataDir: options.dataDir,
        busySessions,
        installedCommit: options.installedCommit,
        now,
        updaterPath: options.updaterPath,
        runSystemd: options.runSystemd,
        isUnitActive: options.isUnitActive,
        digest,
      })
      options.onReleaseChanged?.()
    },
  })
  const guestReleases = guestReleaseReader(options.readGuestSnapshot)
  const readTetherHosts = async (versions = false): Promise<TetherHostLike[]> => {
    if (!options.tether) return []
    try {
      if (versions && roster && !collabGuest.test(hostName))
        return await guestReleases(await roster({ machineFingerprints: true }), now)
      return await options.tether.hosts()
    } catch {
      return []
    }
  }

  router.on('GET', '/api/collab/release', () => readReleaseStatus(true), { ownerOnly: true })

  router.on(
    'POST',
    '/api/collab/release/mode',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const busySessions = await countLocalBusySessions(false)
      const updated = setAicoReleaseMode(
        { mode: body.mode, reason: body.reason },
        {
          home,
          hostName,
          standby: options.standby,
          dataDir: options.dataDir,
          busySessions,
          installedCommit: options.installedCommit,
          now,
        },
      )
      if (updated.queuedInstall && (updated.mode === 'manual' || updated.mode === 'auto')) {
        void wakeQueuedCollabInstall(home, options.runSystemd).catch(() =>
          console.warn('[aico-web] Could not wake the scheduled Aico install'),
        )
      }
      options.onReleaseChanged?.()
      return updated
    },
    { ownerOnly: true },
  )

  for (const action of [
    'check',
    'update',
    'rollback',
    'install-when-idle',
    'cancel-install',
  ] as const) {
    router.on(
      'POST',
      `/api/collab/release/${action}`,
      async (ctx) => {
        const guarded = action === 'update' || action === 'rollback'
        const busySessions = guarded ? await countLocalBusySessions(true) : 0
        const digest =
          action !== 'check' && action !== 'rollback'
            ? objectBody(await ctx.body()).digest
            : undefined
        const op = await dispatchCollabReleaseOp(action, {
          home,
          hostName,
          standby: options.standby,
          dataDir: options.dataDir,
          busySessions,
          installedCommit: options.installedCommit,
          now,
          updaterPath: options.updaterPath,
          runSystemd: options.runSystemd,
          isUnitActive: options.isUnitActive,
          digest,
        })
        options.onReleaseChanged?.()
        sendJson(ctx.res, 202, { op })
        return RAW
      },
      { ownerOnly: true },
    )
  }

  router.on(
    'GET',
    '/api/collab/releases/peers',
    async () => {
      const [localStatus, tetherHosts] = await Promise.all([
        readReleaseStatus(false),
        readTetherHosts(true),
      ])
      const linked = listLinkedPeerReleases(localStatus, {
        home,
        hostName,
        standby: options.standby,
        fleetConfigPath,
        fleetAllowlistPath: allowlistPath,
        hostsFile: options.hostsFile,
        now,
        tetherHosts,
        syncPeers: options.syncLoop?.status() ?? [],
      })
      await checkPeerOperations(linked.peers, home, options.isUnitActive)
      options.addReports?.(linked)
      return linked
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/collab/releases/peers/:host/update',
    async (ctx) => {
      const [localStatus, tetherHosts] = await Promise.all([
        readReleaseStatus(false),
        readTetherHosts(),
      ])
      const result = await dispatchPeerReleaseUpdate(ctx.params.host, localStatus, {
        home,
        hostName,
        standby: options.standby,
        fleetConfigPath,
        fleetAllowlistPath: allowlistPath,
        hostsFile: options.hostsFile,
        now,
        peerReleaseScriptPath: options.peerReleaseScriptPath,
        runSystemd: options.runSystemd,
        isUnitActive: options.isUnitActive,
        tetherHosts,
        syncPeers: options.syncLoop?.status() ?? [],
      })
      sendJson(ctx.res, 202, result)
      return RAW
    },
    { ownerOnly: true },
  )

  router.on('GET', '/api/collab/state-sync', () => ({ status: stateSyncStatus() }), {
    ownerOnly: true,
  })

  router.on(
    'PUT',
    '/api/collab/state-sync',
    async (ctx) => {
      if (!options.collabStateSync) {
        throw new HttpError(503, 'State sync is not enabled on this hub')
      }
      const body = objectBody(await ctx.body())
      for (const forbidden of ['pat', 'token', 'secret', 'privateKey', 'agePrivateKey']) {
        if (body[forbidden] !== undefined) {
          throw new HttpError(
            422,
            'Do not pass PAT or private key values here; store them in Aico Logins and set the login name',
          )
        }
      }
      const patch: CollabStateSyncConfigPatch = {}
      if (body.repoUrl !== undefined) {
        if (body.repoUrl === null || body.repoUrl === '') {
          patch.repoUrl = null
        } else if (typeof body.repoUrl === 'string') {
          patch.repoUrl = body.repoUrl
        } else {
          throw new HttpError(422, 'repoUrl must be a string or null')
        }
      }
      const branch = optionalString(body, 'branch', { max: 120 })
      if (branch !== undefined) patch.branch = branch
      const patLoginName = optionalString(body, 'patLoginName', { max: 80 })
      if (patLoginName !== undefined) patch.patLoginName = patLoginName
      const ageKeyLoginName = optionalString(body, 'ageKeyLoginName', { max: 80 })
      if (ageKeyLoginName !== undefined) patch.ageKeyLoginName = ageKeyLoginName
      const personId = optionalString(body, 'personId', { max: 64 })
      if (personId !== undefined) patch.personId = personId
      if (body.intervalSeconds !== undefined) {
        if (typeof body.intervalSeconds !== 'number') {
          throw new HttpError(422, 'intervalSeconds must be a number')
        }
        patch.intervalSeconds = body.intervalSeconds
      }
      if (body.ageRecipients !== undefined) {
        if (
          !Array.isArray(body.ageRecipients) ||
          body.ageRecipients.some((r) => typeof r !== 'string')
        ) {
          throw new HttpError(422, 'ageRecipients must be an array of age public key strings')
        }
        patch.ageRecipients = body.ageRecipients as string[]
      }
      try {
        return { status: options.collabStateSync.updateConfig(patch) }
      } catch (error) {
        throw new HttpError(422, (error as Error).message || 'Invalid state sync configuration')
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/collab/state-sync/run',
    async () => {
      if (!options.collabStateSync) {
        throw new HttpError(503, 'State sync is not enabled on this hub')
      }
      return { status: await options.collabStateSync.syncNow() }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/collab/invites',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const email = requiredString(body, 'email', { max: 160 }).toLowerCase()
      if (!EMAIL_PATTERN.test(email)) throw new HttpError(422, 'Valid email address is required')
      const name = requiredString(body, 'name', { max: 80 })
      const rawRole = optionalString(body, 'role') ?? 'collaborator'
      if (rawRole !== 'owner' && rawRole !== 'collaborator') {
        throw new HttpError(422, 'role must be "owner" or "collaborator"')
      }
      const role: UserRole = rawRole
      const permissions =
        role === 'collaborator' && body.permissions === undefined
          ? resolvePermissions('collaborator', DEFAULT_COLLAB_INVITE_PERMISSIONS)
          : parsePermissionsInput(role, body.permissions)
      const rawDevice = optionalString(body, 'deviceSlug', { max: 40 }) || null
      const deviceSlug = rawDevice ? suggestDeviceSlug(name, rawDevice) : suggestDeviceSlug(name)
      const rawDomainMode = optionalString(body, 'domainMode') ?? 'host'
      if (rawDomainMode !== 'host' && rawDomainMode !== 'custom') {
        throw new HttpError(422, 'domainMode must be "host" or "custom"')
      }
      const domainMode: 'host' | 'custom' = rawDomainMode
      requirePeerName(deviceSlug)
      if (role === 'collaborator') checkExplicitHostGrants(email, permissions)

      // Option 2A: grant immediate browser access on this hub upon invite creation.
      const currentUsers = ensureOwnerSeeded(ctx.user)
      const nextRecord: UserRecord =
        role === 'owner' ? { email, name, role } : { email, name, role, permissions }
      const existingIdx = currentUsers.findIndex((u) => u.email.toLowerCase() === email)
      const updatedUsers =
        existingIdx >= 0
          ? currentUsers.map((u, i) => (i === existingIdx ? nextRecord : u))
          : [...currentUsers, nextRecord]
      persistUsers(updatedUsers)
      if (existingIdx >= 0) {
        maintenance.clear(email)
        options.onUserChanged?.(email)
      }

      // Option 1A: automatically sync Cloudflare Access email + optional peer tunnel.
      let cloudflareResult: {
        policySynced: boolean
        tunnelProvisioned: boolean
        detail: string
      } = {
        policySynced: false,
        tunnelProvisioned: false,
        detail: 'Cloudflare automation not configured on this hub',
      }
      let peerHostname: string | null =
        domainMode === 'host' ? `collab-${deviceSlug}.${defaultDomain}` : null
      let fleetHostname: string | null =
        domainMode === 'host' ? `fleet-${deviceSlug}.${defaultDomain}` : null
      let previewHostname: string | null =
        domainMode === 'host'
          ? `sys-${normalizeSlug(name.split(/\s+/)[0] || deviceSlug, 20)}.${defaultDomain}`
          : null
      let tunnelId: string | null = null
      let accessAppId: string | null = null
      let accessAud: string | null = null

      if (cloudflare.configured) {
        try {
          const policySync = await cloudflare.syncPolicyEmail(email, 'add')
          cloudflareResult = {
            policySynced: policySync.ok,
            tunnelProvisioned: false,
            detail: policySync.detail,
          }
          if (permissions.linkPeerHub && domainMode === 'host') {
            const previewSlug = `sys-${normalizeSlug(name.split(/\s+/)[0] || deviceSlug, 20)}`
            const provisioned = await cloudflare.ensurePeerTunnel({
              deviceSlug,
              previewSlug,
              displayName: name,
              expectedTunnelId: null,
            })
            tunnelId = provisioned.tunnelId
            peerHostname = provisioned.peerHostname
            fleetHostname = provisioned.fleetHostname
            previewHostname = provisioned.previewHostname
            accessAppId = provisioned.accessAppId
            accessAud = provisioned.accessAud
            cloudflareResult = {
              policySynced: true,
              tunnelProvisioned: true,
              detail: `Cloudflare Access updated and tunnel ${peerHostname} provisioned`,
            }
          }
        } catch (error) {
          cloudflareResult = {
            policySynced: false,
            tunnelProvisioned: false,
            detail: (error as Error).message,
          }
        }
      }

      const id = randomBytes(16).toString('base64url')
      const expiresAt = new Date(now() + INVITE_TTL_MS).toISOString()
      const row = store.createCollabInvite({
        id,
        email,
        name,
        role,
        permissionsJson: JSON.stringify(permissions),
        deviceSlug,
        domainMode,
        peerHostname,
        fleetHostname,
        previewHostname,
        tunnelId,
        accessAppId,
        accessAud,
        createdByEmail: ctx.user?.email ?? null,
        expiresAt,
      })

      const invite = toInviteView(row, publicHost, now(), livePermissionsFor(row))
      return {
        invite,
        inviteUrl: invite.inviteUrl,
        cloudflare: cloudflareResult,
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'PATCH',
    '/api/collab/users/:email',
    async (ctx) => {
      const targetEmail = decodeURIComponent(ctx.params.email).trim().toLowerCase()
      const body = objectBody(await ctx.body())
      const currentUsers = users.list()
      const idx = currentUsers.findIndex((u) => u.email.toLowerCase() === targetEmail)
      if (idx < 0) throw new HttpError(404, `User ${targetEmail} not found`)
      const current = currentUsers[idx] as UserRecord
      const nextName = optionalString(body, 'name', { max: 80 }) ?? current.name
      const rawRole = optionalString(body, 'role') ?? current.role
      if (rawRole !== 'owner' && rawRole !== 'collaborator') {
        throw new HttpError(422, 'role must be "owner" or "collaborator"')
      }
      const nextRole: UserRole = rawRole
      if (current.role === 'owner' && nextRole !== 'owner') {
        const ownerCount = currentUsers.filter((u) => u.role === 'owner').length
        if (ownerCount <= 1) throw new HttpError(409, 'Cannot demote the last owner')
      }
      const existingPermissions =
        current.role === 'collaborator'
          ? resolvePermissions(current.role, current.permissions)
          : undefined
      const nextPermissions =
        body.permissions !== undefined
          ? parsePermissionsInput(nextRole, body.permissions, existingPermissions)
          : resolvePermissions(nextRole, existingPermissions)
      if (nextRole === 'collaborator') checkExplicitHostGrants(targetEmail, nextPermissions)
      const updated: UserRecord =
        nextRole === 'owner'
          ? { email: current.email, name: nextName, role: nextRole }
          : { email: current.email, name: nextName, role: nextRole, permissions: nextPermissions }
      persistUsers(currentUsers.map((u, i) => (i === idx ? updated : u)))
      maintenance.clear(targetEmail)
      options.onUserChanged?.(targetEmail)
      return {
        user: { ...updated, permissions: resolvePermissions(updated.role, updated.permissions) },
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'DELETE',
    '/api/collab/users/:email',
    async (ctx) => {
      const targetEmail = decodeURIComponent(ctx.params.email).trim().toLowerCase()
      const currentUsers = users.list()
      const target = currentUsers.find((u) => u.email.toLowerCase() === targetEmail)
      if (!target) throw new HttpError(404, `User ${targetEmail} not found`)
      if (target.role === 'owner') {
        const ownerCount = currentUsers.filter((u) => u.role === 'owner').length
        if (ownerCount <= 1) throw new HttpError(409, 'Cannot revoke the last owner')
      }
      persistUsers(currentUsers.filter((u) => u.email.toLowerCase() !== targetEmail))
      maintenance.clear(targetEmail)
      options.onUserChanged?.(targetEmail)

      // Revoke all invites for this email, unpin both enrolled_device and device_slug,
      // remove WAN peer entries, and best-effort delete any provisioned tunnels.
      const unpinnedPeers: string[] = []
      const removedFleetPeers: string[] = []
      const deletedTunnels: string[] = []
      const peerNames = new Set<string>()
      const tunnelsToDelete = new Map<string, string[]>()
      for (const inv of store.listCollabInvites()) {
        if (inv.email.toLowerCase() !== targetEmail) continue
        if (inv.status !== 'revoked') store.updateCollabInvite(inv.id, { status: 'revoked' })
        if (inv.enrolled_device) {
          peerNames.add(`collab-${normalizeSlug(inv.enrolled_device, 28)}`)
        }
        if (inv.device_slug) {
          peerNames.add(`collab-${normalizeSlug(inv.device_slug, 28)}`)
        }
        if (inv.tunnel_id && !Object.hasOwn(users.dedicatedHosts, `collab-${inv.device_slug}`)) {
          const hostnames = [inv.peer_hostname, inv.fleet_hostname, inv.preview_hostname].filter(
            (h): h is string => Boolean(h),
          )
          tunnelsToDelete.set(inv.tunnel_id, hostnames)
        }
      }
      for (const peerName of peerNames) {
        if (Object.hasOwn(users.dedicatedHosts, peerName)) continue
        if (unpinFleetPeer(allowlistPath, peerName)) unpinnedPeers.push(peerName)
        if (removeFleetWanPeer(fleetConfigPath, peerName)) removedFleetPeers.push(peerName)
      }
      if (cloudflare.configured && tunnelsToDelete.size > 0) {
        for (const [tunnelId, hostnames] of tunnelsToDelete) {
          try {
            const del = await cloudflare.deletePeerTunnel(tunnelId, hostnames)
            if (del.ok) deletedTunnels.push(tunnelId)
          } catch {
            // Best-effort cleanup on revoke.
          }
        }
      }

      let cloudflareNote = 'Cloudflare automation not configured'
      if (cloudflare.configured && target.role !== 'owner') {
        try {
          const sync = await cloudflare.syncPolicyEmail(targetEmail, 'remove')
          cloudflareNote = sync.detail
        } catch (error) {
          cloudflareNote = (error as Error).message
        }
      }

      return {
        revoked: true,
        email: targetEmail,
        unpinnedPeers,
        removedFleetPeers,
        deletedTunnels,
        cloudflare: cloudflareNote,
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'DELETE',
    '/api/collab/invites/:id',
    (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      const updated = store.updateCollabInvite(row.id, { status: 'revoked' }) as CollabInviteRow
      return { invite: toInviteView(updated, publicHost, now(), livePermissionsFor(updated)) }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/collab/invites/:id/approve',
    (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      if (row.status === 'revoked') throw new HttpError(409, 'Invite has been revoked')
      if (!row.enrolled_public_key || !row.enrolled_device) {
        throw new HttpError(409, 'Collaborator has not enrolled a peer hub key yet')
      }
      const peerName = requirePeerName(row.enrolled_device)
      readWebSyncConfig(fleetConfigPath, peerName)
      const pin = pinFleetPeer(allowlistPath, peerName, row.enrolled_public_key, 'collaborator')
      if (!pin.pinned) {
        throw new HttpError(500, pin.note)
      }
      reconcileCollaboratorPins(allowlistPath, fleetConfigPath, store, hostName)
      const targetFleetHost =
        row.domain_mode === 'custom' && row.custom_domain
          ? `fleet-${normalizeSlug(row.enrolled_device, 28)}.${row.custom_domain}`
          : row.fleet_hostname || `fleet-${normalizeSlug(row.enrolled_device, 28)}.${defaultDomain}`
      const fleet = upsertFleetWanPeer(
        fleetConfigPath,
        peerName,
        targetFleetHost,
        store.collabPeerDials(row.id),
      )
      if (!fleet.updated) throw new HttpError(500, fleet.note)
      const updated = store.updateCollabInvite(row.id, { status: 'paired' }) as CollabInviteRow
      return {
        invite: toInviteView(updated, publicHost, now(), livePermissionsFor(updated)),
        peerName,
        pin,
        fleet,
        ...(fleet.forwarder ? { forwarder: fleet.forwarder } : {}),
      }
    },
    { ownerOnly: true },
  )

  // -- Collaborator onboarding endpoints -------------------------------------

  router.on(
    'GET',
    '/api/invites/:id',
    async (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      if (!canAccessInvite(ctx.user, row)) {
        throw new HttpError(403, 'This invite belongs to a different account')
      }
      const invite = toInviteView(row, publicHost, now(), livePermissionsFor(row))
      const allProjects = listAvailableProjects()
      const grantedProjects =
        invite.permissions.projects === 'all'
          ? allProjects
          : allProjects.filter((p) => invite.permissions.projects.includes(p.id))
      const hubIdentity = options.readHubIdentity ? await options.readHubIdentity() : null
      const deviceSlug =
        invite.enrolledDevice || invite.deviceSlug || suggestDeviceSlug(invite.name)
      const os = (invite.enrolledOs as OnboardingOs | null) ?? 'macos'
      const vmMode = (invite.enrolledVmMode as OnboardingVmMode | null) ?? 'fresh_vm'
      const bundleFilename = `aico-join-${deviceSlug}.json`
      const hubUrl = hubBaseUrl(publicHost)
      const fleetHost = hubFleetHostname(publicHost, hostName)

      const agentPrompt =
        invite.status !== 'pending' && invite.status !== 'revoked'
          ? buildAgentSetupPrompt({
              invite,
              hubUrl,
              hubName: hostName,
              hubFleetHost: fleetHost,
              hubPublicKey: hubIdentity?.publicKey ?? null,
              os,
              vmMode,
              deviceSlug,
              domainMode: invite.domainMode,
              customDomain: invite.customDomain,
              projects: grantedProjects,
              bundleFilename,
              bundleAvailable: invite.domainMode === 'host',
            })
          : null

      return {
        invite,
        hub: {
          name: hostName,
          url: hubUrl,
          domain: defaultDomain,
          fleetHostname: fleetHost,
          publicKey: hubIdentity?.publicKey ?? null,
          code: hubIdentity?.code ?? null,
        },
        projects: grantedProjects,
        bundleFilename,
        bundleUrl: `/api/invites/${encodeURIComponent(invite.id)}/bundle`,
        agentPrompt,
        manualCommand: `./scripts/collab-join.sh --bundle ~/Downloads/${bundleFilename}`,
      }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/invites/:id/setup',
    async (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      if (!canAccessInvite(ctx.user, row)) {
        throw new HttpError(403, 'This invite belongs to a different account')
      }
      if (row.status === 'revoked') throw new HttpError(410, 'This invite has been revoked')
      if (Date.parse(row.expires_at) < now()) throw new HttpError(410, 'This invite has expired')

      const permissions = livePermissionsFor(row)
      const body = objectBody(await ctx.body())
      const nextName = optionalString(body, 'name', { max: 80 }) ?? row.name
      const rawOs = optionalString(body, 'os') ?? 'macos'
      if (rawOs !== 'macos' && rawOs !== 'linux' && rawOs !== 'windows') {
        throw new HttpError(422, 'os must be macos, linux, or windows')
      }
      const os: OnboardingOs = rawOs
      const rawVmMode = optionalString(body, 'vmMode') ?? 'fresh_vm'
      if (rawVmMode !== 'fresh_vm' && rawVmMode !== 'existing_vm' && rawVmMode !== 'direct') {
        throw new HttpError(422, 'vmMode must be fresh_vm, existing_vm, or direct')
      }
      const vmMode: OnboardingVmMode = rawVmMode
      const rawDevice =
        optionalString(body, 'deviceSlug', { max: 40 }) ?? row.device_slug ?? row.name
      const requestedSlug = suggestDeviceSlug(nextName, rawDevice)
      requirePeerName(requestedSlug)
      const rawDomainMode = optionalString(body, 'domainMode') ?? row.domain_mode
      if (rawDomainMode !== 'host' && rawDomainMode !== 'custom') {
        throw new HttpError(422, 'domainMode must be "host" or "custom"')
      }
      const domainMode: 'host' | 'custom' = rawDomainMode
      // Keep an owner-provisioned managed tunnel slug locked for host domain mode so repeated
      // /setup calls cannot spam-create or hijack Cloudflare tunnels.
      const deviceSlug =
        domainMode === 'host' && row.tunnel_id && row.device_slug ? row.device_slug : requestedSlug
      if (deviceSlug !== requestedSlug) requirePeerName(deviceSlug)
      if (row.status === 'paired' && row.enrolled_device !== deviceSlug) {
        throw new HttpError(
          409,
          'This device is paired. Use a new invitation for a different device.',
        )
      }
      const customDomain =
        domainMode === 'custom' ? optionalString(body, 'customDomain', { max: 253 }) || null : null
      if (customDomain && !DOMAIN_PATTERN.test(customDomain.toLowerCase())) {
        throw new HttpError(422, `Invalid custom domain "${customDomain}"`)
      }
      const skipMachine = body.browserOnly === true

      // Update display name in users.json if changed.
      if (nextName !== row.name) {
        const currentUsers = users.list()
        const idx = currentUsers.findIndex((u) => u.email.toLowerCase() === row.email.toLowerCase())
        if (idx >= 0) {
          const existing = currentUsers[idx] as UserRecord
          persistUsers(
            currentUsers.map((u, i) => (i === idx ? { ...existing, name: nextName } : u)),
          )
        }
      }

      let tunnelId = row.tunnel_id
      let peerHostname = row.peer_hostname
      let fleetHostname = row.fleet_hostname
      let previewHostname = row.preview_hostname
      let accessAppId = row.access_app_id
      let accessAud = row.access_aud

      if (!skipMachine && permissions.linkPeerHub && domainMode === 'host') {
        const desiredHost = `collab-${deviceSlug}.${defaultDomain}`
        if (cloudflare.configured && (!tunnelId || peerHostname !== desiredHost)) {
          const previewSlug = `sys-${normalizeSlug(nextName.split(/\s+/)[0] || deviceSlug, 20)}`
          const provisioned = await cloudflare.ensurePeerTunnel({
            deviceSlug,
            previewSlug,
            displayName: nextName,
            expectedTunnelId: tunnelId,
          })
          tunnelId = provisioned.tunnelId
          peerHostname = provisioned.peerHostname
          fleetHostname = provisioned.fleetHostname
          previewHostname = provisioned.previewHostname
          accessAppId = provisioned.accessAppId
          accessAud = provisioned.accessAud
        } else if (!peerHostname || peerHostname !== desiredHost) {
          peerHostname = desiredHost
          fleetHostname = `fleet-${deviceSlug}.${defaultDomain}`
          previewHostname = `sys-${normalizeSlug(nextName.split(/\s+/)[0] || deviceSlug, 20)}.${defaultDomain}`
        }
      } else if (domainMode === 'custom' && customDomain) {
        peerHostname = `collab-${deviceSlug}.${customDomain.toLowerCase()}`
        fleetHostname = `fleet-${deviceSlug}.${customDomain.toLowerCase()}`
        previewHostname = `sys-${normalizeSlug(nextName.split(/\s+/)[0] || deviceSlug, 20)}.${customDomain.toLowerCase()}`
      }

      const updated = store.updateCollabInvite(row.id, {
        name: nextName,
        device_slug: deviceSlug,
        domain_mode: domainMode,
        custom_domain: customDomain?.toLowerCase() ?? null,
        peer_hostname: peerHostname,
        fleet_hostname: fleetHostname,
        preview_hostname: previewHostname,
        tunnel_id: tunnelId,
        access_app_id: accessAppId,
        access_aud: accessAud,
        enrolled_os: os,
        enrolled_vm_mode: vmMode,
        enrolled_device: skipMachine ? row.enrolled_device : deviceSlug,
        status: row.status === 'pending' ? 'setup' : row.status,
      }) as CollabInviteRow

      const invite = toInviteView(updated, publicHost, now(), livePermissionsFor(updated))
      const allProjects = listAvailableProjects()
      const grantedProjects =
        invite.permissions.projects === 'all'
          ? allProjects
          : allProjects.filter((p) => invite.permissions.projects.includes(p.id))
      const hubIdentity = options.readHubIdentity ? await options.readHubIdentity() : null
      const bundleFilename = `aico-join-${deviceSlug}.json`
      const hubUrl = hubBaseUrl(publicHost)
      const fleetHost = hubFleetHostname(publicHost, hostName)

      const agentPrompt = skipMachine
        ? null
        : buildAgentSetupPrompt({
            invite,
            hubUrl,
            hubName: hostName,
            hubFleetHost: fleetHost,
            hubPublicKey: hubIdentity?.publicKey ?? null,
            os,
            vmMode,
            deviceSlug,
            domainMode,
            customDomain,
            projects: grantedProjects,
            bundleFilename,
            bundleAvailable: domainMode === 'host',
          })

      return {
        invite,
        bundleFilename,
        bundleUrl: `/api/invites/${encodeURIComponent(invite.id)}/bundle`,
        agentPrompt,
        manualCommand: `./scripts/collab-join.sh --bundle ~/Downloads/${bundleFilename}`,
      }
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/invites/:id/bundle',
    async (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      if (!canAccessInvite(ctx.user, row)) {
        throw new HttpError(403, 'This invite belongs to a different account')
      }
      if (row.status === 'revoked') throw new HttpError(410, 'This invite has been revoked')
      if (Date.parse(row.expires_at) < now()) throw new HttpError(410, 'This invite has expired')

      const invite = toInviteView(row, publicHost, now(), livePermissionsFor(row))
      if (!invite.permissions.linkPeerHub) {
        throw new HttpError(403, 'Peer hub linking is not enabled on this invite')
      }
      const deviceSlug =
        invite.enrolledDevice || invite.deviceSlug || suggestDeviceSlug(invite.name)
      const peerName = requirePeerName(deviceSlug)
      let tunnelToken: string | null = null
      if (row.tunnel_id && cloudflare.configured) {
        try {
          tunnelToken = await cloudflare.getTunnelToken(row.tunnel_id)
        } catch {
          tunnelToken = null
        }
      }

      const hubIdentity = options.readHubIdentity ? await options.readHubIdentity() : null
      const allProjects = listAvailableProjects()
      const grantedProjects =
        invite.permissions.projects === 'all'
          ? allProjects
          : allProjects.filter((p) => invite.permissions.projects.includes(p.id))

      const owners = users.list().filter((u) => u.role === 'owner')
      const peerUsers: UserRecord[] = [
        { email: invite.email, name: invite.name, role: 'owner' },
        ...owners
          .filter((o) => o.email.toLowerCase() !== invite.email.toLowerCase())
          .map((o) => ({
            email: o.email,
            name: o.name,
            role: 'collaborator' as const,
            permissions: resolvePermissions('collaborator', {
              projects: invite.permissions.projects,
              hosts: [peerName],
              interactiveTerminals: false,
              managePreviews: false,
              linkPeerHub: false,
              viewChanges: true,
              reviewChanges: true,
              yourSessions: 'hidden',
              yourSessionsByProject: {},
            }),
          })),
      ]

      const bundle = {
        schemaVersion: 1,
        generatedAt: new Date(now()).toISOString(),
        inviteId: invite.id,
        inviteUrl: invite.inviteUrl,
        peerName,
        deviceSlug,
        os: invite.enrolledOs || 'macos',
        vmMode: invite.enrolledVmMode || 'fresh_vm',
        domainMode: invite.domainMode,
        domain: invite.customDomain || defaultDomain,
        identity: {
          schema_version: 1,
          project: { id: 'aico', repo_name: 'aico', display_name: `Aico Collab (${invite.name})` },
          runtime: { backend_port: 3002 },
          hosts: { browser_frontend: invite.peerHostname || `${peerName}.${defaultDomain}` },
          ...(options.accessTeamDomain && invite.accessAud && invite.peerHostname
            ? {
                access: {
                  team_domain: options.accessTeamDomain,
                  audiences: { [invite.peerHostname]: invite.accessAud },
                },
              }
            : {}),
        },
        users: { users: peerUsers },
        cloudflare: {
          peerHostname: invite.peerHostname,
          fleetHostname: invite.fleetHostname,
          previewHostname: invite.previewHostname,
          tunnelToken,
        },
        remoteHub: {
          name: hostName,
          url: hubBaseUrl(publicHost),
          fleetHostname: hubFleetHostname(publicHost, hostName),
          publicKey: hubIdentity?.publicKey ?? null,
          code: hubIdentity?.code ?? null,
        },
        projects: grantedProjects.map((p) => ({ id: p.id, name: p.name })),
      }

      ctx.res.setHeader('Cache-Control', 'no-store')
      ctx.res.setHeader(
        'Content-Disposition',
        `attachment; filename="aico-join-${deviceSlug}.json"`,
      )
      sendJson(ctx.res, 200, bundle)
      return RAW
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/invites/:id/enroll',
    async (ctx) => {
      const row = store.getCollabInvite(ctx.params.id)
      if (!row) throw new HttpError(404, 'Invite not found')
      if (!canAccessInvite(ctx.user, row)) {
        throw new HttpError(403, 'This invite belongs to a different account')
      }
      if (row.status === 'revoked') throw new HttpError(410, 'This invite has been revoked')
      if (row.status === 'paired') {
        throw new HttpError(409, 'Already paired; create a new invite to rotate keys')
      }
      if (Date.parse(row.expires_at) < now()) throw new HttpError(410, 'This invite has expired')

      const permissions = livePermissionsFor(row)
      if (!permissions.linkPeerHub) {
        throw new HttpError(403, 'Peer hub linking is not enabled on this invite')
      }

      const body = objectBody(await ctx.body())
      const pairingString = optionalString(body, 'pairingString', { max: 4096 })
      let decoded: ReturnType<typeof decodePairingPayload>
      if (pairingString) {
        decoded = decodePairingPayload(pairingString)
      } else {
        const publicKey = requiredString(body, 'publicKey', { max: 200 })
        const rawDevice =
          optionalString(body, 'deviceSlug', { max: 40 }) ??
          row.enrolled_device ??
          row.device_slug ??
          row.name
        if (!ED25519_PUB_PATTERN.test(publicKey)) {
          throw new HttpError(422, 'Invalid Ed25519 publicKey')
        }
        decoded = {
          deviceSlug: suggestDeviceSlug(row.name, rawDevice),
          publicKey,
          dial: body.dial === true,
          code: optionalString(body, 'code', { max: 40 }) || undefined,
          os: optionalString(body, 'os', { max: 20 }) || undefined,
          vmMode: optionalString(body, 'vmMode', { max: 20 }) || undefined,
          customDomain: optionalString(body, 'customDomain', { max: 253 }) || undefined,
        }
      }
      requirePeerName(decoded.deviceSlug)

      const updated = store.updateCollabInvite(
        row.id,
        {
          enrolled_device: decoded.deviceSlug,
          enrolled_public_key: decoded.publicKey,
          enrolled_code: decoded.code ?? null,
          ...(decoded.os ? { enrolled_os: decoded.os } : {}),
          ...(decoded.vmMode ? { enrolled_vm_mode: decoded.vmMode } : {}),
          ...(decoded.customDomain ? { custom_domain: decoded.customDomain.toLowerCase() } : {}),
          status: 'enrolled',
        },
        { peerDials: decoded.dial === true },
      ) as CollabInviteRow

      return {
        invite: toInviteView(updated, publicHost, now(), livePermissionsFor(updated)),
        message: 'Enrollment received — waiting for the hub owner to click Approve & Pair.',
      }
    },
    { collaborator: true },
  )
  return maintenance.exchange
}

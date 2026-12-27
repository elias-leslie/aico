import type { MachineHealth } from '@aico/shared/backup-targets'
// Typed client, normalizers, and pure display helpers for Aico release controls
// and linked-install drift visibility (Wave 2 wire contract).

import { apiFetch } from '../api-fetch'
import type { UpdateIndicatorState } from './provider-updates'

export type AicoUpdateMode = 'disabled' | 'manual' | 'auto' | 'pinned'
export type AicoReleaseState =
  | 'Disabled'
  | 'Current'
  | 'Ready to update'
  | 'Pinned'
  | 'Deferred'
  | 'Offline'
  | 'Fault'
export type AicoInstallKind = 'workstation' | 'collab-guest' | 'standby'
export type PeerDriftState =
  | 'current'
  | 'checking'
  | 'behind'
  | 'different'
  | 'ahead'
  | 'pinned'
  | 'deferred'
  | 'offline'
  | 'stale'
  | 'unknown'

export interface AicoTeamBaselineStatus {
  version: number | null
  latestVersion: number | null
  projects: string[]
  preservedCount: number
  toolkitHash: string | null
}

export type AicoReleaseAction =
  | 'check'
  | 'update'
  | 'rollback'
  | 'install-when-idle'
  | 'cancel-install'

export interface AicoReleaseOp {
  id: string
  action: AicoReleaseAction
  startedAt: string
  finishedAt?: string | null
  status: 'running' | 'done' | 'failed'
  detail?: string
}

/** Returned by GET /api/collab/release (and POST /api/collab/release/mode). */
export interface AicoReleaseStatus {
  platform: string
  source?: 'directory' | 'github' | 'unconfigured' | 'unknown'
  enabled: boolean
  installKind: AicoInstallKind
  managedByWorkstation?: true
  mode: AicoUpdateMode
  state: AicoReleaseState
  /** Signed release id (e.g. "3-abcd1234ef56") if enrolled & activated, else null. */
  installed: string | null
  /** Real 40-char Git source SHA of the running Aico release (never synthetic bundle SHA). */
  installedCommit: string | null
  toolsCommit?: string
  syncCommit?: string | null
  installedSequence: number | null
  available: string | null
  availableCommit: string | null
  availableDigest: string | null
  queuedInstall: { id: string; digest: string } | null
  /** Local owner-only pin note (<=160 chars, never exported over collaborator /sync/hello). */
  pinReason: string | null
  pinnedVersion: string | null
  canRollback: boolean
  busySessions: number
  supportsLiveUpdate?: boolean
  detail: string
  checkedAt: string | null
  team: AicoTeamBaselineStatus | null
  activeOp: AicoReleaseOp | null
}

/**
 * Bounded, sanitized optional metadata advertised on authenticated /sync/hello (NEVER public /health).
 * Omitted by fa6413c5 peers -> receiver treats as unknown.
 * PRIVACY: NEVER includes pinReason, project lists, local paths, credentials, or private memories.
 */
export interface PeerReleaseSnapshot {
  checkedAt?: string
  localChannel?: true
  commit: string | null
  sequence: number | null
  teamVersion: number | null
  mode: AicoUpdateMode
  state: AicoReleaseState
  available?: string | null
}

export interface LinkedPeerRelease {
  localChannel?: true
  health?: MachineHealth<PeerReleaseSnapshot>
  name: string
  hostname: string | null
  kind:
    | 'workstation'
    | 'standby'
    | 'hosted-guest'
    | 'collaborator-vm'
    | 'worker'
  online: boolean
  hostState:
    | 'connected'
    | 'connecting'
    | 'offline'
    | 'powered_off'
    | 'identity_changed'
    | 'unknown'
  /** True ONLY for owner-managed hosts (standby, hosted guest, owned worker); false for independent collab VMs. */
  managedByOwner: boolean
  canRemoteUpdate: boolean
  drift: PeerDriftState
  installedCommit: string | null
  installedSequence: number | null
  teamVersion: number | null
  mode: AicoUpdateMode | null
  /** Shown only for this host or owner-managed hosts when known; never exported to/from external collaborators. */
  pinReason: string | null
  available: string | null
  observedAt: string | null
  checkedAt?: string
  detail: string
  activeOp: {
    id: string
    startedAt: string
    finishedAt?: string
    status: 'running' | 'done' | 'failed' | 'skipped'
    detail?: string
  } | null
}

export interface LinkedPeersResponse {
  local: {
    health?: MachineHealth<PeerReleaseSnapshot>
    name: string
    commit: string | null
    sequence: number | null
    teamVersion: number | null
    mode: AicoUpdateMode
  }
  peers: LinkedPeerRelease[]
}

export interface RemotePeerUpdateResponse {
  id: string
  host: string
  status: 'running' | 'done' | 'failed'
  detail?: string
}

export const PIN_REASON_MAX_LENGTH = 160

/** Strip control characters, collapse whitespace to one line, and cap at 160 chars. */
export function sanitizePinReason(raw: string): string {
  let clean = ''
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    if (code === 0x09 || code === 0x0a || code === 0x0d) clean += ' '
    else if (code >= 0x20 && code !== 0x7f) clean += ch
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, PIN_REASON_MAX_LENGTH)
}

/** First 8 characters of a commit SHA or manifest hash, or null when empty. */
export function shortCommit(sha: string | null | undefined): string | null {
  if (!sha) return null
  const trimmed = sha.trim()
  if (!trimmed) return null
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed
}

/** Normalize full or legacy partial GET /api/collab/release payloads cleanly. */
export function normalizeAicoReleaseStatus(
  raw: Partial<AicoReleaseStatus> | null | undefined,
): AicoReleaseStatus {
  const enabled = Boolean(raw?.enabled)
  const state: AicoReleaseState = raw?.state ?? 'Disabled'
  const defaultMode: AicoUpdateMode =
    state === 'Pinned' ? 'pinned' : enabled ? 'manual' : 'disabled'
  return {
    platform: typeof raw?.platform === 'string' ? raw.platform : '',
    source: raw?.source,
    enabled,
    installKind: raw?.installKind ?? (enabled ? 'collab-guest' : 'workstation'),
    ...(raw?.managedByWorkstation === true && { managedByWorkstation: true }),
    mode: raw?.mode ?? defaultMode,
    state,
    installed: typeof raw?.installed === 'string' ? raw.installed : null,
    installedCommit:
      typeof raw?.installedCommit === 'string' ? raw.installedCommit : null,
    toolsCommit:
      typeof raw?.toolsCommit === 'string' ? raw.toolsCommit : undefined,
    syncCommit:
      typeof raw?.syncCommit === 'string' || raw?.syncCommit === null
        ? raw.syncCommit
        : undefined,
    installedSequence:
      typeof raw?.installedSequence === 'number' ? raw.installedSequence : null,
    available: typeof raw?.available === 'string' ? raw.available : null,
    availableCommit:
      typeof raw?.availableCommit === 'string' ? raw.availableCommit : null,
    availableDigest: raw?.availableDigest ?? null,
    queuedInstall: raw?.queuedInstall ?? null,
    pinReason: typeof raw?.pinReason === 'string' ? raw.pinReason : null,
    pinnedVersion:
      typeof raw?.pinnedVersion === 'string' ? raw.pinnedVersion : null,
    canRollback: Boolean(raw?.canRollback),
    supportsLiveUpdate: raw?.supportsLiveUpdate === true,
    busySessions:
      typeof raw?.busySessions === 'number' && raw.busySessions > 0
        ? Math.floor(raw.busySessions)
        : 0,
    detail: typeof raw?.detail === 'string' ? raw.detail : '',
    checkedAt: typeof raw?.checkedAt === 'string' ? raw.checkedAt : null,
    team: raw?.team ?? null,
    activeOp: raw?.activeOp ?? null,
  }
}

export type ReleaseChipTone =
  | 'ok'
  | 'warn'
  | 'failed'
  | 'off'
  | 'running'
  | 'unknown'

export interface ReleaseStateBadge {
  label: string
  tone: ReleaseChipTone
  dataState: string
}

export function releaseStateBadge(
  release: Pick<AicoReleaseStatus, 'state' | 'activeOp' | 'busySessions'> &
    Partial<Pick<AicoReleaseStatus, 'queuedInstall' | 'source'>>,
): ReleaseStateBadge {
  if (release.activeOp?.status === 'running') {
    if (release.activeOp.action === 'check') {
      return { label: 'Checking…', tone: 'running', dataState: 'Checking' }
    }
    if (release.activeOp.action === 'rollback') {
      return { label: 'Rolling back…', tone: 'running', dataState: 'Updating' }
    }
    if (release.activeOp.action === 'install-when-idle') {
      return { label: 'Preparing…', tone: 'running', dataState: 'Checking' }
    }
    if (release.activeOp.action === 'cancel-install') {
      return { label: 'Canceling…', tone: 'running', dataState: 'Checking' }
    }
    return { label: 'Updating', tone: 'running', dataState: 'Updating' }
  }
  if (
    release.queuedInstall &&
    release.state !== 'Pinned' &&
    release.state !== 'Fault'
  ) {
    return {
      label: 'Install scheduled',
      tone: 'running',
      dataState: 'Deferred',
    }
  }
  switch (release.state) {
    case 'Current':
      if (release.source === 'directory')
        return {
          label: 'Local release',
          tone: 'off',
          dataState: 'Current',
        }
      return { label: 'Current', tone: 'ok', dataState: 'Current' }
    case 'Ready to update':
      return {
        label: 'Ready to update',
        tone: 'running',
        dataState: 'Ready to update',
      }
    case 'Pinned':
      return { label: 'Pinned', tone: 'off', dataState: 'Pinned' }
    case 'Deferred':
      return {
        label: release.busySessions > 0 ? 'Deferred (busy)' : 'Deferred',
        tone: 'warn',
        dataState: 'Deferred',
      }
    case 'Offline':
      return { label: 'Source offline', tone: 'off', dataState: 'Offline' }
    case 'Fault':
      return { label: 'Fault', tone: 'failed', dataState: 'Fault' }
    default:
      return { label: 'Disabled', tone: 'off', dataState: 'Disabled' }
  }
}

// Signed IDs pair a release number with its source digest. Only the number
// belongs in the version line. Keep legacy semantic versions intact.
export function releaseNumber(id: string): string {
  return id.replace(/^(\d+)-[0-9a-f]{8,40}$/i, '$1')
}

export function formatInstalledVersion(
  release: Pick<
    AicoReleaseStatus,
    'installed' | 'installedCommit' | 'installedSequence'
  >,
): string | null {
  if (release.installedSequence !== null)
    return String(release.installedSequence)
  if (release.installed) return releaseNumber(release.installed)
  return null
}

export function formatAvailableVersion(
  release: Pick<AicoReleaseStatus, 'available' | 'availableCommit'>,
): string | null {
  return release.available ? releaseNumber(release.available) : null
}

export function peerKindLabel(kind: LinkedPeerRelease['kind']): string {
  switch (kind) {
    case 'workstation':
      return 'Workstation'
    case 'standby':
      return 'Standby'
    case 'hosted-guest':
      return 'Hosted guest'
    case 'collaborator-vm':
      return 'Collaborator VM'
    case 'worker':
      return 'Worker'
  }
}

export const updateModeLabel: Record<AicoUpdateMode, string> = {
  auto: 'Automatic updates',
  disabled: 'Updates disabled',
  manual: 'Manual updates',
  pinned: 'Version pinned',
}

export function peerVersionText(
  peer: Pick<
    LinkedPeerRelease,
    | 'installedCommit'
    | 'installedSequence'
    | 'drift'
    | 'online'
    | 'hostState'
    | 'health'
  >,
): string {
  if (peer.drift === 'checking') return 'Waiting for the next version report.'
  if (peer.hostState === 'identity_changed') return 'Machine identity changed'
  if (peer.hostState === 'connecting') return 'Connecting…'
  if (peer.installedSequence !== null) {
    return `${peer.online ? 'Installed' : 'Last installed'} · Aico ${peer.installedSequence}`
  }
  if (peer.installedCommit)
    return `${peer.online ? 'Build' : 'Last build'} ${shortCommit(peer.installedCommit)}`
  const last = peer.health?.release
  if (last && (last.sequence || last.commit)) {
    const version = last.sequence
      ? `Aico ${last.sequence}`
      : `Build ${shortCommit(last.commit)}`
    return `Last confirmed · ${version}`
  }
  if (!peer.online) {
    if (peer.hostState === 'unknown') return 'No connection report'
    return peer.hostState === 'powered_off' ? 'Powered off' : 'Offline'
  }
  return 'Version unknown'
}

export interface PeerDriftBadge {
  label: string
  compactLabel: string
  tone: ReleaseChipTone
  title: string
  drift: PeerDriftState
}

/** Drift chip details for a linked peer (used both in AicoReleasePanel and compact host badges). */
function folderBadge(): PeerDriftBadge {
  return {
    label: 'Local release',
    compactLabel: 'Local release',
    tone: 'off',
    title: 'Aico matches the latest release in this machine’s local folder.',
    drift: 'current',
  }
}

// The hub also delivers Team settings and Tether when Aico already matches.
export function peerUpdateState(
  peer: LinkedPeerRelease,
  busyHost: string | null,
  lastError?: string,
) {
  const op = peer.activeOp
  const starting = busyHost === peer.name
  const updating = starting || op?.status === 'running'
  const error =
    updating || !peer.online
      ? null
      : (lastError ??
        (op?.status === 'failed' ? op.detail || 'Update didn’t finish.' : null))
  const progress =
    starting && op?.status !== 'running'
      ? 'Starting update…'
      : 'Installing update…'
  const done =
    !updating &&
    !error &&
    peer.online &&
    peer.drift === 'current' &&
    op?.status === 'done'
      ? 'Update complete'
      : null
  let reason: string | undefined
  if (!updating) {
    if (busyHost) reason = 'Another update is starting.'
    else if (peer.drift === 'ahead')
      reason = 'This machine has a newer release.'
    else if (peer.drift === 'deferred')
      reason = peer.detail || 'Waiting for active sessions.'
  }
  let label = 'Update Aico'
  if (updating) label = 'Updating…'
  else if (error && !reason) label = 'Retry'
  else if (peer.drift === 'current' || peer.drift === 'different')
    label = 'Sync with hub'
  return {
    show:
      peer.managedByOwner &&
      peer.kind !== 'worker' &&
      (updating || (peer.online && peer.canRemoteUpdate)),
    updating,
    error,
    progress,
    done,
    reason,
    label,
  }
}

export function peerDriftBadge(peer: LinkedPeerRelease): PeerDriftBadge {
  const version = peerVersionText(peer)
  const teamNote =
    peer.teamVersion !== null ? ` · team rules v${peer.teamVersion}` : ''
  const ownerPinNote =
    peer.managedByOwner && peer.pinReason ? ` — ${peer.pinReason}` : ''

  if (peer.activeOp?.status === 'running') {
    return {
      label: 'Updating',
      compactLabel: 'Aico updating',
      tone: 'running',
      title: 'Updating Aico on this machine…',
      drift: peer.drift,
    }
  }

  switch (peer.drift) {
    case 'checking':
      return {
        label: 'Checking version',
        compactLabel: 'Checking Aico version',
        tone: 'running',
        title: peer.detail,
        drift: 'checking',
      }
    case 'current':
      if (peer.localChannel) return folderBadge()
      return {
        label: 'Current',
        compactLabel: 'Aico current',
        tone: 'ok',
        title: `Up to date (${version}${teamNote})`,
        drift: 'current',
      }
    case 'different':
      return {
        label: 'Out of sync',
        compactLabel: 'Aico out of sync',
        tone: 'warn',
        title: peer.detail,
        drift: 'different',
      }
    case 'behind':
      return {
        label: 'Update available',
        compactLabel: 'Aico behind',
        tone: 'warn',
        title:
          peer.detail ||
          `Behind this machine (${version}${peer.available ? ` → ${peer.available}` : ''}${teamNote})`,
        drift: 'behind',
      }
    case 'ahead':
      return {
        label: 'Newer build',
        compactLabel: 'Aico ahead',
        tone: 'running',
        title: peer.detail || `Ahead of this machine (${version}${teamNote})`,
        drift: 'ahead',
      }
    case 'pinned':
      return {
        label: 'Pinned',
        compactLabel: 'Aico pinned',
        tone: 'off',
        title: `Updates paused (${version}${teamNote})${ownerPinNote}`,
        drift: 'pinned',
      }
    case 'deferred':
      return {
        label: 'Deferred',
        compactLabel: 'Aico deferred',
        tone: 'warn',
        title:
          peer.detail ||
          `Update waiting for active sessions to finish (${version}${teamNote})`,
        drift: 'deferred',
      }
    case 'stale':
      return {
        label: 'Check again',
        compactLabel: 'Aico stale',
        tone: 'warn',
        title:
          peer.detail ||
          `Release status hasn’t refreshed recently (${version})`,
        drift: 'stale',
      }
    case 'offline':
      return {
        label: peer.hostState === 'powered_off' ? 'Off' : 'Offline',
        compactLabel: peer.hostState === 'powered_off' ? 'Off' : 'Offline',
        tone: 'off',
        title:
          peer.hostState === 'powered_off'
            ? 'Powered off. Last installed version stays ready when it starts.'
            : 'Offline. Release status refreshes when it reconnects.',
        drift: 'offline',
      }
    default:
      return {
        label:
          peer.hostState === 'identity_changed'
            ? 'Verify machine'
            : peer.hostState === 'connecting'
              ? 'Connecting…'
              : 'No version report',
        compactLabel: 'Aico unknown',
        tone: 'unknown',
        title:
          peer.detail ||
          'Older Aico release without version metadata. Sync still works.',
        drift: 'unknown',
      }
  }
}

/**
 * Compact chip for overview surfaces (HostsSheet, MachinesPage, CollaboratorsPage).
 * Calmly omitted when a host is offline or powered off ([G:bfa865f3]).
 */
export function compactPeerDriftChip(
  peer: LinkedPeerRelease | undefined,
  sync?: {
    state?: string
    buildMismatch?: boolean
    release?: PeerReleaseSnapshot
  },
): PeerDriftBadge | null {
  if (peer) {
    if (
      !peer.online ||
      peer.drift === 'offline' ||
      peer.hostState === 'offline' ||
      peer.hostState === 'powered_off'
    ) {
      return null
    }
    return peerDriftBadge(peer)
  }

  if (sync?.release && sync.state !== 'down') {
    const snap = sync.release
    const commit = shortCommit(snap.commit)
    const ver = commit
      ? snap.sequence !== null
        ? `${commit} · #${snap.sequence}`
        : commit
      : 'version reported'
    if (snap.mode === 'pinned' || snap.state === 'Pinned') {
      return {
        label: 'Pinned',
        compactLabel: 'Aico pinned',
        tone: 'off',
        title: `Updates paused (${ver})`,
        drift: 'pinned',
      }
    }
    if (snap.state === 'Deferred') {
      return {
        label: 'Deferred',
        compactLabel: 'Aico deferred',
        tone: 'warn',
        title: `Update waiting for active sessions (${ver})`,
        drift: 'deferred',
      }
    }
    if (snap.state === 'Ready to update' || sync.buildMismatch) {
      return {
        label: 'Update available',
        compactLabel: 'Aico behind',
        tone: 'warn',
        title: `Behind this machine (${ver})`,
        drift: 'behind',
      }
    }
    if (snap.state === 'Current') {
      if (snap.localChannel) return folderBadge()
      return {
        label: 'Current',
        compactLabel: 'Aico current',
        tone: 'ok',
        title: `Up to date (${ver})`,
        drift: 'current',
      }
    }
  }

  return null
}

/**
 * Combine provider CLI indicator state with Aico's own release status for the
 * single owner-only footer `↑` button.
 * Keeps a scheduled install reachable so it can be canceled from Updates.
 */
export function combineUpdateIndicators(
  provider: UpdateIndicatorState,
  aico: AicoReleaseStatus | null,
): UpdateIndicatorState {
  const aicoRunning = aico?.activeOp?.status === 'running'
  const aicoFault =
    aico !== null &&
    (aico.state === 'Fault' || aico.activeOp?.status === 'failed')
  const aicoReady =
    aico !== null &&
    (aico.state === 'Ready to update' ||
      (aico.state === 'Deferred' && Boolean(aico.availableDigest)))

  if (provider.kind === 'running') {
    return aicoRunning
      ? { ...provider, label: 'Updating Aico and tools…' }
      : provider
  }
  if (aicoRunning && aico?.activeOp) {
    const label = {
      rollback: 'Rolling back Aico…',
      check: 'Checking Aico updates…',
      update: 'Updating Aico…',
      'install-when-idle': 'Preparing Aico release…',
      'cancel-install': 'Canceling scheduled Aico install…',
    }[aico.activeOp.action]
    return {
      kind: 'running',
      completed: 1,
      total: 2,
      label,
    }
  }

  if (provider.kind === 'attention') {
    return aicoFault
      ? {
          ...provider,
          label: 'Aico and tool updates need attention · open Updates',
        }
      : provider
  }
  if (aicoFault) {
    return {
      kind: 'attention',
      outcome: 'failed',
      label: 'Aico update needs attention · open Updates',
      fingerprint: `aico-fault:${aico?.activeOp?.id ?? aico?.checkedAt ?? 'fault'}`,
    }
  }

  if (provider.kind === 'success') {
    return provider
  }

  if (provider.kind === 'available') {
    if (aicoReady) {
      const rest = provider.label.replace(/^Updates ready · /, '')
      return {
        kind: 'available',
        behindCount: provider.behindCount + 1,
        label: `Updates ready · Aico and ${rest}`,
      }
    }
    return provider
  }
  if (aico?.queuedInstall) {
    return {
      kind: 'available',
      behindCount: 1,
      label:
        aico.mode === 'pinned'
          ? 'Scheduled Aico install paused'
          : 'Aico install scheduled',
    }
  }
  if (aicoReady) {
    return {
      kind: 'available',
      behindCount: 1,
      label: 'Aico update ready',
    }
  }

  return provider
}

// -- HTTP API calls (1:1 with Wave 2 spec §1.2) ------------------------------

export async function fetchAicoRelease(
  signal?: AbortSignal,
): Promise<AicoReleaseStatus> {
  const raw = await apiFetch<Partial<AicoReleaseStatus>>(
    '/api/collab/release',
    { signal, cache: 'no-store' },
    'Couldn’t check the Aico release',
  )
  return normalizeAicoReleaseStatus(raw)
}

export async function setAicoReleaseMode(
  mode: AicoUpdateMode,
  reason?: string,
): Promise<AicoReleaseStatus> {
  const body: { mode: AicoUpdateMode; reason?: string } = { mode }
  if (reason !== undefined) {
    body.reason = sanitizePinReason(reason)
  }
  const raw = await apiFetch<Partial<AicoReleaseStatus>>(
    '/api/collab/release/mode',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    'Couldn’t update Aico release mode',
  )
  return normalizeAicoReleaseStatus(raw)
}

export async function triggerAicoReleaseOp(
  action: AicoReleaseAction,
  digest?: string,
): Promise<{ op: AicoReleaseOp }> {
  const fallback = {
    check: 'Couldn’t check for Aico updates',
    update: 'Couldn’t start Aico update',
    rollback: 'Couldn’t roll back Aico',
    'install-when-idle': 'Couldn’t schedule the Aico install',
    'cancel-install': 'Couldn’t cancel the Aico install',
  }[action]
  return apiFetch<{ op: AicoReleaseOp }>(
    `/api/collab/release/${action}`,
    {
      method: 'POST',
      ...(digest
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ digest }),
          }
        : {}),
    },
    fallback,
  )
}

export async function fetchLinkedPeerReleases(
  signal?: AbortSignal,
): Promise<LinkedPeersResponse> {
  const raw = await apiFetch<Partial<LinkedPeersResponse>>(
    '/api/collab/releases/peers',
    { signal, cache: 'no-store' },
    'Couldn’t load linked installs',
  )
  return {
    local: raw?.local ?? {
      name: '',
      commit: null,
      sequence: null,
      teamVersion: null,
      mode: 'disabled',
    },
    peers: Array.isArray(raw?.peers) ? raw.peers : [],
  }
}

export async function triggerOwnerPeerUpdate(
  host: string,
): Promise<RemotePeerUpdateResponse> {
  return apiFetch<RemotePeerUpdateResponse>(
    `/api/collab/releases/peers/${encodeURIComponent(host)}/update`,
    { method: 'POST' },
    `Couldn’t start update on ${host}`,
  )
}

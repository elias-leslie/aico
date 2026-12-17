// Client API for Collab invites, permissions, peer hub onboarding, and Option 2 state sync.

function fetchWithAuth(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { credentials: 'include', ...init })
}

export type UserRole = 'owner' | 'collaborator'
export type SessionVisibility = 'hidden' | 'watch' | 'join'
export type OnboardingOs = 'macos' | 'linux' | 'windows'
export type OnboardingVmMode = 'fresh_vm' | 'existing_vm' | 'direct'
export type CollabInviteStatus =
  | 'pending'
  | 'setup'
  | 'enrolled'
  | 'paired'
  | 'revoked'

export interface UserPermissions {
  projects: 'all' | string[]
  hosts?: 'all' | string[]
  interactiveTerminals: boolean
  managePreviews: boolean
  linkPeerHub: boolean
  viewChanges?: boolean
  reviewChanges?: boolean
  yourSessions?: SessionVisibility
  yourSessionsByProject?: Record<string, SessionVisibility>
}

export interface CollabUser {
  email: string
  name: string
  role: UserRole
  permissions: UserPermissions
}

export interface CollabInvite {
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
  status: CollabInviteStatus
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

export type CollabStateSyncState = 'unconfigured' | 'synced' | 'off' | 'stale'

export interface CollabStateSyncStatus {
  state: CollabStateSyncState
  configured: boolean
  repoUrl: string | null
  branch: string
  personId: string
  patLoginName: string
  patConfigured: boolean
  ageKeyLoginName: string
  ageKeyConfigured: boolean
  ageRecipientsCount: number
  intervalSeconds: number
  lastSyncAt: string | null
  lastPullAt: string | null
  lastPushAt: string | null
  pendingPush: boolean
  detail: string
  watermarks: Record<string, string>
}

export interface CollabOverview {
  multiUserEnabled: boolean
  hub: {
    name: string
    url: string
    publicHost: string | null
    domain: string
    fleetHostname: string | null
    identity: {
      name: string
      role: string
      publicKey: string
      code?: string
    } | null
    personalHost?: boolean
    interactiveCollabAllowed?: boolean
    browserSignInConfigured?: boolean
  }
  cloudflare: {
    configured: boolean
    domain: string | null
  }
  collabStateSync?: CollabStateSyncStatus
  projects: { id: string; name: string; rootPath: string | null }[]
  availableHosts?: string[]
  dedicatedHosts?: Record<string, string>
  users: CollabUser[]
  invites: CollabInvite[]
}

/** Dedicated VMs only appear for their assigned collaborator, even with an all-host grant. */
export function collabHostChoices(
  data: CollabOverview,
  email: string,
  current: string[] = [],
) {
  const names = [
    data.hub.name.toLowerCase(),
    ...(data.availableHosts ?? []),
    ...current,
  ]
  return [...new Set(names)].filter((host) => {
    const assigned = data.dedicatedHosts?.[host.toLowerCase()]
    return !assigned || assigned === email.trim().toLowerCase()
  })
}

export interface InviteDetailResponse {
  invite: CollabInvite
  hub: {
    name: string
    url: string
    domain: string
    fleetHostname: string | null
    publicKey: string | null
    code: string | null
  }
  projects: { id: string; name: string }[]
  bundleFilename: string
  bundleUrl: string
  agentPrompt: string | null
  manualCommand: string
}

export interface CreateInviteResult {
  invite: CollabInvite
  inviteUrl: string
  cloudflare: {
    policySynced: boolean
    tunnelProvisioned: boolean
    detail: string
  }
}

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      detail?: string
      error?: string
    } | null
    throw new Error(body?.detail || body?.error || `HTTP ${res.status}`)
  }
  return (await res.json()) as T
}

export async function fetchCollabOverview(): Promise<CollabOverview> {
  return readJson<CollabOverview>(await fetchWithAuth('/api/collab'))
}

export async function updateCollabStateSync(input: {
  repoUrl?: string | null
  branch?: string
  patLoginName?: string
  ageKeyLoginName?: string
  personId?: string
  intervalSeconds?: number
  ageRecipients?: string[]
}): Promise<{ status: CollabStateSyncStatus }> {
  return readJson<{ status: CollabStateSyncStatus }>(
    await fetchWithAuth('/api/collab/state-sync', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

export async function triggerCollabStateSync(): Promise<{
  status: CollabStateSyncStatus
}> {
  return readJson<{ status: CollabStateSyncStatus }>(
    await fetchWithAuth('/api/collab/state-sync/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
  )
}

export async function createCollabInvite(input: {
  email: string
  name: string
  role: UserRole
  deviceSlug?: string
  domainMode: 'host' | 'custom'
  permissions: UserPermissions
}): Promise<CreateInviteResult> {
  return readJson<CreateInviteResult>(
    await fetchWithAuth('/api/collab/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

export async function updateCollabUser(
  email: string,
  input: {
    name?: string
    role?: UserRole
    permissions?: Partial<UserPermissions>
  },
): Promise<{ user: CollabUser }> {
  return readJson<{ user: CollabUser }>(
    await fetchWithAuth(`/api/collab/users/${encodeURIComponent(email)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

export async function revokeCollabUser(
  email: string,
): Promise<{ revoked: boolean; cloudflare: string }> {
  return readJson<{ revoked: boolean; cloudflare: string }>(
    await fetchWithAuth(`/api/collab/users/${encodeURIComponent(email)}`, {
      method: 'DELETE',
    }),
  )
}

export async function cancelCollabInvite(
  id: string,
): Promise<{ invite: CollabInvite }> {
  return readJson<{ invite: CollabInvite }>(
    await fetchWithAuth(`/api/collab/invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  )
}

export async function approveCollabPeer(id: string): Promise<{
  invite: CollabInvite
  peerName: string
  pin: { pinned: boolean; note: string }
  fleet: { updated: boolean; note: string }
}> {
  return readJson(
    await fetchWithAuth(
      `/api/collab/invites/${encodeURIComponent(id)}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    ),
  )
}

export async function fetchInviteDetail(
  id: string,
): Promise<InviteDetailResponse> {
  return readJson<InviteDetailResponse>(
    await fetchWithAuth(`/api/invites/${encodeURIComponent(id)}`),
  )
}

export async function saveInviteSetup(
  id: string,
  input: {
    name?: string
    os: OnboardingOs
    vmMode: OnboardingVmMode
    deviceSlug: string
    domainMode: 'host' | 'custom'
    customDomain?: string
    browserOnly?: boolean
  },
): Promise<{
  invite: CollabInvite
  bundleFilename: string
  bundleUrl: string
  agentPrompt: string | null
  manualCommand: string
}> {
  return readJson(
    await fetchWithAuth(`/api/invites/${encodeURIComponent(id)}/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

export async function submitInviteEnrollment(
  id: string,
  pairingString: string,
): Promise<{ invite: CollabInvite; message: string }> {
  return readJson(
    await fetchWithAuth(`/api/invites/${encodeURIComponent(id)}/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingString }),
    }),
  )
}

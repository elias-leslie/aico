'use client'

import {
  Check,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  compactPeerDriftChip,
  type LinkedPeerRelease,
  peerDriftBadge,
  peerKindLabel,
  peerUpdateState,
  peerVersionText,
  type ReleaseChipTone,
} from '@/lib/api/aico-release'
import {
  approveCollabPeer,
  type CollabInvite,
  type CollabOverview,
  type CollabStateSyncStatus,
  type CollabUser,
  type CreateInviteResult,
  cancelCollabInvite,
  fetchCollabOverview,
  revokeCollabUser,
  type UserPermissions,
  updateCollabUser,
} from '@/lib/api/collab'
import { useLinkedReleases } from '@/lib/hooks/use-aico-release'
import {
  Actions,
  type Chip,
  Group,
  Notice,
  Quiet,
  Row,
  SectionHead,
} from '../settings/kit'
import kit from '../settings/kit.module.css'
import { HelpTip } from '../ui/HelpTip'
import { CollaboratorRow } from './CollaboratorRow'
import styles from './CollaboratorsPage.module.css'
import { CollabSyncCard } from './CollabSyncCard'
import { InviteForm } from './InviteForm'
import { MaintenancePanel } from './MaintenancePanel'

const PERSONAL_HOSTS = new Set(['davion-sidarli', 'davion-gem', 'aico'])

function isPersonalHub(overview: CollabOverview | null): boolean {
  if (!overview) return false
  if (overview.hub.interactiveCollabAllowed === false) return true
  if (typeof overview.hub.personalHost === 'boolean') {
    return overview.hub.personalHost
  }
  return PERSONAL_HOSTS.has(overview.hub.name.trim().toLowerCase())
}

function inviteChip(status: CollabInvite['status']): {
  chip: Chip
  label: string
} {
  switch (status) {
    case 'paired':
      return { chip: 'ok', label: 'paired' }
    case 'enrolled':
      return { chip: 'warn', label: 'awaiting approval' }
    case 'setup':
      return { chip: 'running', label: 'setting up' }
    case 'revoked':
      return { chip: 'off', label: 'link canceled' }
    default:
      return { chip: 'late', label: 'pending' }
  }
}

function toKitChip(tone: ReleaseChipTone): Chip {
  if (tone === 'unknown') return 'off'
  return tone
}

// A hostname can be proposed before provisioning or supplied by a guest.
// Only link the exact browser host provisioned on this hub’s managed domain.
function guestBrowserHost(
  invite: CollabInvite,
  { cloudflare, hub }: CollabOverview,
): string | null {
  const { deviceSlug, peerHostname } = invite
  const { domain } = cloudflare
  if (
    !invite.permissions.linkPeerHub ||
    !['setup', 'enrolled', 'paired'].includes(invite.status) ||
    invite.domainMode !== 'host' ||
    invite.customDomain ||
    invite.tunnelProvisioned !== true ||
    typeof invite.accessAud !== 'string' ||
    !invite.accessAud.trim() ||
    cloudflare.configured !== true ||
    !domain ||
    domain !== hub.domain ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    !deviceSlug ||
    !/^[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?$/.test(deviceSlug) ||
    deviceSlug !== invite.enrolledDevice ||
    peerHostname !== `collab-${deviceSlug}.${domain}` ||
    peerHostname.length > 253 ||
    peerHostname === hub.publicHost
  ) {
    return null
  }
  return peerHostname
}

function findPeerForInvite(
  invite: CollabInvite,
  peers: readonly LinkedPeerRelease[],
): LinkedPeerRelease | undefined {
  const slug = invite.enrolledDevice ?? invite.deviceSlug
  const expectedName = slug ? `collab-${slug}` : null
  return peers.find(
    (peer) =>
      (expectedName !== null && peer.name === expectedName) ||
      (invite.peerHostname !== null && peer.hostname === invite.peerHostname),
  )
}

export function CollaboratorsPage() {
  const [data, setData] = useState<CollabOverview | null>(null)
  const linked = useLinkedReleases(Boolean(data))
  const [loadError, setLoadError] = useState('')
  const [checking, setChecking] = useState(true)
  const [asOf, setAsOf] = useState('')
  const request = useRef(0)
  const [saved, setSaved] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [showInviteForm, setShowInviteForm] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [lastCreatedUrl, setLastCreatedUrl] = useState<string | null>(null)

  const load = useCallback(async () => {
    const id = ++request.current
    setChecking(true)
    setLoadError('')
    try {
      const overview = await fetchCollabOverview()
      if (request.current !== id) return
      setData(overview)
      setAsOf(new Date().toLocaleTimeString())
    } catch (err) {
      if (request.current === id)
        setLoadError((err as Error).message || 'Unable to reach this hub')
    } finally {
      if (request.current === id) setChecking(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(key)
      setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 2000)
    } catch {
      setMessage(`Copy manually: ${text}`)
    }
  }

  const handleInviteCreated = async (res: CreateInviteResult) => {
    setLastCreatedUrl(res.inviteUrl)
    setMessage(
      `Access granted on this hub for ${res.invite.name}. Setup link ready.${res.cloudflare?.detail ? ` Cloudflare · ${res.cloudflare.detail}` : ''}`,
    )
    setShowInviteForm(false)
    await load()
  }

  const handleUpdateUser = async (
    user: CollabUser,
    nextPermissions: Partial<UserPermissions>,
  ) => {
    setBusyKey(`user:${user.email}`)
    setError('')
    setMessage('')
    setLastCreatedUrl(null)
    try {
      const { user: updated } = await updateCollabUser(user.email, {
        permissions: nextPermissions,
      })
      setData(
        (prev) =>
          prev && {
            ...prev,
            users: prev.users.map((u) =>
              u.email === user.email ? updated : u,
            ),
          },
      )
      setSaved((prev) => ({ ...prev, [user.email]: 'Saved' }))
    } catch (err) {
      setSaved((prev) => ({ ...prev, [user.email]: "Couldn't save" }))
      setError((err as Error).message || 'Could not update permissions')
    } finally {
      setBusyKey(null)
    }
  }

  const handleRevokeUser = async (user: CollabUser) => {
    setBusyKey(`revoke:${user.email}`)
    setError('')
    setMessage('')
    setLastCreatedUrl(null)
    try {
      const res = await revokeCollabUser(user.email)
      setMessage(`Revoked ${user.name} (${user.email}). ${res.cloudflare}.`)
      await load()
    } catch (err) {
      setError((err as Error).message || 'Could not revoke access')
    } finally {
      setBusyKey(null)
    }
  }

  const handleApprovePeer = async (invite: CollabInvite) => {
    setBusyKey(`approve:${invite.id}`)
    setError('')
    setMessage('')
    setLastCreatedUrl(null)
    try {
      const res = await approveCollabPeer(invite.id)
      setMessage(
        `Paired ${res.peerName}. Check the connection on both computers before relying on sync.`,
      )
      await load()
    } catch (err) {
      setError((err as Error).message || 'Could not approve peer hub')
    } finally {
      setBusyKey(null)
    }
  }

  const handleCancelInvite = async (invite: CollabInvite) => {
    setBusyKey(`cancel:${invite.id}`)
    setError('')
    setLastCreatedUrl(null)
    try {
      await cancelCollabInvite(invite.id)
      setMessage(
        `Canceled setup link for ${invite.email}. Browser access is unchanged.`,
      )
      await load()
    } catch (err) {
      setError((err as Error).message || 'Could not cancel invite')
    } finally {
      setBusyKey(null)
    }
  }

  const handleStateSyncUpdated = (nextStatus: CollabStateSyncStatus) => {
    setData((prev) => (prev ? { ...prev, collabStateSync: nextStatus } : prev))
  }

  const personalHost = isPersonalHub(data)
  const current = !checking && !loadError
  const editingDisabled = !current || !!busyKey
  const pendingApprovals = (data?.invites ?? []).filter(
    (inv) => inv.status === 'enrolled',
  )
  const ownerCount = (data?.users ?? []).filter(
    (u) => u.role === 'owner',
  ).length
  const linkedHubs = linked.peers.filter(
    (peer) => peer.kind === 'collaborator-vm' || peer.kind === 'hosted-guest',
  )

  return (
    <div className={kit.page}>
      <SectionHead
        title="Collaborators"
        sub={
          data
            ? `${data.hub.name} · ${
                data.cloudflare.configured
                  ? `Cloudflare auto-sync on ${data.cloudflare.domain}`
                  : 'Cloudflare sync manual on this hub'
              }`
            : 'People, invites, and paired peer hubs'
        }
      >
        <a href="/setup-assist" className="lantern-btn small">
          Setup assistance
        </a>
        <button
          type="button"
          className="lantern-btn small"
          disabled={checking || !!busyKey}
          onClick={() => {
            void load()
            if (!linked.unavailable) void linked.refresh()
          }}
        >
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
        <button
          type="button"
          className="lantern-btn primary small"
          disabled={!data || editingDisabled}
          onClick={() => setShowInviteForm((v) => !v)}
        >
          <Plus size={14} aria-hidden="true" />
          {showInviteForm ? 'Close' : 'Invite collaborator'}
        </button>
      </SectionHead>

      <div className={styles.directionNote}>
        <Shield size={15} className={styles.directionIcon} aria-hidden="true" />
        <span>
          <strong>Controls what collaborators can do on this hub.</strong>{' '}
          Pairing and syncing records or Team messages don’t give you remote
          control of their computer. They manage session access in their own
          Aico.{' '}
          <HelpTip label="What is a hub?">
            A hub is an Aico workspace with its own access rules.
          </HelpTip>
        </span>
      </div>

      {current &&
        !personalHost &&
        typeof data?.hub.browserSignInConfigured === 'boolean' && (
          <Quiet>
            {data.hub.browserSignInConfigured
              ? 'Remote sign-in is configured. Test the connection from another device.'
              : 'Remote sign-in is not configured for this hub.'}
          </Quiet>
        )}
      {checking && (
        <Quiet>
          {data ? 'Refreshing collaborators…' : 'Loading collaborators…'}
        </Quiet>
      )}
      {loadError && (
        <Notice
          failed
          actions={
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void load()}
            >
              Retry
            </button>
          }
        >
          Couldn’t load collaborators. {loadError}{' '}
          {data && `Showing saved details from ${asOf}.`}
        </Notice>
      )}
      {error && <Notice failed>{error}</Notice>}

      {message && (
        <Notice
          actions={
            lastCreatedUrl ? (
              <button
                type="button"
                className="lantern-btn small"
                disabled={editingDisabled}
                onClick={() => void copyText('latest-invite', lastCreatedUrl)}
              >
                {copiedId === 'latest-invite' ? (
                  <>
                    <Check size={14} aria-hidden="true" />
                    Copied link
                  </>
                ) : (
                  <>
                    <Copy size={14} aria-hidden="true" />
                    Copy invite link
                  </>
                )}
              </button>
            ) : undefined
          }
        >
          {message}
        </Notice>
      )}

      {data && (
        <>
          {showInviteForm && (
            <InviteForm
              data={data}
              personalHost={personalHost}
              busy={editingDisabled}
              onBusyChange={(b) => setBusyKey(b ? 'create-invite' : null)}
              onCreated={handleInviteCreated}
              onError={setError}
              onClose={() => setShowInviteForm(false)}
            />
          )}

          <Group title="People" count={data.users.length}>
            {data.users.length === 0 ? (
              <Quiet>
                Single-owner mode active. Create an invite to enable multi-user
                access on this hub.
              </Quiet>
            ) : (
              data.users.map((user) => (
                <CollaboratorRow
                  key={user.email}
                  user={user}
                  data={data}
                  personalHost={personalHost}
                  ownerCount={ownerCount}
                  current={current}
                  disabled={editingDisabled}
                  saveStatus={
                    busyKey === `user:${user.email}`
                      ? 'Saving…'
                      : saved[user.email]
                  }
                  onUpdate={handleUpdateUser}
                  onRevoke={handleRevokeUser}
                />
              ))
            )}
          </Group>

          {pendingApprovals.length > 0 && (
            <Group
              title="Waiting for peer approval"
              count={pendingApprovals.length}
            >
              {pendingApprovals.map((inv) => (
                <Row
                  key={inv.id}
                  name={`${inv.name} · collab-${inv.enrolledDevice ?? inv.deviceSlug ?? 'peer'}`}
                  meta={`${inv.email} · ${inv.enrolledOs ?? 'OS unknown'} · fingerprint ${inv.enrolledCode ?? 'unavailable'}`}
                  chip="warn"
                  chipText="approve peer"
                  defaultOpen
                >
                  <Quiet>
                    Public Ed25519 key: <code>{inv.enrolledPublicKey}</code>
                  </Quiet>
                  <Actions>
                    <button
                      type="button"
                      className="lantern-btn primary small"
                      disabled={editingDisabled}
                      onClick={() => void handleApprovePeer(inv)}
                    >
                      <ShieldCheck size={14} aria-hidden="true" />
                      {busyKey === `approve:${inv.id}`
                        ? 'Pairing…'
                        : `Approve ${inv.name}’s computer`}
                    </button>
                  </Actions>
                </Row>
              ))}
            </Group>
          )}

          <Group title="Invites" count={data.invites.length}>
            {data.invites.length === 0 ? (
              <Quiet>No invites sent yet.</Quiet>
            ) : (
              data.invites.map((inv) => {
                const state = inviteChip(inv.status)
                const peer =
                  inv.status === 'paired'
                    ? findPeerForInvite(inv, linked.peers)
                    : undefined
                const driftChip = peer ? compactPeerDriftChip(peer) : null
                const guestHost = current ? guestBrowserHost(inv, data) : null
                const baseMeta = guestHost
                  ? `${guestHost} · separate sign-in`
                  : inv.permissions.linkPeerHub && inv.status !== 'revoked'
                    ? 'No verified guest link'
                    : 'Browser access'
                return (
                  <Row
                    key={inv.id}
                    name={`${inv.name} (${inv.email})`}
                    meta={
                      driftChip && peer ? (
                        <span className={styles.metaWithChip}>
                          <span>{baseMeta}</span>
                          <span
                            className={`status-chip ${driftChip.tone} ${styles.inlineChip}`}
                            data-testid={`collab-invite-release-${peer.name}`}
                            data-drift={driftChip.drift}
                            title={driftChip.title}
                          >
                            {driftChip.compactLabel}
                          </span>
                        </span>
                      ) : (
                        baseMeta
                      )
                    }
                    chip={state.chip}
                    chipText={
                      inv.expired && inv.status === 'pending'
                        ? 'link expired'
                        : state.label
                    }
                  >
                    {guestHost && (
                      <Quiet>
                        Sign in through Cloudflare Access. The guest owner
                        decides which sessions you can see or run.
                      </Quiet>
                    )}
                    <Quiet>
                      {inv.expired ? 'Expired setup link' : 'Setup link'} ·{' '}
                      <code>{inv.inviteUrl}</code>
                    </Quiet>
                    {inv.status !== 'revoked' && (
                      <Quiet>
                        Canceling the setup link keeps browser access. To remove
                        access, use People → Revoke access.
                      </Quiet>
                    )}
                    <Actions>
                      {guestHost && (
                        <a
                          href={`https://${guestHost}/`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="lantern-btn small"
                        >
                          <ExternalLink size={14} aria-hidden="true" />
                          Open guest Aico
                        </a>
                      )}
                      <button
                        type="button"
                        className="lantern-btn small"
                        disabled={
                          editingDisabled ||
                          inv.status === 'revoked' ||
                          inv.expired
                        }
                        onClick={() => void copyText(inv.id, inv.inviteUrl)}
                      >
                        {copiedId === inv.id ? (
                          <>
                            <Check size={14} aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={14} aria-hidden="true" />
                            Copy invite link
                          </>
                        )}
                      </button>
                      {inv.status !== 'revoked' && (
                        <button
                          type="button"
                          className="lantern-btn small"
                          disabled={editingDisabled}
                          onClick={() => void handleCancelInvite(inv)}
                        >
                          Cancel setup link
                        </button>
                      )}
                    </Actions>
                  </Row>
                )
              })
            )}
          </Group>

          {!linked.unavailable && linkedHubs.length > 0 && (
            <Group title="Linked hubs" count={linkedHubs.length}>
              {linkedHubs.map((peer) => {
                const drift = peerDriftBadge(peer)
                const update = peerUpdateState(
                  peer,
                  linked.busyHost,
                  linked.peerErrors[peer.name],
                )
                const metaParts = [
                  peerKindLabel(peer.kind),
                  peerVersionText(peer),
                  peer.teamVersion !== null ? `rules v${peer.teamVersion}` : '',
                  peer.managedByOwner && peer.pinReason ? peer.pinReason : '',
                ].filter(Boolean)
                return (
                  <Row
                    key={peer.name}
                    id={`linked-hub-${peer.name}`}
                    name={peer.hostname || peer.name}
                    meta={
                      <span
                        data-testid={`collab-peer-release-${peer.name}`}
                        data-drift={peer.drift}
                      >
                        {metaParts.join(' · ')}
                      </span>
                    }
                    chip={peer.online ? toKitChip(drift.tone) : 'off'}
                    chipText={drift.label}
                    chipTitle={drift.title}
                  >
                    {update.show && !update.updating && !update.reason && (
                      <Quiet>
                        Sync includes Aico and hub tools. Aico may restart.
                      </Quiet>
                    )}
                    {update.updating && (
                      <span role="status">{update.progress}</span>
                    )}
                    {update.done && <span role="status">{update.done}</span>}
                    {update.error && <Notice failed>{update.error}</Notice>}
                    {update.show ? (
                      <Actions>
                        <button
                          type="button"
                          className={`lantern-btn small ${
                            peer.drift === 'behind' &&
                            !update.updating &&
                            !update.reason
                              ? 'primary'
                              : ''
                          }`}
                          disabled={
                            update.updating ||
                            Boolean(update.reason || linked.error)
                          }
                          title={update.reason}
                          data-testid={`collab-peer-update-${peer.name}`}
                          onClick={() =>
                            void linked.triggerPeerUpdate(peer.name)
                          }
                        >
                          {update.label}
                        </button>
                      </Actions>
                    ) : !peer.managedByOwner ? (
                      <Quiet>
                        <span data-testid={`collab-peer-note-${peer.name}`}>
                          Updated on collaborator’s Mac.
                        </span>
                      </Quiet>
                    ) : null}
                  </Row>
                )
              })}
            </Group>
          )}

          <CollabSyncCard
            status={data?.collabStateSync}
            onUpdated={handleStateSyncUpdated}
          />
          <MaintenancePanel />
        </>
      )}
    </div>
  )
}

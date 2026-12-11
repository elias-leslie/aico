'use client'

import { Check, Copy, Plus, RefreshCw, Shield, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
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
import { CollaboratorRow } from './CollaboratorRow'
import styles from './CollaboratorsPage.module.css'
import { CollabSyncCard } from './CollabSyncCard'
import { InviteForm } from './InviteForm'

const PERSONAL_HOSTS = new Set(['davion-sidarli', 'davion-gem', 'aico'])

function isPersonalHub(overview: CollabOverview | null): boolean {
  if (!overview) return false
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
      return { chip: 'off', label: 'revoked' }
    default:
      return { chip: 'late', label: 'pending' }
  }
}

export function CollaboratorsPage() {
  const [data, setData] = useState<CollabOverview | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [showInviteForm, setShowInviteForm] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [lastCreatedUrl, setLastCreatedUrl] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const overview = await fetchCollabOverview()
      setData(overview)
      setError('')
    } catch (err) {
      setError((err as Error).message || 'Could not load collaborators')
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
    setMessage(`Invite ready for ${res.invite.name}. ${res.cloudflare.detail}.`)
    setShowInviteForm(false)
    await load()
  }

  const handleUpdateUser = async (
    user: CollabUser,
    nextPermissions: UserPermissions,
  ) => {
    setBusyKey(`user:${user.email}`)
    setError('')
    setMessage('')
    setLastCreatedUrl(null)
    try {
      await updateCollabUser(user.email, { permissions: nextPermissions })
      setMessage(`Updated permissions for ${user.name}.`)
      await load()
    } catch (err) {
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
      setMessage(`Paired ${res.peerName} (${res.pin.note}; ${res.fleet.note}).`)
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
      setMessage(`Canceled invite for ${invite.email}.`)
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
  const pendingApprovals = (data?.invites ?? []).filter(
    (inv) => inv.status === 'enrolled',
  )
  const ownerCount = (data?.users ?? []).filter(
    (u) => u.role === 'owner',
  ).length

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
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => void load()}
        >
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
        <button
          type="button"
          className="lantern-btn primary small"
          onClick={() => setShowInviteForm((v) => !v)}
        >
          <Plus size={14} aria-hidden="true" />
          {showInviteForm ? 'Close' : 'Invite collaborator'}
        </button>
      </SectionHead>

      <div className={styles.directionNote}>
        <Shield size={15} className={styles.directionIcon} aria-hidden="true" />
        <span>
          <strong>Controls what collaborators see on this hub.</strong> What you
          see on a collaborator’s hub is configured on theirs.
        </span>
      </div>

      {error && <Notice failed>{error}</Notice>}

      {message && (
        <Notice
          actions={
            lastCreatedUrl ? (
              <button
                type="button"
                className="lantern-btn small"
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

      <CollabSyncCard
        status={data?.collabStateSync}
        onUpdated={handleStateSyncUpdated}
      />

      {showInviteForm && (
        <InviteForm
          data={data}
          personalHost={personalHost}
          busy={busyKey === 'create-invite'}
          onBusyChange={(b) => setBusyKey(b ? 'create-invite' : null)}
          onCreated={handleInviteCreated}
          onError={setError}
          onClose={() => setShowInviteForm(false)}
        />
      )}

      {pendingApprovals.length > 0 && (
        <Group
          title="Waiting for peer approval"
          count={pendingApprovals.length}
        >
          {pendingApprovals.map((inv) => (
            <Row
              key={inv.id}
              name={`${inv.name} · collab-${inv.enrolledDevice ?? inv.deviceSlug ?? 'peer'}`}
              meta={`${inv.email} · ${inv.enrolledOs ?? 'linux'} · fingerprint ${inv.enrolledCode ?? 'ready'}`}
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
                  disabled={busyKey === `approve:${inv.id}`}
                  onClick={() => void handleApprovePeer(inv)}
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  {busyKey === `approve:${inv.id}`
                    ? 'Pairing…'
                    : 'Approve & pair hub'}
                </button>
              </Actions>
            </Row>
          ))}
        </Group>
      )}

      <Group title="People" count={data?.users.length ?? 0}>
        {!data ? (
          <Quiet>Loading collaborators…</Quiet>
        ) : data.users.length === 0 ? (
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
              busyKey={busyKey}
              onUpdate={handleUpdateUser}
              onRevoke={handleRevokeUser}
            />
          ))
        )}
      </Group>

      <Group title="Invites" count={data?.invites.length ?? 0}>
        {(data?.invites ?? []).length === 0 ? (
          <Quiet>No invites sent yet.</Quiet>
        ) : (
          (data?.invites ?? []).map((inv) => {
            const state = inviteChip(inv.status)
            return (
              <Row
                key={inv.id}
                name={`${inv.name} (${inv.email})`}
                meta={
                  inv.peerHostname
                    ? `${inv.peerHostname} · ${inv.domainMode === 'custom' ? 'custom domain' : 'managed domain'}`
                    : 'browser access'
                }
                chip={state.chip}
                chipText={state.label}
              >
                <Quiet>
                  Invite link: <code>{inv.inviteUrl}</code>
                </Quiet>
                <Actions>
                  <button
                    type="button"
                    className="lantern-btn small"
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
                  {inv.status === 'enrolled' && (
                    <button
                      type="button"
                      className="lantern-btn primary small"
                      disabled={busyKey === `approve:${inv.id}`}
                      onClick={() => void handleApprovePeer(inv)}
                    >
                      <ShieldCheck size={14} aria-hidden="true" />
                      Approve & pair
                    </button>
                  )}
                  {inv.status !== 'revoked' && (
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={busyKey === `cancel:${inv.id}`}
                      onClick={() => void handleCancelInvite(inv)}
                    >
                      Cancel invite
                    </button>
                  )}
                </Actions>
              </Row>
            )
          })
        )}
      </Group>
    </div>
  )
}

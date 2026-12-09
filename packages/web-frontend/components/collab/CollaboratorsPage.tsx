'use client'

import { Check, Copy, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import {
  approveCollabPeer,
  type CollabInvite,
  type CollabOverview,
  type CollabUser,
  cancelCollabInvite,
  createCollabInvite,
  fetchCollabOverview,
  revokeCollabUser,
  type UserPermissions,
  type UserRole,
  updateCollabUser,
} from '@/lib/api/collab'
import {
  Actions,
  type Chip,
  Form,
  Group,
  Notice,
  Quiet,
  Row,
  SectionHead,
  Switch,
} from '../settings/kit'
import kit from '../settings/kit.module.css'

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

function peerHostFromSlug(slug: string): string | null {
  const normalized = slug
    .trim()
    .toLowerCase()
    .replace(/^collab-/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized ? `collab-${normalized}` : null
}

function defaultCollabHosts(availableHosts?: string[]): string[] {
  return (availableHosts ?? []).filter((host) =>
    host.toLowerCase().startsWith('collab-'),
  )
}

function summarizePermissions(user: CollabUser): string {
  if (user.role === 'owner') return 'Owner · full hub access'
  const proj =
    user.permissions.projects === 'all'
      ? 'all projects'
      : user.permissions.projects.length === 0
        ? 'no projects'
        : user.permissions.projects.join(', ')
  const hostsSummary =
    user.permissions.hosts === undefined
      ? null
      : user.permissions.hosts === 'all'
        ? 'all hosts'
        : user.permissions.hosts.length === 0
          ? 'no hosts'
          : `hosts: ${user.permissions.hosts.join(', ')}`
  const caps: string[] = [
    user.permissions.interactiveTerminals ? 'interactive' : 'watch-only',
  ]
  if (user.permissions.managePreviews) caps.push('previews')
  if (user.permissions.linkPeerHub) caps.push('peer hub')
  return [proj, hostsSummary, caps.join(', ')].filter(Boolean).join(' · ')
}

export function CollaboratorsPage() {
  const [data, setData] = useState<CollabOverview | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [showInviteForm, setShowInviteForm] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [lastCreatedUrl, setLastCreatedUrl] = useState<string | null>(null)

  // Invite form state
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<UserRole>('collaborator')
  const [deviceSlug, setDeviceSlug] = useState('')
  const [domainMode, setDomainMode] = useState<'host' | 'custom'>('host')
  const [projectScope, setProjectScope] = useState<'all' | 'selected'>(
    'selected',
  )
  const [selectedProjects, setSelectedProjects] = useState<string[]>([])
  const [selectedHosts, setSelectedHosts] = useState<string[]>([])
  const [includeCustomSlugHost, setIncludeCustomSlugHost] = useState(true)
  const hostsTouchedRef = useRef(false)
  const [interactiveTerminals, setInteractiveTerminals] = useState(true)
  const [managePreviews, setManagePreviews] = useState(true)
  const [linkPeerHub, setLinkPeerHub] = useState(true)

  const load = useCallback(async () => {
    try {
      const overview = await fetchCollabOverview()
      setData(overview)
      setError('')
      setSelectedProjects((prev) =>
        prev.length > 0 ? prev : overview.projects.map((p) => p.id),
      )
      setSelectedHosts((prev) =>
        hostsTouchedRef.current || prev.length > 0
          ? prev
          : defaultCollabHosts(overview.availableHosts),
      )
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

  const toggleProject = (id: string) => {
    setSelectedProjects((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
    )
  }

  const toggleHost = (host: string) => {
    hostsTouchedRef.current = true
    setSelectedHosts((prev) =>
      prev.includes(host) ? prev.filter((h) => h !== host) : [...prev, host],
    )
  }

  const availableHosts = data?.availableHosts ?? []
  const customSlugHost =
    role === 'collaborator' && linkPeerHub ? peerHostFromSlug(deviceSlug) : null
  const showCustomSlugHost =
    customSlugHost !== null && !availableHosts.includes(customSlugHost)

  const handleCreateInvite = async (event: FormEvent) => {
    event.preventDefault()
    setBusyKey('create-invite')
    setError('')
    setMessage('')
    try {
      const allowedHosts = [
        ...new Set([
          ...selectedHosts,
          ...(showCustomSlugHost && includeCustomSlugHost && customSlugHost
            ? [customSlugHost]
            : []),
        ]),
      ]
      const permissions: UserPermissions =
        role === 'owner'
          ? {
              projects: 'all',
              hosts: 'all',
              interactiveTerminals: true,
              managePreviews: true,
              linkPeerHub: true,
            }
          : {
              projects: projectScope === 'all' ? 'all' : selectedProjects,
              hosts: allowedHosts,
              interactiveTerminals,
              managePreviews,
              linkPeerHub,
            }
      const res = await createCollabInvite({
        name: name.trim(),
        email: email.trim().toLowerCase(),
        role,
        deviceSlug:
          role === 'collaborator' && linkPeerHub
            ? deviceSlug.trim() || undefined
            : undefined,
        domainMode:
          role === 'collaborator' && linkPeerHub ? domainMode : 'host',
        permissions,
      })
      setLastCreatedUrl(res.inviteUrl)
      setMessage(
        `Invite ready for ${res.invite.name}. ${res.cloudflare.detail}.`,
      )
      setName('')
      setEmail('')
      setDeviceSlug('')
      hostsTouchedRef.current = false
      setIncludeCustomSlugHost(true)
      setSelectedHosts(defaultCollabHosts(data?.availableHosts))
      setShowInviteForm(false)
      await load()
    } catch (err) {
      setError((err as Error).message || 'Could not create invite')
    } finally {
      setBusyKey(null)
    }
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

      {showInviteForm && (
        <section className={kit.group} aria-label="Invite collaborator">
          <h3 className="lantern-sec">New collaborator invite</h3>
          <Form onSubmit={(e) => void handleCreateInvite(e)}>
            <label>
              <span>Name</span>
              <input
                type="text"
                required
                value={name}
                placeholder="Nate Freeman"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              <span>Gmail address</span>
              <input
                type="email"
                required
                value={email}
                placeholder="nate.freeman.npi@gmail.com"
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label>
              <span>Role</span>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
              >
                <option value="collaborator">Collaborator</option>
                <option value="owner">Owner (full hub admin)</option>
              </select>
            </label>

            {role === 'collaborator' && (
              <>
                <label>
                  <span>Project access</span>
                  <select
                    value={projectScope}
                    onChange={(e) =>
                      setProjectScope(e.target.value as 'all' | 'selected')
                    }
                  >
                    <option value="selected">Selected projects only</option>
                    <option value="all">All current and future projects</option>
                  </select>
                </label>

                {linkPeerHub && (
                  <>
                    <label>
                      <span>Device slug (optional)</span>
                      <input
                        type="text"
                        value={deviceSlug}
                        placeholder="nate-mbp"
                        onChange={(e) => setDeviceSlug(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>Peer hub domain</span>
                      <select
                        value={domainMode}
                        onChange={(e) =>
                          setDomainMode(e.target.value as 'host' | 'custom')
                        }
                      >
                        <option value="host">
                          Use {data?.hub.domain ?? 'summitflow.dev'} (zero
                          setup)
                        </option>
                        <option value="custom">
                          Collaborator brings own domain / tunnel
                        </option>
                      </select>
                    </label>
                  </>
                )}

                {projectScope === 'selected' && (
                  <div style={{ gridColumn: '1 / -1' }}>
                    <Quiet>
                      Choose which projects they can see and work on:
                    </Quiet>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '0.5rem',
                        marginTop: '0.4rem',
                      }}
                    >
                      {(data?.projects ?? []).length === 0 ? (
                        <Quiet>No projects registered yet.</Quiet>
                      ) : (
                        (data?.projects ?? []).map((project) => (
                          <label
                            key={project.id}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.35rem',
                              padding: '0.25rem 0.6rem',
                              border: '1px solid var(--border)',
                              borderRadius: '6px',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={selectedProjects.includes(project.id)}
                              onChange={() => toggleProject(project.id)}
                            />
                            <span>{project.name}</span>
                          </label>
                        ))
                      )}
                    </div>
                  </div>
                )}

                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ fontWeight: 500, marginBottom: '0.2rem' }}>
                    Allowed execution hosts
                  </div>
                  <Quiet>
                    Collaborators can only run terminals on selected collab VMs
                    — never on your personal workstation.
                  </Quiet>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '0.5rem',
                      marginTop: '0.4rem',
                    }}
                  >
                    {availableHosts.length === 0 && !showCustomSlugHost ? (
                      <Quiet>
                        No collab VMs registered yet. Enter a device slug above
                        to include their paired VM.
                      </Quiet>
                    ) : (
                      <>
                        {availableHosts.map((host) => (
                          <label
                            key={host}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.35rem',
                              padding: '0.25rem 0.6rem',
                              border: '1px solid var(--border)',
                              borderRadius: '6px',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={selectedHosts.includes(host)}
                              onChange={() => toggleHost(host)}
                            />
                            <span>{host}</span>
                          </label>
                        ))}
                        {showCustomSlugHost && customSlugHost && (
                          <label
                            key={customSlugHost}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.35rem',
                              padding: '0.25rem 0.6rem',
                              border: '1px solid var(--border)',
                              borderRadius: '6px',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={includeCustomSlugHost}
                              onChange={() =>
                                setIncludeCustomSlugHost((v) => !v)
                              }
                            />
                            <span>{customSlugHost}</span>
                          </label>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div
                  style={{
                    gridColumn: '1 / -1',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '1rem',
                    paddingTop: '0.25rem',
                  }}
                >
                  <Switch
                    label="Interactive terminals on this hub"
                    showLabel
                    checked={interactiveTerminals}
                    onChange={setInteractiveTerminals}
                  />
                  <Switch
                    label="Manage test previews"
                    showLabel
                    checked={managePreviews}
                    onChange={setManagePreviews}
                  />
                  <Switch
                    label="Connect their own peer hub"
                    showLabel
                    checked={linkPeerHub}
                    onChange={setLinkPeerHub}
                  />
                </div>
              </>
            )}

            <div style={{ gridColumn: '1 / -1' }}>
              <Actions>
                <button
                  type="submit"
                  className="lantern-btn primary small"
                  disabled={busyKey === 'create-invite'}
                >
                  {busyKey === 'create-invite'
                    ? 'Creating invite…'
                    : 'Create invite link'}
                </button>
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => setShowInviteForm(false)}
                >
                  Cancel
                </button>
              </Actions>
            </div>
          </Form>
        </section>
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
            <Row
              key={user.email}
              name={user.name}
              meta={`${user.email} · ${summarizePermissions(user)}`}
              chip={user.role === 'owner' ? 'ok' : 'running'}
              chipText={user.role}
            >
              {user.role === 'collaborator' ? (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.75rem',
                  }}
                >
                  <div
                    style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem' }}
                  >
                    <Switch
                      label="Interactive terminals"
                      showLabel
                      checked={user.permissions.interactiveTerminals}
                      busy={busyKey === `user:${user.email}`}
                      onChange={(on) =>
                        void handleUpdateUser(user, {
                          ...user.permissions,
                          interactiveTerminals: on,
                        })
                      }
                    />
                    <Switch
                      label="Manage previews"
                      showLabel
                      checked={user.permissions.managePreviews}
                      busy={busyKey === `user:${user.email}`}
                      onChange={(on) =>
                        void handleUpdateUser(user, {
                          ...user.permissions,
                          managePreviews: on,
                        })
                      }
                    />
                    <Switch
                      label="Link peer hub"
                      showLabel
                      checked={user.permissions.linkPeerHub}
                      busy={busyKey === `user:${user.email}`}
                      onChange={(on) =>
                        void handleUpdateUser(user, {
                          ...user.permissions,
                          linkPeerHub: on,
                        })
                      }
                    />
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.5rem',
                    }}
                  >
                    <Switch
                      label="All current & future projects"
                      showLabel
                      checked={user.permissions.projects === 'all'}
                      busy={busyKey === `user:${user.email}`}
                      onChange={(all) =>
                        void handleUpdateUser(user, {
                          ...user.permissions,
                          projects: all
                            ? 'all'
                            : (data.projects.map((p) => p.id) ?? []),
                        })
                      }
                    />
                    {user.permissions.projects !== 'all' && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: '0.5rem',
                        }}
                      >
                        {data.projects.length === 0 ? (
                          <Quiet>No projects registered yet.</Quiet>
                        ) : (
                          data.projects.map((project) => {
                            const currentProjects =
                              user.permissions.projects === 'all'
                                ? []
                                : user.permissions.projects
                            const checked = currentProjects.includes(project.id)
                            return (
                              <label
                                key={project.id}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.35rem',
                                  padding: '0.25rem 0.6rem',
                                  border: '1px solid var(--border)',
                                  borderRadius: '6px',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  disabled={busyKey === `user:${user.email}`}
                                  checked={checked}
                                  onChange={() => {
                                    const next = checked
                                      ? currentProjects.filter(
                                          (id) => id !== project.id,
                                        )
                                      : [...currentProjects, project.id]
                                    void handleUpdateUser(user, {
                                      ...user.permissions,
                                      projects: next,
                                    })
                                  }}
                                />
                                <span>{project.name}</span>
                              </label>
                            )
                          })
                        )}
                      </div>
                    )}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.4rem',
                    }}
                  >
                    <div style={{ fontWeight: 500 }}>
                      Allowed execution hosts
                    </div>
                    <Quiet>
                      Collaborators can only run terminals on selected collab
                      VMs — never on your personal workstation.
                    </Quiet>
                    {(() => {
                      const userHosts = Array.isArray(user.permissions.hosts)
                        ? user.permissions.hosts
                        : []
                      const hostChoices = [
                        ...new Set([
                          ...(data.availableHosts ?? []),
                          ...userHosts,
                        ]),
                      ]
                      const currentHosts =
                        user.permissions.hosts === 'all'
                          ? hostChoices
                          : userHosts
                      if (hostChoices.length === 0) {
                        return <Quiet>No execution hosts available yet.</Quiet>
                      }
                      return (
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: '0.5rem',
                          }}
                        >
                          {hostChoices.map((host) => {
                            const checked = currentHosts.includes(host)
                            return (
                              <label
                                key={host}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.35rem',
                                  padding: '0.25rem 0.6rem',
                                  border: '1px solid var(--border)',
                                  borderRadius: '6px',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  disabled={busyKey === `user:${user.email}`}
                                  checked={checked}
                                  onChange={() => {
                                    const next = checked
                                      ? currentHosts.filter((h) => h !== host)
                                      : [...currentHosts, host]
                                    void handleUpdateUser(user, {
                                      ...user.permissions,
                                      hosts: next,
                                    })
                                  }}
                                />
                                <span>{host}</span>
                              </label>
                            )
                          })}
                        </div>
                      )
                    })()}
                  </div>
                  <Actions>
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={busyKey === `revoke:${user.email}`}
                      onClick={() => void handleRevokeUser(user)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      Revoke access
                    </button>
                  </Actions>
                </div>
              ) : (
                <Actions>
                  <Quiet>
                    {ownerCount <= 1
                      ? 'Primary owner (cannot be revoked).'
                      : 'Owner with full hub administration.'}
                  </Quiet>
                  {ownerCount > 1 && (
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={busyKey === `revoke:${user.email}`}
                      onClick={() => void handleRevokeUser(user)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      Remove owner
                    </button>
                  )}
                </Actions>
              )}
            </Row>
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

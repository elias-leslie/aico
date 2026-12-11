'use client'

import { Lock } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import {
  type CollabOverview,
  type CreateInviteResult,
  createCollabInvite,
  type SessionVisibility,
  type UserPermissions,
  type UserRole,
} from '@/lib/api/collab'
import { Actions, Form, Quiet, Switch } from '../settings/kit'
import kit from '../settings/kit.module.css'
import styles from './CollaboratorsPage.module.css'

const VISIBILITY_OPTIONS: { id: SessionVisibility; label: string }[] = [
  { id: 'hidden', label: 'Hidden' },
  { id: 'watch', label: 'Watch' },
  { id: 'join', label: 'Join' },
]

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

export interface InviteFormProps {
  data: CollabOverview | null
  personalHost: boolean
  busy: boolean
  onBusyChange: (busy: boolean) => void
  onCreated: (result: CreateInviteResult) => Promise<void>
  onError: (message: string) => void
  onClose: () => void
}

export function InviteForm({
  data,
  personalHost,
  busy,
  onBusyChange,
  onCreated,
  onError,
  onClose,
}: InviteFormProps) {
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

  // Fail-closed defaults matching P5a: yourSessions defaults to 'hidden'.
  const [yourSessions, setYourSessions] = useState<SessionVisibility>('hidden')
  const [viewChanges, setViewChanges] = useState(true)
  const [reviewChanges, setReviewChanges] = useState(true)
  const [managePreviews, setManagePreviews] = useState(false)
  const [interactiveTerminals, setInteractiveTerminals] = useState(false)
  const [linkPeerHub, setLinkPeerHub] = useState(true)

  useEffect(() => {
    if (!data) return
    setSelectedProjects((prev) =>
      prev.length > 0 ? prev : data.projects.map((p) => p.id),
    )
    setSelectedHosts((prev) =>
      hostsTouchedRef.current || prev.length > 0
        ? prev
        : defaultCollabHosts(data.availableHosts),
    )
  }, [data])

  const availableHosts = data?.availableHosts ?? []
  const customSlugHost =
    role === 'collaborator' && linkPeerHub ? peerHostFromSlug(deviceSlug) : null
  const showCustomSlugHost =
    customSlugHost !== null && !availableHosts.includes(customSlugHost)
  const hubName = data?.hub.name ?? 'this hub'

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

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    onBusyChange(true)
    onError('')
    try {
      const allowedHosts = [
        ...new Set([
          ...selectedHosts,
          ...(showCustomSlugHost && includeCustomSlugHost && customSlugHost
            ? [customSlugHost]
            : []),
        ]),
      ]
      const effectiveSessions: SessionVisibility =
        personalHost && yourSessions === 'join' ? 'watch' : yourSessions
      const permissions: UserPermissions =
        role === 'owner'
          ? {
              projects: 'all',
              hosts: 'all',
              interactiveTerminals: true,
              managePreviews: true,
              linkPeerHub: true,
              viewChanges: true,
              reviewChanges: true,
              yourSessions: 'join',
              yourSessionsByProject: {},
            }
          : {
              projects: projectScope === 'all' ? 'all' : selectedProjects,
              hosts: allowedHosts,
              interactiveTerminals: personalHost ? false : interactiveTerminals,
              managePreviews,
              linkPeerHub,
              viewChanges,
              reviewChanges,
              yourSessions: effectiveSessions,
              yourSessionsByProject: {},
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
      setName('')
      setEmail('')
      setDeviceSlug('')
      hostsTouchedRef.current = false
      setIncludeCustomSlugHost(true)
      setSelectedHosts(defaultCollabHosts(data?.availableHosts))
      await onCreated(res)
    } catch (err) {
      onError((err as Error).message || 'Could not create invite')
    } finally {
      onBusyChange(false)
    }
  }

  return (
    <section className={kit.group} aria-label="Invite collaborator">
      <h3 className="lantern-sec">New collaborator invite</h3>
      <Form onSubmit={(e) => void handleSubmit(e)}>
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
                      Use {data?.hub.domain ?? 'summitflow.dev'} (zero setup)
                    </option>
                    <option value="custom">
                      Collaborator brings own domain / tunnel
                    </option>
                  </select>
                </label>
              </>
            )}

            {projectScope === 'selected' && (
              <div className={`${styles.fullSpan} ${styles.sectionBlock}`}>
                <Quiet>Choose which projects they can see and work on:</Quiet>
                <div className={styles.pillRow}>
                  {(data?.projects ?? []).length === 0 ? (
                    <Quiet>No projects registered yet.</Quiet>
                  ) : (
                    (data?.projects ?? []).map((project) => (
                      <label key={project.id} className={styles.checkPill}>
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

            <div className={`${styles.fullSpan} ${styles.sectionBlock}`}>
              <div className={styles.blockLabel}>Allowed execution hosts</div>
              <p className={styles.blockHint}>
                Collaborators can only run sessions on selected collab VMs —
                never on your personal workstation.
              </p>
              <div className={styles.pillRow}>
                {availableHosts.length === 0 && !showCustomSlugHost ? (
                  <Quiet>
                    No collab VMs registered yet. Enter a device slug above to
                    include their paired VM.
                  </Quiet>
                ) : (
                  <>
                    {availableHosts.map((host) => (
                      <label key={host} className={styles.checkPill}>
                        <input
                          type="checkbox"
                          checked={selectedHosts.includes(host)}
                          onChange={() => toggleHost(host)}
                        />
                        <span>{host}</span>
                      </label>
                    ))}
                    {showCustomSlugHost && customSlugHost && (
                      <label key={customSlugHost} className={styles.checkPill}>
                        <input
                          type="checkbox"
                          checked={includeCustomSlugHost}
                          onChange={() => setIncludeCustomSlugHost((v) => !v)}
                        />
                        <span>{customSlugHost}</span>
                      </label>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className={`${styles.fullSpan} ${styles.sectionBlock}`}>
              <div className={styles.blockLabel}>
                <span>Your sessions on {hubName}</span>
                {personalHost && (
                  <span
                    className={styles.lockBadge}
                    title={`Join is locked on personal workstation ${hubName} (local shells have full owner access)`}
                  >
                    <Lock size={11} aria-hidden="true" />
                    Join locked on personal host
                  </span>
                )}
              </div>
              <div
                className={styles.seg}
                role="radiogroup"
                aria-label="Default visibility of your sessions"
              >
                {VISIBILITY_OPTIONS.map((opt) => {
                  const joinLocked = opt.id === 'join' && personalHost
                  const active = yourSessions === opt.id && !joinLocked
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={joinLocked}
                      title={
                        joinLocked
                          ? `Join is locked on personal workstation ${hubName} (local shells have full owner access)`
                          : undefined
                      }
                      onClick={() => setYourSessions(opt.id)}
                      className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
                    >
                      {joinLocked && <Lock size={11} aria-hidden="true" />}
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className={`${styles.fullSpan} ${styles.switches}`}>
              <Switch
                label="View changes"
                showLabel
                checked={viewChanges}
                onChange={setViewChanges}
              />
              <Switch
                label="Review changes"
                showLabel
                checked={reviewChanges}
                onChange={setReviewChanges}
              />
              <Switch
                label="Manage previews"
                showLabel
                checked={managePreviews}
                onChange={setManagePreviews}
              />
              <Switch
                label="Interactive sessions on this hub"
                title={
                  personalHost
                    ? `Disabled on personal workstation ${hubName} (OS boundary)`
                    : 'Allow interactive session input on this hub'
                }
                showLabel
                checked={personalHost ? false : interactiveTerminals}
                disabled={personalHost}
                onChange={setInteractiveTerminals}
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

        <div className={styles.fullSpan}>
          <Actions>
            <button
              type="submit"
              className="lantern-btn primary small"
              disabled={busy}
            >
              {busy ? 'Creating invite…' : 'Create invite link'}
            </button>
            <button
              type="button"
              className="lantern-btn small"
              onClick={onClose}
            >
              Cancel
            </button>
          </Actions>
        </div>
      </Form>
    </section>
  )
}

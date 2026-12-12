'use client'

import { Lock, Trash2 } from 'lucide-react'
import type {
  CollabOverview,
  CollabUser,
  SessionVisibility,
  UserPermissions,
} from '@/lib/api/collab'
import { Actions, Quiet, Row, Switch } from '../settings/kit'
import styles from './CollaboratorsPage.module.css'

const VISIBILITY_OPTIONS: { id: SessionVisibility; label: string }[] = [
  { id: 'hidden', label: 'Hidden' },
  { id: 'watch', label: 'Watch' },
  { id: 'join', label: 'Join' },
]

function summarizePermissions(user: CollabUser): string {
  if (user.role === 'owner') return 'Full hub administration'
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
  const vis = user.permissions.yourSessions ?? 'hidden'
  const exceptions = Object.entries(
    user.permissions.yourSessionsByProject ?? {},
  )
    .filter(
      ([id]) =>
        user.permissions.projects === 'all' ||
        user.permissions.projects.includes(id),
    )
    .map(([id, mode]) => `${id} ${mode}`)
  const caps: string[] = [
    exceptions.length
      ? [`default: ${vis}`, ...exceptions].join(', ')
      : `sessions: ${vis}`,
  ]
  if (user.permissions.viewChanges) {
    caps.push(user.permissions.reviewChanges ? 'changes + review' : 'changes')
  }
  if (user.permissions.managePreviews) caps.push('previews')
  if (user.permissions.linkPeerHub) caps.push('peer hub')
  return [proj, hostsSummary, caps.join(', ')].filter(Boolean).join(' · ')
}

export interface CollaboratorRowProps {
  user: CollabUser
  data: CollabOverview
  personalHost: boolean
  ownerCount: number
  saveStatus?: string
  busyKey: string | null
  onUpdate: (user: CollabUser, next: UserPermissions) => Promise<void>
  onRevoke: (user: CollabUser) => Promise<void>
}

export function CollaboratorRow({
  user,
  data,
  personalHost,
  ownerCount,
  busyKey,
  saveStatus,
  onUpdate,
  onRevoke,
}: CollaboratorRowProps) {
  const userBusy = !!busyKey
  const revokeBusy = busyKey === `revoke:${user.email}`
  const hubName = data.hub.name
  const defaultVis: SessionVisibility =
    user.permissions.yourSessions ?? 'hidden'
  const byProject = user.permissions.yourSessionsByProject ?? {}
  const joinLockReason = `Join is locked on personal workstation ${hubName} (local shells have full owner access)`

  const grantedProjectList =
    user.permissions.projects === 'all'
      ? data.projects
      : data.projects.filter((p) => user.permissions.projects.includes(p.id))

  const updateProjectVisibility = (
    projectId: string,
    vis: SessionVisibility | null,
  ) => {
    const nextMap = { ...byProject }
    const key = projectId.toLowerCase()
    if (vis) nextMap[key] = vis
    else delete nextMap[key]
    void onUpdate(user, {
      ...user.permissions,
      yourSessionsByProject: nextMap,
    })
  }

  const defaultLabel = VISIBILITY_OPTIONS.find(
    (opt) => opt.id === defaultVis,
  )?.label
  const constrained = personalHost
    ? 'This personal computer blocks shared input.'
    : !user.permissions.interactiveTerminals ||
        data.hub.interactiveCollabAllowed === false
      ? 'Watching only. Input is off on this hub.'
      : null
  return (
    <Row
      name={user.name}
      meta={
        <>
          {user.email} · {summarizePermissions(user)}{' '}
          <span role="status">
            {busyKey === `user:${user.email}` ? 'Saving…' : saveStatus}
          </span>
        </>
      }
      chip={user.role === 'owner' ? 'ok' : 'running'}
      chipText={user.role}
    >
      {user.role === 'collaborator' ? (
        <div className={styles.stack}>
          <p className={styles.blockHint}>
            {user.name}’s access to other people’s sessions on this hub
          </p>
          <div className={styles.sectionBlock}>
            <div className={styles.blockLabel}>
              <span>Default for other people’s sessions</span>
              {personalHost && (
                <span className={styles.lockBadge} title={joinLockReason}>
                  <Lock size={11} aria-hidden="true" />
                  Join locked on {hubName}
                </span>
              )}
            </div>
            <Quiet>
              Hidden · Can’t see them. Watch · Can read along. Join · Can type
              when input is allowed.
            </Quiet>
            {defaultVis === 'join' && constrained && (
              <Quiet>{constrained}</Quiet>
            )}
            <div
              className={styles.seg}
              role="radiogroup"
              aria-label={`Your sessions visibility for ${user.name}`}
            >
              {VISIBILITY_OPTIONS.map((opt) => {
                const joinLocked = opt.id === 'join' && personalHost
                const active = defaultVis === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={userBusy || joinLocked}
                    title={joinLocked ? joinLockReason : undefined}
                    onClick={() =>
                      void onUpdate(user, {
                        ...user.permissions,
                        yourSessions: opt.id,
                      })
                    }
                    className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
                  >
                    {joinLocked && <Lock size={11} aria-hidden="true" />}
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          {user.permissions.reviewChanges && !user.permissions.viewChanges && (
            <Quiet>Review changes needs View changes.</Quiet>
          )}
          <div className={styles.switches}>
            <Switch
              label="View changes"
              showLabel
              checked={user.permissions.viewChanges === true}
              busy={userBusy}
              onChange={(on) =>
                void onUpdate(user, {
                  ...user.permissions,
                  viewChanges: on,
                })
              }
            />
            <Switch
              label="Review changes"
              showLabel
              checked={user.permissions.reviewChanges === true}
              busy={userBusy}
              onChange={(on) =>
                void onUpdate(user, {
                  ...user.permissions,
                  reviewChanges: on,
                })
              }
            />
            <Switch
              label="Manage previews"
              showLabel
              checked={user.permissions.managePreviews}
              busy={userBusy}
              onChange={(on) =>
                void onUpdate(user, {
                  ...user.permissions,
                  managePreviews: on,
                })
              }
            />
            <Switch
              label="Allow session input"
              title={
                personalHost
                  ? `Locked on personal workstation ${hubName} (OS boundary)`
                  : 'Allow switching from watch mode to typing in sessions on this hub'
              }
              showLabel
              checked={
                personalHost ? false : user.permissions.interactiveTerminals
              }
              disabled={personalHost}
              busy={userBusy}
              onChange={(on) =>
                void onUpdate(user, {
                  ...user.permissions,
                  interactiveTerminals: on,
                })
              }
            />
            <Switch
              label="Connect their own computer"
              showLabel
              checked={user.permissions.linkPeerHub}
              busy={userBusy}
              onChange={(on) =>
                void onUpdate(user, {
                  ...user.permissions,
                  linkPeerHub: on,
                })
              }
            />
          </div>

          <div className={styles.sectionBlock}>
            <Switch
              label="All current & future projects"
              showLabel
              checked={user.permissions.projects === 'all'}
              busy={userBusy}
              onChange={(all) =>
                void onUpdate(user, {
                  ...user.permissions,
                  projects: all ? 'all' : data.projects.map((p) => p.id),
                })
              }
            />
            {user.permissions.projects !== 'all' && (
              <div className={styles.pillRow}>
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
                      <label key={project.id} className={styles.checkPill}>
                        <input
                          type="checkbox"
                          disabled={userBusy}
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? currentProjects.filter(
                                  (id) => id !== project.id,
                                )
                              : [...currentProjects, project.id]
                            void onUpdate(user, {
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

            {grantedProjectList.length > 0 && (
              <details className={styles.projectVisList}>
                <summary>
                  Project exceptions (
                  {
                    grantedProjectList.filter(
                      (p) => byProject[p.id.toLowerCase()],
                    ).length
                  }
                  )
                </summary>
                {grantedProjectList.map((project) => {
                  const effectiveVis: SessionVisibility =
                    byProject[project.id.toLowerCase()] ?? defaultVis
                  return (
                    <div key={project.id} className={styles.projectVisRow}>
                      <span className={styles.projectVisName}>
                        {project.name} ·{' '}
                        {byProject[project.id.toLowerCase()]
                          ? 'Exception'
                          : `Default (${defaultLabel})`}
                      </span>
                      {byProject[project.id.toLowerCase()] && (
                        <button
                          type="button"
                          className="lantern-btn small"
                          disabled={userBusy}
                          onClick={() =>
                            updateProjectVisibility(project.id, null)
                          }
                        >
                          Use default ({defaultLabel})
                        </button>
                      )}
                      {effectiveVis === 'join' && constrained && (
                        <Quiet>{constrained}</Quiet>
                      )}
                      <div
                        className={styles.seg}
                        role="radiogroup"
                        aria-label={`Your sessions for ${project.name}`}
                      >
                        {VISIBILITY_OPTIONS.map((opt) => {
                          const joinLocked = opt.id === 'join' && personalHost
                          const active = effectiveVis === opt.id
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={userBusy || joinLocked}
                              title={joinLocked ? joinLockReason : undefined}
                              onClick={() =>
                                updateProjectVisibility(project.id, opt.id)
                              }
                              className={`${styles.segBtn} ${active ? styles.segBtnActive : ''}`}
                            >
                              {joinLocked && (
                                <Lock size={11} aria-hidden="true" />
                              )}
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </details>
            )}
          </div>

          <div className={styles.sectionBlock}>
            <div className={styles.blockLabel}>
              Machines for sessions and Changes
            </div>
            <p className={styles.blockHint}>
              Choose where {user.name} can see the selected projects. They can
              watch on your personal workstation but can’t type.
            </p>
            {(() => {
              const userHosts = Array.isArray(user.permissions.hosts)
                ? user.permissions.hosts
                : []
              const hostChoices = [
                ...new Set([
                  hubName.toLowerCase(),
                  ...(data.availableHosts ?? []),
                  ...userHosts,
                ]),
              ]
              const currentHosts =
                user.permissions.hosts === 'all' ? hostChoices : userHosts
              return (
                <div className={styles.pillRow}>
                  {hostChoices.map((host) => {
                    const checked = currentHosts.includes(host)
                    return (
                      <label key={host} className={styles.checkPill}>
                        <input
                          type="checkbox"
                          disabled={userBusy}
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? currentHosts.filter((h) => h !== host)
                              : [...currentHosts, host]
                            void onUpdate(user, {
                              ...user.permissions,
                              hosts: next,
                            })
                          }}
                        />
                        <span>
                          {host}
                          {host === hubName.toLowerCase() && personalHost
                            ? ' (watch only)'
                            : ''}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )
            })()}
          </div>

          {user.permissions.hosts !== 'all' &&
            !user.permissions.hosts?.length && (
              <Quiet>
                No machines selected. Sessions and Changes won’t appear.
              </Quiet>
            )}
          <Actions>
            <button
              type="button"
              className="lantern-btn small"
              disabled={revokeBusy}
              onClick={() => void onRevoke(user)}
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
              disabled={revokeBusy}
              onClick={() => void onRevoke(user)}
            >
              <Trash2 size={14} aria-hidden="true" />
              Remove owner
            </button>
          )}
        </Actions>
      )}
    </Row>
  )
}

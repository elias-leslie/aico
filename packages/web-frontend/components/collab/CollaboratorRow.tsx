'use client'

import { Lock, Trash2 } from 'lucide-react'
import {
  type CollabOverview,
  type CollabUser,
  collabHostChoices,
  type SessionVisibility,
  type UserPermissions,
} from '@/lib/api/collab'
import { Actions, Quiet, Row, Switch } from '../settings/kit'
import styles from './CollaboratorsPage.module.css'
import { SessionAccess } from './SessionAccess'
import { SessionControl } from './SessionControl'

const VISIBILITY_OPTIONS: { id: SessionVisibility; label: string }[] = [
  { id: 'hidden', label: 'Hidden' },
  { id: 'watch', label: 'Watch' },
  { id: 'join', label: 'Join' },
]

function summarizePermissions(
  user: CollabUser,
  inputLocked: boolean,
  personalHub?: string,
): string {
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
  const access = inputLocked
    ? 'locked'
    : user.permissions.interactiveTerminals
      ? 'on'
      : 'off'
  const effective = (mode: SessionVisibility) =>
    mode === 'join' && access !== 'on' ? 'watch' : mode
  const vis = effective(user.permissions.yourSessions ?? 'hidden')
  const exceptions = Object.entries(
    user.permissions.yourSessionsByProject ?? {},
  )
    .filter(
      ([id]) =>
        user.permissions.projects === 'all' ||
        user.permissions.projects.includes(id),
    )
    .map(([id, mode]) => `${id} ${effective(mode)}`)
  const caps = [
    vis === 'hidden'
      ? 'Others’ sessions hidden by default'
      : `Can ${vis} others’ sessions by default`,
    ...exceptions,
  ]
  if (user.permissions.viewChanges) {
    caps.push(user.permissions.reviewChanges ? 'changes + review' : 'changes')
  }
  if (user.permissions.managePreviews) caps.push('previews')
  if (user.permissions.linkPeerHub) caps.push('peer hub')
  return [
    `Ongoing shell and agent access ${access}`,
    personalHub && access === 'on' ? `${personalHub} watch-only` : null,
    proj,
    hostsSummary,
    caps.join(', '),
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface CollaboratorRowProps {
  user: CollabUser
  data: CollabOverview
  personalHost: boolean
  ownerCount: number
  saveStatus?: string
  current: boolean
  disabled: boolean
  onUpdate: (user: CollabUser, next: Partial<UserPermissions>) => Promise<void>
  onRevoke: (user: CollabUser) => Promise<void>
}

export function CollaboratorRow({
  user,
  data,
  personalHost,
  ownerCount,
  current,
  disabled,
  saveStatus,
  onUpdate,
  onRevoke,
}: CollaboratorRowProps) {
  const hubName = data.hub.name
  const userHosts = Array.isArray(user.permissions.hosts)
    ? user.permissions.hosts
    : []
  const hostChoices = collabHostChoices(data, user.email, userHosts)
  const currentHosts =
    user.permissions.hosts === 'all'
      ? hostChoices
      : userHosts.filter((host) => hostChoices.includes(host))
  const hasCollabVm = currentHosts.some(
    (host) =>
      host.startsWith('collab-') &&
      (!personalHost || host !== hubName.toLowerCase()),
  )
  const inputLocked = personalHost && !hasCollabVm
  const canJoin =
    !personalHost || (hasCollabVm && user.permissions.interactiveTerminals)
  const defaultVis: SessionVisibility =
    user.permissions.yourSessions ?? 'hidden'
  const byProject = user.permissions.yourSessionsByProject ?? {}
  const joinLockReason = `Ongoing Join requires an assigned VM and permission to start new sessions. On ${hubName}, use Allow Join in a session’s menu.`

  const grantedProjectList =
    user.permissions.projects === 'all'
      ? data.projects
      : data.projects.filter((p) => user.permissions.projects.includes(p.id))
  const canShareOne =
    current &&
    currentHosts.length > 0 &&
    (user.permissions.projects === 'all' ||
      grantedProjectList.some(
        ({ id }) =>
          (personalHost && currentHosts.includes(hubName.toLowerCase())) ||
          !user.permissions.interactiveTerminals ||
          (byProject[id.toLowerCase()] ?? defaultVis) !== 'join',
      ))

  const updateProjectVisibility = (
    projectId: string,
    vis: SessionVisibility | null,
  ) => {
    const nextMap = { ...byProject }
    const key = projectId.toLowerCase()
    if (vis) nextMap[key] = vis
    else delete nextMap[key]
    void onUpdate(user, { yourSessionsByProject: nextMap })
  }

  const defaultLabel = VISIBILITY_OPTIONS.find(
    (opt) => opt.id === defaultVis,
  )?.label
  const constrained = inputLocked
    ? 'Use Allow Join in the session menu to let them type in one session.'
    : !user.permissions.interactiveTerminals
      ? 'Watch only until you allow new sessions or share one session.'
      : null
  return (
    <Row
      name={user.name}
      meta={
        <>
          {user.email} ·{' '}
          {summarizePermissions(
            user,
            inputLocked,
            personalHost ? hubName : undefined,
          )}{' '}
          <span role="status">{saveStatus}</span>
        </>
      }
      chip={user.role === 'owner' ? 'ok' : 'running'}
      chipText={user.role}
    >
      {user.role === 'collaborator' ? (
        <div className={styles.stack}>
          <SessionAccess
            email={user.email}
            personalHub={personalHost ? hubName : undefined}
            locked={inputLocked}
            enabled={user.permissions.interactiveTerminals}
            disabled={disabled}
            onChange={(on) => void onUpdate(user, { interactiveTerminals: on })}
          />
          {canShareOne && (
            <SessionControl
              key={JSON.stringify([user.email, user.permissions])}
              email={user.email}
              disabled={disabled}
            />
          )}
          <div className={styles.sectionBlock}>
            <div className={styles.blockLabel}>
              <span>Default for other people’s sessions</span>
              {personalHost && (
                <span className={styles.lockBadge} title={joinLockReason}>
                  <Lock size={11} aria-hidden="true" />
                  {hubName} is watch-only
                </span>
              )}
            </div>
            <Quiet>
              Hidden · Can’t see them. Watch · Can read along. Join · Can type{' '}
              {personalHost
                ? 'only on assigned VMs.'
                : 'when input is allowed.'}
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
                const joinLocked = opt.id === 'join' && !canJoin
                const active = defaultVis === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled || joinLocked}
                    title={joinLocked ? joinLockReason : undefined}
                    onClick={() =>
                      void onUpdate(user, { yourSessions: opt.id })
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
              disabled={disabled}
              onChange={(on) => void onUpdate(user, { viewChanges: on })}
            />
            <Switch
              label="Review changes"
              showLabel
              checked={user.permissions.reviewChanges === true}
              disabled={disabled}
              onChange={(on) => void onUpdate(user, { reviewChanges: on })}
            />
            <Switch
              label="Manage previews"
              showLabel
              checked={user.permissions.managePreviews}
              disabled={disabled}
              onChange={(on) => void onUpdate(user, { managePreviews: on })}
            />
            <Switch
              label="Connect their own computer"
              showLabel
              checked={user.permissions.linkPeerHub}
              disabled={disabled}
              onChange={(on) => void onUpdate(user, { linkPeerHub: on })}
            />
          </div>

          <div className={styles.sectionBlock}>
            <Switch
              label="All current & future projects"
              showLabel
              checked={user.permissions.projects === 'all'}
              disabled={disabled}
              onChange={(all) =>
                void onUpdate(user, {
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
                          disabled={disabled}
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? currentProjects.filter(
                                  (id) => id !== project.id,
                                )
                              : [...currentProjects, project.id]
                            void onUpdate(user, { projects: next })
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
                          disabled={disabled}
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
                          const joinLocked = opt.id === 'join' && !canJoin
                          const active = effectiveVis === opt.id
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={disabled || joinLocked}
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
              Choose where {user.name} can see the selected projects.
              {personalHost &&
                ' On your workstation they can only watch unless you allow Join for one session.'}
            </p>
            <div className={styles.pillRow}>
              {hostChoices.map((host) => {
                const checked = currentHosts.includes(host)
                return (
                  <label key={host} className={styles.checkPill}>
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={checked}
                      onChange={() => {
                        const next = checked
                          ? currentHosts.filter((h) => h !== host)
                          : [...currentHosts, host]
                        void onUpdate(user, { hosts: next })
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
              disabled={disabled}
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
              disabled={disabled}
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

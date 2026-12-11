'use client'

import { MAX_PROJECT_NAME } from '@aico/shared/project-name'
import {
  Archive,
  ArchiveRestore,
  ExternalLink,
  Lock,
  Plus,
  Settings,
  Trash2,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useUpdateProjectSettings } from '@/lib/hooks/use-projects'
import type {
  MergeMode,
  PlaceIntent,
  ProjectDetail,
  ProjectSettingsPatch,
  RegistryPlace,
} from '@/lib/projects'
import styles from './ProjectsPage.module.css'

const INTENTS: readonly PlaceIntent[] = ['always', 'on-demand', 'off']

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase()
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Slide-over (full-screen on phone) editing local registry & synced billing settings. */
export function ProjectSettingsSheet({
  project,
  onClose,
}: {
  project: ProjectDetail
  onClose: () => void
}) {
  const initial = project.settings
  const update = useUpdateProjectSettings(project.id)

  const [name, setName] = useState(project.name)
  const [previewTemplate, setPreviewTemplate] = useState(
    initial?.previewHostnameTemplate ?? '',
  )
  const [mergeMode, setMergeMode] = useState<MergeMode>(
    initial?.mergeMode ?? 'changes',
  )
  const [runtime, setRuntime] = useState<RegistryPlace[]>(
    () => initial?.runtime.map((place) => ({ ...place })) ?? [],
  )
  const [addingPlace, setAddingPlace] = useState(false)
  const [newPlaceKind, setNewPlaceKind] = useState<'host' | 'vm' | 'ct'>('host')
  const [newPlaceId, setNewPlaceId] = useState('')
  const [newPlaceLabel, setNewPlaceLabel] = useState('')
  const [newPlaceMachine, setNewPlaceMachine] = useState('')
  const [newPlaceIntent, setNewPlaceIntent] = useState<PlaceIntent>('always')
  const [placeError, setPlaceError] = useState<string | null>(null)

  const [billingEnabled, setBillingEnabled] = useState(
    initial?.billing.enabled ?? Boolean(project.billingEnabled),
  )
  const [billingClient, setBillingClient] = useState(
    initial?.billing.client ?? '',
  )
  const [billingRate, setBillingRate] = useState(
    typeof initial?.billing.rates.default === 'number'
      ? String(initial.billing.rates.default)
      : '',
  )
  const [billingRoundMin, setBillingRoundMin] = useState(
    String(initial?.billing.roundMin ?? 15),
  )
  const [billingIdleMin, setBillingIdleMin] = useState(
    String(initial?.billing.idleMin ?? 5),
  )

  const [confirmArchive, setConfirmArchive] = useState(false)
  const [archiveReason, setArchiveReason] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    panelRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (!update.isPending) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      opener?.focus?.()
    }
  }, [onClose, update.isPending])

  const archived = Boolean(project.archived)
  const repo = project.repoOwned
  const collaborators = project.collaborators?.members ?? []

  const addPlace = () => {
    setPlaceError(null)
    const label = newPlaceLabel.trim()
    if (!label) {
      setPlaceError('Enter a label for the place.')
      return
    }
    let id: number | undefined
    if (newPlaceKind !== 'host') {
      const parsed = Number(newPlaceId.trim())
      if (!Number.isInteger(parsed) || parsed < 100) {
        setPlaceError('Enter a Proxmox ID of 100 or higher.')
        return
      }
      id = parsed
    }
    const machine = newPlaceMachine.trim() || undefined
    if (machine && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(machine)) {
      setPlaceError('Machine must be a host name.')
      return
    }
    const created: RegistryPlace = {
      kind: newPlaceKind,
      ...(id !== undefined ? { id } : {}),
      label,
      power: newPlaceKind !== 'host',
      intent: newPlaceIntent,
      ...(machine ? { machine } : {}),
    }
    setRuntime((prev) => [...prev, created])
    setNewPlaceId('')
    setNewPlaceLabel('')
    setNewPlaceMachine('')
    setNewPlaceKind('host')
    setNewPlaceIntent('always')
    setAddingPlace(false)
  }

  const buildPatch = (): ProjectSettingsPatch | null => {
    const trimmedName = name.trim()
    if (!trimmedName) {
      setFormError('Project name cannot be empty.')
      return null
    }

    const patch: ProjectSettingsPatch = {}
    if (trimmedName !== project.name) patch.name = trimmedName

    const nextTemplate = previewTemplate.trim() || null
    if (nextTemplate !== (initial?.previewHostnameTemplate ?? null)) {
      patch.previewHostnameTemplate = nextTemplate
    }

    if (mergeMode !== (initial?.mergeMode ?? 'changes')) {
      patch.mergeMode = mergeMode
    }

    if (!sameJson(runtime, initial?.runtime ?? [])) {
      patch.runtime = runtime
    }

    const baseBilling = initial?.billing ?? {
      enabled: Boolean(project.billingEnabled),
      client: null,
      rates: {},
      roundMin: 15,
      idleMin: 5,
    }
    const billingPatch: NonNullable<ProjectSettingsPatch['billing']> = {}
    let billingChanged = false

    if (billingEnabled !== baseBilling.enabled) {
      billingPatch.enabled = billingEnabled
      billingChanged = true
    }

    const nextClient = billingClient.trim() || null
    if (nextClient !== baseBilling.client) {
      billingPatch.client = nextClient
      billingChanged = true
    }

    const nextRates: Record<string, number> = { ...baseBilling.rates }
    const trimmedRate = billingRate.trim()
    if (trimmedRate === '') {
      delete nextRates.default
    } else {
      const parsedRate = Number(trimmedRate)
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        setFormError('Default rate must be a non-negative number.')
        return null
      }
      nextRates.default = Math.round(parsedRate * 100) / 100
    }
    if (!sameJson(nextRates, baseBilling.rates)) {
      billingPatch.rates = nextRates
      billingChanged = true
    }

    const parsedRound = Number(billingRoundMin.trim())
    if (
      !Number.isInteger(parsedRound) ||
      parsedRound < 1 ||
      parsedRound > 240
    ) {
      setFormError(
        'Rounding increment must be an integer from 1 to 240 minutes.',
      )
      return null
    }
    if (parsedRound !== baseBilling.roundMin) {
      billingPatch.roundMin = parsedRound
      billingChanged = true
    }

    const parsedIdle = Number(billingIdleMin.trim())
    if (!Number.isInteger(parsedIdle) || parsedIdle < 1 || parsedIdle > 240) {
      setFormError('Idle timeout must be an integer from 1 to 240 minutes.')
      return null
    }
    if (parsedIdle !== baseBilling.idleMin) {
      billingPatch.idleMin = parsedIdle
      billingChanged = true
    }

    if (billingChanged) patch.billing = billingPatch
    return patch
  }

  const handleSave = (event: FormEvent) => {
    event.preventDefault()
    setFormError(null)
    const patch = buildPatch()
    if (!patch) return
    if (Object.keys(patch).length === 0) {
      onClose()
      return
    }
    update.mutate(patch, {
      onSuccess: () => onClose(),
      onError: (err) =>
        setFormError(
          err instanceof Error ? err.message : 'Couldn’t save project settings',
        ),
    })
  }

  const handleArchiveToggle = (targetArchived: boolean) => {
    setFormError(null)
    update.mutate(
      {
        archived: targetArchived,
        ...(targetArchived && archiveReason.trim()
          ? { archivedReason: archiveReason.trim() }
          : {}),
      },
      {
        onSuccess: () => {
          setConfirmArchive(false)
          setArchiveReason('')
          onClose()
        },
        onError: (err) =>
          setFormError(
            err instanceof Error
              ? err.message
              : 'Couldn’t update archive state',
          ),
      },
    )
  }

  const repoRows: [string, string][] = []
  if (repo?.found) {
    if (repo.id) repoRows.push(['Project ID', repo.id])
    if (repo.repository?.owner && repo.repository?.name) {
      repoRows.push([
        'Repository',
        `${repo.repository.owner}/${repo.repository.name}`,
      ])
    }
    if (repo.lifecycle) repoRows.push(['Lifecycle', repo.lifecycle])
    for (const [key, host] of Object.entries(repo.hosts)) {
      repoRows.push([`Host (${key})`, host])
    }
    if (repo.runtime?.backendPort)
      repoRows.push(['Backend port', String(repo.runtime.backendPort)])
    if (repo.runtime?.frontendPort)
      repoRows.push(['Frontend port', String(repo.runtime.frontendPort)])
    if (repo.runtime?.healthEndpoint)
      repoRows.push(['Health path', repo.runtime.healthEndpoint])
    if (repo.services?.backend)
      repoRows.push(['Service', repo.services.backend])
  }

  return (
    <>
      <div
        className={styles.sheetScrim}
        aria-hidden="true"
        onClick={() => {
          if (!update.isPending) onClose()
        }}
      />
      <div
        ref={panelRef}
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label="Project settings"
        tabIndex={-1}
      >
        <div className={styles.drawerHead}>
          <div className={styles.drawerTitle}>
            <Settings size={16} aria-hidden="true" />
            <span>{project.name}</span>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Close"
            disabled={update.isPending}
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>

        <form className={styles.drawerForm} onSubmit={handleSave}>
          <div className={styles.drawerBody}>
            {formError && (
              <div className={styles.errorBox} role="alert">
                {formError}
              </div>
            )}

            <div className={styles.field}>
              <label
                htmlFor="project-settings-name"
                className={styles.fieldLabel}
              >
                Name
              </label>
              <input
                id="project-settings-name"
                type="text"
                className={styles.input}
                value={name}
                maxLength={MAX_PROJECT_NAME}
                disabled={update.isPending}
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            <div className={styles.field}>
              <label
                htmlFor="project-settings-preview"
                className={styles.fieldLabel}
              >
                Preview address
              </label>
              <input
                id="project-settings-preview"
                type="text"
                className={`${styles.input} ${styles.mono}`}
                placeholder="{{project}}-{{slug}}.{{domain}}"
                value={previewTemplate}
                maxLength={160}
                disabled={update.isPending}
                onChange={(event) => setPreviewTemplate(event.target.value)}
              />
            </div>

            <div className={styles.field}>
              <span className={styles.fieldLabel}>Merge workflow</span>
              <div
                className={styles.segmented}
                role="radiogroup"
                aria-label="Merge workflow"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeMode === 'changes'}
                  className={
                    mergeMode === 'changes' ? styles.segActive : undefined
                  }
                  title="Review in Changes, then checked publish to main"
                  disabled={update.isPending}
                  onClick={() => setMergeMode('changes')}
                >
                  Changes review
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeMode === 'pr'}
                  className={mergeMode === 'pr' ? styles.segActive : undefined}
                  title="Branches merge through GitHub pull requests"
                  disabled={update.isPending}
                  onClick={() => setMergeMode('pr')}
                >
                  GitHub PRs
                </button>
              </div>
            </div>

            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <span className={styles.fieldLabelInline}>Places</span>
                <button
                  type="button"
                  className="lantern-btn ghost small"
                  disabled={update.isPending}
                  onClick={() => {
                    setAddingPlace((v) => !v)
                    setPlaceError(null)
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  Add place
                </button>
              </div>
              {runtime.length === 0 && !addingPlace && (
                <p className={styles.fieldHint}>No places declared.</p>
              )}
              {runtime.length > 0 && (
                <ul className={styles.placeConfigList}>
                  {runtime.map((place, index) => (
                    <li
                      // biome-ignore lint/suspicious/noArrayIndexKey: registry runtime list is indexed
                      key={index}
                      className={styles.placeConfigRow}
                    >
                      <span className={styles.placeKindChip}>
                        {place.kind === 'host'
                          ? 'Host'
                          : `${place.kind.toUpperCase()} ${place.id}`}
                      </span>
                      <input
                        type="text"
                        className={`${styles.input} ${styles.inputCompact}`}
                        aria-label={`Place ${index + 1} label`}
                        value={place.label}
                        maxLength={80}
                        disabled={update.isPending}
                        onChange={(event) => {
                          const val = event.target.value
                          setRuntime((prev) =>
                            prev.map((p, i) =>
                              i === index ? { ...p, label: val } : p,
                            ),
                          )
                        }}
                      />
                      <select
                        className={styles.selectCompact}
                        aria-label={`Place ${index + 1} intent`}
                        value={place.intent}
                        disabled={update.isPending}
                        onChange={(event) => {
                          const intent = event.target.value as PlaceIntent
                          setRuntime((prev) =>
                            prev.map((p, i) =>
                              i === index ? { ...p, intent } : p,
                            ),
                          )
                        }}
                      >
                        {INTENTS.map((intent) => (
                          <option key={intent} value={intent}>
                            {intent}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className={styles.iconBtnDanger}
                        aria-label={`Remove ${place.label}`}
                        disabled={update.isPending}
                        onClick={() =>
                          setRuntime((prev) =>
                            prev.filter((_, i) => i !== index),
                          )
                        }
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {addingPlace && (
                <div className={styles.addPlaceBox}>
                  <div className={styles.fieldRow}>
                    <select
                      className={styles.selectCompact}
                      aria-label="Place kind"
                      value={newPlaceKind}
                      onChange={(event) =>
                        setNewPlaceKind(
                          event.target.value as 'host' | 'vm' | 'ct',
                        )
                      }
                    >
                      <option value="host">Host</option>
                      <option value="vm">VM</option>
                      <option value="ct">CT</option>
                    </select>
                    {newPlaceKind !== 'host' && (
                      <input
                        type="number"
                        className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                        style={{ maxWidth: 92 }}
                        placeholder="ID"
                        aria-label="Proxmox ID"
                        value={newPlaceId}
                        onChange={(event) => setNewPlaceId(event.target.value)}
                      />
                    )}
                    <input
                      type="text"
                      className={`${styles.input} ${styles.inputCompact}`}
                      placeholder="Label"
                      aria-label="New place label"
                      value={newPlaceLabel}
                      maxLength={80}
                      onChange={(event) => setNewPlaceLabel(event.target.value)}
                    />
                  </div>
                  <div className={styles.fieldRow}>
                    <input
                      type="text"
                      className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                      placeholder="Machine host (optional)"
                      aria-label="Machine host"
                      value={newPlaceMachine}
                      onChange={(event) =>
                        setNewPlaceMachine(event.target.value)
                      }
                    />
                    <select
                      className={styles.selectCompact}
                      aria-label="New place intent"
                      value={newPlaceIntent}
                      onChange={(event) =>
                        setNewPlaceIntent(event.target.value as PlaceIntent)
                      }
                    >
                      {INTENTS.map((intent) => (
                        <option key={intent} value={intent}>
                          {intent}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="lantern-btn small"
                      onClick={addPlace}
                    >
                      Add
                    </button>
                  </div>
                  {placeError && (
                    <p className={styles.errorInline} role="alert">
                      {placeError}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <span
                  className={styles.fieldLabelInline}
                  title={
                    initial?.personalHost
                      ? 'Synced to collab hubs for client time tracking'
                      : undefined
                  }
                >
                  Billing
                  {initial?.personalHost && (
                    <span
                      className={styles.quietChip}
                      title="Client time tracking runs on collab hubs; this setting syncs there"
                    >
                      collab hubs
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={billingEnabled}
                  aria-label="Billing"
                  className={`${styles.toggle} ${billingEnabled ? styles.toggleOn : ''}`}
                  disabled={update.isPending}
                  onClick={() => setBillingEnabled((on) => !on)}
                />
              </div>
              {billingEnabled && (
                <div className={styles.billingGrid}>
                  <label className={styles.subField}>
                    <span>Client</span>
                    <input
                      type="text"
                      className={styles.input}
                      placeholder="Client name"
                      aria-label="Client"
                      value={billingClient}
                      maxLength={120}
                      disabled={update.isPending}
                      onChange={(event) => setBillingClient(event.target.value)}
                    />
                  </label>
                  <label className={styles.subField}>
                    <span>Rate ($/h)</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className={`${styles.input} ${styles.mono}`}
                      placeholder="120"
                      aria-label="Default rate"
                      value={billingRate}
                      disabled={update.isPending}
                      onChange={(event) => setBillingRate(event.target.value)}
                    />
                  </label>
                  <label className={styles.subField}>
                    <span>Round up (min)</span>
                    <input
                      type="number"
                      min="1"
                      max="240"
                      step="1"
                      className={`${styles.input} ${styles.mono}`}
                      aria-label="Rounding increment"
                      value={billingRoundMin}
                      disabled={update.isPending}
                      onChange={(event) =>
                        setBillingRoundMin(event.target.value)
                      }
                    />
                  </label>
                  <label className={styles.subField}>
                    <span>Idle timeout (min)</span>
                    <input
                      type="number"
                      min="1"
                      max="240"
                      step="1"
                      className={`${styles.input} ${styles.mono}`}
                      aria-label="Idle timeout"
                      value={billingIdleMin}
                      disabled={update.isPending}
                      onChange={(event) =>
                        setBillingIdleMin(event.target.value)
                      }
                    />
                  </label>
                </div>
              )}
            </div>

            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <span className={styles.fieldLabelInline}>Collaborators</span>
                <Link
                  href="/collaborators"
                  className="lantern-btn small"
                  onClick={onClose}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  Manage
                </Link>
              </div>
              {collaborators.length === 0 ? (
                <p className={styles.fieldHint}>Only you</p>
              ) : (
                <ul className={styles.collabList}>
                  {collaborators.map((member) => (
                    <li key={member.email} className={styles.collabRow}>
                      <span className={styles.avatar} aria-hidden="true">
                        {initials(member.name)}
                      </span>
                      <span className={styles.collabName}>{member.name}</span>
                      <span className={styles.quietChip}>
                        {member.scope === 'all'
                          ? 'all projects'
                          : 'this project'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <span className={styles.fieldLabelInline}>
                  <Lock size={12} aria-hidden="true" />
                  Repository
                </span>
                <span className={styles.quietChip}>
                  project.identity.json · edited in repo
                </span>
              </div>
              {repoRows.length === 0 ? (
                <p className={styles.fieldHint}>No project.identity.json</p>
              ) : (
                <dl className={styles.repoFacts}>
                  {repoRows.map(([label, val]) => (
                    <div key={label} className={styles.repoFactRow}>
                      <dt>{label}</dt>
                      <dd className={styles.mono}>{val}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>

            <div className={`${styles.field} ${styles.fieldLast}`}>
              {archived ? (
                <div className={styles.archiveRow}>
                  <div>
                    <span className={styles.fieldLabelInline}>Archived</span>
                    {initial?.archivedReason && (
                      <p className={styles.fieldHint}>
                        {initial.archivedReason}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="lantern-btn small"
                    disabled={update.isPending}
                    onClick={() => handleArchiveToggle(false)}
                  >
                    <ArchiveRestore size={14} aria-hidden="true" />
                    Unarchive
                  </button>
                </div>
              ) : confirmArchive ? (
                <div className={styles.archiveConfirm}>
                  <input
                    type="text"
                    className={styles.input}
                    placeholder="Reason (optional)"
                    aria-label="Archive reason"
                    value={archiveReason}
                    maxLength={200}
                    disabled={update.isPending}
                    onChange={(event) => setArchiveReason(event.target.value)}
                  />
                  <div className={styles.fieldRow}>
                    <button
                      type="button"
                      className="lantern-btn ghost small"
                      disabled={update.isPending}
                      onClick={() => setConfirmArchive(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      disabled={update.isPending}
                      onClick={() => handleArchiveToggle(true)}
                    >
                      Confirm archive
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className={styles.dangerBtn}
                  disabled={update.isPending}
                  onClick={() => setConfirmArchive(true)}
                >
                  <Archive size={14} aria-hidden="true" />
                  Archive project
                </button>
              )}
            </div>
          </div>

          <div className={styles.drawerFoot}>
            <button
              type="button"
              className="lantern-btn ghost"
              disabled={update.isPending}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="lantern-btn primary"
              disabled={update.isPending}
            >
              {update.isPending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </>
  )
}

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
import { computeEffectiveRateCents, formatMoney } from '@/lib/api/time'
import { useUpdateProjectSettings } from '@/lib/hooks/use-projects'
import type {
  BillingDiscount,
  BillingDiscountKind,
  MergeMode,
  PlaceIntent,
  ProjectDetail,
  ProjectSettingsPatch,
  RecurringExpenseTemplate,
  RegistryPlace,
} from '@/lib/projects'
import styles from './ProjectsPage.module.css'
import timeStyles from './ProjectTimeTab.module.css'

const INTENTS: readonly PlaceIntent[] = ['always', 'on-demand', 'off']
const INTENT_LABELS: Record<PlaceIntent, string> = {
  always: 'Always on',
  'on-demand': 'On demand',
  off: 'Off',
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase()
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function makeItemId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function centsToInput(
  cents: number | null | undefined,
  options: { allowZero?: boolean } = {},
): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return ''
  if (options.allowZero ? cents < 0 : cents <= 0) return ''
  const dollars = cents / 100
  return Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2)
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
  const [billingRole, setBillingRole] = useState(
    initial?.billing.billingRole ?? '',
  )
  const [billingRate, setBillingRate] = useState(
    typeof initial?.billing.rates.default === 'number'
      ? String(initial.billing.rates.default)
      : '',
  )
  const [billingBaseRate, setBillingBaseRate] = useState(() =>
    centsToInput(initial?.billing.baseRateCents),
  )
  const [billingDiscounts, setBillingDiscounts] = useState<BillingDiscount[]>(
    () => initial?.billing.discounts?.map((d) => ({ ...d })) ?? [],
  )
  const [addingDiscount, setAddingDiscount] = useState(false)
  const [newDiscountLabel, setNewDiscountLabel] = useState('')
  const [newDiscountKind, setNewDiscountKind] =
    useState<BillingDiscountKind>('rate_cents')
  const [newDiscountAmount, setNewDiscountAmount] = useState('')
  const [discountError, setDiscountError] = useState<string | null>(null)

  const [billingRoundMin, setBillingRoundMin] = useState(
    String(initial?.billing.roundMin ?? 15),
  )
  const [billingIdleMin, setBillingIdleMin] = useState(
    String(initial?.billing.idleMin ?? 5),
  )
  const [billingRetainer, setBillingRetainer] = useState(() =>
    centsToInput(initial?.billing.retainerCents),
  )
  const [billingRetainerLabel, setBillingRetainerLabel] = useState(
    initial?.billing.retainerLabel ?? '',
  )
  const [billingRetainerIncludesHours, setBillingRetainerIncludesHours] =
    useState(initial?.billing.retainerIncludesHours ?? true)
  const [billingRetainerHours, setBillingRetainerHours] = useState(
    typeof initial?.billing.retainerHours === 'number' &&
      initial.billing.retainerHours > 0
      ? String(initial.billing.retainerHours)
      : '',
  )
  const [billingRetainerRollover, setBillingRetainerRollover] = useState(
    initial?.billing.retainerRollover ?? false,
  )
  const [billingOverageRate, setBillingOverageRate] = useState(() =>
    centsToInput(initial?.billing.overageRateCents, { allowZero: true }),
  )

  const [recurringExpenses, setRecurringExpenses] = useState<
    RecurringExpenseTemplate[]
  >(() => initial?.billing.recurringExpenses?.map((e) => ({ ...e })) ?? [])
  const [addingRecurring, setAddingRecurring] = useState(false)
  const [newRecurringDesc, setNewRecurringDesc] = useState('')
  const [newRecurringAmount, setNewRecurringAmount] = useState('')
  const [newRecurringCategory, setNewRecurringCategory] = useState('')
  const [recurringError, setRecurringError] = useState<string | null>(null)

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

  const cancelAddPlace = () => {
    setNewPlaceId('')
    setNewPlaceLabel('')
    setNewPlaceMachine('')
    setNewPlaceKind('host')
    setNewPlaceIntent('always')
    setPlaceError(null)
    setAddingPlace(false)
  }

  const parsedBaseRateCents = (() => {
    const t = billingBaseRate.trim()
    if (!t) return 0
    const n = Number(t)
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0
  })()

  const parsedFallbackRateCents = (() => {
    const t = billingRate.trim()
    if (!t) return 0
    const n = Number(t)
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0
  })()

  const liveEffectiveRateCents = computeEffectiveRateCents(
    parsedBaseRateCents,
    parsedFallbackRateCents,
    billingDiscounts,
  )

  const parsedRetainerCents = (() => {
    const t = billingRetainer.trim()
    if (!t) return 0
    const n = Number(t)
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0
  })()

  const autoIncludedHours =
    parsedRetainerCents > 0 && liveEffectiveRateCents > 0
      ? Math.round((parsedRetainerCents / liveEffectiveRateCents) * 100) / 100
      : null

  const addDiscount = () => {
    setDiscountError(null)
    const label = newDiscountLabel.trim()
    if (!label) {
      setDiscountError('Enter a label for the discount.')
      return
    }
    const rawAmt = Number(newDiscountAmount.trim())
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      setDiscountError('Enter a positive discount amount.')
      return
    }
    if (newDiscountKind === 'percent' && rawAmt > 100) {
      setDiscountError('Percent discount must be 100 or less.')
      return
    }
    const amount =
      newDiscountKind === 'percent'
        ? Math.round(rawAmt * 100) / 100
        : Math.round(rawAmt * 100)
    setBillingDiscounts((prev) => [
      ...prev,
      {
        id: makeItemId('disc'),
        label,
        kind: newDiscountKind,
        amount,
        active: true,
      },
    ])
    setNewDiscountLabel('')
    setNewDiscountAmount('')
    setAddingDiscount(false)
  }

  const cancelAddDiscount = () => {
    setNewDiscountLabel('')
    setNewDiscountAmount('')
    setDiscountError(null)
    setAddingDiscount(false)
  }

  const addRecurringExpense = () => {
    setRecurringError(null)
    const description = newRecurringDesc.trim()
    if (!description) {
      setRecurringError('Enter a description.')
      return
    }
    const rawAmt = Number(newRecurringAmount.trim())
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      setRecurringError('Enter a positive monthly amount.')
      return
    }
    const category = newRecurringCategory.trim() || undefined
    setRecurringExpenses((prev) => [
      ...prev,
      {
        id: makeItemId('sub'),
        description,
        amountCents: Math.round(rawAmt * 100),
        ...(category ? { category } : {}),
        active: true,
      },
    ])
    setNewRecurringDesc('')
    setNewRecurringAmount('')
    setNewRecurringCategory('')
    setAddingRecurring(false)
  }

  const cancelAddRecurring = () => {
    setNewRecurringDesc('')
    setNewRecurringAmount('')
    setNewRecurringCategory('')
    setRecurringError(null)
    setAddingRecurring(false)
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
      billingRole: null,
      rates: {},
      baseRateCents: 0,
      discounts: [],
      roundMin: 15,
      idleMin: 5,
      retainerCents: 0,
      retainerLabel: null,
      retainerIncludesHours: true,
      retainerHours: null,
      retainerRollover: false,
      overageRateCents: null,
      recurringExpenses: [],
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

    const nextRole = billingRole.trim() || null
    if (nextRole !== (baseBilling.billingRole ?? null)) {
      billingPatch.billingRole = nextRole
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

    const trimmedBaseRate = billingBaseRate.trim()
    let nextBaseRateCents = 0
    if (trimmedBaseRate !== '') {
      const parsedBase = Number(trimmedBaseRate)
      if (!Number.isFinite(parsedBase) || parsedBase < 0) {
        setFormError('Standard hourly rate must be a non-negative number.')
        return null
      }
      nextBaseRateCents = Math.round(parsedBase * 100)
    }
    if (nextBaseRateCents !== (baseBilling.baseRateCents ?? 0)) {
      billingPatch.baseRateCents = nextBaseRateCents
      billingChanged = true
    }

    const cleanedDiscounts = billingDiscounts.map((d) => ({
      ...d,
      label: d.label.trim(),
    }))
    for (const d of cleanedDiscounts) {
      if (!d.label) {
        setFormError('Every discount must have a label.')
        return null
      }
      if (!Number.isFinite(d.amount) || d.amount < 0) {
        setFormError(`Discount "${d.label}" must have a non-negative amount.`)
        return null
      }
      if (d.kind === 'percent' && d.amount > 100) {
        setFormError(`Discount "${d.label}" percent must be 100 or less.`)
        return null
      }
    }
    if (!sameJson(cleanedDiscounts, baseBilling.discounts ?? [])) {
      billingPatch.discounts = cleanedDiscounts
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

    const trimmedRetainer = billingRetainer.trim()
    let nextRetainerCents = 0
    if (trimmedRetainer !== '') {
      const parsedRet = Number(trimmedRetainer)
      if (!Number.isFinite(parsedRet) || parsedRet < 0) {
        setFormError('Monthly retainer must be a non-negative number.')
        return null
      }
      nextRetainerCents = Math.round(parsedRet * 100)
    }
    if (nextRetainerCents !== (baseBilling.retainerCents ?? 0)) {
      billingPatch.retainerCents = nextRetainerCents
      billingChanged = true
    }

    const nextRetainerLabel = billingRetainerLabel.trim() || null
    if (nextRetainerLabel !== (baseBilling.retainerLabel ?? null)) {
      billingPatch.retainerLabel = nextRetainerLabel
      billingChanged = true
    }

    if (
      billingRetainerIncludesHours !==
      (baseBilling.retainerIncludesHours ?? true)
    ) {
      billingPatch.retainerIncludesHours = billingRetainerIncludesHours
      billingChanged = true
    }

    const trimmedRetainerHours = billingRetainerHours.trim()
    let nextRetainerHours: number | null = null
    if (trimmedRetainerHours !== '') {
      const parsedH = Number(trimmedRetainerHours)
      if (!Number.isFinite(parsedH) || parsedH <= 0 || parsedH > 744) {
        setFormError('Included retainer hours must be between 0 and 744.')
        return null
      }
      nextRetainerHours = Math.round(parsedH * 100) / 100
    }
    if (nextRetainerHours !== (baseBilling.retainerHours ?? null)) {
      billingPatch.retainerHours = nextRetainerHours
      billingChanged = true
    }

    if (billingRetainerRollover !== (baseBilling.retainerRollover ?? false)) {
      billingPatch.retainerRollover = billingRetainerRollover
      billingChanged = true
    }

    const trimmedOverage = billingOverageRate.trim()
    let nextOverageCents: number | null = null
    if (trimmedOverage !== '') {
      const parsedOv = Number(trimmedOverage)
      if (!Number.isFinite(parsedOv) || parsedOv < 0) {
        setFormError('Overage rate must be a non-negative number.')
        return null
      }
      nextOverageCents = Math.round(parsedOv * 100)
    }
    if (nextOverageCents !== (baseBilling.overageRateCents ?? null)) {
      billingPatch.overageRateCents = nextOverageCents
      billingChanged = true
    }

    const cleanedRecurring = recurringExpenses.map((e) => ({
      ...e,
      description: e.description.trim(),
      ...(e.category?.trim() ? { category: e.category.trim() } : {}),
    }))
    for (const item of cleanedRecurring) {
      if (!item.description) {
        setFormError('Every recurring expense must have a description.')
        return null
      }
      if (!Number.isInteger(item.amountCents) || item.amountCents < 1) {
        setFormError(
          `Recurring expense "${item.description}" must have a positive amount.`,
        )
        return null
      }
    }
    if (!sameJson(cleanedRecurring, baseBilling.recurringExpenses ?? [])) {
      billingPatch.recurringExpenses = cleanedRecurring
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
              <p className={styles.fieldHint}>
                {mergeMode === 'pr'
                  ? 'Branches merge through GitHub pull requests.'
                  : 'Review commits in Changes, then publish directly to main.'}
              </p>
            </div>

            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <span className={styles.fieldLabelInline}>Places</span>
                {!addingPlace && (
                  <button
                    type="button"
                    className="lantern-btn ghost small"
                    disabled={update.isPending}
                    onClick={() => {
                      setAddingPlace(true)
                      setPlaceError(null)
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />
                    Add place
                  </button>
                )}
              </div>
              <p className={styles.fieldHint}>
                Machines, VMs, or containers where this project runs (optional;
                shown in Status and power controls).
              </p>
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
                            {INTENT_LABELS[intent]}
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
                          {INTENT_LABELS[intent]}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="lantern-btn ghost small"
                      onClick={cancelAddPlace}
                    >
                      Cancel
                    </button>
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
                <div className={timeStyles.billingStack}>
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
                        onChange={(event) =>
                          setBillingClient(event.target.value)
                        }
                      />
                    </label>
                    <label className={styles.subField}>
                      <span>Rate ($/h)</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className={`${styles.input} ${styles.mono}`}
                        placeholder="125"
                        aria-label="Default rate"
                        value={billingRate}
                        disabled={update.isPending}
                        onChange={(event) => setBillingRate(event.target.value)}
                      />
                    </label>
                    <label
                      className={`${styles.subField} ${timeStyles.spanFull}`}
                    >
                      <span>Role / title on project</span>
                      <input
                        type="text"
                        className={styles.input}
                        placeholder="e.g. Director of Engineering, Security, and Architecture"
                        aria-label="Role / title on project"
                        value={billingRole}
                        maxLength={160}
                        disabled={update.isPending}
                        onChange={(event) => setBillingRole(event.target.value)}
                      />
                    </label>
                    <label className={styles.subField}>
                      <span>Standard rate ($/h)</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className={`${styles.input} ${styles.mono}`}
                        placeholder="175"
                        aria-label="Standard hourly rate"
                        value={billingBaseRate}
                        disabled={update.isPending}
                        onChange={(event) =>
                          setBillingBaseRate(event.target.value)
                        }
                      />
                    </label>
                    <div className={styles.subField}>
                      <span>Effective rate</span>
                      <div
                        className={timeStyles.readoutBox}
                        data-testid="effective-rate-readout"
                      >
                        {parsedBaseRateCents > 0 || parsedFallbackRateCents > 0
                          ? `${formatMoney(liveEffectiveRateCents)}/h`
                          : '—'}
                      </div>
                    </div>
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

                  {/* Named discounts (rate discounts + invoice-level discounts) */}
                  <div className={timeStyles.subSection}>
                    <div className={styles.fieldRow}>
                      <span className={styles.fieldLabelInline}>Discounts</span>
                      {!addingDiscount && (
                        <button
                          type="button"
                          className="lantern-btn ghost small"
                          disabled={update.isPending}
                          onClick={() => {
                            setAddingDiscount(true)
                            setDiscountError(null)
                          }}
                        >
                          <Plus size={13} aria-hidden="true" />
                          Add discount
                        </button>
                      )}
                    </div>
                    {billingDiscounts.length === 0 && !addingDiscount && (
                      <p className={styles.fieldHint}>No discounts.</p>
                    )}
                    {billingDiscounts.length > 0 && (
                      <ul className={styles.placeConfigList}>
                        {billingDiscounts.map((disc, index) => (
                          <li key={disc.id} className={styles.placeConfigRow}>
                            <input
                              type="checkbox"
                              checked={disc.active}
                              aria-label={`Toggle ${disc.label || 'discount'}`}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const active = event.target.checked
                                setBillingDiscounts((prev) =>
                                  prev.map((d, i) =>
                                    i === index ? { ...d, active } : d,
                                  ),
                                )
                              }}
                            />
                            <input
                              type="text"
                              className={`${styles.input} ${styles.inputCompact}`}
                              aria-label={`Discount ${index + 1} label`}
                              value={disc.label}
                              maxLength={120}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const label = event.target.value
                                setBillingDiscounts((prev) =>
                                  prev.map((d, i) =>
                                    i === index ? { ...d, label } : d,
                                  ),
                                )
                              }}
                            />
                            <select
                              className={styles.selectCompact}
                              aria-label={`Discount ${index + 1} type`}
                              value={disc.kind}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const kind = event.target
                                  .value as BillingDiscountKind
                                setBillingDiscounts((prev) =>
                                  prev.map((d, i) =>
                                    i === index ? { ...d, kind } : d,
                                  ),
                                )
                              }}
                            >
                              <option value="rate_cents">$/h off rate</option>
                              <option value="percent">% off invoice</option>
                              <option value="fixed_cents">$ off invoice</option>
                            </select>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                              style={{ maxWidth: 84 }}
                              aria-label={`Discount ${index + 1} amount`}
                              value={
                                disc.kind === 'percent'
                                  ? String(disc.amount)
                                  : String(disc.amount / 100)
                              }
                              disabled={update.isPending}
                              onChange={(event) => {
                                const v = Number(event.target.value)
                                if (!Number.isFinite(v) || v < 0) return
                                const nextAmt =
                                  disc.kind === 'percent'
                                    ? Math.min(100, Math.round(v * 100) / 100)
                                    : Math.round(v * 100)
                                setBillingDiscounts((prev) =>
                                  prev.map((d, i) =>
                                    i === index ? { ...d, amount: nextAmt } : d,
                                  ),
                                )
                              }}
                            />
                            <button
                              type="button"
                              className={styles.iconBtnDanger}
                              aria-label={`Remove ${disc.label || 'discount'}`}
                              disabled={update.isPending}
                              onClick={() =>
                                setBillingDiscounts((prev) =>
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
                    {addingDiscount && (
                      <div className={styles.addPlaceBox}>
                        <div className={styles.fieldRow}>
                          <input
                            type="text"
                            className={`${styles.input} ${styles.inputCompact}`}
                            placeholder="e.g. Non-profit discount"
                            aria-label="New discount label"
                            value={newDiscountLabel}
                            maxLength={120}
                            onChange={(event) =>
                              setNewDiscountLabel(event.target.value)
                            }
                          />
                        </div>
                        <div className={styles.fieldRow}>
                          <select
                            className={styles.selectCompact}
                            aria-label="New discount type"
                            value={newDiscountKind}
                            onChange={(event) =>
                              setNewDiscountKind(
                                event.target.value as BillingDiscountKind,
                              )
                            }
                          >
                            <option value="rate_cents">$/h off rate</option>
                            <option value="percent">% off invoice</option>
                            <option value="fixed_cents">$ off invoice</option>
                          </select>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                            style={{ maxWidth: 96 }}
                            placeholder={
                              newDiscountKind === 'percent' ? '10' : '25'
                            }
                            aria-label="New discount amount"
                            value={newDiscountAmount}
                            onChange={(event) =>
                              setNewDiscountAmount(event.target.value)
                            }
                          />
                          <button
                            type="button"
                            className="lantern-btn ghost small"
                            onClick={cancelAddDiscount}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="lantern-btn small"
                            onClick={addDiscount}
                          >
                            Add
                          </button>
                        </div>
                        {discountError && (
                          <p className={styles.errorInline} role="alert">
                            {discountError}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Monthly retainer */}
                  <div className={timeStyles.subSection}>
                    <span className={styles.fieldLabelInline}>
                      Monthly retainer
                    </span>
                    <div className={styles.billingGrid}>
                      <label className={styles.subField}>
                        <span>Retainer ($/mo)</span>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          className={`${styles.input} ${styles.mono}`}
                          placeholder="3000"
                          aria-label="Monthly retainer"
                          value={billingRetainer}
                          disabled={update.isPending}
                          onChange={(event) =>
                            setBillingRetainer(event.target.value)
                          }
                        />
                      </label>
                      <label className={styles.subField}>
                        <span>Retainer label</span>
                        <input
                          type="text"
                          className={styles.input}
                          placeholder="Monthly retainer"
                          aria-label="Retainer label"
                          value={billingRetainerLabel}
                          maxLength={120}
                          disabled={update.isPending}
                          onChange={(event) =>
                            setBillingRetainerLabel(event.target.value)
                          }
                        />
                      </label>
                      <label className={styles.subField}>
                        <span>Included hours / mo</span>
                        <input
                          type="number"
                          min="0.25"
                          max="744"
                          step="0.25"
                          className={`${styles.input} ${styles.mono}`}
                          placeholder={
                            autoIncludedHours !== null
                              ? `${autoIncludedHours} (auto)`
                              : 'Auto'
                          }
                          aria-label="Included retainer hours"
                          value={billingRetainerHours}
                          disabled={update.isPending}
                          onChange={(event) =>
                            setBillingRetainerHours(event.target.value)
                          }
                        />
                      </label>
                      <label className={styles.subField}>
                        <span>Overage rate ($/h)</span>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          className={`${styles.input} ${styles.mono}`}
                          placeholder={
                            liveEffectiveRateCents > 0
                              ? `${liveEffectiveRateCents / 100} (effective)`
                              : 'Effective rate'
                          }
                          aria-label="Overage hourly rate"
                          value={billingOverageRate}
                          disabled={update.isPending}
                          onChange={(event) =>
                            setBillingOverageRate(event.target.value)
                          }
                        />
                      </label>
                    </div>

                    <div className={styles.fieldRow}>
                      <span
                        className={styles.fieldHint}
                        title="When on, tracked hours appear on the invoice as a $0 work log up to the included cap"
                      >
                        Retainer covers tracked hours
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={billingRetainerIncludesHours}
                        aria-label="Retainer covers tracked hours"
                        className={`${styles.toggle} ${billingRetainerIncludesHours ? styles.toggleOn : ''}`}
                        disabled={update.isPending}
                        onClick={() =>
                          setBillingRetainerIncludesHours((on) => !on)
                        }
                      />
                    </div>

                    <div className={styles.fieldRow}>
                      <span className={styles.fieldHint}>
                        Roll over unused hours
                        {' · '}
                        <span className={styles.quietChip}>
                          {billingRetainerRollover
                            ? 'Carries to next month'
                            : 'Resets each month'}
                        </span>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={billingRetainerRollover}
                        aria-label="Roll over unused hours month to month"
                        className={`${styles.toggle} ${billingRetainerRollover ? styles.toggleOn : ''}`}
                        disabled={update.isPending}
                        onClick={() => setBillingRetainerRollover((on) => !on)}
                      />
                    </div>
                  </div>

                  {/* Recurring monthly expenses / subscriptions */}
                  <div className={timeStyles.subSection}>
                    <div className={styles.fieldRow}>
                      <span className={styles.fieldLabelInline}>
                        Recurring monthly expenses
                      </span>
                      {!addingRecurring && (
                        <button
                          type="button"
                          className="lantern-btn ghost small"
                          disabled={update.isPending}
                          onClick={() => {
                            setAddingRecurring(true)
                            setRecurringError(null)
                          }}
                        >
                          <Plus size={13} aria-hidden="true" />
                          Add subscription
                        </button>
                      )}
                    </div>
                    {recurringExpenses.length === 0 && !addingRecurring && (
                      <p className={styles.fieldHint}>
                        No recurring subscriptions.
                      </p>
                    )}
                    {recurringExpenses.length > 0 && (
                      <ul className={styles.placeConfigList}>
                        {recurringExpenses.map((item, index) => (
                          <li key={item.id} className={styles.placeConfigRow}>
                            <input
                              type="checkbox"
                              checked={item.active}
                              aria-label={`Toggle ${item.description || 'subscription'}`}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const active = event.target.checked
                                setRecurringExpenses((prev) =>
                                  prev.map((r, i) =>
                                    i === index ? { ...r, active } : r,
                                  ),
                                )
                              }}
                            />
                            <input
                              type="text"
                              className={`${styles.input} ${styles.inputCompact}`}
                              aria-label={`Subscription ${index + 1} description`}
                              value={item.description}
                              maxLength={200}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const description = event.target.value
                                setRecurringExpenses((prev) =>
                                  prev.map((r, i) =>
                                    i === index ? { ...r, description } : r,
                                  ),
                                )
                              }}
                            />
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                              style={{ maxWidth: 92 }}
                              aria-label={`Subscription ${index + 1} amount`}
                              value={String(item.amountCents / 100)}
                              disabled={update.isPending}
                              onChange={(event) => {
                                const v = Number(event.target.value)
                                if (!Number.isFinite(v) || v <= 0) return
                                setRecurringExpenses((prev) =>
                                  prev.map((r, i) =>
                                    i === index
                                      ? {
                                          ...r,
                                          amountCents: Math.round(v * 100),
                                        }
                                      : r,
                                  ),
                                )
                              }}
                            />
                            <button
                              type="button"
                              className={styles.iconBtnDanger}
                              aria-label={`Remove ${item.description}`}
                              disabled={update.isPending}
                              onClick={() =>
                                setRecurringExpenses((prev) =>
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
                    {addingRecurring && (
                      <div className={styles.addPlaceBox}>
                        <div className={styles.fieldRow}>
                          <input
                            type="text"
                            className={`${styles.input} ${styles.inputCompact}`}
                            placeholder="e.g. Codex Pro subscription"
                            aria-label="New subscription description"
                            value={newRecurringDesc}
                            maxLength={200}
                            onChange={(event) =>
                              setNewRecurringDesc(event.target.value)
                            }
                          />
                        </div>
                        <div className={styles.fieldRow}>
                          <input
                            type="number"
                            min="0.01"
                            step="0.01"
                            className={`${styles.input} ${styles.inputCompact} ${styles.mono}`}
                            style={{ maxWidth: 96 }}
                            placeholder="200"
                            aria-label="New subscription amount"
                            value={newRecurringAmount}
                            onChange={(event) =>
                              setNewRecurringAmount(event.target.value)
                            }
                          />
                          <input
                            type="text"
                            className={`${styles.input} ${styles.inputCompact}`}
                            placeholder="Category (optional)"
                            aria-label="New subscription category"
                            value={newRecurringCategory}
                            maxLength={60}
                            onChange={(event) =>
                              setNewRecurringCategory(event.target.value)
                            }
                          />
                          <button
                            type="button"
                            className="lantern-btn ghost small"
                            onClick={cancelAddRecurring}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="lantern-btn small"
                            onClick={addRecurringExpense}
                          >
                            Add
                          </button>
                        </div>
                        {recurringError && (
                          <p className={styles.errorInline} role="alert">
                            {recurringError}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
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

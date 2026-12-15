'use client'

import type { ProjectEnvironment } from '@aico/shared/project-environment'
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
import { HelpTip } from '@/components/ui/HelpTip'
import { computeEffectiveRateCents, formatMoney } from '@/lib/api/time'
import { useUpdateProjectSettings } from '@/lib/hooks/use-projects'
import type {
  BillingDiscount,
  BillingDiscountKind,
  MergeMode,
  ProjectDetail,
  ProjectSettingsPatch,
  RecurringExpenseTemplate,
} from '@/lib/projects'
import { environmentError, ProjectDestinations } from './ProjectDestinations'
import styles from './ProjectsPage.module.css'
import timeStyles from './ProjectTimeTab.module.css'

function roundingExample(idle: number, step: number) {
  if (
    ![idle, step].every(
      (value) => Number.isInteger(value) && value >= 1 && value <= 240,
    )
  )
    return null
  const separate = 6 > idle
  const minutes = separate
    ? 2 * Math.ceil(7 / step) * step
    : Math.ceil(20 / step) * step
  return `Example · Two 7-minute stretches separated by 6 idle minutes bill as ${minutes} minutes (${separate ? 'two blocks' : 'one block including the gap'}).`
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
  openSection,
  onClose,
}: {
  project: ProjectDetail
  openSection?: 'billing' | 'environments'
  onClose: () => void
}) {
  // Compare against what the owner opened. A background refresh must not turn
  // untouched fields into changes that overwrite a newer edit.
  const [initial] = useState(project.settings)
  const replenishing = project.billingSummary?.retainerMode === 'replenishing'
  const [initialName] = useState(project.name)
  const update = useUpdateProjectSettings(project.id)

  const [name, setName] = useState(project.name)
  const [previewTemplate, setPreviewTemplate] = useState(
    initial?.previewHostnameTemplate ?? '',
  )
  const [mergeMode, setMergeMode] = useState<MergeMode>(
    initial?.mergeMode ?? 'changes',
  )
  const [runtime, setRuntime] = useState(
    () =>
      initial?.runtime.map((place) => ({
        ...place,
        key: place.key ?? crypto.randomUUID(),
      })) ?? [],
  )
  const [environments, setEnvironments] = useState<ProjectEnvironment[]>(
    initial?.environments ?? [],
  )
  const [pending, setPending] = useState({
    machines: false,
    environments: false,
  })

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
    if (openSection) {
      const section = panelRef.current?.querySelector<HTMLDetailsElement>(
        `[data-section="${openSection}"]`,
      )
      if (section) {
        section.open = true
        section.querySelector('summary')?.focus()
        section.scrollIntoView?.({ block: 'start' })
      }
    }
    return () => opener?.focus?.()
  }, [openSection])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (!update.isPending) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose, update.isPending])

  const archived = Boolean(project.archived)
  const repo = project.repoOwned
  const collaborators = project.collaborators?.members ?? []

  const showError = (message: string, section?: string) => {
    setFormError(message)
    const target = panelRef.current?.querySelector<HTMLDetailsElement>(
      `[data-section="${section}"]`,
    )
    if (!target) return
    for (
      let parent: HTMLDetailsElement | null = target;
      parent;
      parent = parent.parentElement?.closest('details') ?? null
    )
      parent.open = true
    target.scrollIntoView?.({ block: 'nearest' })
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

  const hasRate = parsedBaseRateCents > 0 || billingRate.trim() !== ''
  const overage = billingOverageRate.trim()
    ? Math.round(Number(billingOverageRate) * 100)
    : liveEffectiveRateCents
  const retainerSummary = !parsedRetainerCents
    ? 'Off'
    : [
        formatMoney(parsedRetainerCents) +
          (replenishing ? ' per refresh' : '/mo'),
        ...(replenishing || billingRetainerIncludesHours
          ? [
              `${billingRetainerHours || autoIncludedHours || 0} h included`,
              replenishing
                ? 'carries forward'
                : billingRetainerRollover
                  ? 'rollover'
                  : 'no rollover',
              `${formatMoney(overage)}/h overage`,
            ]
          : ['hours billed separately']),
      ].join(' · ')
  const examplePattern =
    previewTemplate.trim() || '{{project}}-{{slug}}.{{domain}}'
  const exampleHostname = examplePattern
    .replaceAll('{{project}}', 'sunday')
    .replaceAll('{{slug}}', 'menu')
    .replaceAll('{{domain}}', 'example.org')
    .toLowerCase()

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

    const unfinished = Object.entries({
      ...pending,
      discounts: addingDiscount,
      expenses: addingRecurring,
    }).find(([, adding]) => adding)?.[0]
    if (unfinished) {
      showError(
        'Choose Add or Cancel for the new item before saving.',
        unfinished,
      )
      return null
    }
    for (const env of environments) {
      const error = environmentError(env)
      if (error) {
        showError(error, 'environments')
        return null
      }
    }

    const patch: ProjectSettingsPatch = {}
    if (trimmedName !== initialName) patch.name = trimmedName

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

    if (!sameJson(environments, initial?.environments ?? []))
      patch.environments = environments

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
        showError(
          'Fallback hourly rate must be a non-negative number.',
          'billing',
        )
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
        showError(
          'Standard hourly rate must be a non-negative number.',
          'billing',
        )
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
        showError('Every discount must have a label.', 'discounts')
        return null
      }
      if (!Number.isFinite(d.amount) || d.amount < 0) {
        showError(
          `Discount "${d.label}" must have a non-negative amount.`,
          'discounts',
        )
        return null
      }
      if (d.kind === 'percent' && d.amount > 100) {
        showError(
          `Discount "${d.label}" percent must be 100 or less.`,
          'discounts',
        )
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
      showError(
        'Rounding increment must be an integer from 1 to 240 minutes.',
        'billing',
      )
      return null
    }
    if (parsedRound !== baseBilling.roundMin) {
      billingPatch.roundMin = parsedRound
      billingChanged = true
    }

    const parsedIdle = Number(billingIdleMin.trim())
    if (!Number.isInteger(parsedIdle) || parsedIdle < 1 || parsedIdle > 240) {
      showError(
        'The idle gap must be an integer from 1 to 240 minutes.',
        'billing',
      )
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
        showError('Retainer must be a non-negative number.', 'retainer')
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
        showError(
          'Included retainer hours must be between 0 and 744.',
          'retainer',
        )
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
        showError('Overage rate must be a non-negative number.', 'retainer')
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
        showError(
          'Every recurring expense must have a description.',
          'expenses',
        )
        return null
      }
      if (!Number.isInteger(item.amountCents) || item.amountCents < 1) {
        showError(
          `Recurring expense "${item.description}" must have a positive amount.`,
          'expenses',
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
      onError: (err) => {
        const message =
          err instanceof Error ? err.message : 'Couldn’t save project settings'
        const section = /preview|merge/i.test(message)
          ? 'review'
          : /environment/i.test(message)
            ? 'environments'
            : /machine|place|runtime/i.test(message)
              ? 'machines'
              : /retainer|overage/i.test(message)
                ? 'retainer'
                : /discount/i.test(message)
                  ? 'discounts'
                  : /recurring/i.test(message)
                    ? 'expenses'
                    : 'billing'
        showError(message, section)
      },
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

        <form
          className={styles.drawerForm}
          onSubmit={handleSave}
          onInvalidCapture={(event) => {
            let details = (event.target as HTMLElement).closest('details')
            while (details) {
              details.open = true
              details = details.parentElement?.closest('details') ?? null
            }
          }}
        >
          <div className={styles.drawerBody} inert={update.isPending}>
            <div className={styles.field}>
              <label
                htmlFor="project-settings-name"
                className={styles.fieldLabel}
              >
                Name
              </label>
              <input
                id="project-settings-name"
                required
                type="text"
                className={styles.input}
                value={name}
                maxLength={MAX_PROJECT_NAME}
                disabled={update.isPending}
                onChange={(event) => setName(event.target.value)}
              />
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
                  Manage access
                </Link>
              </div>
              {collaborators.length === 0 ? (
                <p className={styles.fieldHint}>No collaborators assigned</p>
              ) : (
                <details>
                  <summary>{collaborators.length} assigned</summary>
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
                </details>
              )}
            </div>

            <ProjectDestinations
              machines={runtime}
              environments={environments}
              setMachines={setRuntime}
              setEnvironments={setEnvironments}
              pending={pending}
              setPending={setPending}
            />
            <details className={styles.disclosure} data-section="billing">
              <summary>
                Billing details{' '}
                <span>
                  {billingEnabled
                    ? [
                        'On',
                        billingClient,
                        hasRate
                          ? `${formatMoney(liveEffectiveRateCents)}/h`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : 'Off'}
                </span>
              </summary>
              <div className={styles.fieldRow}>
                <span className={styles.fieldLabelInline}>
                  Time &amp; billing{' '}
                  {initial?.personalHost && (
                    <span className={styles.quietChip}>Shared settings</span>
                  )}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={billingEnabled}
                  aria-label="Billing"
                  className={`${styles.toggle} ${billingEnabled ? styles.toggleOn : ''}`}
                  disabled={update.isPending}
                  onClick={() => {
                    if (billingEnabled) {
                      cancelAddDiscount()
                      cancelAddRecurring()
                    }
                    setBillingEnabled((on) => !on)
                  }}
                />
              </div>

              {initial?.personalHost && (
                <p className={styles.fieldHint}>
                  These settings sync to connected collaboration hubs for client
                  time tracking.
                </p>
              )}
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
                      <span>Fallback hourly rate</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className={`${styles.input} ${styles.mono}`}
                        placeholder="125"
                        aria-label="Fallback hourly rate"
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
                        placeholder="For example, Designer"
                        aria-label="Role / title on project"
                        value={billingRole}
                        maxLength={160}
                        disabled={update.isPending}
                        onChange={(event) => setBillingRole(event.target.value)}
                      />
                    </label>
                    <label className={styles.subField}>
                      <span>Standard hourly rate</span>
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
                      <span>After discounts</span>
                      <div
                        className={timeStyles.readoutBox}
                        data-testid="effective-rate-readout"
                      >
                        {hasRate
                          ? `${formatMoney(liveEffectiveRateCents)}/h`
                          : '—'}
                      </div>
                    </div>
                  </div>
                  <p className={styles.fieldHint}>
                    Person-specific rates take precedence. The fallback applies
                    when there’s no standard rate. Invoice discounts apply
                    separately.
                  </p>
                  <div className={styles.minuteRules}>
                    <label>
                      Start a new time block after a gap longer than
                      <input
                        type="number"
                        min="1"
                        max="240"
                        step="1"
                        required
                        className={styles.input}
                        value={billingIdleMin}
                        disabled={update.isPending}
                        onChange={(event) =>
                          setBillingIdleMin(event.target.value)
                        }
                      />{' '}
                      min
                    </label>
                    <label>
                      Round each block up to
                      <input
                        type="number"
                        min="1"
                        max="240"
                        step="1"
                        required
                        className={styles.input}
                        value={billingRoundMin}
                        disabled={update.isPending}
                        onChange={(event) =>
                          setBillingRoundMin(event.target.value)
                        }
                      />{' '}
                      min
                    </label>
                  </div>

                  <p className={styles.fieldHint}>
                    {roundingExample(
                      Number(billingIdleMin),
                      Number(billingRoundMin),
                    )}
                  </p>
                  <details
                    className={styles.disclosure}
                    data-section="discounts"
                  >
                    <summary>
                      Discounts{' '}
                      <span>
                        {billingDiscounts
                          .filter((d) => d.active)
                          .map((d) => d.label)
                          .join(', ') || 'None active'}
                      </span>
                    </summary>
                    <div className={timeStyles.subSection}>
                      <div className={styles.fieldRow}>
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
                                <option value="fixed_cents">
                                  $ off invoice
                                </option>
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
                                      i === index
                                        ? { ...d, amount: nextAmt }
                                        : d,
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
                  </details>
                  <details
                    className={styles.disclosure}
                    data-section="retainer"
                  >
                    <summary>
                      Retainer <span>{retainerSummary}</span>
                    </summary>
                    <div className={timeStyles.subSection}>
                      <div className={styles.billingGrid}>
                        <label className={styles.subField}>
                          <span>
                            {replenishing
                              ? 'Per refresh ($)'
                              : 'Retainer ($/mo)'}
                          </span>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            className={`${styles.input} ${styles.mono}`}
                            placeholder="3000"
                            aria-label={
                              replenishing
                                ? 'Per refresh ($)'
                                : 'Monthly retainer'
                            }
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
                            placeholder={
                              replenishing
                                ? 'Prepaid retainer'
                                : 'Monthly retainer'
                            }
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
                          <span>
                            {replenishing
                              ? 'Hours per refresh'
                              : 'Included hours / mo'}
                          </span>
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
                                : 'After discounts'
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

                      {replenishing ? (
                        <p className={styles.fieldHint}>
                          Unused hours carry forward. Record actual expenses in
                          Billing. Aico won’t add recurring charges.
                        </p>
                      ) : (
                        <>
                          <div className={styles.fieldRow}>
                            <span className={styles.fieldHint}>
                              Retainer covers tracked hours. Included hours
                              appear at $0 on the invoice.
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
                              onClick={() =>
                                setBillingRetainerRollover((on) => !on)
                              }
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </details>
                  <details
                    hidden={replenishing}
                    className={styles.disclosure}
                    data-section="expenses"
                  >
                    <summary>
                      Recurring expenses{' '}
                      <span>
                        {formatMoney(
                          recurringExpenses.reduce(
                            (sum, e) => sum + (e.active ? e.amountCents : 0),
                            0,
                          ),
                        )}
                        /mo
                      </span>
                    </summary>
                    <div className={timeStyles.subSection}>
                      <div className={styles.fieldRow}>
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
                  </details>
                </div>
              )}
            </details>

            <details className={styles.disclosure} data-section="review">
              <summary>
                Review &amp; preview settings{' '}
                <span>
                  {mergeMode === 'pr'
                    ? 'GitHub pull requests'
                    : 'Review in Aico'}{' '}
                  · {previewTemplate || 'Default hostname'}
                </span>
              </summary>
              <div className={styles.field}>
                <label
                  htmlFor="project-settings-preview"
                  className={styles.fieldLabel}
                >
                  Preview hostname pattern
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
                <p className={styles.fieldHint}>
                  Leave out https:// and paths. New previews on hubs with a
                  domain use this pattern unless a request overrides it.
                </p>
                <p className={styles.fieldHint}>
                  Example · <code>{examplePattern}</code> →{' '}
                  <code>{exampleHostname}</code>
                </p>
              </div>

              <div className={styles.field}>
                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabelInline}>
                    Preferred review method
                  </span>
                  <HelpTip label="How review, publishing and deployment work">
                    A pull request proposes merging changes on GitHub. Checked
                    publishing runs checks and sends commits to GitHub with{' '}
                    <code>aico publish</code>. Deploying puts a release on a
                    running service.
                  </HelpTip>
                </div>
                <div
                  className={styles.segmented}
                  role="radiogroup"
                  aria-label="Preferred review method"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mergeMode === 'changes'}
                    className={
                      mergeMode === 'changes' ? styles.segActive : undefined
                    }
                    disabled={update.isPending}
                    onClick={() => setMergeMode('changes')}
                  >
                    Review in Aico
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mergeMode === 'pr'}
                    className={
                      mergeMode === 'pr' ? styles.segActive : undefined
                    }
                    disabled={update.isPending}
                    onClick={() => setMergeMode('pr')}
                  >
                    GitHub pull requests
                  </button>
                </div>
                <p className={styles.fieldHint}>
                  {mergeMode === 'pr'
                    ? 'Changes highlights GitHub pull request links when available.'
                    : 'Review commits and leave notes in Changes.'}{' '}
                  This preference is saved for the project. Saving a review
                  doesn’t merge, publish or deploy anything.
                </p>
              </div>
            </details>
            <details className={styles.disclosure}>
              <summary>
                Repository details{' '}
                <span>
                  {repo?.repository?.name ||
                    repo?.id ||
                    'No repository details to show.'}
                </span>
              </summary>
              <p className={styles.fieldHint}>
                <Lock size={12} aria-hidden="true" /> Edit in the repository ·{' '}
                <code>project.identity.json</code>
              </p>
              {repoRows.length > 0 && (
                <dl className={styles.repoFacts}>
                  {repoRows.map(([label, val]) => (
                    <div key={label} className={styles.repoFactRow}>
                      <dt>{label}</dt>
                      <dd className={styles.mono}>{val}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </details>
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

          {formError && (
            <div className={styles.errorBox} role="alert">
              {formError}
            </div>
          )}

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

import type {
  AssetKind,
  AssetState,
  StatusAsset,
} from '@aico/shared/status-assets'
import { isPermanentRefusal } from '@/lib/api-fetch'
import styles from './StatusOverview.module.css'

export type StatusTab = 'connections' | 'assets' | 'recovery' | 'checks'
export type EvidenceState = AssetState | 'signin' | 'earlier'

export const STATUS_REFRESH_MS = 30_000

export function retryStatus(count: number, error: unknown) {
  return count < 1 && !isPermanentRefusal(error)
}

export function statusHref(
  project: string,
  tab: StatusTab | null,
  options?: { asset?: string; kind?: string; q?: string; issues?: string },
) {
  const params = new URLSearchParams()
  if (project) params.set('project', project)
  if (tab && tab !== 'connections') params.set('tab', tab)
  for (const [key, value] of Object.entries(options ?? {})) {
    if (value) params.set(key, value)
  }
  return params.size ? `/status?${params}` : '/status'
}

export const assetKindLabel: Record<AssetKind, string> = {
  machine: 'Machine',
  service: 'Service',
  endpoint: 'Endpoint',
  backup: 'Backup',
  repository: 'Repository',
  data: 'Data',
  link: 'Link',
  check: 'Check',
}

export const stateRank: readonly AssetState[] = [
  'failed',
  'warn',
  'late',
  'unknown',
  'uncovered',
  'pending',
  'running',
  'ok',
  'off',
]

const stateLabel: Record<EvidenceState, string> = {
  failed: 'Failed',
  warn: 'Warning',
  late: 'Late',
  unknown: 'Unconfirmed',
  uncovered: 'No evidence',
  pending: 'Pending',
  running: 'Running',
  ok: 'OK',
  off: 'Off',
  signin: 'Sign-in reached',
  earlier: 'Earlier copy',
}

export function assetState(asset: StatusAsset): EvidenceState {
  return asset.state === 'ok' && asset.network?.type === 'access'
    ? 'signin'
    : asset.state
}

export function isAssetIssue(asset: StatusAsset) {
  return (
    asset.network?.type !== 'unmonitored' &&
    ['failed', 'warn', 'late', 'unknown'].includes(asset.state)
  )
}

export function hasEvidenceGap(asset: StatusAsset) {
  return (
    asset.state === 'uncovered' ||
    asset.state === 'pending' ||
    asset.network?.type === 'unmonitored' ||
    (asset.recovery?.summary &&
      asset.recovery.steps.some(
        (step) =>
          step.earlier ||
          step.state === 'uncovered' ||
          step.state === 'pending',
      )) ||
    asset.recovery?.evidence?.some(
      (item) => item.state === 'uncovered' || item.state === 'pending',
    )
  )
}

export function Signal({
  state,
  label,
}: {
  state: EvidenceState
  label?: string
}) {
  return (
    <span className={styles.signal} data-state={state}>
      <i aria-hidden="true" />
      {label ?? stateLabel[state]}
    </span>
  )
}

export function StateName({ state }: { state: EvidenceState }) {
  return <span className="sr-only">{stateLabel[state]}</span>
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
})

export function statusTime(value?: string | number, timeOnly = false) {
  if (value === undefined) return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? (timeOnly ? timeFormat : dateFormat).format(date)
    : '—'
}

export function StatusTime({ value }: { value?: string }) {
  return value ? <time dateTime={value}>{statusTime(value)}</time> : '—'
}

export function ExpectedReport({ value }: { value: string }) {
  return /^\d{4}-\d\d-\d\dT/.test(value) ? <StatusTime value={value} /> : value
}

export function milliseconds(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${Math.round(value * 100) / 100} ms`
}

export function projectLabel(project: string, assets: StatusAsset[]) {
  return (
    assets.find(
      (asset) =>
        asset.project === project &&
        asset.group?.toLowerCase() === project.toLowerCase(),
    )?.group ?? project
  )
}

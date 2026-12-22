import type { MonitorHistory } from './monitors'

export type AssetState =
  | 'ok'
  | 'off'
  | 'late'
  | 'unknown'
  | 'warn'
  | 'failed'
  | 'running'
  | 'pending'
  | 'uncovered'
export type AssetKind =
  | 'machine'
  | 'service'
  | 'endpoint'
  | 'backup'
  | 'repository'
  | 'data'
  | 'link'
  | 'check'

/** Times are ISO strings, except monitor chart points (epoch seconds). */
export interface RecoveryStep {
  label: string
  state?: AssetState
  at?: string
  earlier?: boolean
}
export interface StatusAsset {
  id: string
  label: string
  kind: AssetKind
  project?: string
  group?: string
  source: string
  state: AssetState
  detail: string
  reportedAt?: string
  expected?: string
  dependsOn?: string[]
  lastCapture?: string
  lastRestore?: string
  lastFailure?: string
  retention?: string
  backup?: { destination: string; retained?: boolean }
  network?: {
    type: 'fleet' | 'public' | 'access' | 'unmonitored' | 'tcp' | 'tls'
    rttMs?: number
    responseMs?: number
  }
  recovery?: {
    path?: { label: string; description?: string }
    summary?: boolean
    description: string
    steps: RecoveryStep[]
    evidence?: { label: string; state: AssetState; at?: string }[]
  }
}
export interface StatusAssets {
  generatedAt: string
  scope: 'owner' | 'project'
  project?: string
  hub: string
  assets: StatusAsset[]
}

export type AssetHistory = Pick<MonitorHistory, 'uptime' | 'count' | 'points'> &
  Partial<Pick<NonNullable<MonitorHistory['diagnostics']>, 'medianMs' | 'p95Ms' | 'peakMs'>>

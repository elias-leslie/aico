// Provider metadata helpers shared by facts, spend rows, reports, and project splits:
// multi-pool definitions (Antigravity's Gemini vs Claude/GPT pools), non-percentage
// allowances (Google AI Ultra 3rd-party harness pilot in Pi), and local activity rollups.

import config from '../data/usage.json' with { type: 'json' }
import { type Database, getState } from './db'
import { micros } from './windows'

export const AGY_POOLS_STATE_KEY = 'agy_pools'

export interface StoredAgyPoolMeta {
  provider: string
  name: string
  description: string | null
}

export interface PoolConfig {
  id: string
  name: string
}

export interface AllowanceConfig {
  kind: 'third_party_bonus'
  separate_from: string[]
  pilot_start?: string
  pilot_end?: string
  pilot_label?: string
}

export interface ProviderConfig {
  id: string
  name: string
  by_project?: boolean
  tools?: string[]
  warn_when_used_up?: boolean
  pools?: PoolConfig[]
  meter?: 'windows' | 'activity_only'
  allowance?: AllowanceConfig
}

export interface ReportModelShare {
  model: string
  requests: number
  tokens: number
  sessions: number
}

export interface ReportActivity {
  days: number
  requests: number
  tokens: number
  sessions: number
  models: ReportModelShare[]
}

export interface ReportAllowance {
  kind: 'third_party_bonus'
  separate_from: string[]
  pilot_start: string | null
  pilot_end: string | null
  pilot_label: string | null
  active: boolean
  note: string
}

export const PROVIDERS: readonly ProviderConfig[] = config.providers as ProviderConfig[]

export function providerConfig(id: string): ProviderConfig | undefined {
  return PROVIDERS.find((entry) => entry.id === id)
}

/** All `readings`/`daily` provider keys owned by this config entry (pool ids, or just its own id). */
export function poolProviderIds(provider: Pick<ProviderConfig, 'id' | 'pools'>): string[] {
  return provider.pools?.length ? provider.pools.map((pool) => pool.id) : [provider.id]
}

/** Whether this provider is tracked by local activity/sessions rather than a percentage meter. */
export function isActivityOnly(provider: Pick<ProviderConfig, 'meter'>): boolean {
  return provider.meter === 'activity_only'
}

/** Compact token/count formatting shared across CLI and Status spend rows. */
export function compactCount(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${(value / 1e9).toFixed(abs >= 1e10 ? 0 : 1)}B`
  if (abs >= 1e6) return `${(value / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`
  if (abs >= 1e4) return `${(value / 1e3).toFixed(0)}K`
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(Math.round(value))
}

/** Evaluate a provider's non-percentage allowance metadata at `now` (ISO). */
export function evaluateAllowance(
  provider: Pick<ProviderConfig, 'allowance'>,
  now: string,
): ReportAllowance | null {
  const raw = provider.allowance
  if (!raw) return null
  const nowUs = micros(now)
  const startUs = raw.pilot_start ? micros(raw.pilot_start) : null
  const endUs = raw.pilot_end ? micros(raw.pilot_end) : null
  const active = (startUs === null || nowUs >= startUs) && (endUs === null || nowUs < endUs)
  const label = raw.pilot_label ?? null
  const period = label ? ` (${label})` : ''
  const note = active
    ? `Separate monthly bonus allowance for approved 3rd-party harnesses like Pi and OpenCode${period}. Does not draw down Antigravity’s Gemini or Claude/GPT limits. Google does not expose a % remaining meter.`
    : `The 3rd-party harness bonus pilot${period} has ended. Google does not expose a % remaining meter.`
  return {
    kind: raw.kind,
    separate_from: raw.separate_from,
    pilot_start: raw.pilot_start ?? null,
    pilot_end: raw.pilot_end ?? null,
    pilot_label: label,
    active,
    note,
  }
}

/** One plain-English lead sentence for an activity-only allowance provider. */
export function allowanceAnswer(allowance: ReportAllowance): string {
  const period = allowance.pilot_label ? ` (${allowance.pilot_label})` : ''
  return allowance.active
    ? `Separate 3rd-party bonus pool${period}; does not draw down Antigravity limits`
    : `3rd-party bonus pilot ended${period}`
}

/** Read cached Antigravity pool metadata (names and model descriptions from `agy usage --json`). */
export function loadPoolMeta(db: Database): Record<string, StoredAgyPoolMeta> {
  const saved = getState<StoredAgyPoolMeta[]>(db, AGY_POOLS_STATE_KEY)
  if (!Array.isArray(saved)) return {}
  return Object.fromEntries(saved.map((item) => [item.provider, item]))
}

/** Aggregate local activity (requests, tokens, sessions, and per-model split) over `days`. */
export function activitySummary(
  db: Database,
  providerIds: readonly string[],
  days: readonly string[],
): ReportActivity {
  const from = days[0] as string
  const to = days.at(-1) as string
  const placeholders = providerIds.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT model,
              SUM(requests) AS requests,
              SUM(input_tokens + cache_write_tokens + output_tokens) AS tokens,
              SUM(sessions) AS sessions
         FROM daily
        WHERE provider IN (${placeholders}) AND day >= ? AND day <= ?
        GROUP BY model
        ORDER BY tokens DESC, requests DESC`,
    )
    .all(...providerIds, from, to) as unknown as {
    model: string
    requests: number
    tokens: number
    sessions: number
  }[]
  const models: ReportModelShare[] = rows
    .filter((row) => row.requests > 0 || row.tokens > 0)
    .map((row) => ({
      model: row.model,
      requests: row.requests,
      tokens: row.tokens,
      sessions: row.sessions,
    }))
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(requests), 0) AS requests,
              COALESCE(SUM(input_tokens + cache_write_tokens + output_tokens), 0) AS tokens,
              COALESCE(SUM(sessions), 0) AS sessions
         FROM daily
        WHERE provider IN (${placeholders}) AND day >= ? AND day <= ?`,
    )
    .get(...providerIds, from, to) as { requests: number; tokens: number; sessions: number }
  return {
    days: days.length,
    requests: totals.requests ?? 0,
    tokens: totals.tokens ?? 0,
    sessions: totals.sessions ?? 0,
    models,
  }
}

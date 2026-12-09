// Multi-subscription usage helpers: key per-account readings cleanly in
// usage.db (`provider:accountId`) without changing the existing schema, and
// rank a user's accounts honestly by remaining headroom (unknown is never 100% free).

import type { Database } from './db'
import { latestReadings } from './facts'
import { type Window, windowFacts } from './windows'

const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Key a provider reading by optional account id (`claude` when single, `claude:kasadis-1` when multi). */
export function accountProviderKey(provider: string, accountId?: string | null): string {
  const cleanProvider = provider.trim().toLowerCase()
  const cleanAccount = accountId?.trim().toLowerCase()
  if (!cleanAccount) return cleanProvider
  if (!ACCOUNT_ID.test(cleanAccount)) throw new Error(`Invalid usage account id "${accountId}"`)
  return `${cleanProvider}:${cleanAccount}`
}

/** Parse a stored provider key back into `{ provider, accountId }`. */
export function parseAccountProviderKey(key: string): {
  provider: string
  accountId: string | null
} {
  const split = key.indexOf(':')
  if (split < 0) return { provider: key, accountId: null }
  return { provider: key.slice(0, split), accountId: key.slice(split + 1) || null }
}

export interface AccountQuotaSummary {
  accountId: string
  providerKey: string
  /** Lowest remaining percentage across active windows (0..100), or null when no fresh reading exists. */
  minRemainingPercent: number | null
  windows: Window[]
}

/** Rank candidate accounts for `provider` by remaining headroom (most room first; unknown last, never treated as 100% free). */
export function rankAccountsByQuota(
  db: Database,
  provider: string,
  accountIds: readonly string[],
  nowIso: string,
): AccountQuotaSummary[] {
  const readings = latestReadings(db, nowIso)
  const byProvider = windowFacts(readings, nowIso)
  const summaries: AccountQuotaSummary[] = accountIds.map((accountId) => {
    const providerKey = accountProviderKey(provider, accountId)
    const windows = byProvider[providerKey] ?? []
    const knownRemaining = windows
      .map((w) => (typeof w.left_percent === 'number' ? w.left_percent : null))
      .filter((v): v is number => v !== null)
    const minRemainingPercent = knownRemaining.length ? Math.min(...knownRemaining) : null
    return { accountId, providerKey, minRemainingPercent, windows }
  })

  return summaries.sort((a, b) => {
    // Known positive headroom first (highest remaining %), exhausted (0%) after unknown? No:
    // Positive headroom > unknown > exhausted (0%).
    const rank = (v: number | null) => (v === null ? 1 : v > 0 ? 2 : 0)
    const diff = rank(b.minRemainingPercent) - rank(a.minRemainingPercent)
    if (diff !== 0) return diff
    return (b.minRemainingPercent ?? -1) - (a.minRemainingPercent ?? -1)
  })
}

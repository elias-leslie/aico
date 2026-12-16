// Formatting helpers for client time tracking & billing views.

import type { BillingDiscount } from '@/lib/projects'

export function formatDuration(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes))
  const hours = Math.floor(safe / 60)
  const mins = safe % 60
  return `${hours}h ${String(mins).padStart(2, '0')}m`
}

export function formatHoursDecimal(minutes: number): string {
  const safe = Math.max(0, minutes)
  const hours = safe / 60
  const rounded = Math.round(hours * 100) / 100
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(rounded * 10 === Math.round(rounded * 10) ? 1 : 2)}h`
}

export function computeEffectiveRateCents(
  baseRateCents: number | null | undefined,
  fallbackRateCents: number | null | undefined,
  discounts?: readonly BillingDiscount[] | null,
): number {
  const rateDiscount = (discounts ?? [])
    .filter((d) => d.active && d.kind === 'rate_cents' && d.amount > 0)
    .reduce((sum, d) => sum + Math.round(d.amount), 0)
  const base =
    typeof baseRateCents === 'number' && baseRateCents > 0
      ? Math.round(baseRateCents)
      : typeof fallbackRateCents === 'number' && fallbackRateCents > 0
        ? Math.round(fallbackRateCents)
        : 0
  return Math.max(0, base - rateDiscount)
}

export function formatMoney(cents: number, currency = 'USD'): string {
  const dollars = cents / 100
  if (currency.toUpperCase() === 'USD') {
    return `$${dollars.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`
  }
  return `${dollars.toFixed(2)} ${currency.toUpperCase()}`
}

export function formatDayShort(isoOrDate: string): string {
  const normalized =
    isoOrDate.length === 10 ? `${isoOrDate}T12:00:00Z` : isoOrDate
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return isoOrDate
  return new Date(ms).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

export function formatDateLong(isoOrDate: string): string {
  const normalized =
    isoOrDate.length === 10 ? `${isoOrDate}T12:00:00Z` : isoOrDate
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return isoOrDate
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

export function formatTimeSpan(startedAt: string, endedAt: string): string {
  const s = Date.parse(startedAt)
  const e = Date.parse(endedAt)
  if (Number.isNaN(s) || Number.isNaN(e)) return ''
  const fmt = (ms: number) =>
    new Date(ms).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  return `${fmt(s)}–${fmt(e)}`
}

export function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return 'Not synced yet'
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })
}

const DAY_MS = 86_400_000

/** Monday–Sunday UTC week range offset by `weekOffset` (0 = this week, -1 = last week). */
export function weekRange(
  weekOffset = 0,
  nowMs = Date.now(),
): { fromDate: string; toDate: string; label: string } {
  const d = new Date(nowMs)
  const day = d.getUTCDay()
  const diffToMon = (day + 6) % 7
  const mondayMs =
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon) +
    weekOffset * 7 * DAY_MS
  const sundayMs = mondayMs + 6 * DAY_MS
  const fromDate = new Date(mondayMs).toISOString().slice(0, 10)
  const toDate = new Date(sundayMs).toISOString().slice(0, 10)
  const short = (ms: number) =>
    new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    })
  return { fromDate, toDate, label: `${short(mondayMs)} – ${short(sundayMs)}` }
}

export function personInitials(nameOrEmail: string): string {
  const clean = nameOrEmail.trim()
  if (!clean) return '?'
  const base = clean.includes('@') ? clean.split('@')[0] : clean
  const parts = base.split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase()
}

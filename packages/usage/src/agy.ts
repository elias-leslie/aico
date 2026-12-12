// Antigravity (`agy usage --json` / `agy --print /usage --output-format json`) quota
// collector: parses real multi-pool JSON (Gemini Models + Claude and GPT models) as well
// as tabular/legacy plain text and legacy JSON into standard usage.db readings, keyed per
// pool (`antigravity`, `antigravity-3p`) and optional Google account via `accountProviderKey`.

import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import config from '../data/usage.json' with { type: 'json' }
import { accountProviderKey } from './accounts'
import { type Database, getState, putState } from './db'
import { AGY_POOLS_STATE_KEY, type StoredAgyPoolMeta } from './providers'
import { storeReading } from './readings'

export type { StoredAgyPoolMeta }

const execFileAsync = promisify(execFile)

const AGY_SOURCE = 'agy_usage'

const GEMINI_POOL_PROVIDER = config.antigravity.pool_providers.gemini
const THIRD_PARTY_POOL_PROVIDER = config.antigravity.pool_providers.third_party

export interface ParsedAgyWindow {
  windowMinutes: number
  usedPercent: number
  resetsAtMs: number | null
}

export interface ParsedAgyPool {
  /** Provider key in usage.db (`antigravity` for Gemini Models, `antigravity-3p` for Claude & GPT). */
  provider: string
  /** Pool heading as reported by `agy usage`, e.g. "Gemini Models" or "Claude and GPT models". */
  name: string
  /** Optional model list / pool description reported by `agy usage`. */
  description: string | null
  windows: ParsedAgyWindow[]
}

export interface AgyCliOptions {
  home: string
  env: NodeJS.ProcessEnv
  now: number
  minIntervalS: number
  accountId?: string | null
  /** Optional test seam returning raw `agy usage --json` stdout (or null when unavailable). */
  runAgyUsage?: () => Promise<string | null>
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return Number.NaN
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function windowMinutesFromLabel(label: string): number | null {
  const lower = label.toLowerCase()
  const hours = /(\d+)\s*(?:h|hr|hour)/.exec(lower)
  if (hours) return Number(hours[1]) * 60
  const days = /(\d+)\s*(?:d|day)/.exec(lower)
  if (days) return Number(days[1]) * 1440
  if (lower.includes('month')) return 43_200
  if (lower.includes('week')) return 10_080
  if (lower.includes('session') || lower.includes('five')) return 300
  if (lower.includes('day') || lower.includes('daily')) return 1440
  return null
}

function poolProviderFor(groupName: string, bucketIds: readonly string[]): string {
  if (bucketIds.some((id) => id.toLowerCase().startsWith('3p-'))) return THIRD_PARTY_POOL_PROVIDER
  if (bucketIds.some((id) => id.toLowerCase().startsWith('gemini-'))) return GEMINI_POOL_PROVIDER
  const lower = groupName.toLowerCase()
  if (
    lower.includes('claude') ||
    lower.includes('gpt') ||
    lower.includes('third') ||
    /\b3p\b/.test(lower)
  ) {
    return THIRD_PARTY_POOL_PROVIDER
  }
  return GEMINI_POOL_PROVIDER
}

function defaultPoolName(provider: string): string {
  const match = config.providers
    .find((entry) => entry.id === GEMINI_POOL_PROVIDER)
    ?.pools?.find((pool) => pool.id === provider)
  return (
    match?.name ??
    (provider === THIRD_PARTY_POOL_PROVIDER ? 'Claude and GPT models' : 'Gemini Models')
  )
}

function pushWindow(
  out: Map<number, ParsedAgyWindow>,
  windowMinutes: number,
  usedPercent: number,
  resetsAtMs: number | null,
) {
  const clamped = clampPercent(usedPercent)
  if (!Number.isFinite(clamped) || clamped < 0 || clamped > 100) return
  const existing = out.get(windowMinutes)
  // Conservative: if multiple buckets within the same pool share a window duration, keep the highest use %.
  if (!existing || clamped > existing.usedPercent) {
    out.set(windowMinutes, { windowMinutes, usedPercent: clamped, resetsAtMs })
  }
}

function parseBucket(row: Record<string, unknown>): ParsedAgyWindow | null {
  const minutes =
    typeof row.window_minutes === 'number' && row.window_minutes > 0
      ? row.window_minutes
      : typeof row.windowMinutes === 'number' && row.windowMinutes > 0
        ? row.windowMinutes
        : typeof row.window === 'string'
          ? windowMinutesFromLabel(row.window)
          : typeof row.label === 'string'
            ? windowMinutesFromLabel(row.label)
            : typeof row.name === 'string'
              ? windowMinutesFromLabel(row.name)
              : typeof row.id === 'string'
                ? windowMinutesFromLabel(row.id)
                : null
  if (!minutes) return null

  let used: number | null = null
  if (typeof row.remaining_fraction === 'number' && Number.isFinite(row.remaining_fraction)) {
    used = (1 - row.remaining_fraction) * 100
  } else if (typeof row.used_fraction === 'number' && Number.isFinite(row.used_fraction)) {
    used = row.used_fraction * 100
  } else if (typeof row.used_percent === 'number' && Number.isFinite(row.used_percent)) {
    used = row.used_percent
  } else if (typeof row.usedPercent === 'number' && Number.isFinite(row.usedPercent)) {
    used = row.usedPercent
  } else if (typeof row.remaining_percent === 'number' && Number.isFinite(row.remaining_percent)) {
    used = 100 - row.remaining_percent
  } else if (typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent)) {
    used = 100 - row.remainingPercent
  }
  if (used === null) return null

  const clamped = clampPercent(used)
  if (!Number.isFinite(clamped)) return null

  const resetsAtMs = parseTimestampMs(
    row.reset_time ?? row.resetTime ?? row.resets_at ?? row.resetsAt ?? null,
  )
  return { windowMinutes: minutes, usedPercent: clamped, resetsAtMs }
}

function extractGroups(parsed: unknown): unknown[] | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const commandData = (obj.command as Record<string, unknown> | undefined)?.data as
    | Record<string, unknown>
    | undefined
  if (Array.isArray(commandData?.groups)) return commandData.groups
  const data = obj.data as Record<string, unknown> | undefined
  if (Array.isArray(data?.groups)) return data.groups
  if (Array.isArray(obj.groups)) return obj.groups
  return null
}

function parsePlainTextPools(trimmed: string): ParsedAgyPool[] {
  const byPool = new Map<string, { name: string; windows: Map<number, ParsedAgyWindow> }>()
  const addTo = (provider: string, name: string, win: ParsedAgyWindow) => {
    const entry = byPool.get(provider) ?? { name, windows: new Map<number, ParsedAgyWindow>() }
    pushWindow(entry.windows, win.windowMinutes, win.usedPercent, win.resetsAtMs)
    byPool.set(provider, entry)
  }

  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim()
    if (!line || /^quota:?$/i.test(line)) continue

    // Real `agy usage` tabular output (tab-separated JSON `response` or multi-space columns):
    //   "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-18T12:55:03Z"
    //   "Gemini Models          Five Hour Limit Remaining  98%   2026-12-11 12:55 EST"
    //   "Claude and GPT models  Weekly Limit Remaining     100%"
    const cols = line.includes('\t')
      ? line.split('\t').map((part) => part.trim())
      : line.split(/\s{2,}/).map((part) => part.trim())
    if (cols.length >= 3 && /\d+(?:\.\d+)?\s*%/.test(cols[2] ?? '')) {
      const groupName = cols[0] as string
      const bucketLabel = cols[1] as string
      const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(cols[2] as string)
      const minutes = windowMinutesFromLabel(bucketLabel)
      if (pctMatch && minutes) {
        const pct = Number(pctMatch[1])
        const isRemaining = /remaining|left/i.test(bucketLabel) || !/used/i.test(bucketLabel)
        const usedPercent = isRemaining ? 100 - pct : pct
        const resetsAtMs = cols[3] ? parseTimestampMs(cols[3]) : null
        const provider = poolProviderFor(groupName, [])
        addTo(provider, groupName || defaultPoolName(provider), {
          windowMinutes: minutes,
          usedPercent: clampPercent(usedPercent),
          resetsAtMs,
        })
        continue
      }
    }

    // Legacy plain-text lines:
    //   "5h session: 42% used (resets 2026-12-09T18:00:00Z)"
    //   "Weekly limit: 75% remaining"
    const minutes = windowMinutesFromLabel(line)
    if (!minutes) continue
    const usedMatch = /(\d+(?:\.\d+)?)\s*%\s*used/i.exec(line)
    const remMatch = /(\d+(?:\.\d+)?)\s*%\s*(?:left|remaining)/i.exec(line)
    const used = usedMatch ? Number(usedMatch[1]) : remMatch ? 100 - Number(remMatch[1]) : null
    if (used === null) continue
    const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(
      line,
    )
    const localMatch = !isoMatch
      ? /(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?:\s+[A-Z]{2,5})?)/.exec(line)
      : null
    const resetsAtMs = isoMatch
      ? parseTimestampMs(isoMatch[1])
      : localMatch
        ? parseTimestampMs(localMatch[1])
        : null
    addTo(GEMINI_POOL_PROVIDER, defaultPoolName(GEMINI_POOL_PROVIDER), {
      windowMinutes: minutes,
      usedPercent: clampPercent(used),
      resetsAtMs,
    })
  }

  return [...byPool.entries()]
    .map(([provider, entry]) => ({
      provider,
      name: entry.name,
      description: null,
      windows: [...entry.windows.values()].sort((a, b) => a.windowMinutes - b.windowMinutes),
    }))
    .filter((pool) => pool.windows.length > 0)
}

/**
 * Parse `agy usage --json` / `agy --print /usage --output-format json` / tabular text output
 * into distinct pools (Gemini Models -> `antigravity`, Claude and GPT models -> `antigravity-3p`).
 */
export function parseAgyUsagePools(raw: string): ParsedAgyPool[] {
  const trimmed = raw.trim()
  if (!trimmed) return []

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const status = (parsed as Record<string, unknown>).status
        if (typeof status === 'string' && status.toUpperCase() !== 'SUCCESS') return []
      }

      // 1. Real multi-pool JSON (`command.data.groups` / `data.groups` / `groups`).
      const groups = extractGroups(parsed)
      if (groups) {
        const byPool = new Map<
          string,
          { name: string; description: string | null; windows: Map<number, ParsedAgyWindow> }
        >()
        for (const rawGroup of groups) {
          if (!rawGroup || typeof rawGroup !== 'object') continue
          const group = rawGroup as Record<string, unknown>
          const groupName = typeof group.name === 'string' ? group.name.trim() : ''
          const description =
            typeof group.description === 'string' && group.description.trim()
              ? group.description.trim()
              : null
          const buckets = Array.isArray(group.buckets) ? group.buckets : []
          const bucketIds = buckets
            .map((item) =>
              item &&
              typeof item === 'object' &&
              typeof (item as Record<string, unknown>).id === 'string'
                ? ((item as Record<string, unknown>).id as string)
                : '',
            )
            .filter(Boolean)
          const provider = poolProviderFor(groupName, bucketIds)
          const entry = byPool.get(provider) ?? {
            name: groupName || defaultPoolName(provider),
            description,
            windows: new Map<number, ParsedAgyWindow>(),
          }
          if (!entry.description && description) entry.description = description
          for (const rawBucket of buckets) {
            if (!rawBucket || typeof rawBucket !== 'object') continue
            const win = parseBucket(rawBucket as Record<string, unknown>)
            if (win) pushWindow(entry.windows, win.windowMinutes, win.usedPercent, win.resetsAtMs)
          }
          if (entry.windows.size > 0) byPool.set(provider, entry)
        }
        const out = [...byPool.entries()].map(([provider, entry]) => ({
          provider,
          name: entry.name,
          description: entry.description,
          windows: [...entry.windows.values()].sort((a, b) => a.windowMinutes - b.windowMinutes),
        }))
        if (out.length > 0) return out
      }

      // 2. Fallback to JSON `response` tabular text when `command.data.groups` is absent.
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).response === 'string'
      ) {
        const fromResponse = parsePlainTextPools(
          (parsed as Record<string, unknown>).response as string,
        )
        if (fromResponse.length > 0) return fromResponse
      }

      // 3. Legacy single-pool JSON (`{ windows: [...] }`, `{ buckets: [...] }`, or `[...]`).
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>)?.windows)
          ? ((parsed as Record<string, unknown>).windows as unknown[])
          : Array.isArray((parsed as Record<string, unknown>)?.buckets)
            ? ((parsed as Record<string, unknown>).buckets as unknown[])
            : []
      const legacy = new Map<number, ParsedAgyWindow>()
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const win = parseBucket(item as Record<string, unknown>)
        if (win) pushWindow(legacy, win.windowMinutes, win.usedPercent, win.resetsAtMs)
      }
      if (legacy.size > 0) {
        return [
          {
            provider: GEMINI_POOL_PROVIDER,
            name: defaultPoolName(GEMINI_POOL_PROVIDER),
            description: null,
            windows: [...legacy.values()].sort((a, b) => a.windowMinutes - b.windowMinutes),
          },
        ]
      }
    } catch {
      // Fall through to plain-text parsing.
    }
  }

  return parsePlainTextPools(trimmed)
}

/**
 * Parse `agy usage` output (JSON or plain text) into normalized quota windows for the primary
 * Gemini pool (backwards-compatible with older single-pool callers).
 */
export function parseAgyUsage(raw: string): ParsedAgyWindow[] {
  const pools = parseAgyUsagePools(raw)
  if (!pools.length) return []
  const primary = pools.find((pool) => pool.provider === GEMINI_POOL_PROVIDER) ?? pools[0]
  return primary?.windows ?? []
}

/**
 * Store parsed `agy usage` readings for every pool (`antigravity`, `antigravity-3p`, or
 * `<pool>:<accountId>`) in `usage.db` and record pool metadata in state.
 */
export function collectAgyUsage(
  db: Database,
  rawOutput: string,
  options: { accountId?: string | null; observedAtMs?: number; minIntervalS?: number } = {},
): number {
  const pools = parseAgyUsagePools(rawOutput)
  if (!pools.length) return 0
  const observedAt = options.observedAtMs ?? Date.now()
  const minIntervalS = options.minIntervalS ?? 300
  let stored = 0
  for (const pool of pools) {
    const provider = accountProviderKey(pool.provider, options.accountId)
    for (const win of pool.windows) {
      if (
        storeReading(
          db,
          {
            provider,
            window_minutes: win.windowMinutes,
            observedAt,
            used_percent: win.usedPercent,
            resetsAt: win.resetsAtMs,
            source: AGY_SOURCE,
            plan_type: null,
          },
          minIntervalS,
        )
      ) {
        stored += 1
      }
    }
  }
  // Keep public pool display names and model lists for the default account so reports show them cleanly.
  if (!options.accountId) {
    const existing = getState<StoredAgyPoolMeta[]>(db, AGY_POOLS_STATE_KEY) ?? []
    const byId = new Map(existing.map((item) => [item.provider, item]))
    for (const pool of pools) {
      const prev = byId.get(pool.provider)
      byId.set(pool.provider, {
        provider: pool.provider,
        name: pool.name,
        description: pool.description ?? prev?.description ?? null,
      })
    }
    putState(db, AGY_POOLS_STATE_KEY, [...byId.values()])
  }
  return stored
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate the `agy` binary strictly from env override, PATH, or `<home>/.local/bin/agy`. */
export function findAgyBinary(env: NodeJS.ProcessEnv, home: string): string | null {
  const override = env.AICO_AGY_BIN?.trim()
  if (override) return existsSync(override) && isExecutable(override) ? override : null
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = join(dir, 'agy')
    if (existsSync(candidate) && isExecutable(candidate)) return candidate
  }
  const homeBin = join(home, '.local', 'bin', 'agy')
  if (existsSync(homeBin) && isExecutable(homeBin)) return homeBin
  return null
}

export class AgySignInRequired extends Error {}

/** Check only the lock flag. Never start a keyring or request a secret. */
export async function waitingForDesktop(env: NodeJS.ProcessEnv): Promise<boolean> {
  const options = { env, timeout: config.antigravity.timeout_s * 1000 }
  try {
    const lock = await execFileAsync(
      'busctl',
      [
        '--user',
        '--auto-start=no',
        'get-property',
        'org.freedesktop.secrets',
        '/org/freedesktop/secrets/collection/login',
        'org.freedesktop.Secret.Collection',
        'Locked',
      ],
      options,
    )
    if (lock.stdout.trim() !== 'b true') return false
    const desktop = await execFileAsync(
      'systemctl',
      [
        '--user',
        '--no-ask-password',
        'show',
        '-p',
        'ActiveState',
        '--value',
        'graphical-session.target',
      ],
      options,
    )
    return desktop.stdout.trim() === 'inactive'
  } catch {
    return false
  }
}

function classifyAgyFailure(output: string): Error {
  const lower = output.toLowerCase()
  if (
    lower.includes('not logged in') ||
    lower.includes('sign in') ||
    lower.includes('login required') ||
    lower.includes('unauthenticated') ||
    lower.includes('no credentials')
  ) {
    return new AgySignInRequired('Antigravity is not signed in (run agy login)')
  }
  if (lower.includes('timed out') || lower.includes('etimedout')) {
    return new Error('Antigravity usage command timed out')
  }
  return new Error('Could not read Antigravity usage from agy')
}

/**
 * Run `agy usage --json` (0 tokens spent) and store every pool's quota readings in `usage.db`.
 * Returns `'not-set-up'` when `agy` is not installed; returns readings stored otherwise; throws
 * a plain error when `agy` fails or returns an unreadable payload.
 */
export async function collectAgyCli(
  db: Database,
  options: AgyCliOptions,
): Promise<'not-set-up' | number> {
  let raw: string | null = null
  if (options.runAgyUsage) {
    raw = await options.runAgyUsage()
    if (raw === null) return 'not-set-up'
  } else {
    const bin = findAgyBinary(options.env, options.home)
    if (!bin) return 'not-set-up'
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['usage', '--json'], {
        timeout: config.antigravity.timeout_s * 1000,
        env: options.env,
        maxBuffer: 2 * 1024 * 1024,
      })
      raw = stdout || stderr
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string; code?: string }
      if (err.code === 'ENOENT') return 'not-set-up'
      throw classifyAgyFailure(`${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`)
    }
  }

  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Antigravity usage command returned empty output')
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        status?: unknown
        error?: unknown
        response?: unknown
      }
      if (typeof parsed.status === 'string' && parsed.status.toUpperCase() !== 'SUCCESS') {
        throw classifyAgyFailure(
          `${typeof parsed.error === 'string' ? parsed.error : ''}\n${typeof parsed.response === 'string' ? parsed.response : ''}`,
        )
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Antigravity')) throw error
      if (error instanceof Error && error.message.startsWith('Could not read Antigravity'))
        throw error
    }
  }

  const pools = parseAgyUsagePools(trimmed)
  if (!pools.length) throw new Error("Antigravity's usage answer changed shape")
  return collectAgyUsage(db, trimmed, {
    accountId: options.accountId,
    observedAtMs: options.now,
    minIntervalS: options.minIntervalS,
  })
}

// The quota glance (Rail and Panel): what each subscription has left
// in its tightest window (or per pool for multi-pool subscriptions like Antigravity),
// and honest local activity summaries for non-percentage bonus pools (Google AI Ultra
// in Pi), from the same usage report the Quota page reads (GET /api/usage). One meaning
// everywhere: a bar is how much is LEFT, and the tick on it is how far into the window
// we are. Each provider leads with the report's one plain answer to "can I use it now?".

import type {
  UsageAllowance,
  UsagePool,
  UsageProvider,
  UsageReport,
  UsageWindow,
} from '../quota-usage'
import { compact, sentence, windowGone } from '../quota-usage'

export type QuotaState =
  | 'left'
  | 'credits'
  | 'used_up'
  | 'no_plan'
  | 'activity'
  | 'unknown'

export interface PoolGlance {
  id: string
  /** Pool name, e.g. "Gemini Models" or "Claude and GPT models". */
  name: string
  /** Compact name for tight surfaces, e.g. "Gemini" or "Claude & GPT". */
  shortName: string
  state: QuotaState
  left: number | null
  gone: number | null
  answer: string
  back: string | null
  short: string
  meaning: string
}

export interface QuotaGlance {
  id: string
  /** The subscription's name: "Claude", "Antigravity", "OpenCode Go". */
  name: string
  /** Agent tools that usually run on it under another name (`pi`, `agy`); they can run elsewhere too. */
  tools: string[]
  state: QuotaState
  /** The numbers can't be trusted (collection failed or too old): choosers don't lean on them. */
  stale: boolean
  /** Percent left in its tightest window; 0 when used up, null when not known or activity-only. */
  left: number | null
  /** How much of that window's time is gone (0..100), or null. */
  gone: number | null
  /** The plain answer to "can I use it now?": "Available on credits until the Nov 11 reset; 4.5K credits left, enough at the recent pace". */
  answer: string
  /** The day it is usable again when used up or on credits ("Nov 8"), or null. */
  back: string | null
  /** The glance's one short line: "73% left · resets Fri", "credits · 4.5K left, to Nov 11", "used up · back Nov 8", "bonus pool · 60K tok (7d)". */
  short: string
  /** What a row shows: the window in words while there is room ("Weekly 79% left, resets Nov 13, 5:00 AM"), else the answer. */
  line: string
  /** Everything about it, for a tooltip. */
  meaning: string
  /** Used up or not known (never true for an active non-percentage bonus pool). */
  warn: boolean
  /** Some window isn't reporting, so `left` may not be the tightest. */
  partly: boolean
  /** Distinct quota pools under one subscription (e.g. Antigravity's Gemini vs Claude/GPT pools). */
  pools?: PoolGlance[]
  /** Separate non-percentage bonus allowance metadata when applicable. */
  allowance?: UsageAllowance | null
}

/** What a window has left: 0 when used up, null when not known. */
function leftOf(window: UsageWindow): number | null {
  if (window.state === 'used_up') return 0
  if (window.state === 'ok') return window.left_percent
  return null
}

/** "Nov 8" for a time, in this browser's day. */
function shortDay(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })
}

/** The used-up window that resets last. */
function lastOut(windows: readonly UsageWindow[]): UsageWindow | null {
  let latest: UsageWindow | null = null
  for (const window of windows) {
    if (window.state !== 'used_up' || !window.resets_at) continue
    if (!latest || (window.resets_at as string) > (latest.resets_at as string))
      latest = window
  }
  return latest
}

/** The day the provider is usable on its own again. */
function backOn(windows: readonly UsageWindow[]): string | null {
  const latest = lastOut(windows)
  return latest?.resets_at ? shortDay(latest.resets_at) : null
}

/** The window with the least left; a used-up window wins, and the later reset of two. */
function tightest(windows: readonly UsageWindow[]): UsageWindow | null {
  let best: UsageWindow | null = null
  for (const window of windows) {
    const left = leftOf(window)
    if (left === null) continue
    const bestLeft = best ? leftOf(best) : null
    if (
      best === null ||
      bestLeft === null ||
      left < bestLeft ||
      (left === bestLeft &&
        (window.resets_in_seconds ?? 0) > (best.resets_in_seconds ?? 0))
    )
      best = window
  }
  return best
}

/** "Fri" for a reset within the week, else "Nov 13". */
function resetDay(iso: string, now: number): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return ''
  return at - now < 6 * 86_400_000 && at > now
    ? new Date(at).toLocaleDateString('en-US', { weekday: 'short' })
    : shortDay(iso)
}

function shortPoolName(name: string): string {
  return (
    name
      .replace(/\s+models$/i, '')
      .replace(/\band\b/i, '&')
      .trim() || name
  )
}

function shortLine(
  state: QuotaState,
  left: number | null,
  window: UsageWindow | null,
  back: string | null,
  credits: UsageProvider['credits'],
  now: number,
  windows: readonly UsageWindow[],
): string {
  if (state === 'no_plan') return 'no plan'
  if (state === 'left') {
    const reset = window?.resets_at ? resetDay(window.resets_at, now) : ''
    return `${left}% left${reset ? ` · resets ${reset}` : ''}`
  }
  if (state === 'credits') {
    const balance = credits ? `${compact(credits.balance)} left` : ''
    return [
      'credits',
      [balance, back ? `to ${back}` : ''].filter(Boolean).join(', '),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  if (state === 'used_up') {
    if (!back) return 'used up'
    // A longer window running low limits what comes back: "back Nov 8 with 5%". One that
    // resets before then will be full again, so it says nothing about that day.
    const outUntil = lastOut(windows)?.resets_at as string
    const after = tightest(
      windows.filter(
        (item) =>
          item.state !== 'used_up' &&
          (!item.resets_at || item.resets_at > outUntil),
      ),
    )
    const afterLeft = after ? leftOf(after) : null
    return afterLeft !== null && afterLeft < 100
      ? `used up · back ${back} with ${afterLeft}%`
      : `used up · back ${back}`
  }
  return 'not reported'
}

function poolGlanceOf(pool: UsagePool, now: number): PoolGlance {
  const window = tightest(pool.windows)
  const left = window ? leftOf(window) : null
  const gone = window ? windowGone(window) : null
  let state: QuotaState
  if (pool.status === 'no_plan') state = 'no_plan'
  else if (pool.status === 'on_credits') state = 'credits'
  else if (pool.status === 'used_up' || left === 0) state = 'used_up'
  else if (left === null) state = 'unknown'
  else state = 'left'
  const back =
    state === 'credits' || state === 'used_up' ? backOn(pool.windows) : null
  const short = shortLine(state, left, window, back, null, now, pool.windows)
  const meaning = [
    pool.answer,
    pool.windows.length
      ? pool.windows.map((item) => item.text).join('; ')
      : null,
  ]
    .filter(Boolean)
    .join('. ')
  return {
    id: pool.id,
    name: pool.name,
    shortName: shortPoolName(pool.name),
    state,
    left,
    gone: gone === null ? null : Math.round(gone * 100),
    answer: pool.answer,
    back,
    short,
    meaning,
  }
}

function poolStatusWord(pool: PoolGlance): string {
  const until = pool.back ? ` until ${pool.back}` : ''
  if (pool.state === 'left') return `${pool.left}% left`
  if (pool.state === 'used_up') return `used up${until}`
  if (pool.state === 'no_plan') return 'no plan'
  return 'unknown'
}

function glanceOf(provider: UsageProvider, now: number): QuotaGlance {
  // Non-percentage bonus allowance (e.g. Google AI Ultra 3rd-party harness pilot in Pi).
  if (
    provider.allowance &&
    provider.windows.length === 0 &&
    provider.status !== 'no_plan'
  ) {
    const act = provider.activity
    const short = !provider.allowance.active
      ? 'pilot ended'
      : act && act.tokens > 0
        ? `bonus pool · ${compact(act.tokens)} tok (${act.days}d)`
        : 'bonus pool · no % meter'
    const meaning = [provider.answer, provider.allowance.note]
      .filter(Boolean)
      .join('. ')
    return {
      id: provider.id,
      name: provider.name,
      tools: provider.tools ?? [],
      state: 'activity',
      stale: Boolean(provider.unreadable),
      left: null,
      gone: null,
      answer: provider.answer,
      back: null,
      short,
      line: provider.answer,
      meaning,
      warn: false,
      partly: false,
      allowance: provider.allowance,
    }
  }

  // Multi-pool subscription (e.g. Antigravity's Gemini Models + Claude and GPT models).
  if (provider.pools && provider.pools.length > 0) {
    const pools = provider.pools.map((pool) => poolGlanceOf(pool, now))
    const openPools = pools.filter(
      (pool) => pool.state === 'left' && pool.left !== null,
    )
    const usedPools = pools.filter((pool) => pool.state === 'used_up')
    let state: QuotaState
    if (provider.status === 'no_plan') state = 'no_plan'
    else if (pools.every((pool) => pool.state === 'used_up')) state = 'used_up'
    else if (openPools.length > 0) state = 'left'
    else if (usedPools.length > 0) state = 'used_up'
    else state = 'unknown'

    const tightestOpen = openPools.reduce<PoolGlance | null>(
      (best, pool) =>
        !best || (pool.left as number) < (best.left as number) ? pool : best,
      null,
    )
    const left =
      state === 'used_up'
        ? 0
        : state === 'left'
          ? (tightestOpen?.left ?? null)
          : null
    const gone = state === 'left' ? (tightestOpen?.gone ?? null) : null
    const allWindows = provider.pools.flatMap((pool) => pool.windows)
    const back = state === 'used_up' ? backOn(allWindows) : null
    const short =
      state === 'no_plan'
        ? 'no plan'
        : state === 'unknown'
          ? 'not reported'
          : pools
              .map((pool) => `${pool.shortName} ${poolStatusWord(pool)}`)
              .join(' · ')
    const meaning = [
      provider.answer,
      ...provider.pools.map((pool) =>
        pool.windows.length
          ? `${pool.name}: ${pool.windows.map((item) => item.text).join('; ')}`
          : null,
      ),
    ]
      .filter(Boolean)
      .join('. ')
    return {
      id: provider.id,
      name: provider.name,
      tools: provider.tools ?? [],
      state,
      stale: Boolean(provider.unreadable),
      left,
      gone,
      answer: provider.answer,
      back,
      short,
      line: provider.answer,
      meaning,
      warn: pools.some(
        (pool) => pool.state === 'used_up' || pool.state === 'unknown',
      ),
      partly: provider.status === 'partly_unknown',
      pools,
    }
  }

  const window = tightest(provider.windows)
  const left = window ? leftOf(window) : null
  const gone = window ? windowGone(window) : null
  let state: QuotaState
  if (provider.status === 'no_plan') state = 'no_plan'
  else if (provider.status === 'on_credits') state = 'credits'
  else if (provider.status === 'used_up' || left === 0) state = 'used_up'
  else if (left === null) state = 'unknown'
  else state = 'left'
  const line =
    state === 'left' && window ? sentence(window.text) : provider.answer
  const back =
    state === 'credits' || state === 'used_up' ? backOn(provider.windows) : null
  const meaning = [
    provider.answer,
    provider.windows.length
      ? `Windows: ${provider.windows.map((item) => item.text).join('; ')}`
      : null,
  ]
    .filter(Boolean)
    .join('. ')
  return {
    id: provider.id,
    name: provider.name,
    tools: provider.tools ?? [],
    state,
    stale: Boolean(provider.unreadable),
    left,
    gone: gone === null ? null : Math.round(gone * 100),
    answer: provider.answer,
    back,
    short: shortLine(
      state,
      left,
      window,
      back,
      provider.credits,
      now,
      provider.windows,
    ),
    line,
    meaning: meaning || line,
    warn: state === 'used_up' || state === 'unknown',
    partly: provider.status === 'partly_unknown',
  }
}

/** The subscription a tool runs on: they share a name (`claude`, `codex`) in the tool's slug or aliases. */
export function toolGlance(
  glances: readonly QuotaGlance[],
  names: readonly string[],
): QuotaGlance | undefined {
  return glances.find((glance) => names.includes(glance.id))
}

/** For the agent picker, also the subscription a tool usually runs on under another name.
 * When multiple subscriptions share a tool (e.g. Pi on Google AI Ultra vs OpenCode Go),
 * prefer an active one over one with no plan or an exhausted quota. */
export function pickerGlance(
  glances: readonly QuotaGlance[],
  names: readonly string[],
): QuotaGlance | undefined {
  const direct = toolGlance(glances, names)
  if (direct) return direct
  const matches = glances.filter((glance) =>
    glance.tools.some((tool) => names.includes(tool)),
  )
  if (matches.length <= 1) return matches[0]
  return (
    matches.find(
      (glance) =>
        glance.state !== 'no_plan' &&
        glance.state !== 'used_up' &&
        glance.short !== 'pilot ended',
    ) ?? matches[0]
  )
}

/** The agent picker's few words: "73% left", "on credits", "used up", "bonus pool"; nothing when not known or too old to trust.
 * A subscription the tool doesn't share a name with is named: "OpenCode Go used up". */
export function pickerSuffix(glance: QuotaGlance): string | null {
  if (glance.stale) return null
  if (glance.state === 'activity') {
    if (glance.short === 'pilot ended') return null
    return glance.tools.length ? `${glance.name} bonus pool` : 'bonus pool'
  }
  const words =
    glance.state === 'credits'
      ? 'on credits'
      : glance.state === 'used_up'
        ? 'used up'
        : glance.state === 'no_plan'
          ? 'no plan'
          : glance.partly || glance.left === null
            ? null
            : `${glance.left}% left`
  return words && glance.tools.length ? `${glance.name} ${words}` : words
}

/** Every subscription's glance, in the order the report lists them. */
export function quotaGlances(
  report: UsageReport | null,
  now = Date.now(),
): QuotaGlance[] {
  return (report?.providers ?? [])
    .filter((provider) => provider.status !== 'untracked')
    .map((provider) => glanceOf(provider, now))
}

/** "Claude 76% left · Codex on credits until Nov 11 · Antigravity (Gemini 98% left, Claude & GPT 100% left)": each one's answer, short. */
export function quotaLine(glances: readonly QuotaGlance[]): string {
  return glances
    .map((glance) => {
      if (
        glance.pools &&
        glance.pools.length > 1 &&
        glance.state !== 'no_plan'
      ) {
        const inner = glance.pools
          .map((pool) => `${pool.shortName} ${poolStatusWord(pool)}`)
          .join(', ')
        return `${glance.name} (${inner})`
      }
      const until = glance.back ? ` until ${glance.back}` : ''
      if (glance.state === 'left') return `${glance.name} ${glance.left}% left`
      if (glance.state === 'credits') return `${glance.name} on credits${until}`
      if (glance.state === 'used_up') return `${glance.name} used up${until}`
      if (glance.state === 'no_plan') return `${glance.name} no plan`
      if (glance.state === 'activity') return `${glance.name} ${glance.short}`
      return `${glance.name} unknown`
    })
    .join(' · ')
}

/** The tooltip: each subscription's own answer and windows, and what the bars mean. */
export function quotaTitle(glances: readonly QuotaGlance[]): string {
  return [
    ...glances.map((glance) => `${glance.name}: ${glance.meaning}`),
    'Bar: how much is left. Tick: how far into the window we are.',
  ].join('\n')
}

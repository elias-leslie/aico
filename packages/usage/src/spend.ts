// The spend card: one Status row per subscription, in plain words: what is left in each
// window (or per pool for multi-pool subscriptions like Antigravity), when it resets, the
// credits behind it, or local session activity for non-percentage bonus pools (Google AI
// Ultra in Pi). State is ok while the subscription has room (or credits carry it, or an
// activity-only pool read cleanly) and warn when it is used up, unknown, or could not be
// read. A provider with no plan is ok: the owner ended it, and nothing there needs anyone.

import { ago as agoText, localTime } from '@aico/shared/time'
import type { StatusRow } from '@aico/status'
import config from '../data/usage.json' with { type: 'json' }
import { currentPlan, type Plans } from './plans'
import {
  allowanceAnswer,
  compactCount,
  evaluateAllowance,
  isActivityOnly,
  PROVIDERS,
  type ProviderConfig,
  providerConfig,
  type ReportActivity,
  type StoredAgyPoolMeta,
} from './providers'
import {
  type Facts,
  lastToReset,
  micros,
  optionUsage,
  type Usage,
  type Window,
  windowFacts,
} from './windows'

/** A moment in this machine's local time with its zone: "Nov 6, 5:00 AM EST". */
export const when = (iso: string) => localTime(micros(iso) / 1000)

const ago = (seconds: number) => agoText(0, seconds * 1000)

const count = (value: number) =>
  value >= 10000
    ? `${(value / 1000).toFixed(0)}K`
    : value >= 1000
      ? `${(value / 1000).toFixed(1)}K`
      : String(Math.round(value))

export function windowText(window: Window): string {
  if (window.state === 'used_up')
    return `${window.label} used up${window.resets_at ? ` until ${when(window.resets_at)}` : ''}`
  if (window.state === 'unknown')
    return `${window.label} not reported this time; last known ${ago(window.age_seconds)}`
  // A window nothing has drawn from yet has no reset to speak of (OpenCode names "now + 5h").
  const resets = window.resets_at && window.left_percent !== 100
  return `${window.label} ${window.left_percent}% left${resets ? `, resets ${when(window.resets_at as string)}` : ''}`
}

/** A day in this machine's local time: "Nov 9". */
const day = (at: Date | number | string) =>
  new Date(typeof at === 'string' ? micros(at) / 1000 : at).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })

/** Balances below 0.5 round to "0 credits left" and must not claim a runway or expiry. */
const NEGLIGIBLE_CREDITS = 0.5

/** The balance and how long it lasts, as a date against the reset: "runs out about Nov 9, before
 * the Nov 11 reset", "lasts past the Nov 11 reset". `now` is when the facts were read. */
export function creditText(
  credit: NonNullable<Usage['credits']>,
  now: string | number = Date.now(),
): string {
  if (credit.balance < NEGLIGIBLE_CREDITS) return '0 credits left'
  let text = `${count(credit.balance)} credits left`
  const nowMs = typeof now === 'string' ? micros(now) / 1000 : now
  const reset = credit.reset_at ? ` ${day(credit.reset_at)} reset` : ' reset'
  if (credit.lasts_past_reset === false && credit.lasts_days !== null)
    text += `, runs out about ${day(nowMs + credit.lasts_days * 86_400_000)}, before the${reset}`
  else if (credit.lasts_past_reset === true && credit.reset_at)
    text += `, lasts past the ${day(credit.reset_at)} reset at the recent pace`
  else if (credit.lasts_days !== null)
    text += ` (about ${credit.lasts_days} days at the recent pace)`
  if (credit.earliest_expiry) text += `, the earliest expire ${when(credit.earliest_expiry)}`
  return text
}

/** The credits in the answer: the balance and whether it carries to the reset at the recent pace. */
function creditAnswer(credit: NonNullable<Usage['credits']>, now: string | number): string {
  if (credit.balance < NEGLIGIBLE_CREDITS) return '0 credits left'
  const balance = `${count(credit.balance)} credits left`
  if (credit.lasts_past_reset === true) return `${balance}, enough at the recent pace`
  if (credit.lasts_past_reset === false && credit.lasts_days !== null) {
    const nowMs = typeof now === 'string' ? micros(now) / 1000 : now
    return `${balance}, not enough at the recent pace (runs out about ${day(nowMs + credit.lasts_days * 86_400_000)})`
  }
  return balance
}

/**
 * The one plain answer to "can I use it now?", ahead of any window: "Available now",
 * "Used up until Nov 8, 7:00 PM EST (weekly)", "Available on credits until the Nov 11 reset;
 * 4.5K credits left, enough at the recent pace". The windows follow it as detail.
 */
export function answerText(usage: Usage, now: string | number = Date.now()): string {
  const out = usage.windows.filter((w) => w.state === 'used_up')
  const last = lastToReset(out)
  switch (usage.status) {
    case 'on_credits': {
      const reset = usage.credits?.reset_at ?? last?.resets_at
      const until = reset ? ` until the ${day(reset)} reset` : ''
      return `Available on credits${until}${usage.credits ? `; ${creditAnswer(usage.credits, now)}` : ''}`
    }
    case 'used_up': {
      const labels = out.map((w) => w.label).join(', ')
      return `Used up${last?.resets_at ? ` until ${when(last.resets_at)}` : ''}${labels ? ` (${labels})` : ''}`
    }
    case 'partly_unknown': {
      const names = usage.unknown_windows.join(', ')
      return `Available now; the ${names} window${usage.unknown_windows.length === 1 ? ' was' : 's were'} not reported this time`
    }
    case 'no_plan':
      return `No plan since ${when(usage.plan_ended_at as string)}`
    case 'unknown':
      return 'Can’t tell yet: no current usage reading'
    case 'untracked':
      return 'Not tracked'
    default:
      return 'Available now'
  }
}

export interface EvaluatedPool {
  id: string
  name: string
  description: string | null
  usage: Usage
  answer: string
}

/** Resolve each pool of a multi-pool subscription (e.g. Antigravity's Gemini vs Claude/GPT pools). */
export function evaluatePools(
  provider: ProviderConfig,
  windows: Record<string, Window[]>,
  credits: Record<string, Facts['credits'][string]>,
  planEnded: Record<string, string> | undefined,
  now: string,
  poolMeta?: Record<string, StoredAgyPoolMeta>,
): EvaluatedPool[] {
  if (!provider.pools?.length) return []
  const parentEnded = planEnded?.[provider.id]
  return provider.pools.map((pool) => {
    const endedMap = parentEnded ? { ...planEnded, [pool.id]: parentEnded } : planEnded
    const usage = optionUsage(pool.id, windows, credits, endedMap)
    const meta = poolMeta?.[pool.id]
    return {
      id: pool.id,
      name: meta?.name ?? pool.name,
      description: meta?.description ?? null,
      usage,
      answer: answerText(usage, now),
    }
  })
}

const lowerFirst = (text: string) => (text ? text.charAt(0).toLowerCase() + text.slice(1) : text)

/** Combined status & plain answer across a multi-pool subscription's pools. */
export function combinePoolStatus(pools: readonly EvaluatedPool[]): {
  status: Usage['status']
  answer: string
} {
  if (!pools.length) {
    return { status: 'unknown', answer: 'Can’t tell yet: no current usage reading' }
  }
  const first = pools[0] as EvaluatedPool
  if (first.usage.status === 'no_plan') {
    return { status: 'no_plan', answer: first.answer }
  }
  const statuses = pools.map((pool) => pool.usage.status)
  if (statuses.every((s) => s === 'unknown')) {
    return { status: 'unknown', answer: 'Can’t tell yet: no current usage reading' }
  }
  if (statuses.every((s) => s === 'ok')) {
    return { status: 'ok', answer: 'Available now' }
  }
  if (statuses.every((s) => s === 'used_up')) {
    const allOut = pools.flatMap((pool) =>
      pool.usage.windows.filter((win) => win.state === 'used_up'),
    )
    const last = lastToReset(allOut)
    return {
      status: 'used_up',
      answer: `Used up${last?.resets_at ? ` until ${when(last.resets_at)}` : ''}`,
    }
  }
  // Mixed state across pools: name each pool clearly so the user knows what is still usable.
  const parts = pools.map((pool) => `${pool.name}: ${lowerFirst(pool.answer)}`)
  const hasOk = statuses.some((s) => s === 'ok' || s === 'partly_unknown' || s === 'on_credits')
  const status: Usage['status'] = hasOk
    ? statuses.some((s) => s === 'unknown' || s === 'partly_unknown')
      ? 'partly_unknown'
      : 'ok'
    : 'used_up'
  return { status, answer: parts.join('; ') }
}

/** Short activity text for a non-percentage allowance pool (e.g. Pi Google AI Ultra). */
function activitySummaryText(activity: ReportActivity | undefined, defaultDays: number): string {
  if (!activity || (activity.tokens === 0 && activity.requests === 0)) {
    return `No Pi sessions recorded in the last ${defaultDays} days (no % meter from Google)`
  }
  const req = `${activity.requests.toLocaleString('en-US')} request${activity.requests === 1 ? '' : 's'}`
  const sess =
    activity.sessions > 0
      ? `, ${activity.sessions} session${activity.sessions === 1 ? '' : 's'}`
      : ''
  return `Last ${activity.days}d: ${compactCount(activity.tokens)} tokens, ${req}${sess} (no % meter from Google)`
}

export interface SpendInput {
  facts: Pick<Facts, 'readings' | 'credits' | 'plan_ended'>
  plans: Plans
  machine: string
  now: string
  /** When the facts were last collected (ISO). */
  collectedAt: string
  /** Why a provider could not be read on the last collection, by provider id. */
  problems: Record<string, string>
  deferred?: Record<string, string>
  /** Optional local activity rollups per provider id (for activity-only pools). */
  activity?: Record<string, ReportActivity>
  /** Optional cached pool display metadata (e.g. Antigravity group names from `agy usage`). */
  poolMeta?: Record<string, StoredAgyPoolMeta>
}

const isFineStatus = (status: Usage['status'], warnWhenUsedUp?: boolean): boolean =>
  status === 'no_plan' ||
  status === 'ok' ||
  status === 'partly_unknown' ||
  status === 'on_credits' ||
  (status === 'used_up' && warnWhenUsedUp === false)

/** The one row of a provider. */
export function spendRow(
  provider: { id: string; name: string; warn_when_used_up?: boolean },
  input: SpendInput,
): StatusRow {
  const cfg = providerConfig(provider.id)
  const fullCfg: ProviderConfig = cfg
    ? { ...cfg, ...provider }
    : { id: provider.id, name: provider.name, warn_when_used_up: provider.warn_when_used_up }

  const planEnded = input.facts.plan_ended?.[provider.id]
  const plan = currentPlan(input.plans.plans, provider.id, input.now)

  // Activity-only bonus allowance (e.g. Google AI Ultra 3rd-party harness pilot in Pi).
  if (isActivityOnly(fullCfg)) {
    const noPlan = Boolean(planEnded)
    const problem = noPlan ? undefined : input.problems[provider.id]
    let meaning: string
    if (noPlan) {
      meaning = `No plan since ${when(planEnded as string)}.`
    } else {
      const allowance = evaluateAllowance(fullCfg, input.now)
      const lead = allowance ? `${allowanceAnswer(allowance)}.` : 'Activity tracked locally.'
      const detail = `${activitySummaryText(input.activity?.[provider.id], config.project_split.days)}.`
      meaning = `${lead} ${detail}`
      if (problem) meaning += ` ${problem}.`
      if (plan && meaning.length + plan.plan.length < 280) meaning += ` Plan: ${plan.plan}.`
    }
    return {
      id: `usage/${provider.id}`,
      what: `${provider.name} usage`,
      kind: 'check',
      machine: input.machine,
      project: 'aico',
      state: !problem ? 'ok' : 'warn',
      meaning: meaning.length > 300 ? `${meaning.slice(0, 299)}…` : meaning,
      last_run: new Date(micros(input.collectedAt) / 1000).toISOString(),
      next_run: new Date(
        micros(input.collectedAt) / 1000 + config.late_after_min * 60_000,
      ).toISOString(),
      actions: [{ kind: 'run', ref: 'aico usage collect' }],
    }
  }

  const allWindows = windowFacts(input.facts.readings, input.now)

  // Multi-pool subscription (e.g. Antigravity's Gemini Models + Claude and GPT models).
  if (fullCfg.pools?.length) {
    const pools = evaluatePools(
      fullCfg,
      allWindows,
      input.facts.credits,
      input.facts.plan_ended,
      input.now,
      input.poolMeta,
    )
    const combined = combinePoolStatus(pools)
    const noPlan = combined.status === 'no_plan'
    const problem = noPlan ? undefined : input.problems[provider.id]
    const deferred = noPlan ? undefined : input.deferred?.[provider.id]
    const parts: string[] = []
    if (!noPlan) {
      for (const pool of pools) {
        const shown = pool.usage.windows.filter((w) => w.state !== 'not_reported')
        if (shown.length) parts.push(`${pool.name}: ${shown.map(windowText).join('; ')}.`)
      }
    }
    let meaning = deferred ? `${deferred}.` : [`${combined.answer}.`, ...parts].join(' ')
    if (problem) meaning += ` ${problem}.`
    if (plan && meaning.length + plan.plan.length < 280) meaning += ` Plan: ${plan.plan}.`
    const fine =
      noPlan || pools.every((pool) => isFineStatus(pool.usage.status, provider.warn_when_used_up))
    return {
      id: `usage/${provider.id}`,
      what: `${provider.name} usage`,
      kind: 'check',
      machine: input.machine,
      project: 'aico',
      state: problem ? 'warn' : deferred ? 'off' : fine ? 'ok' : 'warn',
      meaning: meaning.length > 300 ? `${meaning.slice(0, 299)}…` : meaning,
      last_run: new Date(micros(input.collectedAt) / 1000).toISOString(),
      next_run: new Date(
        micros(input.collectedAt) / 1000 + config.late_after_min * 60_000,
      ).toISOString(),
      actions: [{ kind: 'run', ref: 'aico usage collect' }],
    }
  }

  // Standard single-pool subscription (Claude, Codex, OpenCode Go).
  const usage = optionUsage(provider.id, allWindows, input.facts.credits, input.facts.plan_ended)
  const shown = usage.windows.filter((w) => w.state !== 'not_reported')
  // The answer to "can I use it now?" leads; the windows follow, so "5h 100% left" beside a used-up
  // week reads as detail, not as a contradiction.
  const lead = `${answerText(usage, input.now)}.`
  const parts: string[] = []
  if (shown.length) parts.push(`Windows: ${shown.map(windowText).join('; ')}.`)
  // Credits already in the answer when the provider is running on them.
  if (usage.credits && usage.status !== 'on_credits')
    parts.push(`${creditText(usage.credits, input.now)}.`)
  const noPlan = usage.status === 'no_plan'
  // Nothing to read on a provider with no plan is no problem.
  const problem = noPlan ? undefined : input.problems[provider.id]
  let meaning = [lead, ...parts].join(' ')
  if (problem) meaning += ` ${problem}.`
  if (plan && meaning.length + plan.plan.length < 280) meaning += ` Plan: ${plan.plan}.`
  const fine = isFineStatus(usage.status, provider.warn_when_used_up)
  return {
    id: `usage/${provider.id}`,
    what: `${provider.name} usage`,
    kind: 'check',
    machine: input.machine,
    project: 'aico',
    state: fine && !problem ? 'ok' : 'warn',
    meaning: meaning.length > 300 ? `${meaning.slice(0, 299)}…` : meaning,
    last_run: new Date(micros(input.collectedAt) / 1000).toISOString(),
    next_run: new Date(
      micros(input.collectedAt) / 1000 + config.late_after_min * 60_000,
    ).toISOString(),
    actions: [{ kind: 'run', ref: 'aico usage collect' }],
  }
}

/** The spend card: a row for every provider in data/usage.json. */
export function spendRows(input: SpendInput): StatusRow[] {
  return PROVIDERS.map((provider) => spendRow(provider, input))
}

function shortPoolLabel(name: string): string {
  return name.replace(/\s+models$/i, '').trim() || name
}

function briefPool(pool: EvaluatedPool): string | null {
  if (pool.usage.status === 'used_up') {
    const out = lastToReset(pool.usage.windows)
    return `${shortPoolLabel(pool.name)} ${out ? `${out.label} ` : ''}used up${out?.resets_at ? ` until ${when(out.resets_at)}` : ''}`
  }
  const open = pool.usage.windows.filter((w) => w.state === 'ok')
  const tightest = open.sort((a, b) => (a.left_percent as number) - (b.left_percent as number))[0]
  if (tightest)
    return `${shortPoolLabel(pool.name)} ${tightest.left_percent}% ${tightest.label} left`
  return null
}

/** A provider in a few words, for the line a collection job reports. */
export function brief(provider: { id: string; name: string }, input: SpendInput): string {
  const cfg = providerConfig(provider.id)
  const problem = input.problems[provider.id]
  const deferred = input.deferred?.[provider.id]
  if (deferred && !input.facts.plan_ended?.[provider.id]) return `${provider.name} — ${deferred}`

  if (cfg && isActivityOnly(cfg)) {
    const ended = input.facts.plan_ended?.[provider.id]
    if (ended) return `${provider.name} no plan since ${when(ended)}`
    const act = input.activity?.[provider.id]
    const allowance = evaluateAllowance(cfg, input.now)
    if (act && act.tokens > 0) {
      return `${provider.name} ${compactCount(act.tokens)} tokens / ${act.days}d (${allowance?.active ? 'bonus pool' : 'pilot ended'})`
    }
    if (problem) return `${provider.name} not readable`
    return `${provider.name} ${allowance?.active ? 'bonus pool (no Pi sessions)' : 'bonus pilot ended'}`
  }

  if (cfg?.pools?.length) {
    const pools = evaluatePools(
      cfg,
      windowFacts(input.facts.readings, input.now),
      input.facts.credits,
      input.facts.plan_ended,
      input.now,
      input.poolMeta,
    )
    if (pools[0]?.usage.status === 'no_plan') {
      return `${provider.name} no plan since ${when(pools[0].usage.plan_ended_at as string)}`
    }
    const parts = pools.map(briefPool).filter((item): item is string => item !== null)
    if (parts.length) return `${provider.name} ${parts.join(', ')}`
    return `${provider.name} ${problem ? 'not readable' : 'unknown'}`
  }

  const usage = optionUsage(
    provider.id,
    windowFacts(input.facts.readings, input.now),
    input.facts.credits,
    input.facts.plan_ended,
  )
  if (usage.status === 'no_plan')
    return `${provider.name} no plan since ${when(usage.plan_ended_at as string)}`
  if (usage.status === 'on_credits') return `${provider.name} on credits`
  if (usage.status === 'used_up') {
    const out = lastToReset(usage.windows)
    return `${provider.name} ${out ? `${out.label} ` : ''}used up${out?.resets_at ? ` until ${when(out.resets_at)}` : ''}`
  }
  const open = usage.windows.filter((w) => w.state === 'ok')
  const tightest = open.sort((a, b) => (a.left_percent as number) - (b.left_percent as number))[0]
  if (tightest) return `${provider.name} ${tightest.left_percent}% ${tightest.label} left`
  return `${provider.name} ${problem ? 'not readable' : 'unknown'}`
}

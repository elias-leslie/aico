// The Quota page's report: per provider, what is left in each window (or per pool for
// multi-pool subscriptions like Antigravity), non-percentage bonus allowance metadata (Google
// AI Ultra 3rd-party harness pilot in Pi), credits and runway, local activity breakdown, and
// daily token activity, logged requests and credit draws. A provider with no daily rows
// says so instead of zeros.

import { existsSync, statSync } from 'node:fs'
import { type Database, getState, openUsage, plansPath, usageDbPath } from './db'
import { loadFacts } from './facts'
import { currentPlan, loadPlans, localDay } from './plans'
import {
  activitySummary,
  allowanceAnswer,
  evaluateAllowance,
  isActivityOnly,
  loadPoolMeta,
  PROVIDERS,
  poolProviderIds,
  type ReportActivity,
  type ReportAllowance,
  type ReportModelShare,
} from './providers'
import { answerText, combinePoolStatus, creditText, evaluatePools, windowText } from './spend'
import { type ProjectRef, type ProjectSplit, projectActivityDays, projectSplit } from './split'
import { micros, optionUsage, type Usage, type Window, windowFacts } from './windows'

export type { ReportActivity, ReportAllowance, ReportModelShare }

/** Days of spend the report carries, today included. */
const SPEND_DAYS = 14

export interface ReportWindow {
  label: string
  state: Window['state']
  left_percent: number | null
  resets_at: string | null
  /** Seconds the window lasts, to show how much of it is gone. */
  length_seconds: number
  resets_in_seconds: number | null
  /** The window in the spend row's words: "weekly used up until Nov 11, 5:35 AM". */
  text: string
}

export interface ReportPool {
  id: string
  name: string
  description: string | null
  status: Usage['status']
  answer: string
  windows: ReportWindow[]
  /** Local transcript totals for this pool alone, over the recent project-split window. */
  activity?: ReportActivity
}

export interface ReportDay {
  day: string
  /** False when the date is outside the recorded period. */
  recorded: boolean
  /** Credits drawn that day (null when the day or credit draws are unrecorded). */
  credits: number | null
  /** Tokens in, written to cache and out (cached reads are not counted). */
  tokens: number
  /** Cache reads, stored separately from tokens. */
  cached_tokens: number
  /** Requests represented in the collected daily logs. */
  requests: number
}

export interface ReportProvider {
  id: string
  name: string
  status: Usage['status']
  /** The plain answer to "can I use it now?", ahead of the windows: "Used up until Nov 8, 7:00 PM EST (weekly)". */
  answer: string
  /** The agent tools that usually run on this subscription when their name differs from its id. */
  tools: string[]
  plan: string | null
  windows: ReportWindow[]
  /** Distinct quota pools under one subscription (e.g. Antigravity's Gemini Models vs Claude and GPT models). */
  pools?: ReportPool[]
  /** Separate non-percentage bonus allowance metadata (e.g. Google AI Ultra 3rd-party harness pilot in Pi). */
  allowance?: ReportAllowance | null
  /** Local activity totals (requests, tokens, sessions, models) over the recent project-split window. */
  activity?: ReportActivity | null
  credits: { balance: number; lasts_days: number | null; text: string } | null
  /** Why this provider could not be read on the last collection. */
  problem: string | null
  /** Why routing can't trust this provider's numbers (collection failed or too old), else null. */
  unreadable: string | null
  spend: {
    /** Legacy display unit. The daily fields report each measure independently. */
    unit: 'credits' | 'tokens' | null
    /** First day with local activity or credit draws on record. */
    recorded_since: string | null
    days: ReportDay[]
  }
  /** Where the last days' use came from, by project; `tracked: false` for a provider that cannot say. */
  by_project: ProjectSplit
  /** Separate credit split when the token split and credit draws both have entries. */
  credits_by_project?: ProjectSplit
}

export interface UsageReport {
  as_of: string
  collected_at: string
  providers: ReportProvider[]
}

/** The last `count` local days ending at today, oldest first. */
export function lastDays(now: string, count: number): string[] {
  const today = new Date(micros(now) / 1000)
  return Array.from({ length: count }, (_, i) =>
    localDay(
      new Date(today.getFullYear(), today.getMonth(), today.getDate() - (count - 1 - i)).getTime(),
    ),
  )
}

function toReportWindows(windows: readonly Window[]): ReportWindow[] {
  return windows
    .filter((window) => window.state !== 'not_reported')
    .map((window) => ({
      label: window.label,
      state: window.state,
      left_percent: window.left_percent,
      resets_at: window.resets_at,
      length_seconds: window.window_minutes * 60,
      resets_in_seconds: window.resets_in_seconds,
      text: windowText(window),
    }))
}

function spendOf(
  db: Database,
  providerIds: readonly string[],
  days: string[],
  collectedDay: string,
): ReportProvider['spend'] {
  const placeholders = providerIds.map(() => '?').join(', ')
  const today = days.at(-1) as string
  const { first, has_credits } = db
    .prepare(
      `SELECT MIN(day) AS first, MAX(credits_drawn > 0) AS has_credits
         FROM daily WHERE provider IN (${placeholders}) AND day <= ?`,
    )
    .get(...providerIds, today) as { first: string | null; has_credits: number | null }
  if (!first) return { unit: null, recorded_since: null, days: [] }
  const rows = db
    .prepare(
      `SELECT day, SUM(credits_drawn) AS credits,
              SUM(input_tokens + cache_write_tokens + output_tokens) AS tokens,
              SUM(cached_input_tokens) AS cached_tokens,
              SUM(requests) AS requests
         FROM daily WHERE provider IN (${placeholders}) AND day >= ? AND day <= ? GROUP BY day`,
    )
    .all(...providerIds, days[0] as string, today) as unknown as {
    day: string
    credits: number
    tokens: number
    cached_tokens: number
    requests: number
  }[]
  const byDay = new Map(rows.map((row) => [row.day, row]))
  const unit = rows.some((row) => row.credits > 0) ? 'credits' : 'tokens'
  return {
    unit,
    recorded_since: first,
    days: days.map((day) => {
      const row = byDay.get(day)
      const recorded = Boolean(row) || (day >= first && day <= collectedDay)
      return {
        day,
        recorded,
        credits: has_credits && recorded ? Math.round((row?.credits ?? 0) * 10) / 10 : null,
        tokens: row?.tokens ?? 0,
        cached_tokens: row?.cached_tokens ?? 0,
        requests: row?.requests ?? 0,
      }
    }),
  }
}

/** The report for a data directory, or why there is none (never collected, or unreadable). */
export function usageReport(
  dataDir: string,
  now: string,
  projects?: readonly ProjectRef[],
): UsageReport | { error: string } {
  const path = usageDbPath(dataDir)
  if (!existsSync(path) || statSync(path).size === 0)
    return { error: 'Aico has not collected usage yet.' }
  let db: Database | null = null
  try {
    db = openUsage(path)
    const saved = getState<{ at: string; problems?: Record<string, string> }>(db, 'collected')
    if (!saved) return { error: 'Aico has not collected usage yet.' }
    const plans = loadPlans(plansPath(dataDir))
    const facts = loadFacts(db, plans, now)
    const windows = windowFacts(facts.readings, now)
    const poolMeta = loadPoolMeta(db)
    const days = lastDays(now, SPEND_DAYS)
    const splitDays = lastDays(now, projectActivityDays)
    const collectedDay = localDay(micros(saved.at) / 1000)
    const providers = PROVIDERS.map((provider): ReportProvider => {
      const ids = poolProviderIds(provider)
      const spend = spendOf(db as Database, ids, days, collectedDay)
      const tokenProjects = projectSplit(
        db as Database,
        provider.id,
        spend.unit ? 'tokens' : null,
        splitDays,
        projects,
      )
      const creditProjects =
        tokenProjects.tracked && spend.days.some((day) => day.credits !== null)
          ? projectSplit(db as Database, provider.id, 'credits', splitDays, projects)
          : null
      const by_project =
        !tokenProjects.items.length && creditProjects?.items.length ? creditProjects : tokenProjects
      const breakdown = {
        spend,
        by_project,
        ...(creditProjects?.items.length && tokenProjects.items.length
          ? { credits_by_project: creditProjects }
          : {}),
      }
      const activity =
        provider.by_project || isActivityOnly(provider)
          ? activitySummary(db as Database, ids, splitDays)
          : null

      // Non-percentage bonus pool (e.g. Google AI Ultra 3rd-party harness pilot in Pi).
      if (isActivityOnly(provider)) {
        const ended = facts.plan_ended?.[provider.id]
        const allowance = evaluateAllowance(provider, now)
        const status: Usage['status'] = ended ? 'no_plan' : 'ok'
        const answer = ended
          ? answerText(
              {
                provider: provider.id,
                status: 'no_plan',
                windows: [],
                credits: null,
                unknown_windows: [],
                plan_ended_at: ended,
              },
              now,
            )
          : allowance
            ? allowanceAnswer(allowance)
            : 'Activity tracked locally'
        return {
          id: provider.id,
          name: provider.name,
          status,
          answer,
          tools: provider.tools ?? [],
          plan: currentPlan(plans.plans, provider.id, now)?.plan ?? null,
          windows: [],
          allowance,
          activity,
          credits: null,
          problem:
            status === 'no_plan'
              ? null
              : (saved.problems?.[provider.id] ?? facts.unreadable?.[provider.id] ?? null),
          unreadable: facts.unreadable?.[provider.id] ?? null,
          ...breakdown,
        }
      }

      // Multi-pool subscription (e.g. Antigravity's Gemini Models + Claude and GPT models).
      if (provider.pools?.length) {
        const evaluated = evaluatePools(
          provider,
          windows,
          facts.credits,
          facts.plan_ended,
          now,
          poolMeta,
        )
        const combined = combinePoolStatus(evaluated)
        const pools: ReportPool[] = evaluated.map((pool) => ({
          id: pool.id,
          name: pool.name,
          description: pool.description,
          status: pool.usage.status,
          answer: pool.answer,
          windows: toReportWindows(pool.usage.windows),
          activity: activitySummary(db as Database, [pool.id], splitDays),
        }))
        const primary = evaluated[0]
        return {
          id: provider.id,
          name: provider.name,
          status: combined.status,
          answer: combined.answer,
          tools: provider.tools ?? [],
          plan: currentPlan(plans.plans, provider.id, now)?.plan ?? null,
          windows: primary ? toReportWindows(primary.usage.windows) : [],
          pools,
          activity,
          credits: primary?.usage.credits
            ? {
                balance: primary.usage.credits.balance,
                lasts_days: primary.usage.credits.lasts_days,
                text: creditText(primary.usage.credits, now),
              }
            : null,
          problem:
            combined.status === 'no_plan'
              ? null
              : (saved.problems?.[provider.id] ?? facts.unreadable?.[provider.id] ?? null),
          unreadable: facts.unreadable?.[provider.id] ?? null,
          ...breakdown,
        }
      }

      // Standard single-pool subscription (Claude, Codex, OpenCode Go).
      const usage = optionUsage(provider.id, windows, facts.credits, facts.plan_ended)
      return {
        id: provider.id,
        name: provider.name,
        status: usage.status,
        answer: answerText(usage, now),
        tools: provider.tools ?? [],
        plan: currentPlan(plans.plans, provider.id, now)?.plan ?? null,
        windows: toReportWindows(usage.windows),
        ...(activity ? { activity } : {}),
        credits: usage.credits
          ? {
              balance: usage.credits.balance,
              lasts_days: usage.credits.lasts_days,
              text: creditText(usage.credits, now),
            }
          : null,
        problem:
          usage.status === 'no_plan'
            ? null
            : (saved.problems?.[provider.id] ?? facts.unreadable?.[provider.id] ?? null),
        unreadable: facts.unreadable?.[provider.id] ?? null,
        ...breakdown,
      }
    })
    return { as_of: now, collected_at: saved.at, providers }
  } catch (error) {
    return { error: `Aico's usage could not be read: ${(error as Error).message}` }
  } finally {
    db?.close()
  }
}

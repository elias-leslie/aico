// `aico usage collect | show`: usage.db from the command line.
// `collect` is what the scheduler runs every few minutes; its last line is the plain
// summary the job's Status row shows. `show` prints the spend card as the Status page has it.

import { existsSync, statSync } from 'node:fs'
import { localTime } from '@aico/shared/time'
import { outboxDir, postOrKeep, type StatusRow } from '@aico/status'
import config from '../data/usage.json' with { type: 'json' }
import { type Collected, collect } from './collect'
import { getState, openUsage, plansPath, usageDbPath } from './db'
import { loadFacts } from './facts'
import { loadPlans } from './plans'
import {
  activitySummary,
  compactCount,
  isActivityOnly,
  loadPoolMeta,
  PROVIDERS,
  poolProviderIds,
  type ReportActivity,
} from './providers'
import { lastDays, type UsageReport, usageReport } from './report'
import { brief, type SpendInput, spendRows } from './spend'
import { type ProjectRef, projectActivityDays } from './split'
import { type Facts, micros } from './windows'

export const USAGE_COMMANDS = ['usage'] as const

export interface UsageCliIo {
  out(text: string): void
  err(text: string): void
  /** Aico's data directory (usage.db, the plans file, the secrets folder). */
  dataDir: string
  home: string
  env: NodeJS.ProcessEnv
  /** This host's id on Status rows. */
  machine: string
  /** aico-web's POST /api/status/rows on loopback, or null to skip the rows. */
  statusUrl: string | null
  fetch: typeof fetch
  now(): Date
  /** The registered projects, to name the folders usage is filed under. */
  projects?: () => ProjectRef[]
}

const USAGE = `Usage: aico usage [command]   (no command: show)

  aico usage collect [--no-status]   read each subscription's usage now and update its Status row
  aico usage [show] [--json]         what each subscription has left (Claude, Codex, Antigravity
                                     pools, Google AI Ultra 3rd-party Pi pilot, OpenCode Go) and
                                     recent tokens, logged requests and use by project
                                     (--json includes each day's usage)
Subscriptions are shown as what is left and when it resets, not money. One session's tokens:
aico recent show ID.
`

class UsageError extends Error {}

const prefix = (command: string) => (command ? `aico usage ${command}` : 'aico usage')

function flags(command: string, argv: string[], valued: string[], bare: string[]) {
  const set = new Set<string>()
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    if (bare.includes(arg)) set.add(arg)
    else if (valued.includes(arg)) {
      const value = argv[i + 1]
      if (value === undefined) throw new UsageError(`${prefix(command)}: ${arg} needs a value`)
      values.set(arg, value)
      i += 1
    } else
      throw new UsageError(
        `${prefix(command)}: unknown option ${arg}${bare.length ? ` (try ${bare.join(', ')})` : ''}`,
      )
  }
  return { set, values }
}

async function postRows(io: UsageCliIo, rows: StatusRow[]) {
  if (!io.statusUrl) return
  try {
    const waiting = await postOrKeep(io.statusUrl, rows, {
      dir: outboxDir(io.dataDir),
      fetch: io.fetch,
    })
    if (waiting) io.err(`Status rows not sent yet, they go out on the next try: ${waiting}\n`)
  } catch (cause) {
    io.err(`Status rows not saved: ${(cause as Error).message}\n`)
  }
}

function spendInput(db: ReturnType<typeof openUsage>, io: UsageCliIo): SpendInput {
  const now = io.now().toISOString()
  const plans = loadPlans(plansPath(io.dataDir))
  const saved = getState<Collected>(db, 'collected')
  const splitDays = lastDays(now, projectActivityDays)
  const activity: Record<string, ReportActivity> = {}
  for (const provider of PROVIDERS) {
    if (provider.by_project || isActivityOnly(provider)) {
      activity[provider.id] = activitySummary(db, poolProviderIds(provider), splitDays)
    }
  }
  return {
    facts: loadFacts(db, plans, now),
    plans,
    machine: io.machine,
    now,
    collectedAt: saved?.at ?? now,
    problems: saved?.problems ?? {},
    deferred: saved?.deferred,
    activity,
    poolMeta: loadPoolMeta(db),
  }
}

async function collectCommand(argv: string[], io: UsageCliIo): Promise<number> {
  const { set } = flags('collect', argv, [], ['--no-status'])
  const db = openUsage(usageDbPath(io.dataDir))
  try {
    const plans = loadPlans(plansPath(io.dataDir))
    const done = await collect(db, {
      dataDir: io.dataDir,
      home: io.home,
      env: io.env,
      fetch: io.fetch,
      now: io.now().getTime(),
      plans,
    })
    const input = spendInput(db, io)
    const rows = spendRows(input)
    if (!set.has('--no-status')) await postRows(io, rows)
    const summary = config.providers.map((provider) => brief(provider, input)).join('; ')
    // A subscription with no plan may well stop answering: that isn't a failed collection.
    const failed = done.failed.filter((provider) => !input.facts.plan_ended?.[provider])
    if (failed.length) {
      for (const provider of failed) io.err(`${provider}: ${done.problems[provider]}\n`)
      io.out(`Could not read ${failed.join(', ')}. ${summary}.\n`)
      return 1
    }
    io.out(`Usage read: ${summary}.\n`)
    return 0
  } finally {
    db.close()
  }
}

/** "62%", or "<1%" for a share that rounds to nothing. */
const percent = (share: number): string => {
  const value = Math.round(share * 100)
  return value === 0 && share > 0 ? '<1%' : `${value}%`
}

/** The by-project lines of `aico usage show`: one block per provider, or why there is none. */
export function projectLines(report: ReturnType<typeof usageReport>): string {
  if ('error' in report) return `By project: not available (${report.error})\n`
  let out = ''
  for (const provider of report.providers) {
    const primary = provider.by_project
    if (!primary.tracked) {
      out += `${provider.name} by project: not tracked by project.\n`
      continue
    }
    const days = projectActivityDays
    if (!primary.unit || primary.items.length === 0) {
      out += `${provider.name} by project: nothing recorded in the last ${days} days.\n`
      continue
    }
    for (const split of [primary, provider.credits_by_project].filter((item) => item != null)) {
      const credits = split.unit === 'credits'
      const what = credits ? 'credits spent' : 'tokens'
      const format = credits ? creditCount : compactCount
      out += `${provider.name} by project, last ${days} days (${format(split.total)} ${what}):\n`
      const width = Math.max(...split.items.map((item) => item.name.length))
      for (const item of split.items)
        out += `  ${item.name.padEnd(width)}  ${percent(item.share).padStart(4)}  ${format(item.amount)}\n`
    }
  }
  return out
}

function creditCount(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 1 })
}

function dailyLines(report: UsageReport): string {
  let out = ''
  for (const provider of report.providers) {
    const { days } = provider.spend
    const recorded = days.filter((day) => day.recorded)
    if (!recorded.length) {
      out += `${provider.name} activity: no daily usage recorded in this period.\n`
      continue
    }
    const tokens = recorded.reduce((sum, day) => sum + day.tokens, 0)
    const cached = recorded.reduce((sum, day) => sum + day.cached_tokens, 0)
    const requests = recorded.reduce((sum, day) => sum + day.requests, 0)
    const credits = recorded.reduce((sum, day) => sum + (day.credits ?? 0), 0)
    const creditText = recorded.some((day) => day.credits !== null)
      ? `, ${creditCount(credits)} credits drawn`
      : ''
    out += `${provider.name} activity (${recorded.length} of ${days.length} days recorded): ${compactCount(tokens)} tokens, ${compactCount(cached)} cached read tokens counted separately, ${requests.toLocaleString('en-US')} logged requests${creditText}.\n`
    for (const pool of provider.pools ?? []) {
      if (!pool.activity) continue
      const { days: count, requests, tokens } = pool.activity
      const measured = requests > 0 || tokens > 0
      const activity = measured
        ? `${compactCount(tokens)} tokens, ${requests.toLocaleString('en-US')} logged requests`
        : 'no activity recorded'
      out += `  ${pool.name} (last ${count} days): ${activity}.\n`
    }
  }
  return out
}

/** `typed`: the user wrote `show`; bare `aico usage` must not name a subcommand they did not type. */
function showCommand(argv: string[], io: UsageCliIo, typed: boolean): number {
  const { set } = flags(typed ? 'show' : '', argv, [], ['--json'])
  if (!existsSync(usageDbPath(io.dataDir))) {
    io.err('Aico has not collected usage yet: run aico usage collect.\n')
    return 1
  }
  const db = openUsage(usageDbPath(io.dataDir))
  try {
    const input = spendInput(db, io)
    const report = usageReport(io.dataDir, input.now, io.projects?.())
    if (set.has('--json')) {
      const by_project =
        'error' in report
          ? { error: report.error }
          : Object.fromEntries(report.providers.map((p) => [p.id, p.by_project]))
      const providers = 'error' in report ? undefined : report.providers
      io.out(
        `${JSON.stringify({ as_of: input.now, collected_at: input.collectedAt, facts: input.facts, rows: spendRows(input), by_project, ...(providers ? { providers } : {}) }, null, 2)}\n`,
      )
      return 0
    }
    for (const row of spendRows(input)) io.out(`${row.what}: ${row.meaning}\n`)
    if (!('error' in report)) io.out(dailyLines(report))
    io.out(projectLines(report))
    io.out(`Collected ${localTime(micros(input.collectedAt) / 1000)}.\n`)
    return 0
  } finally {
    db.close()
  }
}

/** One `aico usage` command; its exit status. */
export async function runUsageCli(argv: string[], io: UsageCliIo): Promise<number> {
  // Bare `aico usage` (or only flags, like --json) shows.
  const [sub, ...rest] =
    !argv[0] || (argv[0].startsWith('-') && !['--help', '-h'].includes(argv[0]))
      ? ['show', ...argv]
      : argv
  if (sub === '--help' || sub === '-h' || rest.includes('--help') || rest.includes('-h')) {
    io.out(USAGE)
    return 0
  }
  try {
    if (sub === 'collect') return await collectCommand(rest, io)
    if (sub === 'show') return showCommand(rest, io, argv[0] === 'show')
    throw new UsageError(`aico usage: unknown command ${sub} (collect or show; aico usage --help)`)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    io.err(`${error.message}\n`)
    return 2
  }
}

/**
 * The facts routing reads, or why there are none: usage.db was never filled, or cannot be read.
 * Opens the file read-only in effect (nothing is written) and never creates it.
 */
export function routeFacts(
  dataDir: string,
  now: string,
): { facts: Facts; collectedAt: string } | { error: string } {
  const path = usageDbPath(dataDir)
  if (!existsSync(path) || statSync(path).size === 0)
    return { error: 'Aico has not collected usage yet (run aico usage collect)' }
  let db: ReturnType<typeof openUsage> | null = null
  try {
    db = openUsage(path)
    const saved = getState<{ at: string }>(db, 'collected')
    if (!saved) return { error: 'Aico has not collected usage yet (run aico usage collect)' }
    return { facts: loadFacts(db, loadPlans(plansPath(dataDir)), now), collectedAt: saved.at }
  } catch (error) {
    return { error: `Aico's usage facts could not be read: ${(error as Error).message}` }
  } finally {
    db?.close()
  }
}

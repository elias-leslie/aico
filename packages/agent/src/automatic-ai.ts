import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { aicoDataDir } from '@aico/shared/data-dir'
import { maskSecrets } from '@aico/shared/secrets'
import { type Database, transaction } from '@aico/store'
import defaults from '../data/automatic-ai.json' with { type: 'json' }
import { agentDbPath, openAgentDb } from './transcript'

export type AutomaticAi = typeof defaults
export type UsageSource = 'billing' | 'caretaker' | 'provider-check' | 'other'
type Source = UsageSource | 'automatic-billing' | 'repair-launch' | `job:${string}`
const billing = new AsyncLocalStorage<{ project: string; dir: string }>()
export class AutomaticBillingPaused extends Error {}
export class InvalidAutomaticAi extends Error {}

/** Match Web's dataDirPath even on a hub configured with only AICO_WEB_DB. */
export function activityDirectory(env = process.env) {
  return !env.AICO_DATA_DIR?.trim() && env.AICO_WEB_DB
    ? resolve(dirname(env.AICO_WEB_DB))
    : aicoDataDir(env)
}

function withDb<T>(dir: string, fn: (db: Database) => T): T {
  const db = openAgentDb(agentDbPath(dir))
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function validate(value: unknown): Partial<AutomaticAi> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new InvalidAutomaticAi('Choose a setting to update.')
  for (const [key, v] of Object.entries(value)) {
    if (!Object.hasOwn(defaults, key)) throw new InvalidAutomaticAi('Unknown setting.')
    if (key === 'billingDailyLimit') {
      if (!Number.isSafeInteger(v) || v < 0)
        throw new InvalidAutomaticAi('Enter a whole number of requests or leave the limit blank.')
    } else if (typeof v !== 'boolean') throw new InvalidAutomaticAi('Choose on or off.')
  }
  return value as Partial<AutomaticAi>
}

function settings(db: Database): AutomaticAi {
  const row = db.prepare('SELECT settings FROM automatic_ai WHERE id=1').get()
  return row ? { ...defaults, ...validate(JSON.parse(String(row.settings))) } : { ...defaults }
}

export function automaticAi(dir = activityDirectory()): AutomaticAi {
  if (!existsSync(agentDbPath(dir))) return { ...defaults }
  try {
    return withDb(dir, settings)
  } catch {
    // The owner endpoint reads settings directly to surface the error. Keep ordinary checks working.
    return {
      billing: false,
      billingDailyLimit: 0,
      repairs: false,
      diagnosis: false,
      providerChecks: false,
    }
  }
}

export function saveAutomaticAi(dir: string, patch: unknown): AutomaticAi {
  const checked = validate(patch)
  if (!Object.keys(checked).length) throw new InvalidAutomaticAi('Choose a setting to update.')
  return withDb(dir, (db) =>
    transaction(db, () => {
      const next = { ...settings(db), ...checked }
      db.prepare('INSERT OR REPLACE INTO automatic_ai(id,settings) VALUES(1,?)').run(
        JSON.stringify(next),
      )
      return next
    }),
  )
}

function midnight(now: number) {
  const day = new Date(now)
  return day.setHours(0, 0, 0, 0)
}

function countToday(db: Database, now: number) {
  return Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM model_activity WHERE started >= ? AND source='automatic-billing'",
      )
      .get(midnight(now))?.n,
  )
}

function available(db: Database, now: number) {
  const rule = settings(db)
  return rule.billing && (!rule.billingDailyLimit || countToday(db, now) < rule.billingDailyLimit)
}

export function automaticBillingAvailable(dir = activityDirectory()): boolean {
  if (!existsSync(agentDbPath(dir))) return defaults.billing
  try {
    return withDb(dir, (db) => available(db, Date.now()))
  } catch {
    return false
  }
}

export function inAutomaticBilling() {
  return Boolean(billing.getStore())
}

export async function withAutomaticBilling<T>(
  project: string,
  fn: () => Promise<T>,
  dir = activityDirectory(),
): Promise<T> {
  if (!automaticBillingAvailable(dir))
    throw new AutomaticBillingPaused(
      'Automatic billing review is paused or has reached its daily request limit.',
    )
  return billing.run({ project, dir }, fn)
}

function identifier(value?: string) {
  return value && /^[\w./:-]+$/u.test(value) && maskSecrets(value) === value ? value : ''
}

function projectId(value?: string) {
  return value && /^[a-z0-9_.-]+$/iu.test(value) ? identifier(value) : ''
}

interface RequestInfo {
  project?: string
  provider: string
  model: string
  transport: string
  source?: UsageSource | 'automatic-billing' | 'repair-launch'
  job?: string
}

/** Reserve one actual provider attempt, including each fallback. A crashed call stays incomplete.
 * No request body, account, answer, exception, raw arguments, or working directory crosses this boundary. */
export function beginModelActivity(dir: string, info: RequestInfo) {
  try {
    const settle = reserve(dir, info)
    return (result: string, tokens?: { input: number; output: number }) => {
      try {
        settle(result, tokens)
      } catch {
        // A received answer must never be retried just because accounting failed.
      }
    }
  } catch (error) {
    if (error instanceof AutomaticBillingPaused) throw error
    if (inAutomaticBilling())
      throw new AutomaticBillingPaused('Cannot verify the automatic billing limit.')
    // Unavailable accounting cannot block an explicit request.
    return () => {}
  }
}

function reserve(dir: string, info: RequestInfo) {
  const context = billing.getStore()
  const target = context?.dir ?? dir
  const now = Date.now()
  const job = info.job && /^[a-z0-9][a-z0-9_.-]*$/iu.test(info.job) ? identifier(info.job) : ''
  const source: Source = context
    ? 'automatic-billing'
    : (info.source ?? (job ? `job:${job}` : 'other'))
  const id = withDb(target, (db) =>
    transaction(db, () => {
      if (context && !available(db, now))
        throw new AutomaticBillingPaused(
          'Automatic billing review is paused or has reached its daily request limit.',
        )
      return db
        .prepare(
          'INSERT INTO model_activity(started,source,project,provider,model,transport) VALUES(?,?,?,?,?,?)',
        )
        .run(
          now,
          source,
          projectId(context?.project ?? info.project),
          identifier(info.provider),
          identifier(info.model),
          identifier(info.transport),
        ).lastInsertRowid
    }),
  )
  return (result: string, tokens?: { input: number; output: number }) => {
    // Some CLIs omit counters. Keep unknown distinct from a measured zero.
    const measured =
      tokens &&
      Number.isSafeInteger(tokens.input) &&
      Number.isSafeInteger(tokens.output) &&
      tokens.input >= 0 &&
      tokens.output >= 0 &&
      tokens.input + tokens.output > 0
        ? tokens
        : undefined
    withDb(target, (db) =>
      db
        .prepare(
          'UPDATE model_activity SET result=?, input_tokens=?, output_tokens=? WHERE id=? AND result IS NULL',
        )
        .run(identifier(result), measured?.input ?? null, measured?.output ?? null, id),
    )
  }
}

export function modelActivity(dir: string, since: number, now = Date.now()) {
  return withDb(dir, (db) => ({
    settings: settings(db),
    since,
    billingUsed: countToday(db, now),
    dayStart: midnight(now),
    rows: db
      .prepare(`SELECT source, project, provider, model, transport, count(*) AS attempts,
      sum(CASE WHEN result='done' THEN 1 ELSE 0 END) AS completed,
      sum(CASE WHEN result IS NULL THEN 1 ELSE 0 END) AS unfinished,
      count(input_tokens) AS measured, sum(input_tokens+output_tokens) AS tokens,
      max(started) AS latest FROM model_activity WHERE started>=? AND started<=?
      GROUP BY source, project, provider, model, transport ORDER BY latest DESC`)
      .all(since, now),
  }))
}

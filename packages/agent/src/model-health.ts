// Keep only state changes. Provider error strings, model replies and requests
// are never stored here or passed to notifications.
import { maskSecrets } from '@aico/shared/secrets'
import type { Database } from '@aico/store'
import harness from '../data/harness.json' with { type: 'json' }
import type { AskOutcome } from './outcomes'
import { piRefresh } from './providers'
import { agentDbPath, openAgentDb } from './transcript'

export interface ModelHealth {
  model: string
  issue: 'auth' | 'missing' | 'routing' | 'quota' | 'transport' | 'invalid' | null
  fallback?: string
  project?: string
  at: number
}

export function readModelHealth(db: Database): ModelHealth[] {
  return db
    .prepare('SELECT model, issue, fallback, project, at FROM model_health ORDER BY at')
    .all()
    .map((r) => ({
      model: String(r.model),
      issue: r.issue as ModelHealth['issue'],
      at: Number(r.at),
      ...(r.project ? { project: String(r.project) } : {}),
      ...(r.fallback ? { fallback: String(r.fallback) } : {}),
    }))
}

export function issueOf(outcome: AskOutcome): ModelHealth['issue'] | undefined {
  switch (outcome.kind) {
    case 'done':
      return null
    case 'model_swap':
      return 'routing'
    case 'silent':
      return 'transport'
    case 'schema_invalid':
      return 'invalid'
    case 'refused':
      if (outcome.reason === 'model_unknown' || outcome.reason === 'no_model') return 'missing'
      if (outcome.reason === 'used_up') return 'quota'
      return
    case 'error':
      if (outcome.detail === 'aborted') return
      if (outcome.provider_unavailable) return outcome.provider_unavailable
      if (
        /no model|unknown model|model[_-]?not[_-]?found|model.{0,70}(?:no longer|retired|deprecat|not found|does not exist|unavailable|not supported)|not installed/i.test(
          outcome.detail,
        )
      )
        return 'missing'
      if (
        /\b401\b|auth check|authentication|unauthenticated|not (?:logged|signed) in|(?:missing|invalid|no) api key|unauthori[sz]ed|sign[ -]?in|log[ -]?in|credentials?|invalid_grant|access token/i.test(
          outcome.detail,
        )
      )
        return 'auth'
      if (/\b429\b|quota|usage limit|rate limit/i.test(outcome.detail)) return 'quota'
      return 'transport'
    default:
      return
  }
}

export function observeModel(
  model: string,
  outcome: AskOutcome,
  project?: string,
): ModelHealth | undefined {
  const issue = issueOf(outcome)
  if (issue === undefined) return
  const id = /^[\w./:-]+$/u.test(model) && maskSecrets(model) === model ? model : 'Unknown model'
  return { model: id, issue, project, at: Date.now() }
}

// One state per model and connection. A successful fallback doesn't make the
// original model healthy. Its own next successful reply clears the problem.
export function recordModelHealth(target: Database | string, observations: ModelHealth[]) {
  if (!observations.length) return
  let own: Database | undefined
  try {
    if (typeof target === 'string') own = openAgentDb(agentDbPath(target))
    const db = typeof target === 'string' ? own! : target
    const success = observations.findLast((o) => o.issue === null)
    const upsert = db.prepare(`INSERT INTO model_health(model,issue,fallback,project,at)
      VALUES(?,?,?,?,?) ON CONFLICT(model) DO UPDATE SET issue=excluded.issue,
      fallback=excluded.fallback,project=excluded.project,at=excluded.at
      WHERE excluded.at>=model_health.at AND (excluded.issue IS NOT model_health.issue
        OR excluded.fallback IS NOT model_health.fallback)`)
    for (const o of observations) {
      const fallback = o.issue && success && o.model !== success.model ? success.model : null
      upsert.run(o.model, o.issue, fallback, o.project ?? null, o.at)
    }
  } catch {
    console.warn('[aico-agent] Could not record model status')
  } finally {
    own?.close()
  }
}

// Check existing Pi connections with an actual auth failure only. Never start
// login, ask a model a test question, or clear a newer provider error.
export async function refreshModelAuth(db: Database, refresh = piRefresh) {
  const providers = new Map<string, ModelHealth[]>()
  for (const item of readModelHealth(db)) {
    if (item.issue !== 'auth') continue
    const [prefix, tool] = item.model.split('/')
    const key = prefix === 'pi' ? tool : prefix
    const via = harness.ask.via[key as keyof typeof harness.ask.via]?.run
    const provider =
      via === 'pi-cli'
        ? key
        : via === 'pi-ai' && (prefix === 'pi' || key !== 'codex')
          ? harness.providers[key as keyof typeof harness.providers]
          : undefined
    if (!provider) continue
    const rows = providers.get(provider) ?? []
    rows.push(item)
    providers.set(provider, rows)
  }
  for (const [provider, rows] of providers) {
    try {
      await refresh(provider)
    } catch {
      continue
    }
    const clear = db.prepare(
      "UPDATE model_health SET issue=NULL, fallback=NULL, at=? WHERE model=? AND issue='auth' AND at=?",
    )
    for (const row of rows) clear.run(Date.now(), row.model, row.at)
  }
}

// `aico caretaker`: the agent nobody has to watch. When a Status problem outlasts self-healing, one
// question to a good model (Antigravity first, the Gemini free tier when the subscription isn't
// there), one action from a list kept as data, and one look to see whether it cleared.
//
// The leash is the shape, not a prompt: the model has no tools and answers with an action id; only
// ids listed for that row do anything, and the command comes from data/caretaker.json, run without a
// shell. One attempt per problem, a daily limit on actions and on model calls, every step logged and
// the last one on a Status row. A row that major.ts counts as an outage, or one the policy calls
// serious, gets one phone notice when the action didn't clear it, under the key of Status's own
// sustained notice, so the owner hears once. A backup still failing reaches the phone only through
// that sustained notice, after its retry window.

import { maskSecrets } from '@aico/shared/secrets'
import { type Action, majorOf } from '@aico/status'
import policyData from '../data/caretaker.json' with { type: 'json' }

export interface CaretakerAction {
  id: string
  what: string
  /** Row ids this action may be used for (`*` matches anything). */
  rows: string[]
  argv: string[]
  verify_minutes?: number
}

export type Policy = typeof policyData & { actions: CaretakerAction[] }
export const POLICY = policyData as Policy

export interface ProblemRow {
  id: string
  what: string
  kind: string
  machine: string
  shown: string
  machine_off?: true
  meaning?: string
  actions?: Action[]
}

interface Episode {
  at: number
  action: string
  verifyAt: number
  /** waiting: the action ran, its look is due. done: nothing more this round. */
  stage: 'waiting' | 'done'
  noticeKey?: string
  /** A notice that couldn't be sent yet: the next pass tries it again. */
  owed?: string
  /** The row was told nothing was tried: a later pass may still try, without telling again. */
  untried?: true
  /** The row went well since its one attempt: if it comes back, the owner hears again. */
  cleared?: true
}

export interface CaretakerState {
  /** When each bad row was first seen bad. */
  seen: Record<string, number>
  episodes: Record<string, Episode>
  day: string
  actions: number
  calls: number
  /** Things said once a day (limit reached, no model answering). */
  said: string[]
  /** When the routes were last checked (routeCheck). */
  routesAt?: number
  /** No model answered: nothing asks again before this. */
  askAfter?: number
}

export const emptyState = (): CaretakerState => ({
  seen: {},
  episodes: {},
  day: '',
  actions: 0,
  calls: 0,
  said: [],
})

export interface Answer {
  diagnosis: string
  action: string
}

export type ModelAnswer = Answer & { model: string }

export interface CaretakerDeps {
  now(): number
  /** The rows as a reader sees them. */
  rows(): Promise<ProblemRow[]>
  /** One question through the chain, or why nothing answered. */
  ask(question: string): Promise<ModelAnswer | { failed: string }>
  /** Runs a command from the policy, or a read-only evidence command; exit code and output. */
  run(argv: string[]): Promise<{ code: number; output: string }>
  notify(notice: Record<string, unknown>): Promise<void>
  resolve(key: string, text: string): Promise<void>
  log(event: CaretakerEvent): void
}

export interface CaretakerEvent {
  at: string
  row?: string
  /** noticed, diagnosed, refused, acted, cleared, stayed, skipped, limit, no-model, notified */
  what: string
  text: string
  model?: string
}

const glob = (pattern: string, text: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(text)
const matches = (patterns: readonly string[], text: string) =>
  patterns.some((pattern) => glob(pattern, text))

/** The actions the model may name for this row. */
export const actionsFor = (policy: Policy, rowId: string): CaretakerAction[] =>
  policy.actions.filter((action) => matches(action.rows, rowId))

function isProblem(policy: Policy, row: ProblemRow): boolean {
  return (
    !row.machine_off &&
    policy.kinds.includes(row.kind) &&
    policy.states.includes(row.shown) &&
    !matches(policy.ignore, row.id)
  )
}

/** Whether the owner hears about this row from us when the action didn't clear it. */
function isSerious(policy: Policy, row: ProblemRow): boolean {
  return majorOf(row, new Map()) === 'outage' || matches(policy.serious, row.id)
}

/** The notice rules refuse anything that looks like an unfilled template, and a model or a log can write `{x}`. */
const withoutBraces = (text: string) => text.replace(/[{}]/g, '')

/** The key of Status's own sustained notice (status-actions.ts sustainedKey): the owner hears once. */
const noticeKey = (rowId: string) =>
  `status-sustained:${rowId.replace(/[^A-Za-z0-9_.:/@+=,-]/g, '_')}`.slice(0, 200)

/** The read-only commands a row names for itself that the policy allows, as argv. */
function evidenceCommands(policy: Policy, row: ProblemRow): string[][] {
  const refs = (row.actions ?? []).filter((a) => a.kind === 'log').map((a) => a.ref)
  return refs
    .filter((ref) => policy.evidence.some((pattern) => new RegExp(pattern).test(ref)))
    .slice(0, policy.max_evidence_commands)
    .map((ref) => ref.split(' '))
}

async function evidence(policy: Policy, row: ProblemRow, deps: CaretakerDeps): Promise<string> {
  const parts: string[] = []
  for (const argv of evidenceCommands(policy, row)) {
    const { code, output } = await deps
      .run(argv)
      .catch((error: Error) => ({ code: 1, output: error.message }))
    parts.push(`$ ${argv.join(' ')} (exit ${code})\n${output}`)
  }
  const text = maskSecrets(parts.join('\n\n'))
  return text.slice(-policy.evidence_bytes)
}

export function question(
  policy: Policy,
  row: ProblemRow,
  candidates: CaretakerAction[],
  logs: string,
): string {
  const list = candidates.map((a) => `- ${a.id}: ${a.what}`).join('\n') || '(none for this row)'
  return [
    policy.prompt.join('\n'),
    `Actions:\n${list}`,
    `Row:\n${maskSecrets(JSON.stringify({ id: row.id, what: row.what, kind: row.kind, machine: row.machine, shown: row.shown, meaning: row.meaning }))}`,
    `Logs:\n${logs || '(no log this row allows)'}`,
  ].join('\n\n')
}

/** What the model may answer with. `action` stays a plain string: the list is enforced in code, where a refusal is logged. */
export const ANSWER_SCHEMA = {
  type: 'object',
  properties: { diagnosis: { type: 'string' }, action: { type: 'string' } },
  required: ['diagnosis', 'action'],
}

/** Diagnostic inputs stay on the subscription. The synthetic drill can test the free tier. */
export async function askChain(
  policy: Policy,
  text: string,
  via: {
    sub(model: string, text: string): Promise<{ data?: unknown; text?: string; failed?: string }>
    free(model: string, text: string): Promise<string>
  },
  freeTierDrill = false,
): Promise<ModelAnswer | { failed: string }> {
  const failures: string[] = []
  for (const model of policy.models) {
    const out = await via.sub(model, text)
    const answer = parseAnswer(out.data ?? out.text)
    if (answer) return { ...answer, model }
    failures.push(`${model}: ${out.failed ?? 'answer did not fit'}`)
  }
  for (const model of freeTierDrill ? policy.free_tier_models : []) {
    try {
      const answer = parseAnswer(
        await via.free(
          model,
          `${text}\n\nAnswer with only a JSON object with the string fields diagnosis and action.`,
        ),
      )
      if (answer) return { ...answer, model }
      failures.push(`${model}: answer did not fit`)
    } catch (error) {
      failures.push(`${model}: ${(error as Error).message}`)
    }
  }
  return { failed: failures.join('; ') }
}

/** The first whole JSON object in a text: a model sometimes says it twice, or adds a line after it. */
function firstObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  for (let at = start; at < text.length; at++) {
    const char = text[at]
    if (inString) {
      if (char === '\\') at++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return text.slice(start, at + 1)
  }
  return null
}

export function parseAnswer(raw: unknown): Answer | null {
  let value = raw
  if (typeof value === 'string') {
    const object = firstObject(value)
    if (!object) return null
    try {
      value = JSON.parse(object)
    } catch {
      return null
    }
  }
  const { diagnosis, action } = (value ?? {}) as Record<string, unknown>
  return typeof diagnosis === 'string' && typeof action === 'string'
    ? { diagnosis: diagnosis.slice(0, 600), action: action.trim().slice(0, 80) }
    : null
}

const iso = (ms: number) => new Date(ms).toISOString()

/** A daily look at both routes, since one sign-in carries several apps: which answer, in plain words. */
export async function routeCheck(
  policy: Policy,
  via: {
    sub(model: string, text: string): Promise<{ data?: unknown; text?: string; failed?: string }>
    free(model: string, text: string): Promise<string>
  },
): Promise<{ state: 'ok' | 'warn' | 'failed'; meaning: string }> {
  const check = 'Reply with exactly the word ready.'
  const model = policy.models.at(-1) as string
  const free = policy.free_tier_models.at(-1) as string
  const sub = await via
    .sub(model, check)
    .catch((error: Error) => ({ failed: error.message, text: '' }))
  const subUp = !sub.failed && Boolean(sub.text?.trim())
  let freeWhy = ''
  try {
    await via.free(free, check)
  } catch (error) {
    freeWhy = (error as Error).message
  }
  if (subUp && !freeWhy)
    return { state: 'ok', meaning: 'Antigravity and the Gemini free tier both answer.' }
  if (subUp)
    return {
      state: 'warn',
      meaning: `Antigravity answers; the free tier doesn't: ${maskSecrets(freeWhy)}`,
    }
  if (!freeWhy)
    return {
      state: 'warn',
      meaning: `Antigravity doesn't answer, so its apps and caretaker diagnoses may fail: ${maskSecrets(sub.failed ?? 'no answer')}. Sign in again with agy.`,
    }
  return {
    state: 'failed',
    meaning: `Neither Antigravity nor the free tier answers: ${maskSecrets(sub.failed ?? '')}; ${maskSecrets(freeWhy)}`,
  }
}

/** One pass: note what's bad, look at earlier actions, act on what has settled. */
export async function pass(
  policy: Policy,
  state: CaretakerState,
  deps: CaretakerDeps,
): Promise<void> {
  const now = deps.now()
  const today = iso(now).slice(0, 10)
  if (state.day !== today) Object.assign(state, { day: today, actions: 0, calls: 0, said: [] })
  const say = (event: Omit<CaretakerEvent, 'at'>) => {
    try {
      deps.log({ at: iso(deps.now()), ...event })
    } catch {
      // A full disk must not stop the owner hearing about it.
    }
  }
  const sayOnce = (key: string, event: Omit<CaretakerEvent, 'at'>) => {
    if (state.said.includes(key)) return
    state.said.push(key)
    say(event)
  }

  const rows = await deps.rows()
  const bad = new Map(rows.filter((row) => isProblem(policy, row)).map((row) => [row.id, row]))
  const byId = new Map(rows.map((row) => [row.id, row]))

  for (const id of Object.keys(state.seen)) if (!bad.has(id)) delete state.seen[id]
  for (const id of bad.keys()) state.seen[id] ??= now

  const tell = async (row: ProblemRow, episode: Episode, detail: string) => {
    if (!isSerious(policy, row)) return
    const key = noticeKey(row.id)
    episode.owed = detail
    try {
      await deps.notify({
        v: 1,
        source: 'aico',
        kind: 'alert',
        severity: 'critical',
        title: withoutBraces(`${row.what} is still down`).slice(0, 200),
        body: withoutBraces(detail).slice(0, 1000),
        key,
        cooldown: 7 * 24 * 3600,
        push: 'phone',
        interrupt: majorOf(row, new Map()) === 'outage' ? 'outage' : 'needs-you',
      })
    } catch (error) {
      sayOnce(`notify:${row.id}`, {
        row: row.id,
        what: 'notify-failed',
        text: `Couldn't tell the owner, trying again each pass: ${(error as Error).message}`,
      })
      return
    }
    delete episode.owed
    episode.noticeKey = key
    say({ row: row.id, what: 'notified', text: `Told the owner: ${detail}` })
  }
  /** A serious row where nothing can be tried: no model or no budget is no reason for silence. */
  const tellUntried = async (row: ProblemRow, why: string) => {
    if (state.episodes[row.id]?.untried) return
    const quiet: Episode = { at: now, action: 'none', verifyAt: now, stage: 'done', untried: true }
    state.episodes[row.id] = quiet
    await tell(row, quiet, `${row.meaning ?? row.what} ${why}`)
  }

  // Earlier actions: cleared, or still bad once their look is due.
  for (const [id, episode] of Object.entries(state.episodes)) {
    const row = bad.get(id)
    if (!row) {
      const gone = byId.get(id)
      const off = gone?.shown === 'off' || gone?.machine_off === true
      if (episode.stage === 'waiting' && !off)
        say({ row: id, what: 'cleared', text: `${episode.action} cleared it.` })
      episode.stage = 'done'
      if (!off) episode.cleared = true
      delete episode.owed
      if (episode.noticeKey) {
        try {
          await deps.resolve(episode.noticeKey, 'Back to normal.')
          delete episode.noticeKey
        } catch (error) {
          // Kept for the next pass: an open notice would swallow the next real one as a repeat.
          sayOnce(`resolve:${id}`, {
            row: id,
            what: 'notify-failed',
            text: `Couldn't end the notice, trying again each pass: ${(error as Error).message}`,
          })
          continue
        }
      }
      // A problem that comes straight back is the same problem until retry_after_hours has passed.
      if (episode.untried || now - episode.at >= policy.retry_after_hours * 3600_000)
        delete state.episodes[id]
      continue
    }
    if (episode.cleared) {
      delete episode.cleared
      await tell(
        row,
        episode,
        `${row.meaning ?? row.what} It came back after clearing; nothing more is tried for now.`,
      )
    }
    if (episode.owed) await tell(row, episode, episode.owed)
    if (episode.stage === 'waiting' && now >= episode.verifyAt) {
      episode.stage = 'done'
      const text = `${episode.action} did not clear it; stopping here.`
      say({ row: id, what: 'stayed', text })
      await tell(
        row,
        episode,
        `${row.meaning ?? row.what} Caretaker tried ${episode.action}; it did not help.`,
      )
    }
  }

  // What has settled and has had no attempt.
  const settle = async (id: string, row: ProblemRow) => {
    const earlier = state.episodes[id]
    if (earlier && !earlier.untried) return
    if (now - (state.seen[id] as number) < policy.settle_minutes * 60_000) return
    const candidates = actionsFor(policy, id)
    const serious = isSerious(policy, row)
    if (!candidates.length && !serious) {
      sayOnce(`skip:${id}`, { row: id, what: 'skipped', text: 'Nothing on the list for this row.' })
      return
    }
    if (state.calls >= policy.max_model_calls_per_day) {
      sayOnce('limit:calls', { what: 'limit', text: 'Daily limit on model calls reached.' })
      if (serious)
        await tellUntried(row, 'The daily limit on model calls is used up, so nothing was tried.')
      return
    }
    if (candidates.length && state.actions >= policy.max_actions_per_day) {
      sayOnce('limit:actions', { what: 'limit', text: 'Daily limit on actions reached.' })
      if (serious)
        await tellUntried(row, 'The daily limit on actions is used up, so nothing was tried.')
      return
    }
    if (now < (state.askAfter ?? 0)) {
      if (serious) await tellUntried(row, 'No model answered, so nothing was tried.')
      return
    }
    state.calls += 1
    const logs = await evidence(policy, row, deps)
    const answer = await deps
      .ask(question(policy, row, candidates, logs))
      .catch((error: Error) => ({ failed: error.message }))
    if ('failed' in answer) {
      state.askAfter = now + policy.no_model_wait_minutes * 60_000
      sayOnce('no-model', {
        row: id,
        what: 'no-model',
        text: `No model answered: ${answer.failed}`,
      })
      // A serious row is told anyway. Anything else waits for a model to come back.
      if (serious) await tellUntried(row, 'No model answered, so nothing was tried.')
      return
    }
    const { diagnosis, model } = answer
    say({ row: id, what: 'diagnosed', text: diagnosis, model })
    const episode: Episode = {
      at: now,
      action: answer.action,
      verifyAt: now,
      stage: 'done',
      ...(earlier?.noticeKey && { noticeKey: earlier.noticeKey }),
    }
    state.episodes[id] = episode
    const chosen = candidates.find((action) => action.id === answer.action)
    if (!chosen) {
      if (answer.action !== 'none')
        say({
          row: id,
          what: 'refused',
          text: `Refused "${answer.action}": not on the list for this row.`,
          model,
        })
      await tell(row, episode, `${row.meaning ?? row.what} ${diagnosis}`)
      return
    }
    state.actions += 1
    const { code, output } = await deps
      .run(chosen.argv)
      .catch((error: Error) => ({ code: 1, output: error.message }))
    say({ row: id, what: 'acted', text: `Ran ${chosen.id} (exit ${code}).`, model })
    if (code !== 0) {
      say({
        row: id,
        what: 'stayed',
        text: `${chosen.id} failed: ${maskSecrets(output).slice(-300)}`,
      })
      await tell(row, episode, `${row.meaning ?? row.what} ${chosen.id} failed. ${diagnosis}`)
      return
    }
    episode.stage = 'waiting'
    episode.verifyAt = now + (chosen.verify_minutes ?? policy.verify_minutes) * 60_000
  }

  // One row's trouble doesn't stop the rest; the state keeps it from being asked twice.
  for (const [id, row] of bad)
    await settle(id, row).catch((error: Error) =>
      say({ row: id, what: 'error', text: maskSecrets(error.message).slice(0, 300) }),
    )
}

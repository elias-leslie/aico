// `aico caretaker`: the agent nobody has to watch. When a Status problem outlasts self-healing, one
// question through eligible subscriptions, one action from a list kept as data, and one look to
// see whether it cleared. Selected faults can also get a separate repair session.
//
// The leash is the shape, not a prompt: the model has no tools and answers with an action id; only
// ids listed for that row do anything, and the command comes from data/caretaker.json, run without a
// shell. One attempt per problem, a daily limit on actions and on model calls, every step logged and
// the last one on a Status row. A row that major.ts counts as an outage, or one the policy calls
// serious, gets one phone notice when the action didn't clear it, under the key of Status's own
// sustained notice, so the owner hears once. A backup still failing reaches the phone only through
// that sustained notice, after its retry window.

import { maskSecrets } from '@aico/shared/secrets'
import { type Action, backupFailure, majorOf } from '@aico/status'
import policyData from '../data/caretaker.json' with { type: 'json' }
import { MODEL_REPAIR_PREFIX } from './model-health'

export interface CaretakerAction {
  id: string
  what: string
  /** Row ids this action may be used for (`*` matches anything). */
  rows: string[]
  argv: string[]
  verify_minutes?: number
}

export interface FixAgentPolicy {
  enabled: boolean
  tools: string[]
  routine_first?: string
  rows: string[]
  never_rows: string[]
  max_wakes_per_day: number
  cooldown_hours: number
  work_role: string
}

export type Policy = typeof policyData & {
  actions: CaretakerAction[]
  fix_agent?: FixAgentPolicy
}
export const POLICY = policyData as Policy

export interface ProblemRow {
  id: string
  what: string
  kind: string
  machine: string
  shown: string
  project?: string
  machine_off?: true
  meaning?: string
  actions?: Action[]
}

export interface FixAgentRequest {
  /** Deterministic idempotent request id for this fault episode (dedupes on Tether too). */
  requestId: string
  row: ProblemRow
  project: string
  diagnosis: string
  attemptedAction?: string
  logs: string
  workRole: string
  /** Earlier request id for this row so the launcher can verify it is not still running. */
  previousRequestId?: string
  /** Unresolved models on this pass cannot repair themselves or other faults. */
  failedModels?: string[]
}

export interface FixAgentResult {
  woken: boolean
  tool?: string
  model?: string
  /** True when an existing fixing session for this fault is still running. */
  alreadyRunning?: boolean
  session?: string | null
  reason?: string
}

interface Episode {
  /** Source rows behind one managed backup incident. */
  sources?: string[]
  at: number
  action: string
  verifyAt: number
  /** waiting: the action ran, its look is due. done: nothing more this round. */
  stage: 'waiting' | 'done'
  diagnosis?: string
  noticeKey?: string
  /** A notice that couldn't be sent yet: the next pass tries it again. */
  owed?: string
  /** The row was told nothing was tried: a later pass may still try, without telling again. */
  untried?: true
  /** The row went well since its one attempt: if it comes back, the owner hears again. */
  cleared?: true
  /** Short-lived fixing agent already woken for this fault episode (never duplicated). */
  fixAgent?: {
    requestId: string
    at: number
    session?: string | null
  }
}

export interface CaretakerState {
  /** When each bad row was first seen bad. */
  seen: Record<string, number>
  episodes: Record<string, Episode>
  day: string
  actions: number
  calls: number
  fixWakes?: number
  /** Last fixing-agent wake per row id, guarding against duplicate wakes across episodes. */
  fixCooldowns?: Record<string, { at: number; requestId: string }>
  /** Things said once a day (limit reached, no model answering). */
  said: string[]
  /** When the routes were last checked (routeCheck). */
  routesAt?: number
  /** No model answered: nothing asks again before this. */
  askAfter?: number
  /** Rows for which a diagnosis failed, even when the daily log entry was deduplicated. */
  unanswered?: string[]
}

export const emptyState = (): CaretakerState => ({
  seen: {},
  episodes: {},
  day: '',
  actions: 0,
  calls: 0,
  fixWakes: 0,
  fixCooldowns: {},
  said: [],
})

export interface Answer {
  diagnosis: string
  action: string
}

export type ModelAnswer = Answer & { model: string }

export type Diagnosis = ModelAnswer | { failed: string; unattempted?: true } | { blocked: string }

export interface CaretakerDeps {
  diagnosisEnabled?(): boolean
  now(): number
  /** The rows as a reader sees them. */
  rows(): Promise<ProblemRow[]>
  /** Collect evidence once, after verifying the project and diagnosis routes. */
  ask(question: () => Promise<string>, project: string): Promise<Diagnosis>
  /** Runs a command from the policy, or a read-only evidence command; exit code and output. */
  run(argv: string[]): Promise<{ code: number; output: string }>
  notify(notice: Record<string, unknown>): Promise<void>
  resolve(key: string, text: string): Promise<void>
  /** Wake a short-lived fixing agent for a persistent fault outside the narrow allowlist. */
  wakeFixAgent?(request: FixAgentRequest): Promise<FixAgentResult>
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

function projectOf(row: ProblemRow): string {
  return row.project || (row.id.startsWith('deploy:') ? row.id.slice('deploy:'.length) : 'aico')
}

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

/** Only the model-health reporter's managed catalog and routing failures are repair jobs. */
export function isModelRepair(row: ProblemRow): boolean {
  return (
    row.id.startsWith(MODEL_REPAIR_PREFIX) &&
    row.project === 'aico' &&
    row.kind === 'check' &&
    row.shown === 'failed' &&
    !row.machine_off
  )
}

/** True when a persistent fault may wake a short-lived fixing agent (never for owner-only boundaries). */
export function canWakeFixAgent(policy: Policy, row: ProblemRow): boolean {
  const cfg = policy.fix_agent
  if (!cfg?.enabled || row.machine_off) return false
  if (row.id.startsWith(MODEL_REPAIR_PREFIX) && !isModelRepair(row)) return false
  if (row.actions?.some((action) => action.owner_only === true)) return false
  if (matches(cfg.never_rows, row.id)) return false
  return matches(cfg.rows, row.id)
}

/** Bounded prompt for a short-lived fixing agent woken by caretaker. */
export function fixAgentPrompt(
  request: Pick<FixAgentRequest, 'row' | 'project' | 'diagnosis' | 'attemptedAction' | 'logs'>,
): string {
  const { row, project, diagnosis, attemptedAction, logs } = request
  const tried = attemptedAction
    ? `Caretaker already tried allowlisted action "${attemptedAction}", which did not clear the fault.`
    : 'No narrow caretaker allowlist action could clear this fault.'
  const excerpt = maskSecrets(logs || '(no logs available)').slice(-700)
  return maskSecrets(
    [
      `Short-lived fault repair for project ${project} (Status row ${row.id}).`,
      `Row: ${row.what} (${row.kind} on ${row.machine}, state: ${row.shown}).`,
      row.meaning ? `Meaning: ${row.meaning}` : '',
      `Caretaker diagnosis: ${diagnosis}`,
      tried,
      `Logs:\n${excerpt}`,
      'Investigate the root cause, fix and verify it, and end when resolved. Do not stay running to monitor. If fixing requires owner-only authority (credentials/tokens/passwords, deleting durable data or backups, or money/billing), stop and file one tether ask instead.',
    ]
      .filter(Boolean)
      .join('\n'),
  ).slice(0, 1800)
}

/** Deterministic idempotent request id for a fixing-agent wake (dedupes on Tether too). */
function fixAgentRequestId(rowId: string, episodeAt: number): string {
  const slug = rowId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64)
  return `caretaker-fix-${slug}-${episodeAt}`.slice(0, 100)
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
  additionalProperties: false,
}

/** Diagnostic inputs stay on the subscription. The synthetic drill can test the free tier. */
export async function askChain(
  policy: Policy,
  text: string,
  via: {
    sub(
      model: string,
      text: string,
    ): Promise<{ data?: unknown; text?: string; failed?: string; stop?: boolean }>
    free(model: string, text: string): Promise<string>
  },
  freeTierDrill = false,
): Promise<ModelAnswer | { failed: string }> {
  const failures: string[] = []
  for (const model of policy.models) {
    const out = await via.sub(model, text)
    const answer = parseAnswer(out.data ?? out.text)
    if (answer) return { ...answer, model }
    failures.push(`${model}: ${maskSecrets(out.failed ?? 'answer did not fit')}`)
    if (out.stop) return { failed: failures.join('; ') }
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
      failures.push(`${model}: ${maskSecrets((error as Error).message)}`)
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
  const model = policy.models[0] as string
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
      meaning: `Antigravity didn't answer (${maskSecrets(sub.failed ?? 'no answer')}). Caretaker can still try other subscriptions.`,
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
  if (state.day !== today)
    Object.assign(state, {
      day: today,
      actions: 0,
      calls: 0,
      fixWakes: 0,
      said: [],
      unanswered: [],
    })
  const say = (event: Omit<CaretakerEvent, 'at'>) => {
    try {
      deps.log({ at: iso(deps.now()), ...event, text: maskSecrets(event.text) })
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
  // A managed backup runs in Aico. Its source may be an unregistered
  // directory or a retired project. Keep the actual row for action matching.
  const bad = new Map<string, ProblemRow>()
  const sources = new Map<string, string[]>()
  for (const row of rows) {
    if (!isProblem(policy, row)) continue
    const group = backupFailure(row)
    const key = group?.id ?? row.id
    if (group) {
      const ids = sources.get(key) ?? []
      ids.push(row.id)
      sources.set(key, ids)
    }
    if (!bad.has(key)) bad.set(key, group ? { ...row, project: 'aico' } : row)
  }
  const byId = new Map(rows.map((row) => [row.id, row]))

  if (state.unanswered?.length && state.unanswered.every((id) => byId.get(id)?.shown === 'ok')) {
    for (const id of state.unanswered)
      say({
        row: id,
        what: 'cleared',
        text: `${byId.get(id)?.what} recovered without a diagnosis.`,
      })
    delete state.unanswered
    state.said = state.said.filter((key) => key !== 'no-model')
    delete state.askAfter
  }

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
    const id = backupFailure(row)?.id ?? row.id
    if (state.episodes[id]?.untried) return
    const quiet: Episode = { at: now, action: 'none', verifyAt: now, stage: 'done', untried: true }
    quiet.sources = sources.get(id)
    state.episodes[id] = quiet
    await tell(row, quiet, `${row.meaning ?? row.what} ${why}`)
  }

  /**
   * For a persistent failure outside caretaker's narrow allowlist, wake one bounded short-lived
   * fixing agent (rate-limited, per-fault deduped, never for owner-only boundaries).
   * Returns true when a fixing agent is handling it (so caretaker does not also page the phone).
   */
  const maybeWakeFixAgent = async (
    row: ProblemRow,
    episode: Episode,
    diagnosis: string,
    logs: string,
    attemptedAction?: string,
  ): Promise<boolean> => {
    const cfg = policy.fix_agent
    if (!deps.wakeFixAgent || !cfg || !canWakeFixAgent(policy, row)) return false
    if (episode.fixAgent) return true
    const cooldown = state.fixCooldowns?.[row.id]
    if (cooldown && now - cooldown.at < cfg.cooldown_hours * 3600_000) {
      sayOnce(`fix-cooldown:${row.id}`, {
        row: row.id,
        what: 'fix-cooldown',
        text: `Fixing agent already woken for ${row.id} within the last ${cfg.cooldown_hours}h; not spawning another.`,
      })
      return false
    }
    if ((state.fixWakes ?? 0) >= cfg.max_wakes_per_day) {
      sayOnce('limit:fix-wakes', {
        row: row.id,
        what: 'limit',
        text: 'Daily limit on fixing-agent wakes reached.',
      })
      return false
    }
    const project = projectOf(row)
    // A lost create response must resolve to the same Tether request on the
    // next pass, even when no episode could be recorded yet.
    const requestId = fixAgentRequestId(row.id, state.seen[row.id] ?? episode.at)
    let result: FixAgentResult
    try {
      result = await deps.wakeFixAgent({
        requestId,
        row,
        project,
        diagnosis,
        ...(attemptedAction ? { attemptedAction } : {}),
        logs,
        workRole: cfg.work_role,
        failedModels: rows.filter(isModelRepair).map((item) => item.what),
        ...(cooldown?.requestId ? { previousRequestId: cooldown.requestId } : {}),
      })
    } catch (error) {
      say({
        row: row.id,
        what: 'wake-failed',
        text: `Could not wake fixing agent: ${maskSecrets((error as Error).message).slice(0, 200)}`,
      })
      return false
    }
    if (result.alreadyRunning) {
      episode.fixAgent = {
        requestId: cooldown?.requestId ?? requestId,
        at: now,
        session: result.session ?? null,
      }
      say({
        row: row.id,
        what: 'fix-active',
        text: `Fixing agent ${result.session ?? cooldown?.requestId ?? requestId} is already active for this fault.`,
      })
      return true
    }
    if (!result.woken) {
      say({
        row: row.id,
        what: 'wake-failed',
        text: `Could not wake fixing agent: ${result.reason ?? 'unavailable'}`,
      })
      return false
    }
    state.fixWakes = (state.fixWakes ?? 0) + 1
    state.fixCooldowns ??= {}
    state.fixCooldowns[row.id] = { at: now, requestId }
    episode.fixAgent = { requestId, at: now, session: result.session ?? null }
    say({
      row: row.id,
      what: 'woke-agent',
      model: result.model,
      text: `Started ${result.tool ?? 'a fixing agent'} for ${project} (${result.session ?? requestId}). ${diagnosis}`,
    })
    return true
  }

  // Earlier actions: cleared, or still bad once their look is due.
  for (const [id, episode] of Object.entries(state.episodes)) {
    const row = bad.get(id)
    const affected = sources.get(id)
    if (affected) episode.sources = [...new Set([...(episode.sources ?? []), ...affected])]
    if (!row) {
      const gone = byId.get(id)
      const off = episode.sources
        ? !episode.sources.every((source) => byId.get(source)?.shown === 'ok')
        : id.startsWith('backup-failure/') || gone?.shown === 'off' || gone?.machine_off === true
      if (episode.stage === 'waiting' && !off)
        say({ row: id, what: 'cleared', text: `${episode.action} cleared it.` })
      episode.stage = 'done'
      if (!off) episode.cleared = true
      delete episode.owed
      if (episode.noticeKey) {
        try {
          await deps.resolve(
            episode.noticeKey,
            off ? 'This alert is no longer current.' : 'Back to normal.',
          )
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
      const logs =
        deps.wakeFixAgent && canWakeFixAgent(policy, row) ? await evidence(policy, row, deps) : ''
      const woken = await maybeWakeFixAgent(
        row,
        episode,
        episode.diagnosis ?? row.meaning ?? row.what,
        logs,
        episode.action,
      )
      if (!woken)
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
    const candidates = actionsFor(policy, row.id)
    const serious = isSerious(policy, row)
    const wakeable = Boolean(deps.wakeFixAgent && canWakeFixAgent(policy, row))
    if (!candidates.length && !serious && !wakeable) {
      sayOnce(`skip:${id}`, { row: id, what: 'skipped', text: 'Nothing on the list for this row.' })
      return
    }
    // The reporter already identified a missing or misrouted model. A text
    // diagnosis cannot choose a command here and may depend on the broken route.
    if (!candidates.length && wakeable && isModelRepair(row)) {
      const episode: Episode = { at: now, action: 'none', verifyAt: now, stage: 'done' }
      if (await maybeWakeFixAgent(row, episode, maskSecrets(row.meaning ?? row.what), ''))
        state.episodes[id] = episode
      return
    }
    if (deps.diagnosisEnabled?.() === false) {
      if (serious) await tellUntried(row, 'Automatic diagnosis is off. No action was taken.')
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
    let logs = ''
    const answer: Diagnosis = await deps
      .ask(async () => {
        logs = await evidence(policy, row, deps)
        return question(policy, row, candidates, logs)
      }, projectOf(row))
      .catch((error: Error) => ({ failed: maskSecrets(error.message) }))
    if ('blocked' in answer) {
      // A local routing failure used no model and says nothing about other projects.
      sayOnce('preflight:' + id, { row: row.id, what: 'skipped', text: answer.blocked })
      if (serious) await tellUntried(row, answer.blocked)
      return
    }
    if (!('failed' in answer && answer.unattempted)) state.calls += 1
    if ('failed' in answer) {
      if (deps.diagnosisEnabled?.() === false) return
      state.askAfter = now + policy.no_model_wait_minutes * 60_000
      state.unanswered ??= []
      for (const source of sources.get(id) ?? [row.id])
        if (!state.unanswered.includes(source)) state.unanswered.push(source)
      sayOnce('no-model', {
        row: id,
        what: 'no-model',
        text: `No model answered: ${answer.failed}`,
      })
      // A serious row is told anyway. Anything else waits for a model to come back.
      if (serious) await tellUntried(row, 'No model answered, so nothing was tried.')
      return
    }
    const diagnosis = maskSecrets(answer.diagnosis)
    const { model } = answer
    state.said = state.said.filter((key) => key !== 'no-model')
    delete state.askAfter
    delete state.unanswered
    say({ row: id, what: 'diagnosed', text: diagnosis, model })
    const episode: Episode = {
      at: now,
      sources: sources.get(id),
      action: answer.action,
      verifyAt: now,
      stage: 'done',
      diagnosis,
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
      const woken = await maybeWakeFixAgent(row, episode, diagnosis, logs)
      if (!woken) await tell(row, episode, `${row.meaning ?? row.what} ${diagnosis}`)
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
      const woken = await maybeWakeFixAgent(row, episode, diagnosis, logs, chosen.id)
      if (!woken)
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

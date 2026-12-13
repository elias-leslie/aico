import { createHash } from 'node:crypto'
import type { ModelHealth } from '@aico/agent'
import { MODELS } from '@aico/context'
import type { Notifier, NotifyStore } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { LIMITS, type StatusStore } from '@aico/status'
import billing from '../data/invoice-work.json' with { type: 'json' }

// Only curated routes and configured reviewers are repair targets. A failed
// lookup from a misspelled ad hoc request cannot open a repair session.
export const MODEL_REPAIR_PREFIX = 'model-repair:'
const managed = new Set([
  ...MODELS.flatMap(({ id, provider, aliases }) => [
    id,
    ...aliases,
    ...(provider === 'codex' ? [`pi/${id}`] : []),
  ]),
  ...Object.values(billing.reviewers)
    .flat()
    .map(({ model }) => model),
])

const issues = {
  auth: ['Sign-in failed', 'Reconnect the account for this model.'],
  missing: ['Model unavailable', 'Check the model name or select a supported replacement.'],
  routing: ['Model routing failed', 'Check the selected provider and model.'],
  quota: ['Model limit reached', 'Check the provider’s usage limit and reset time.'],
  transport: ['Model connection failed', 'Check the connection to the provider.'],
  invalid: ['Unusable model reply', 'Check the expected response format.'],
}

function label(value: string): string {
  return /^[\w./:-]+$/.test(value) && maskSecrets(value) === value
    ? value.slice(0, LIMITS.what.max)
    : 'Unknown model'
}

/** The agent DB changes only on transitions. The keyed notice survives a web restart. */
export function modelHealthReporter(
  {
    status,
    machine,
    publicHost,
  }: { status: StatusStore; machine: string; publicHost: string | null },
  { store, notifier }: { store: NotifyStore; notifier: Notifier },
) {
  const seen = new Map<string, ModelHealth>()
  return (observations: ModelHealth[]) => {
    for (const item of observations) {
      const old = seen.get(item.model)
      if (old?.at === item.at && old.issue === item.issue && old.fallback === item.fallback)
        continue
      const route = `${machine}:${createHash('sha256').update(item.model).digest('hex')}`
      const key = `model-health:${route}`
      const repairKey = MODEL_REPAIR_PREFIX + route
      const previous = store.forKey('aico', key)[0]?.notice
      const model = label(item.model)
      const project =
        item.project &&
        LIMITS.project.pattern.test(item.project) &&
        item.project.length <= LIMITS.project.max &&
        maskSecrets(item.project) === item.project
          ? item.project
          : undefined
      const base = {
        v: 1,
        source: 'aico',
        key,
        push: 'tray',
        cooldown: 0,
        ...(project && project.length <= 64 ? { project } : {}),
      }
      const repair =
        !item.fallback &&
        (item.issue === 'missing' || item.issue === 'routing') &&
        model === item.model &&
        managed.has(model)
      // An unknown name might never run again. Its tray report can be marked read.
      const ongoing = repair || (item.issue && !item.fallback && item.issue !== 'missing')
      // Reconcile both possible rows even if a previous notification write failed.
      if (!repair) status.remove(repairKey)
      if (!ongoing || repair) status.remove(key)
      if (item.issue) {
        const [problem, action] = issues[item.issue]
        const context = project ? ` on ${project}` : ''
        const title = item.fallback
          ? `${label(item.fallback)} handled the request`
          : `${problem} for ${model}`
        const body = item.fallback
          ? `${problem} for ${model}${context}.`
          : `${problem}${context}. ${action}`
        if (ongoing)
          status.upsert([
            {
              id: repair ? repairKey : key,
              machine,
              project: repair ? 'aico' : project,
              kind: 'check',
              state: repair ? 'failed' : 'warn',
              what: model,
              meaning: body,
              last_run: new Date(item.at).toISOString(),
            },
          ])
        if (previous?.title !== title || previous.body !== body) {
          // A successful fallback ends an outstanding warning without a pop, even if
          // the owner opted into pushes. It doesn't say that the first model recovered.
          notifier.receive(
            {
              ...base,
              title,
              body,
              kind: ongoing ? 'alert' : 'info',
              severity: item.fallback ? 'ok' : 'warning',
              ...(ongoing && publicHost ? { open: `https://${publicHost}/status` } : {}),
            },
            'local',
          )
        }
      } else if (previous?.severity === 'warning') {
        const title = `The issue with ${model} cleared.`
        notifier.receive({ ...base, kind: 'info', severity: 'ok', title, body: title }, 'local')
      }
      seen.set(item.model, item)
    }
  }
}

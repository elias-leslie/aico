import { createPublicKey, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { firstLaunchDelivery } from '@aico/checks/review'
import { firstLaunchHealth } from './first-launch-health'
import { candidate, claim, decision, readPrivate } from './first-launch-record'

type Action = 'preflight' | 'launch' | 'rollback'
type State = {
  candidateId: string
  decisionId: string
  deliveryRevision: string
  phase: string
  runs: Partial<Record<Action, number>>
}
type Options = {
  dataDir: string
  root: () => string
  current: (actor: string, email: string, threadId: string, version: string) => boolean
  connect?: typeof firstLaunchDelivery
  check?: typeof firstLaunchHealth
}

function requireCurrent(condition: unknown): asserts condition {
  if (!condition) throw new Error('First launch unavailable')
}

// Durable checkpoints contain only phases, immutable IDs and run numbers.
// A restarted hub rechecks the remote evidence before advancing a phase.
function save(folder: string, state: State) {
  const file = join(folder, '.' + randomUUID())
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(state) + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(file, join(folder, 'relay-status.json'))
  const dir = openSync(folder, 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

async function resume(options: Options, signal: AbortSignal) {
  const folder = join(options.dataDir, 'first-launch', 'seeyousunday')
  const setup = join(folder, 'relay.json')
  const status = join(folder, 'relay-status.json')
  if (!existsSync(setup) || !existsSync(join(folder, 'decision.json'))) return
  const key = createPublicKey(readFileSync(join(options.dataDir, 'fleet-cert.pem')))
  const spec = candidate(folder)
  const signed = decision(folder, spec, key)
  if (signed?.choice !== 'approve') return
  const vote = signed
  const { candidateId, decisionId } = vote.actual
  const { deliveryRevision } = readPrivate(setup)
  requireCurrent(
    decisionId && typeof deliveryRevision === 'string' && /^[a-f0-9]{40}$/.test(deliveryRevision),
  )
  const state: State = { candidateId, decisionId, deliveryRevision, phase: 'ready', runs: {} }
  if (existsSync(status)) {
    const saved = readPrivate(status)
    requireCurrent(
      saved.candidateId === candidateId &&
        saved.decisionId === decisionId &&
        saved.deliveryRevision === deliveryRevision &&
        typeof saved.phase === 'string',
    )
    if (['launched', 'rolled-back', 'restored', 'blocked', 'unconfirmed'].includes(saved.phase))
      return
    state.phase = saved.phase
    const runs = saved.runs as State['runs']
    for (const action of ['preflight', 'launch', 'rollback'] as const) {
      const id = runs[action]
      if (id !== undefined) {
        requireCurrent(Number.isSafeInteger(id) && id > 0)
        state.runs[action] = id
      }
    }
  }
  function checkpoint(phase: string) {
    signal.throwIfAborted()
    state.phase = phase
    save(folder, state)
  }
  const root = options.root()
  const recheck = (checkThread: boolean) => {
    signal.throwIfAborted()
    const config = readPrivate(setup)
    requireCurrent(
      Object.keys(config).length === 2 &&
        config.candidateId === candidateId &&
        config.deliveryRevision === deliveryRevision &&
        options.root() === root &&
        candidate(folder).id === candidateId &&
        decision(folder, spec, key)?.actual.decisionId === decisionId,
    )
    if (checkThread)
      requireCurrent(
        options.current(
          vote.by,
          String(spec.approvers[vote.by]),
          spec.threadId,
          spec.threadVersion,
        ),
      )
  }
  try {
    recheck(!state.runs.launch && !existsSync(join(folder, 'issued-launch.json')))
    const transport = await (options.connect ?? firstLaunchDelivery)(root, {
      ...spec.details,
      deliveryRevision,
    })
    async function run(action: Action) {
      let id = state.runs[action]
      if (!id) {
        const issued = existsSync(join(folder, 'issued-' + action + '.json'))
        const pending = state.phase === 'submitting-' + action
        if (issued || (pending && action === 'preflight')) {
          requireCurrent(pending)
          id = await transport.locate(action, Date.parse(vote.at), signal)
        } else {
          id = await transport.submit(action, () => {
            recheck(action !== 'rollback')
            checkpoint('submitting-' + action)
            if (action === 'preflight') {
              claim(folder, key, vote.actual, 'verify')
              return ''
            }
            if (action === 'launch' && !existsSync(join(folder, 'consumed.json')))
              claim(folder, key, vote.actual, 'consume')
            const proof = claim(folder, key, vote.actual, action)
            requireCurrent(proof)
            return JSON.stringify(proof)
          })
        }
        state.runs[action] = id
        checkpoint('checking-' + action)
      }
      return transport.observe(action, id, decisionId, signal)
    }
    const preflight = await run('preflight')
    requireCurrent(preflight.state === 'verified')
    const launch = await run('launch')
    if (launch.state === 'restored') return checkpoint('restored')
    requireCurrent(launch.state === 'launched' && launch.build === preflight.build)
    if (!state.runs.rollback && state.phase !== 'submitting-rollback') {
      const healthy = await (options.check ?? firstLaunchHealth)(
        spec.details.revision,
        signal,
      ).catch(() => false)
      signal.throwIfAborted()
      if (healthy) {
        recheck(false)
        transport.enable()
        return checkpoint('launched')
      }
    }
    const rollback = await run('rollback')
    requireCurrent(rollback.state === 'rolled-back' && rollback.build === launch.build)
    checkpoint('rolled-back')
  } catch {
    signal.throwIfAborted()
    checkpoint(existsSync(join(folder, 'issued-launch.json')) ? 'unconfirmed' : 'blocked')
  }
}

/** Called at owner-hub start and immediately after an authenticated vote. */
export function firstLaunchRelay(options: Options) {
  const controller = new AbortController()
  let active: Promise<void> | undefined
  return {
    start() {
      if (!controller.signal.aborted)
        active ??= resume(options, controller.signal)
          .catch(() => {
            if (!controller.signal.aborted) console.error('First launch configuration unavailable.')
          })
          .finally(() => {
            active = undefined
          })
      return active
    },
    stop() {
      controller.abort()
    },
  }
}

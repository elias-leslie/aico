// The guest owns this delegation. It never modifies Fleet, signs users in, or
// interprets commands. Local and remote requests use identical fixed operations.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { AicoReleaseStatus } from './collab-release'
import { objectBody, type Router } from './http'
import {
  exchange,
  GUEST,
  type Intent,
  MAINTENANCE_API,
  type Manager,
  type Operation,
  operation,
  pin,
  readManager,
  readTargets,
  sendIntent,
  VALID_MS,
  verifyIntent,
} from './maintenance-link'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  type UserDirectory,
} from './users'

type Scope = 'tools' | 'status' | 'updates'
type Mode = 'off' | 'approve' | 'standing'
type Entry = { at: number; by: string; action: string; state: string }
type Receipt = { id: string; state: string; status?: unknown }
type State = {
  binding: string
  mode: Mode
  scopes: Scope[]
  since: number
  pending: (Intent & { expiresAt: number; decision: string }) | null
  seen: Record<string, number>
  results: Receipt[]
  history: Entry[]
}
interface Dependencies {
  home: string
  host: string
  standby?: boolean
  users: UserDirectory
  now: () => number
  publicHost: string | null
  teamDomain: string | null
  audiences?: Readonly<Record<string, string>>
  release: () => Promise<AicoReleaseStatus>
  dispatch: (
    action: 'check' | 'update',
    digest: string | undefined,
    authorize: () => void,
  ) => Promise<void>
  tools: () => Promise<string[]>
  install?: () => Promise<void>
}
// Approval concerns only a fresh request. One pending request per VM keeps
// replacement explicit. The receipt history is local, bounded and secret-free.
const APPROVAL_MS = 15 * 60_000
const RECENT = 50
const scopeFor = (op: Operation): Scope =>
  op.action === 'status' || op.action === 'tools' ? op.action : 'updates'

function save(path: string, state: State) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}
function initial(binding: string): State {
  return {
    binding,
    mode: 'off',
    scopes: [],
    since: 0,
    pending: null,
    seen: {},
    history: [],
    results: [],
  }
}
function load(path: string, binding: string) {
  if (!existsSync(path)) return initial(binding)
  const state = JSON.parse(readFileSync(path, 'utf8')) as State
  if (state.binding !== binding) return initial(binding)
  if (
    !['off', 'approve', 'standing'].includes(state.mode) ||
    !Array.isArray(state.scopes) ||
    !Array.isArray(state.history) ||
    !Array.isArray(state.results) ||
    !Number.isFinite(state.since) ||
    !state.seen ||
    typeof state.seen !== 'object' ||
    (state.pending && (!state.pending.decision || !Number.isFinite(state.pending.expiresAt)))
  )
    throw new Error('Invalid maintenance state')
  return state
}
function authorized(d: Dependencies, m: Manager) {
  if (
    !d.users.enabled ||
    !d.publicHost ||
    !d.teamDomain ||
    !d.audiences?.[d.publicHost] ||
    Object.values(d.audiences).includes(m.audience)
  )
    return false
  const u = d.users.resolve({ viaCloudflare: true, email: m.email })
  return (
    u.ok &&
    u.user.role === 'collaborator' &&
    canAccessHost(u.user, d.host, d.host) &&
    canAccessProject(u.user, m.project) &&
    canCollaboratorInteractOnHost(u.user, d.host, { localHostName: d.host })
  )
}
async function installTools(d: Dependencies) {
  const script = join(d.home, '.local/lib/aico/collab/current/scripts/collab-clis.py')
  try {
    await promisify(execFile)(
      '/usr/bin/python3',
      ['-I', '-B', script, '--guest', d.host, '--install'],
      {
        cwd: d.home,
        env: { HOME: d.home, PATH: join(d.home, '.local/bin') + ':/usr/local/bin:/usr/bin:/bin' },
      },
    )
  } catch {
    throw new HttpError(
      409,
      'Could not verify all launchers. Check the installed guest tools and Node version.',
    )
  }
}

export function registerMaintenance(router: Router, d: Dependencies) {
  const { host, home, now } = d
  const guest = GUEST.test(host) && !d.standby
  const dir = join(home, '.config/aico/maintenance')
  const path = join(home, '.local/state/aico/maintenance.json')
  let configurationError: string | undefined
  const settings = <T>(read: () => T, fallback: T): T => {
    try {
      return read()
    } catch {
      configurationError =
        'Remote maintenance is unavailable. Check the connection profile and local permissions.'
      return fallback
    }
  }
  const targets = () => (d.standby ? [] : settings(() => readTargets(dir), []))
  const manager = guest ? settings(() => readManager(dir, host), null) : null
  const binding = manager
    ? JSON.stringify([
        host,
        manager.hub,
        manager.email,
        manager.project,
        manager.audience,
        pin(manager),
      ])
    : ''
  let state = guest ? settings(() => load(path, binding), initial(binding)) : initial('')
  let changing = false
  const eligible = () => {
    if (configurationError || !manager || !authorized(d, manager)) return false
    const live = settings(() => readManager(dir, host), null)
    return live !== null && JSON.stringify(live) === JSON.stringify(manager)
  }
  const record = (action: string, by: string, stateName: string, result?: Receipt) => {
    state.history = [{ at: now(), action, by, state: stateName }, ...state.history].slice(0, RECENT)
    if (result)
      state.results = [result, ...state.results.filter((r) => r.id !== result.id)].slice(0, RECENT)
    if (!configurationError) save(path, state)
  }
  const reset = (by: string) => {
    state = { ...initial(binding), since: now(), history: state.history, seen: state.seen }
    record('access', by, 'off')
  }
  const expire = () => {
    if (state.mode !== 'off' && !eligible()) reset('Aico')
    const pending = state.pending
    if (pending && pending.expiresAt <= now()) {
      state.pending = null
      record(pending.action, 'Aico', 'expired', { id: pending.id, state: 'denied' })
    }
  }
  const view = () => {
    expire()
    return {
      host,
      guest,
      targets: targets(),
      manager: manager
        ? {
            hub: manager.hub,
            email: manager.email,
            project: manager.project,
            fingerprint: pin(manager),
            eligible: eligible(),
            mode: state.mode,
            scopes: state.scopes,
          }
        : null,
      pending: state.pending
        ? {
            id: state.pending.decision,
            action: state.pending.action,
            expiresAt: state.pending.expiresAt,
            digest: state.pending.digest,
          }
        : null,
      configurationError,
      history: state.history,
    }
  }
  const run = async (op: Operation, id: string, by: string, remote = false): Promise<Receipt> => {
    const start = state
    const authorize = () => {
      if (remote && (state !== start || !eligible()))
        throw new HttpError(403, 'Maintenance access changed.')
    }
    if (!guest) throw new HttpError(403, 'This is not a collaboration VM.')
    const mutation = op.action !== 'status'
    if (changing && mutation) throw new HttpError(409, 'Another maintenance action is in progress.')
    record(op.action, by, 'requested', remote ? { id, state: 'started' } : undefined)
    if (mutation) changing = true
    try {
      const r = await d.release()
      authorize()
      let result: Receipt = { id, state: 'completed' }
      if (op.action === 'status') {
        const disk = statfsSync(home)
        const tools = await d.tools()
        result.status = {
          installed: r.installed,
          available: r.available,
          digest: r.availableDigest,
          pinned: r.mode === 'pinned',
          busy: r.busySessions,
          tools,
          cpus: availableParallelism(),
          memoryGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
          freeGB: Math.floor((disk.bavail * disk.bsize) / 2 ** 30),
        }
      } else if (op.action === 'tools') {
        await (d.install?.() ?? installTools(d))
      } else {
        if (
          op.action === 'install' &&
          (r.mode === 'pinned' ||
            r.busySessions > 0 ||
            r.queuedInstall ||
            op.digest !== r.availableDigest)
        )
          throw new HttpError(409, 'Release changed, pinned, queued or the VM is busy.')
        await d.dispatch(op.action === 'install' ? 'update' : 'check', op.digest, authorize)
        result = { id, state: 'started' }
      }
      if (!mutation) authorize()
      record(op.action, by, result.state, remote && state === start ? result : undefined)
      return result
    } catch (error) {
      record(
        op.action,
        by,
        'failed',
        remote && state === start ? { id, state: 'failed' } : undefined,
      )
      throw error
    } finally {
      if (mutation) changing = false
    }
  }
  const receive = async (raw: unknown) => {
    expire()
    if (!manager || state.mode === 'off' || !eligible())
      throw new HttpError(403, 'Remote maintenance is off.')
    const i = verifyIntent(manager, raw, now())
    if (i.at <= state.since) throw new HttpError(403, 'Access changed. Send a fresh request.')
    if (i.receipt) {
      const result = state.results.find((r) => r.id === i.receipt)
      if (!result) throw new HttpError(409, 'Request unavailable.')
      return { ...result, id: i.id }
    }
    if (!state.scopes.includes(scopeFor(i))) throw new HttpError(403, 'Not allowed on this VM.')
    for (const [id, expires] of Object.entries(state.seen))
      if (expires < now()) delete state.seen[id]
    if (Object.hasOwn(state.seen, i.id) || state.pending)
      throw new HttpError(409, 'Already requested or awaiting approval.')
    state.seen[i.id] = i.at + VALID_MS
    if (state.mode === 'approve') {
      state.pending = { ...i, decision: randomUUID(), expiresAt: now() + APPROVAL_MS }
      const result = { id: i.id, state: 'pending' }
      record(i.action, manager.hub, 'pending', result)
      return result
    }
    return run(i, i.id, manager.hub, true)
  }
  const owner = { ownerOnly: true }
  router.on('GET', MAINTENANCE_API, view, owner)
  router.on(
    'POST',
    MAINTENANCE_API + '/grant',
    async (ctx) => {
      const { mode, scopes } = objectBody(await ctx.body())
      if (!guest || !manager) throw new HttpError(403, 'No manager is configured.')
      if (mode === 'off') {
        reset('Owner')
        return view()
      }
      if (!eligible()) throw new HttpError(403, 'Check the named collaborator and VM connection.')
      if (
        (mode !== 'approve' && mode !== 'standing') ||
        !Array.isArray(scopes) ||
        !scopes.length ||
        !scopes.every((s) => ['tools', 'updates', 'status'].includes(s))
      )
        throw new HttpError(422, 'Choose maintenance permissions.')
      const previous = state
      state = {
        ...initial(binding),
        mode,
        scopes: [...new Set<Scope>(scopes)],
        since: now(),
        history: state.history,
        seen: state.seen,
      }
      try {
        record('access', 'Owner', mode + ' · ' + state.scopes.join(', '))
      } catch (error) {
        state = previous
        throw error
      }
      return view()
    },
    owner,
  )
  router.on(
    'POST',
    MAINTENANCE_API + '/decision',
    async (ctx) => {
      const { id, approve } = objectBody(await ctx.body())
      expire()
      const p = state.pending
      if (
        state.mode !== 'approve' ||
        !p ||
        typeof id !== 'string' ||
        p.decision !== id ||
        typeof approve !== 'boolean' ||
        !eligible()
      )
        throw new HttpError(409, 'There is no matching request to approve.')
      state.pending = null
      record(p.action, 'Owner', approve ? 'approved' : 'denied', {
        id: p.id,
        state: approve ? 'started' : 'denied',
      })
      if (approve) await run(p, p.id, p.hub, true)
      return view()
    },
    owner,
  )
  for (const verb of ['run', 'receipt']) {
    router.on(
      'POST',
      MAINTENANCE_API + '/' + verb,
      async (ctx) => {
        const body = objectBody(await ctx.body())
        if (verb === 'run' && body.host === host) return run(operation(body), randomUUID(), 'Owner')
        const target = targets().find((t) => t.host === body.host)
        if (!target) throw new HttpError(404, 'No matching VM connection.')
        if (verb === 'receipt') {
          if (typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id))
            throw new HttpError(422, 'Invalid request id.')
          const result = await sendIntent(
            dir,
            host,
            target,
            { action: 'status', receipt: body.id },
            now(),
          )
          return { ...result, id: body.id }
        }
        return sendIntent(dir, host, target, operation(body), now())
      },
      owner,
    )
  }
  return {
    receive,
    clear: (email: string) => {
      if (manager?.email === email.toLowerCase() && state.mode !== 'off') reset('Aico')
    },
    exchange:
      !configurationError &&
      manager &&
      d.publicHost &&
      d.teamDomain &&
      d.audiences?.[d.publicHost] &&
      !Object.values(d.audiences).includes(manager.audience)
        ? exchange(d.publicHost, d.teamDomain, manager.audience, receive)
        : undefined,
  }
}

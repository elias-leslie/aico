import { deliveryTarget, type LoginCaller, LoginStore } from '@aico/fleet/logins'
import { agentName } from '@aico/shared/agent-name'
import { DEFAULT_LOGIN_ROLE } from '@aico/shared/tool-login'
import { type AgentOptions, agentEndpoint, type Endpoint, same } from './agent-endpoint'
import { grantCall, watchConsent } from './grants'
import { fromThisMachine } from './guard'
import { objectBody, type Router } from './http'
import { teamAgentCaller } from './team-agent-caller'
import { HttpError } from './tether'

type Action = {
  actor: Endpoint
  name: string
  revision: string
  target: { message: string; from: string }
  scope: 'once' | 'session'
}
type Approval = Action & {
  id: string
  request: string
  reason: string
  active: boolean
  claiming?: Promise<void>
  stopWatching?: () => void
}
const denied = () => new HttpError(403, 'Check the live session, project and Resend login.')
function caller(a: Endpoint): LoginCaller {
  return {
    session: a.id,
    machine: a.host,
    project: a.project,
    role: a.workRole || DEFAULT_LOGIN_ROLE,
    userEmail: a.owner,
    collaborator: a.role === 'collaborator',
    personalOwnerAgent: a.role === 'owner',
  }
}
type Authority = Pick<LoginStore, 'deliveryBinding' | 'deliveryStatus'>

// Authority stays on the owner hub. Only an opaque reference and a delivery event cross Fleet.
export function registerLoginActions(api: Router, opts: AgentOptions & { logins?: Authority }) {
  const { lookup, endpoint } = agentEndpoint(opts)
  const grant = opts.grant ?? grantCall
  const authority = () => opts.logins ?? new LoginStore()
  const requests = new Map<string, Approval>()
  const creating = new Map<string, Promise<Approval>>()
  function binding(actor: Endpoint, name: string) {
    try {
      return authority().deliveryBinding(name, caller(actor))
    } catch {
      throw denied()
    }
  }
  async function resolve(id: unknown, peer?: string) {
    const session = await lookup(id)
    if ((session.host || undefined) !== peer || session.workRole === undefined) throw denied()
    const actor = endpoint(session, peer ? 'guest' : 'peer')
    if (!peer && actor.role !== 'owner') throw denied()
    return actor
  }
  async function remove(r: Approval) {
    if (!requests.delete(r.id)) return
    r.stopWatching?.()
    if (!r.active) await grant({ op: 'revoke', id: r.id })
  }
  async function verify(r: Approval) {
    const actor = await resolve(r.actor.id, r.actor.host === opts.host ? undefined : r.actor.host)
    if (!same(actor, r.actor) || binding(actor, r.name).revision !== r.revision) throw denied()
  }
  async function refresh(r: Approval, observing = false) {
    if (r.claiming) return r.claiming
    r.claiming = (async () => {
      if (!requests.has(r.id)) return
      if (!r.active) {
        const reply = objectBody(await grant({ op: 'login-confirm', id: r.id }))
        if (requests.get(r.id) !== r || reply.state === 'pending') return
        r.stopWatching?.()
        if (reply.state !== 'confirmed') {
          requests.delete(r.id)
          return
        }
      }
      try {
        await verify(r)
      } catch {
        await remove(r).catch(() => undefined)
        return
      }
      if (requests.get(r.id) !== r || r.active) return
      r.active = true
      // Send a single actionable signal. No message content, addresses,
      // login names or provider data enter a wake.
      if (observing)
        void opts.tether
          .request('POST', '/v1/sessions/' + r.actor.id + '/deliveries', {
            source: 'login-action:' + r.id,
            line:
              'Aico approved the requested delivery check. Repeat your original st logins delivery-status command with --request ' +
              r.request +
              '. No acknowledgment is needed.',
          })
          ?.catch(() => undefined)
    })().finally(() => {
      r.claiming = undefined
    })
    return r.claiming
  }
  async function propose(a: Action, original?: string) {
    const { name, actor, target, scope } = a
    const key = JSON.stringify([
      actor.id,
      actor.generation,
      actor.host,
      actor.owner,
      actor.project,
      actor.workRole,
      name,
      a.revision,
      target.from,
      target.message,
      scope,
      original,
    ])
    const started = creating.get(key)
    if (started) return started
    const operation = (async () => {
      const duration =
        scope === 'once'
          ? 'Once for message ' + target.message + '.'
          : 'Recheck message ' +
            target.message +
            ' until you stop access, the session ends or the hub restarts.'
      const reason =
        'Resend · ' +
        name +
        ' · ' +
        target.from +
        '. Delivery status only. ' +
        duration +
        ' ' +
        actor.person +
        ' · ' +
        agentName(actor.id, actor.tool) +
        ' (' +
        actor.id +
        ') · ' +
        actor.project +
        ' on ' +
        actor.host +
        '. No message content or key.'
      const result = objectBody(await grant({ op: 'login-approval', reason }))
      if (
        typeof result.id !== 'string' ||
        !/^[a-f0-9]{32}$/.test(result.id) ||
        typeof result.expires !== 'number' ||
        !Number.isFinite(result.expires) ||
        typeof result.minutes !== 'number' ||
        !Number.isSafeInteger(result.minutes) ||
        result.minutes <= 0 ||
        result.state !== 'pending' ||
        result.grant !== 'login-action' ||
        result.reason !== reason
      )
        throw new HttpError(503, 'Could not verify the approval request.')
      const r: Approval = {
        ...a,
        id: result.id,
        request: original ?? result.id,
        reason,
        active: false,
      }
      requests.set(r.id, r)
      try {
        await verify(r)
      } catch {
        await remove(r)
        throw denied()
      }
      r.stopWatching = watchConsent(
        { expires: result.expires, minutes: result.minutes },
        () => !r.active && requests.get(r.id) === r,
        () => refresh(r, true),
        () => remove(r),
        opts.decisionIntervalMs,
      )
      return r
    })().finally(() => creating.delete(key))
    creating.set(key, operation)
    return operation
  }
  async function run(
    body: Record<string, unknown>,
    peer?: string,
    input?: Record<string, unknown>,
  ) {
    const { session, name, request } = body
    const target = deliveryTarget(body.message, body.from)
    if (
      !target ||
      typeof name !== 'string' ||
      (request !== undefined && typeof request !== 'string') ||
      Object.keys(body).some((k) => !['session', 'name', 'message', 'from', 'request'].includes(k))
    )
      throw new HttpError(422, 'Specify a Resend login, message ID and sender.')
    const actor = await resolve(session, peer)
    if (input && (input.generation !== actor.generation || input.project !== actor.project))
      throw denied()
    const { allowed, revision } = binding(actor, name)
    const existing = [...requests.values()].find(
      (r) =>
        same(actor, r.actor) &&
        r.name === name &&
        r.revision === revision &&
        r.target.from === target.from &&
        r.target.message === target.message &&
        (request === undefined || request === r.request),
    )
    if (!existing && request !== undefined) return { state: 'closed' }
    if (!allowed || existing) {
      const r = existing ?? (await propose({ actor, name, revision, target, scope: 'once' }))
      await refresh(r)
      if (requests.get(r.id) !== r) return { state: 'closed' }
      if (!r.active) return { state: 'pending', request: r.request }
      // The last check and consumption are synchronous, including concurrent claims.
      if (r.scope === 'once') requests.delete(r.id)
    }
    try {
      const status = await authority().deliveryStatus(name, caller(actor), target, revision)
      return { state: 'checked', status }
    } catch {
      throw new HttpError(
        409,
        'Could not verify this message. Check the Resend account, sender and message ID.',
      )
    }
  }
  api.on(
    'POST',
    '/api/logins/actions/delivery-status',
    async (ctx) => {
      if (!fromThisMachine(ctx.req)) throw denied()
      const body = objectBody(await ctx.body())
      const s = await lookup(body.session)
      if (s.host || !(await (opts.prove ?? teamAgentCaller)(ctx.req.socket, s))) throw denied()
      if (opts.guest)
        return opts.guest.send({
          op: 'login-action',
          project: s.projectId!,
          generation: s.generation,
          body,
        })
      return run(body)
    },
    { ownerOnly: true },
  )
  // Replacing the decision deliberately invalidates any prior phone or key challenge.
  api.on(
    'POST',
    '/api/logins/actions/scope',
    async (ctx) => {
      const { id, scope } = objectBody(await ctx.body())
      const r = typeof id === 'string' && requests.get(id)
      if (!r || r.active || (scope !== 'once' && scope !== 'session') || r.scope === scope)
        throw denied()
      await remove(r)
      const next = await propose(
        { actor: r.actor, name: r.name, revision: r.revision, target: r.target, scope },
        r.request,
      )
      return { id: next.id }
    },
    { ownerOnly: true },
  )
  async function tick() {
    await Promise.all([...requests.values()].map((r) => refresh(r, true).catch(() => undefined)))
  }
  api.on(
    'GET',
    '/api/logins/actions',
    async () => {
      await tick()
      return {
        actions: [...requests.values()].map(({ id, reason, scope, active, name }) => ({
          id,
          reason,
          scope,
          active,
          name,
        })),
      }
    },
    { ownerOnly: true },
  )
  return {
    tick,
    remote(peer: string, input: Record<string, unknown>) {
      if (opts.guest || input.op !== 'login-action') throw denied()
      return run(objectBody(input.body), peer, input)
    },
    async revoke(id: string) {
      const r = requests.get(id)
      if (!r) return false
      await remove(r)
      return true
    },
    end(id: string, host?: string | null) {
      for (const r of requests.values())
        if (r.actor.id === id && r.actor.host === (host || opts.host))
          void remove(r).catch(() => undefined)
    },
    async shutdown() {
      await Promise.allSettled([...requests.values()].map(remove))
    },
  }
}

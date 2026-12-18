import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { LoginStore, loginMachine, type ProjectReader } from '@aico/fleet/logins'
import { loginPeers } from '@aico/fleet/logins-client'
import policy from '../data/cloudflare-readers.json' with { type: 'json' }
import { objectBody, RAW, type RequestContext, type Router } from './http'
import { HttpError } from './tether'

const path = '/api/logins/cloudflare/readers'
const callback = '/api/logins/cloudflare/callback'
const cookie = '__Host-aico-d1-consent'
type Target = {
  project: string
  label: string
  account: string
  database: string
  databaseName: string
}
type Pending = { state: string; [key: string]: unknown }
interface Flow {
  readerProfiles(): ProjectReader[]
  d1Binding(account: unknown, database: unknown): boolean
  beginD1Consent(params: {
    profile: string
    account: string
    database: string
    redirect: string
  }): Promise<{ url: string; pending: Pending }>
  finishD1Consent(pending: Pending, code: string): Promise<string>
  isD1OAuthGrant(grant: unknown, project: string): boolean
}
type Options = {
  publicHost: string | null
  project: (id: string) => { name: string; root_path: string | null } | undefined | null
  env?: NodeJS.ProcessEnv
}
const adapter = (): Promise<Flow> =>
  import(new URL('../../../native/cloudflare/cloudflare.mjs', import.meta.url).href)

// Use the registered project and the exact production binding used by the backup.
// The owner sees both IDs before approving. Request data never selects a path or login.
function targets(opts: Options, flow: Flow): Target[] {
  return policy.projects.flatMap(({ project, config, binding }) => {
    const registered = opts.project(project)
    if (!registered?.root_path || !flow.readerProfiles().some((r) => r.project === project))
      return []
    try {
      const root = realpathSync(registered.root_path)
      const file = realpathSync(join(root, config))
      if (!file.startsWith(root + sep)) return []
      const raw = JSON.parse(readFileSync(file, 'utf8').replace(/,(\s*[}\]])/g, '$1'))
      const choices = raw.d1_databases.filter((d: { binding: string }) => d.binding === binding)
      const db = choices[0]
      if (
        choices.length !== 1 ||
        !flow.d1Binding(raw.account_id, db.database_id) ||
        typeof db.database_name !== 'string'
      )
        return []
      return [
        {
          project,
          label: registered.name,
          account: raw.account_id,
          database: db.database_id,
          databaseName: db.database_name,
        },
      ]
    } catch {
      return []
    }
  })
}

function matches(t: Target, b: Record<string, unknown>) {
  return t.project === b.project && t.account === b.account && t.database === b.database
}

export function registerCloudflareReaders(router: Router, opts: Options) {
  const env = opts.env ?? process.env
  const host = opts.publicHost
  const origin = host ? `https://${host}` : null
  const pending = new Map<
    string,
    { nonce: string; state: Pending; target: Target; reader: ProjectReader }
  >()
  const owner = { owner: true, role: 'owner', machine: loginMachine() }
  function verified(ctx: RequestContext) {
    const user = ctx.user
    return origin &&
      user?.multiUser &&
      user.role === 'owner' &&
      user.mode === 'cloudflare-access' &&
      ctx.req.headers.host === host &&
      user.email
      ? user.email
      : null
  }
  const store = () => {
    const peers = loginPeers(env)
    if (!peers.full || peers.hosted)
      throw new HttpError(403, 'Open the owner hub to manage backup readers.')
    return new LoginStore(env)
  }
  router.on(
    'GET',
    path,
    async (ctx) => {
      if (!origin || !ctx.user?.multiUser || ctx.user.role !== 'owner') return { readers: [] }
      const flow = await adapter()
      const items = targets(opts, flow)
      if (!items.length) return { readers: [] }
      if (!verified(ctx)) return { ownerUrl: origin + '/logins', readers: [] }
      const logins = store()
      return {
        readers: items.map((t) => {
          const status = (d1: boolean) => {
            const reader = flow.readerProfiles().find((r) => r.project === t.project && r.d1 === d1)
            return reader ? logins.projectReadState(reader, owner, t) : undefined
          }
          const metadata = status(false),
            d1 = status(true)
          return {
            ...t,
            metadata: !!metadata?.enabled,
            d1: !!d1?.enabled,
            changed: !!(metadata?.changed || d1?.changed),
          }
        }),
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    path,
    async (ctx) => {
      const email = verified(ctx)
      if (!email || ctx.req.headers.origin !== origin)
        throw new HttpError(403, 'Confirm from the signed-in owner hub.')
      const body = objectBody(await ctx.body())
      if (
        Object.keys(body).some(
          (k) => !['project', 'account', 'database', 'reader', 'enabled'].includes(k),
        ) ||
        (body.reader !== 'metadata' && body.reader !== 'd1') ||
        typeof body.enabled !== 'boolean'
      )
        throw new HttpError(400, 'Choose one project reader.')
      const flow = await adapter()
      const target = targets(opts, flow).find((t) => matches(t, body))
      const reader = flow
        .readerProfiles()
        .find((r) => r.project === target?.project && r.d1 === (body.reader === 'd1'))
      if (!target || !reader)
        throw new HttpError(
          409,
          'The backup target changed. Refresh Logins and check the destination.',
        )
      const logins = store()
      if (reader.d1) {
        for (const [who, request] of pending)
          if (request.reader.name === reader.name || who === email) pending.delete(who)
      }
      try {
        const existing = logins.projectReadState(reader, owner, target)
        if (!body.enabled && !existing.present) return { ok: true }
        if (!body.enabled || !reader.d1 || existing.present) {
          logins.projectRead(reader, owner, body.enabled, target)
          return { ok: true }
        }
        const nonce = randomBytes(32).toString('base64url')
        const request = { nonce, state: { state: '' } as Pending, target, reader }
        pending.set(email, request)
        const consent = await flow
          .beginD1Consent({
            profile: target.project,
            account: target.account,
            database: target.database,
            redirect: origin + callback,
          })
          .catch((error) => {
            if (pending.get(email) === request) pending.delete(email)
            throw error
          })
        if (pending.get(email) !== request) throw new Error('Superseded')
        request.state = consent.pending
        ctx.res.setHeader(
          'Set-Cookie',
          `${cookie}=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/`,
        )
        return { authorize: consent.url }
      } catch {
        throw new HttpError(
          409,
          'Could not connect the reader. Check the saved project login and the selected account.',
        )
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'GET',
    callback,
    async (ctx) => {
      const email = verified(ctx)
      if (!email) throw new HttpError(403, 'Return through the signed-in owner hub.')
      const finish = (outcome: 'connected' | 'failed' | 'denied') => {
        ctx.res.writeHead(303, {
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          Location: `/logins?cloudflare=${outcome}`,
        })
        ctx.res.end()
        return RAW
      }
      const current = pending.get(email)
      if (
        !current ||
        ctx.query.getAll('state').length !== 1 ||
        ctx.query.get('state') !== current.state.state ||
        !ctx.req.headers.cookie?.split(/;\s*/).includes(`${cookie}=${current.nonce}`)
      )
        return finish('failed')
      // Consume before the first await. A revoke/replacement during the exchange also wins.
      const { state, target, reader } = current
      if (!state.state) return finish('failed')
      current.state = { state: '' }
      ctx.res.setHeader(
        'Set-Cookie',
        `${cookie}=; Max-Age=0; Secure; HttpOnly; SameSite=Lax; Path=/`,
      )
      try {
        if (ctx.query.has('error')) return finish('denied')
        const code = ctx.query.get('code')
        if (!code || ctx.query.getAll('code').length !== 1) return finish('failed')
        const flow = await adapter()
        const serialized = await flow.finishD1Consent(state, code)
        const grant = JSON.parse(serialized)
        if (
          pending.get(email) !== current ||
          !targets(opts, flow).some((t) => matches(t, target)) ||
          !flow.isD1OAuthGrant(grant, reader.project) ||
          grant.account_id !== target.account ||
          grant.database_id !== target.database
        )
          return finish('failed')
        const value = Buffer.from(serialized)
        try {
          store().deposit(reader.name, value, 'tool login', owner, '', reader)
        } finally {
          value.fill(0)
        }
        return finish('connected')
      } catch {
        return finish('failed')
      } finally {
        if (pending.get(email) === current) pending.delete(email)
      }
    },
    { ownerOnly: true },
  )
}

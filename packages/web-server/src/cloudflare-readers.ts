import { randomBytes } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { LoginStore, loginMachine, type ProjectReader } from '@aico/fleet/logins'
import { loginPeers } from '@aico/fleet/logins-client'
import policy from '../data/cloudflare-readers.json' with { type: 'json' }
import { type GrantCall, grantCall } from './grants'
import { fromThisMachine } from './guard'
import { objectBody, RAW, type RequestContext, type Router } from './http'
import { defaultRecoveryRoot, recoveryProject } from './status-recovery-config'
import { HttpError } from './tether'
import type { RequestUser } from './users'

const path = '/api/logins/cloudflare/readers'
const callback = '/api/logins/cloudflare/callback'
// Step-up and OAuth callbacks can overlap in different tabs. Each response
// must set and expire only its own cookie, even when delivered out of order.
function binding() {
  return {
    cookie: '__Host-aico-backup-' + randomBytes(12).toString('hex'),
    nonce: randomBytes(32).toString('base64url'),
  }
}
type Binding = ReturnType<typeof binding>
const bound = (ctx: RequestContext, proof: Binding) =>
  ctx.req.headers.cookie?.split(/;\s*/).includes(`${proof.cookie}=${proof.nonce}`)
function bind(ctx: RequestContext, proof: Binding, clear = false) {
  ctx.res.appendHeader(
    'Set-Cookie',
    `${proof.cookie}=${clear ? '; Max-Age=0' : proof.nonce}; Secure; HttpOnly; SameSite=Lax; Path=/`,
  )
}
type Target = {
  project: string
  job?: string
  label: string
  account: string
  database: string
  databaseName: string
  retired?: boolean
}
type Pending = { state: string; [key: string]: unknown }
interface Flow {
  readerProfiles(): ProjectReader[]
  d1Binding(account: unknown, database: unknown): boolean
  developmentBindings(project: string, catalog: unknown, staged?: unknown): Map<string, string>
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
  grant?: GrantCall
  teamReaders?: (user?: RequestUser) => boolean
}
const load = createRequire(import.meta.url)
const adapter = (): Flow => load('../../../native/cloudflare/cloudflare.mjs')
const sharePath = '/recovery-keys/reader/'
const pageFragment = '/recovery-keys#reader-'

function registeredReader(name: string) {
  if (name === 'both' || name === 'metadata' || name === 'd1') return true
  return adapter()
    .readerProfiles()
    .some((r) => r.project === recoveryProject && r.backupOnly && (r.selector ?? r.job) === name)
}

// Older peers verify signed text with the same fragment restriction. Convert
// only a pasted reader URL from this hub before validation and signing.
export function teamReaderText(text: string, host: string | null, project: string) {
  if (!host || project !== recoveryProject || !text.includes(pageFragment)) return text
  const prefix = 'https://' + host + pageFragment
  return text.replace(/https?:\/\/[^\s<>"']+/gi, (link) => {
    if (!link.startsWith(prefix)) return link
    const tail = link.slice(prefix.length)
    const name = tail.replace(/[.,;:!)\]]+$/, '')
    return registeredReader(name) ? 'https://' + host + sharePath + tail : link
  })
}

// Use the registered project and the exact production binding used by the backup.
// The owner sees both IDs before approving. Request data never selects a path or login.
function configuredTargets(opts: Options, flow: Flow): Target[] {
  return policy.projects.flatMap(({ project, config, binding, job }) => {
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
          job,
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

// Match the recovery routine's newest inventory. A bad current file must
// never fall back to a previous generation or a project checkout.
function inventory(env: NodeJS.ProcessEnv) {
  const folder = join(
    env.AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT?.trim() || defaultRecoveryRoot,
    'directory',
  )
  if (realpathSync(folder) !== folder) return
  const name = readdirSync(folder)
    .filter((n) => /^cloudflare-inventory-\d{8}T\d{6}\.\d{6}Z\.json$/.test(n))
    .sort()
    .at(-1)
  if (!name) return
  const file = join(folder, name)
  if (!lstatSync(file).isFile()) return
  const current = JSON.parse(readFileSync(file, 'utf8'))
  const pending = join(folder, 'pending-development.json')
  try {
    const stat = lstatSync(pending)
    if (stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077))
      return { current, staged: JSON.parse(readFileSync(pending, 'utf8')) }
  } catch {
    // No staged enrollment. The current inventory still stands.
  }
  return { current }
}

function matches(t: Target, b: Record<string, unknown>) {
  return (
    t.project === b.project &&
    t.job === b.job &&
    t.account === b.account &&
    t.database === b.database
  )
}

export function registerCloudflareReaders(router: Router, opts: Options) {
  const env = opts.env ?? process.env
  const host = opts.publicHost
  const origin = host ? `https://${host}` : null
  type Change = {
    target: Target
    reader: ProjectReader
    metadata?: ProjectReader
    enabled: boolean
  }
  const pending = new Map<string, Change & Binding & { state: Pending }>()
  const approvals = new Map<string, Change & Binding & { id: string; fromAgent: boolean }>()
  const hostGrant = opts.grant ?? grantCall
  const owner = { owner: true, role: 'owner', machine: loginMachine() }
  // A local connection may propose a change. Only an authenticated browser
  // can use a project member grant, including at the end of provider consent.
  function team(ctx: RequestContext) {
    const user = ctx.user
    return !!(
      origin &&
      ctx.req.headers.host === host &&
      user?.multiUser &&
      user.email &&
      user.mode === 'cloudflare-access' &&
      opts.teamReaders?.(user)
    )
  }
  function onHub(ctx: RequestContext) {
    const user = ctx.user
    return origin &&
      user?.multiUser &&
      (user.role === 'owner' || team(ctx)) &&
      (user.mode === 'cloudflare-access' || user.mode === 'local') &&
      ctx.req.headers.host === host &&
      user.email
      ? user.email
      : null
  }
  // A share link only selects an item. Access and the decision remain on
  // the signed-in page, where the reader and current database are rechecked.
  router.on(
    'GET',
    sharePath + ':reader',
    (ctx) => {
      const { reader } = ctx.params
      if (!onHub(ctx) || ctx.req.url !== sharePath + reader || !registeredReader(reader))
        throw new HttpError(404, 'Unknown backup reader.')
      ctx.res.writeHead(303, { 'Cache-Control': 'no-store', Location: pageFragment + reader })
      ctx.res.end()
      return RAW
    },
    { collaborator: true },
  )
  function posting(ctx: RequestContext) {
    const email = onHub(ctx)
    if (!email || ctx.req.headers.origin !== origin)
      throw new HttpError(403, 'Open the request at the secure Aico address.')
    return email
  }
  function overlap(a: Change, b: Change) {
    return (
      a.reader.project === b.reader.project &&
      (a.reader.name === b.reader.name || !!a.metadata || !!b.metadata)
    )
  }
  const store = () => {
    const peers = loginPeers(env)
    if (!peers.full || peers.hosted)
      throw new HttpError(403, 'Open the owner hub to manage backup readers.')
    return new LoginStore(env)
  }
  function targets(flow: Flow, requested?: ProjectReader): Target[] {
    if (requested && !requested.selector) return configuredTargets(opts, flow)
    const result = requested ? [] : configuredTargets(opts, flow)
    const project = recoveryProject
    const registered = opts.project(project)
    if (!registered) return result
    const logins = store()
    const readers = flow.readerProfiles().filter((r) => r.project === project && r.d1)
    const standard = readers.find((r) => !r.backupOnly)
    const approved = logins.projectReadTargets(readers, owner)
    const anchor = standard && approved.get(standard.name)
    let bindings: Map<string, string> | undefined
    if (anchor) {
      try {
        const data = inventory(env)
        if (data) bindings = flow.developmentBindings(project, data.current, data.staged)
      } catch {
        // Existing grants must still be stoppable if inventory is unavailable.
      }
    }
    for (const reader of readers) {
      const job = reader.selector
      if (!reader.backupOnly || !job || (requested && requested.selector !== job)) continue
      const database = bindings?.get(job)
      const base = { project, job, label: registered.name, databaseName: job }
      if (
        anchor &&
        database &&
        database !== anchor.database &&
        flow.d1Binding(anchor.account, database)
      )
        result.push({ ...base, account: anchor.account, database })
      else {
        const saved = approved.get(reader.name)
        if (saved) result.push({ ...base, ...saved, retired: true })
      }
    }
    return result
  }
  router.on(
    'GET',
    path,
    async (ctx) => {
      if (!origin || !ctx.user?.multiUser) return { readers: [] }
      const limited = ctx.user.role !== 'owner'
      const flow = adapter()
      if (limited && !team(ctx)) throw new HttpError(403, 'Project backup access is required.')
      if (!onHub(ctx))
        return configuredTargets(opts, flow).length
          ? { ownerUrl: origin + '/grants', readers: [] }
          : { readers: [] }
      const all = targets(flow).filter((t) => !limited || t.project === recoveryProject)
      const items = all.filter((t) => !t.job)
      if (!all.length) return { readers: [] }
      const logins = store()
      return {
        jobs: all.flatMap((t) => {
          if (!t.job) return []
          const reader = flow
            .readerProfiles()
            .find((r) => r.backupOnly && r.project === t.project && (r.selector ?? r.job) === t.job)
          if (!reader) return []
          const { enabled, changed } = logins.projectReadState(reader, owner, t)
          return [{ ...t, enabled, changed: !!t.retired || changed, machine: owner.machine }]
        }),
        localApproval: ctx.user.mode === 'local',
        readers: items.map((t) => {
          const status = (d1: boolean) => {
            const reader = flow
              .readerProfiles()
              .find((r) => r.project === t.project && !r.backupOnly && r.d1 === d1)
            return reader ? logins.projectReadState(reader, owner, t) : undefined
          }
          const metadata = status(false),
            d1 = status(true)
          return {
            ...t,
            metadata: !!metadata?.enabled,
            metadataReady: !!metadata?.ready,
            d1: !!d1?.enabled,
            changed: !!(metadata?.changed || d1?.changed),
          }
        }),
      }
    },
    { collaborator: true },
  )

  const stale = () =>
    new HttpError(409, 'The backup target changed. Refresh Logins and check the destination.')
  async function apply(ctx: RequestContext, email: string, flow: Flow, change: Change) {
    const { target, reader, metadata, enabled } = change
    if (ctx.user?.role !== 'owner' && (target.project !== recoveryProject || !team(ctx)))
      throw stale()
    if (
      !targets(flow, reader).some(
        (t) =>
          (!enabled || !t.retired) &&
          matches(t, target) &&
          t.databaseName === target.databaseName &&
          t.label === target.label,
      )
    )
      throw stale()
    const logins = store()
    for (const [who, request] of pending) {
      if (overlap(request, change) || (reader.d1 && who === email)) pending.delete(who)
    }
    try {
      const existing = logins.projectReadState(reader, owner, target)
      if (!enabled && !existing.present) return { ok: true }
      if (!enabled || !reader.d1 || existing.present) {
        logins.projectRead(reader, { ...owner, userEmail: email }, enabled, target, metadata)
        return { ok: true }
      }
      const request = { ...change, ...binding(), state: { state: '' } }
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
      bind(ctx, request)
      return { authorize: consent.url }
    } catch {
      throw new HttpError(
        409,
        'Could not connect the reader. Check the saved project login and the selected account.',
      )
    }
  }
  async function requestChange(ctx: RequestContext, fromAgent: boolean) {
    // The CLI can only propose a change. It never receives the OAuth URL,
    // a browser cookie or authority to confirm a decision.
    const caller = ctx.user
    if (
      fromAgent &&
      (!origin ||
        !fromThisMachine(ctx.req) ||
        caller?.mode !== 'local' ||
        !caller.multiUser ||
        caller.role !== 'owner' ||
        !caller.email)
    )
      throw new HttpError(403, 'Use the owner hub for this request.')
    const email = fromAgent ? caller!.email : posting(ctx)
    if (!email) throw new HttpError(403, 'An owner is required.')
    const body = objectBody(await ctx.body())
    const allowed = fromAgent
      ? ['project', 'reader', 'enabled']
      : ['project', 'account', 'database', 'reader', 'enabled']
    const both = body.reader === 'both'
    const flow = adapter()
    if (caller?.role !== 'owner' && (body.project !== recoveryProject || !team(ctx)))
      throw new HttpError(403, 'Project backup access is required.')
    const backup =
      fromAgent || body.enabled === false || (body.project === recoveryProject && team(ctx))
        ? flow
            .readerProfiles()
            .find(
              (r) =>
                r.backupOnly && r.project === body.project && (r.selector ?? r.job) === body.reader,
            )
        : undefined
    if (
      Object.keys(body).some((k) => !allowed.includes(k)) ||
      (body.reader !== 'metadata' && body.reader !== 'd1' && !both && !backup) ||
      typeof body.enabled !== 'boolean' ||
      (both && !body.enabled)
    )
      throw new HttpError(400, 'Choose which backup access to change.')
    const jobId = backup?.selector ?? backup?.job
    const target = (backup?.selector ? targets(flow, backup) : configuredTargets(opts, flow)).find(
      (t) =>
        fromAgent
          ? t.project === body.project && t.job === jobId
          : matches(t, { ...body, job: jobId }),
    )
    const profile = (d1: boolean) =>
      flow
        .readerProfiles()
        .find((r) => r.project === target?.project && !r.backupOnly && r.d1 === d1)
    const reader = backup ?? profile(body.reader !== 'metadata')
    const metadata = both ? profile(false) : undefined
    if (!target || (target.retired && body.enabled) || !reader || (both && !metadata)) throw stale()
    const logins = store()
    const site = metadata ?? (!reader.d1 ? reader : undefined)
    if (body.enabled && site && !logins.projectReadState(site, owner, target).ready)
      throw new HttpError(409, 'Check the existing site settings login for this account.')
    const change = { target, reader, metadata, enabled: body.enabled }
    if (
      fromAgent &&
      !pending.has(email) &&
      !approvals.has(email) &&
      [reader, ...(metadata ? [metadata] : [])].every((r) => {
        const current = logins.projectReadState(r, owner, target)
        return !current.changed && current.enabled === body.enabled
      })
    )
      return { ok: true }
    // A link only locates the reader. The browser loads fresh server targets.
    // No bearer approval or owner-device challenge is sent to the requester.
    if (fromAgent && target.project === recoveryProject && opts.teamReaders?.())
      return { url: origin + sharePath + body.reader }
    const last = approvals.get(email)
    if (
      fromAgent &&
      last?.fromAgent &&
      last.id &&
      last.enabled === change.enabled &&
      last.reader.name === reader.name &&
      last.metadata?.name === metadata?.name &&
      matches(last.target, target) &&
      last.target.databaseName === target.databaseName &&
      last.target.label === target.label
    ) {
      const view = (await hostGrant({ op: 'list' })) as {
        requests?: { id: string; state: string }[]
      }
      if (approvals.get(email) !== last) throw stale()
      if (view.requests?.some((r) => r.id === last.id && ['pending', 'signed'].includes(r.state)))
        return { url: origin + '/grants?request=' + last.id }
    }
    // Claim this change before doing any asynchronous work. A later stop
    // by any owner supersedes a pending enable on the same reader.
    const replaced: string[] = []
    for (const [who, previous] of approvals) {
      if (who !== email && !overlap(previous, change)) continue
      approvals.delete(who)
      if (previous.id) replaced.push(previous.id)
    }
    const request = { ...change, id: '', fromAgent, ...binding() }
    approvals.set(email, request)
    if (replaced.length) {
      try {
        await Promise.all(replaced.map((id) => hostGrant({ op: 'revoke', id })))
      } catch {
        if (approvals.get(email) === request) approvals.delete(email)
        throw new HttpError(503, 'Could not withdraw the earlier approval. Open a new request.')
      }
      if (approvals.get(email) !== request) throw stale()
    }
    if (!fromAgent && ctx.user?.mode === 'cloudflare-access') {
      approvals.delete(email)
      return apply(ctx, email, flow, change)
    }
    const subjects = [
      ...(!reader.d1 || both ? ['site settings for scheduled backups'] : []),
      ...(reader.d1
        ? [
            `D1 ${target.databaseName} for ${reader.backupOnly ? 'scheduled backups only' : 'backups and verified local project agents'}`,
          ]
        : []),
    ].join(' and ')
    const job = reader.backupOnly
      ? 'Job ' +
        reader.job +
        ' · ' +
        target.project +
        ' on ' +
        owner.machine +
        '. ' +
        (reader.selector ? target.database + '. ' : '')
      : ''
    const reason = `${job}${target.label} · ${target.account.slice(0, 6)}…${target.account.slice(-4)}. ${change.enabled ? 'Allow' : 'Stop'} read-only access to ${subjects}.${change.enabled ? ' Until turned off.' : ''}`
    try {
      const approval = (await hostGrant({ op: 'backup-approval', reason })) as {
        id: string
        state: string
        grant: string
        reason: string
      }
      if (
        !/^[a-f0-9]{32}$/.test(approval.id) ||
        approval.state !== 'pending' ||
        approval.grant !== 'cloudflare-backups' ||
        approval.reason !== reason
      )
        throw new Error('Invalid receipt')
      if (approvals.get(email) !== request) {
        await hostGrant({ op: 'revoke', id: approval.id })
        throw new Error('Superseded')
      }
      request.id = approval.id
      if (fromAgent) return { url: origin + '/grants?request=' + approval.id }
      bind(ctx, request)
      return { approval }
    } catch {
      if (approvals.get(email) === request) approvals.delete(email)
      throw new HttpError(503, 'Aico could not request owner approval. Check the approval service.')
    }
  }
  router.on('POST', path, (ctx) => requestChange(ctx, false), { collaborator: true })
  router.on('POST', path + '/request', (ctx) => requestChange(ctx, true), { ownerOnly: true })
  router.on(
    'POST',
    path + '/confirm',
    async (ctx) => {
      const email = posting(ctx)
      const body = objectBody(await ctx.body())
      if (
        Object.keys(body).some((k) => k !== 'id' && k !== 'cancel') ||
        (body.cancel !== undefined && body.cancel !== true)
      )
        throw new HttpError(400, 'Invalid approval check.')
      const request = approvals.get(email)
      // Legacy browser requests must come from their original tab. For an ST
      // request this is the first owner browser. The host must still confirm
      // the signed decision, then bind Cloudflare consent to this browser.
      if (!request?.id || request.id !== body.id || (!request.fromAgent && !bound(ctx, request)))
        throw new HttpError(403, 'Open the original Aico request.')
      const id = request.id
      if (body.cancel) {
        approvals.delete(email)
        if (!request.fromAgent) bind(ctx, request, true)
        await hostGrant({ op: 'revoke', id })
        return { canceled: true }
      }
      const flow = adapter()
      const result = (await hostGrant({ op: 'backup-confirm', id })) as { state: string }
      if (approvals.get(email) !== request) throw stale()
      if (result.state === 'pending') return { pending: true }
      approvals.delete(email)
      try {
        if (result.state !== 'confirmed')
          throw new HttpError(409, 'The request was declined, canceled or expired.')
        return await apply(ctx, email, flow, request)
      } finally {
        if (!request.fromAgent) bind(ctx, request, true)
      }
    },
    { ownerOnly: true },
  )

  router.on(
    'GET',
    callback,
    async (ctx) => {
      const email = onHub(ctx)
      if (!email) throw new HttpError(403, 'Return through the signed-in Aico hub.')
      type Step = 'browser' | 'exchange' | 'permissions' | 'account' | 'target' | 'save'
      const finish = (outcome: 'connected' | `failed-${Step}` | 'denied') => {
        ctx.res.writeHead(303, {
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          Location: (team(ctx) ? '/recovery-keys' : '/grants') + '?cloudflare=' + outcome,
        })
        ctx.res.end()
        return RAW
      }
      const current = pending.get(email)
      if (
        !current ||
        ctx.query.getAll('state').length !== 1 ||
        ctx.query.get('state') !== current.state.state ||
        !bound(ctx, current)
      )
        return finish('failed-browser')
      // Consume before the first await. A revoke/replacement during the exchange also wins.
      const { state, target, reader } = current
      if (!state.state) return finish('failed-browser')
      current.state = { state: '' }
      bind(ctx, current, true)
      let step: Step = 'exchange'
      try {
        if (ctx.query.has('error'))
          return finish(ctx.query.get('error') === 'access_denied' ? 'denied' : 'failed-exchange')
        const code = ctx.query.get('code')
        if (!code || ctx.query.getAll('code').length !== 1) return finish('failed-exchange')
        const flow = adapter()
        const serialized = await flow.finishD1Consent(state, code)
        const grant = JSON.parse(serialized)
        if (!flow.isD1OAuthGrant(grant, reader.project)) return finish('failed-permissions')
        step = 'target'
        if (
          pending.get(email) !== current ||
          (ctx.user?.role !== 'owner' && (target.project !== recoveryProject || !team(ctx))) ||
          !targets(flow, reader).some((t) => !t.retired && matches(t, target)) ||
          grant.account_id !== target.account ||
          grant.database_id !== target.database
        )
          return finish('failed-target')
        step = 'save'
        const value = Buffer.from(serialized)
        try {
          store().deposit(
            reader.name,
            value,
            'tool login',
            { ...owner, userEmail: email },
            '',
            reader,
            current.metadata,
          )
        } finally {
          value.fill(0)
        }
        return finish('connected')
      } catch (error) {
        // Only fixed, local stage names may leave this callback.
        if (step === 'exchange' && error instanceof Error && 'code' in error) {
          if (error.code === 'D1_PERMISSIONS') return finish('failed-permissions')
          if (error.code === 'D1_ACCOUNT') return finish('failed-account')
        }
        return finish(`failed-${step}`)
      } finally {
        if (pending.get(email) === current) pending.delete(email)
      }
    },
    { collaborator: true },
  )
}

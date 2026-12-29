// st cloudflare: a small client for Cloudflare's official MCP server (code mode).
// One Aico login per approved profile. Only the requested grant reaches the client.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import profiles from './profiles.json' with { type: 'json' }
import { databaseId, d1Failure, providerFailureStage, queryD1 } from './d1-read.mjs'
export { d1FailureMessage } from './d1-read.mjs'

const accountId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value)
const loginHint = (profile) => `st cloudflare login${profile.name ? ` --profile ${profile.name} --account ID` : ''}`
const DEFAULT_MCP_URL = profiles.mcp
export const DEFAULT_SCOPES = profiles.personal.scopes

function checkScopes(profile, scopes) {
  if (!profile.name) return
  const allowed = profile.scopes.split(' ')
  if (typeof scopes !== 'string' || !scopes.split(/\s+/).every((s) => allowed.includes(s)))
    throw new Error('The selected profile accepts only its approved read permissions.')
}

const mcpUrl = (profile) => profile?.d1 ? DEFAULT_MCP_URL : process.env.CLOUDFLARE_MCP_URL || DEFAULT_MCP_URL
const origin = () => new URL(mcpUrl()).origin
const pendingFile = (profile) => join(process.env.XDG_RUNTIME_DIR || tmpdir(), profile.file)

const b64url = (buf) => Buffer.from(buf).toString('base64url')
export const challengeFor = (verifier) => b64url(createHash('sha256').update(verifier).digest())

/** Parse a Streamable HTTP reply (JSON or SSE) and return the JSON-RPC message for `id`. */
export function parseRpc(text, contentType, id) {
  if (!String(contentType).includes('text/event-stream')) return readJson(text)
  let found
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
    if (!data) continue
    const msg = readJson(data)
    if (msg.id === id) found = msg
  }
  if (!found) throw new Error('No reply for the request in the event stream')
  return found
}

const q = (value) => JSON.stringify(value)

/** JavaScript for the server's `execute` tool: one API request, optionally reshaped server side. */
export function requestCode({ method = 'GET', path, body, project }) {
  const req = `{ method: ${q(method)}, path: ${q(path)}${body === undefined ? '' : `, body: ${q(body)}`} }`
  return `async () => { const r = await cloudflare.request(${req}); ${project ? `return (${project})(r);` : 'return r;'} }`
}

export const projections = {
  tunnels: `(r) => ({ success: r.success, tunnels: (r.result || []).map((t) => ({ id: t.id, name: t.name, status: t.status, type: t.tun_type, created: t.created_at, connections: (t.connections || []).length, deleted: t.deleted_at || undefined })), errors: r.errors })`,
  apps: `(r) => ({ success: r.success, apps: (r.result || []).map((a) => ({ id: a.id, name: a.name, domain: a.domain, type: a.type, session: a.session_duration, policies: (a.policies || []).map((p) => ({ id: p.id, name: p.name, decision: p.decision })) })), errors: r.errors })`,
  policies: `(r) => ({ success: r.success, policies: (r.result || []).map((p) => ({ id: p.id, name: p.name, decision: p.decision, include: p.include, exclude: p.exclude, require: p.require, apps: p.app_count })), errors: r.errors })`,
  zones: `(r) => ({ success: r.success, zones: (r.result || []).map((z) => ({ id: z.id, name: z.name, status: z.status })), errors: r.errors })`,
  dns: `(r) => ({ success: r.success, total: r.result_info && r.result_info.total_count, records: (r.result || []).map((d) => ({ id: d.id, type: d.type, name: d.name, content: d.content, proxied: d.proxied, ttl: d.ttl, priority: d.priority })), errors: r.errors })`,
}

function parseArgs(argv) {
  const out = { _: [], flags: Object.create(null) }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] === '-h' ? '--help' : argv[i]
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s)
      if (k in out.flags) throw new Error('Use each Cloudflare option only once.')
      if (['raw', 'help', 'no-truncate'].includes(k)) {
        if (inline !== undefined) throw new Error('This Cloudflare flag does not accept a value.')
        out.flags[k] = true
      } else {
        if (!['profile', 'account', 'database', 'zone', 'scopes', 'type', 'name', 'json', 'from', 'to'].includes(k))
          throw new Error('Unknown Cloudflare option. Use st cloudflare --help.')
        const value = inline ?? argv[++i]
        if (!value?.trim() || value.startsWith('--')) throw new Error(`Missing value for --${k}.`)
        out.flags[k] = value
      }
    } else out._.push(a)
  }
  const { profile, account } = out.flags
  const selected = profile === undefined ? profiles.personal : profiles.named.find((p) => p.name === profile)
  if (!selected)
    throw new Error('Unknown profile. Use st cloudflare --help to see the available profiles.')
  if (account !== undefined && !accountId(account)) throw new Error('Use a 32-digit hexadecimal account ID.')
  return { ...out, profile: selected }
}

// ---- login storage -------------------------------------------------------------------------

// Lock before logins run reads the grant. A second CLI must load the rotated
// refresh token, even when the first call refreshed on an unexpected 401.
async function locked(profile, action) {
  const dir = join(homedir(), '.cache', 'aico')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fd = openSync(join(dir, profile.login + '.lock'), 'a', 0o600)
  try {
    // flock locks the shared open file description until this process closes it.
    await new Promise((resolve, reject) => {
      const child = spawn('flock', ['--exclusive', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Could not lock the Cloudflare login.')))
    })
    return await action()
  } finally {
    closeSync(fd)
  }
}

function injected(profile, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AICO_BIN || 'aico', [
      'logins', 'run', '--with', `${profile.login}=CLOUDFLARE_MCP_OAUTH`, '--',
      process.execPath, '--disable-warning=ExperimentalWarning', process.argv[1], ...argv,
    ], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code) => resolve(code ?? 1))
  })
}

// The scheduled adapter loads its own grant on the hub. No secret is passed to
// this launcher or to a caller-supplied command, including through logins run.
function projectReader(profile, argv) {
  const project = readJson(process.env.ST_EXTENSION_CONTEXT || '{}')?.project_id
  if (!profile.name || project !== profile.name)
    throw new Error('Select the matching project with st -P PROJECT and --profile PROJECT.')
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AICO_BIN || 'aico', [
      '-P', project, 'logins', 'cloudflare-read', ...argv,
    ], { stdio: 'inherit' })
    child.on('error', () => reject(new Error('Could not start the Aico project reader.')))
    child.on('close', (code) => resolve(code ?? 1))
  })
}

const sharedMasters = ['reviewMaster', 'productionMaster']

function backups(profile) {
  const development = profile?.development
  const selectors = development?.targets.flatMap((target) => {
    const suffixes = [...Object.values(development.bindings), ...(development.extraBindings[target] ?? [])]
    return suffixes.map((suffix) => development.prefix + target + '-' + suffix)
  }) ?? []
  for (const key of sharedMasters) {
    if (profile?.[key]) selectors.push(profile[key].selector)
  }
  const extra = selectors.map((selector) => ({
    job: profile.d1Job, selector, name: 'cloudflare-d1-backup-' + selector,
  }))
  return [...(profile?.d1Backups ?? []), ...extra]
}

export function projectLogin(project, name) {
  const profile = profiles.named.find((p) => p.name === project)
  const backup = backups(profile).find((b) => b.name === name)
  if (backup) return { ...backup, project, d1: true, backupOnly: true }
  if (profile && name && name === profile.d1Login && profile.d1Job)
    return { name, project, job: profile.d1Job, d1: true }
  if (profile && name && name === profile.login && profile.metadataJob)
    return { name, project, job: profile.metadataJob, d1: false }
  throw new Error('No matching project reader.')
}

export function readerProfiles() {
  return profiles.named.flatMap((p) => [
    ...(p.metadataJob ? [projectLogin(p.name, p.login)] : []),
    ...(p.d1Job ? [projectLogin(p.name, p.d1Login)] : []),
    ...backups(p).map((b) => projectLogin(p.name, b.name)),
  ])
}

export function d1Binding(account, database) {
  return accountId(account) && databaseId(database)
}

const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Only named databases in the coordinator's approved inventory are eligible
// for an individual backup request. No checkout or caller selects a UUID.
export function developmentBindings(project, catalog, staged) {
  const profile = profiles.named.find((p) => p.name === project)
  const policy = profile?.development
  const bindings = new Map()
  const workers = catalog?.workers
  if (!policy || !workers || typeof workers !== 'object' || !Array.isArray(catalog.databases) ||
      !catalog.databases.every((item) => typeof item?.name === 'string' && databaseId(item.uuid))) return bindings
  const registered = new Set(Array.isArray(workers) ? workers : Object.keys(workers))
  const names = new Map(catalog.databases.map(({ name, uuid }) => [name, uuid]))
  const ids = new Set(catalog.databases.map(({ uuid }) => uuid.toLowerCase()))
  if (names.size !== catalog.databases.length || ids.size !== names.size) return bindings
  const matches = (name, uuid) => databaseId(uuid) && uuid === uuid.toLowerCase() && names.get(name) === uuid
  // A first, isolated capture may precede enrollment. Never let the stage
  // overwrite a current Worker, pair, or database, even when incomplete.
  const pending = staged ? developmentBindings(project, staged) : new Map()
  for (const key of sharedMasters) {
    const master = profile[key]
    if (!master || !registered.has(master.directory) || !names.has(master.directory) || !names.has(master.national)) continue
    const { selector } = master
    // Production preparation covers only an isolated backup, never an active Worker.
    if (key === 'productionMaster' && (Object.hasOwn(catalog, 'productionActive') || registered.has(selector))) continue
    const pin = catalog[key]
    if (Object.hasOwn(catalog, key)) {
      if (matches(selector, pin?.id) && digest(pin.schemaSha256) && digest(pin.seedSha256) &&
          Object.keys(pin).length === 3) bindings.set(selector, pin.id)
    } else if (pending.has(selector) && !names.has(selector) && !ids.has(pending.get(selector))) {
      // The staged inventory must reduce to the exact current inventory
      // after removing only this new pin and its independently verified row.
      const { [key]: candidate, databases, ...base } = staged
      base.databases = databases.filter((d) => d.name !== selector)
      if (isDeepStrictEqual(base, catalog)) bindings.set(selector, candidate.id)
    }
  }
  for (const target of policy.targets) {
    const worker = policy.prefix + target
    const entry = catalog.development?.[target]
    if (!registered.has(worker)) {
      const keys = Object.values(policy.bindings).map((suffix) => worker + '-' + suffix)
      if (!Object.hasOwn(catalog.development ?? {}, target) &&
          keys.every((key) => pending.has(key) && !names.has(key) && !ids.has(pending.get(key))))
        for (const key of keys) bindings.set(key, pending.get(key))
      continue
    }
    if (!entry) continue
    const pair = Object.entries(policy.bindings).map(([key, suffix]) => [worker + '-' + suffix, entry[key]])
    if (!pair.every(([name, uuid]) => matches(name, uuid))) continue
    for (const [name, uuid] of pair) bindings.set(name, uuid)

    // Extra readers never enroll a new Worker or replace the ordinary pair.
    for (const suffix of policy.extraBindings[target] ?? []) {
      const pin = entry[suffix]
      const name = worker + '-' + suffix
      if (matches(name, pin?.id) && (pin.name === undefined || pin.name === name))
        bindings.set(name, pin.id)
    }

    // Only the first migration may be proposed before its first capture.
    // The private candidate must independently resolve the same live sources.
    const migration = worker + '-migration'
    const candidate = pending.get(migration)
    const master = worker + '-master'
    if (candidate && !Object.hasOwn(entry, 'migration') && bindings.has(master) &&
        pending.get(master) === bindings.get(master) &&
        pair.every(([name, id]) => pending.get(name) === id) &&
        !names.has(migration) && !ids.has(candidate)) {
      const pin = staged.development[target].migration
      if (digest(pin.schemaSha256) && digest(pin.seedSha256)) bindings.set(migration, candidate)
    }
  }
  return bindings
}

function d1Profile(project, job, selected) {
  const matching = readerProfiles().filter((p) => p.project === project && p.d1 &&
    (job ? p.job === job : !p.backupOnly) &&
    (selected ? p.name === selected : !p.selector))
  if (matching.length !== 1) throw new Error('No matching D1 reader.')
  return { name: project, login: matching[0].name, d1: true }
}

const opaque = (s) => typeof s === 'string' && /^[!-~]+$/.test(s)

export function isD1OAuthGrant(grant, project) {
  const scopes = typeof grant?.scope === 'string' ? grant.scope.split(/\s+/) : []
  const required = profiles.d1OAuth.scope.split(' ')
  // Cloudflare can include its mandatory User Read baseline in the response
  // even though the client requested only offline access, account and D1 read.
  if (scopes.includes(profiles.d1OAuth.identityScope)) required.push(profiles.d1OAuth.identityScope)
  return readerProfiles().some((p) => p.project === project && p.d1) &&
    grant?.profile === project && d1Binding(grant.account_id, grant.database_id) &&
    !Object.hasOwn(grant, 'api_token') && Number.isFinite(grant.expires_at) &&
    [grant.client_id, grant.access_token, grant.refresh_token].every(opaque) &&
    scopes.length === required.length && required.every((scope) => scopes.includes(scope))
}

function readJson(raw) {
  try { return JSON.parse(raw) }
  catch { throw new Error('Invalid JSON.') }
}

function checkProfile(profile, data, flags) {
  if (profile.d1) {
    if (!isD1OAuthGrant(data, profile.name))
      throw Object.assign(new Error('Expected a read-only D1 grant.'), { code: 'D1_PERMISSIONS' })
    return
  }
  if (!data || data.profile !== profile.name || (profile.name && !accountId(data.account_id)))
    throw new Error(`Wrong or unbound Cloudflare profile. Run: ${loginHint(profile)}`)
  checkScopes(profile, data.scope)
  if (profile.name && flags.account && flags.account !== data.account_id)
    throw new Error('This account does not match the selected Cloudflare profile.')
}

function loadGrant(profile, flags) {
  const raw = process.env.CLOUDFLARE_MCP_OAUTH
  if (!raw) throw new Error(`Not signed in. Run: ${loginHint(profile)}`)
  const grant = readJson(raw)
  checkProfile(profile, grant, flags)
  return grant
}

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    delete env.CLOUDFLARE_MCP_OAUTH
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], env })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('Could not access the Aico login.'))))
    child.stdin.end(input)
  })
}

async function saveGrant(profile, grant, exists) {
  checkProfile(profile, grant, {})
  const aico = process.env.AICO_BIN || 'aico'
  const args = exists
    ? ['logins', 'rotate', profile.login]
    : ['logins', 'set', profile.login, '--kind', 'tool login', '--notes', `Cloudflare MCP OAuth grant for ${profile.name || 'personal use'}`]
  await run(aico, args, JSON.stringify(grant))
}

// ---- OAuth ---------------------------------------------------------------------------------

async function json(url, init) {
  const res = await fetch(url, { ...init, redirect: 'error' })
  if (!res.ok) throw new Error(`Cloudflare authorization failed (HTTP ${res.status})`)
  return readJson(await res.text())
}

const metadata = () => json(`${origin()}/.well-known/oauth-authorization-server`)

async function tokenRequest(meta, params) {
  return json(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params),
  })
}

function grantFrom(tokens, previous) {
  if (!tokens.access_token) throw new Error('Cloudflare did not return a grant.')
  return {
    ...previous,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token === undefined ? previous.refresh_token : tokens.refresh_token,
    expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    scope: tokens.scope === undefined ? previous.scope : tokens.scope,
  }
}

function exchange(profile, pending, code) {
  return locked(profile, () => exchangeLocked(profile, pending, code))
}

async function exchangeCode(profile, pending, code, meta) {
  const tokens = await tokenRequest(meta, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirect_uri,
    client_id: pending.client_id,
    code_verifier: pending.verifier,
    resource: mcpUrl(profile),
  })
  const grant = grantFrom(tokens, {
    profile: profile.name,
    client_id: pending.client_id,
    account_id: pending.account_id,
    scope: pending.scope,
    ...(profile.d1 ? { database_id: pending.database_id } : {}),
  })
  checkProfile(profile, grant, {})
  if (profile.name) {
    try {
      await verifyAccount(profile, grant)
    } catch (error) {
      if (!profile.d1) throw error
      throw Object.assign(new Error('Could not verify access to only the requested account.'), { code: 'D1_ACCOUNT' })
    }
  }
  return grant
}

async function exchangeLocked(profile, pending, code) {
  const grant = await exchangeCode(profile, pending, code, await metadata())
  const exists = await run(process.env.AICO_BIN || 'aico', ['logins', 'show', profile.login], '').then(
    () => true,
    () => false,
  )
  const path = pendingFile(profile)
  if (!existsSync(path) || readJson(readFileSync(path, 'utf8')).state !== pending.state)
    throw new Error('This Cloudflare sign-in was already completed or replaced.')
  await saveGrant(profile, grant, exists)
  rmSync(path, { force: true })
  return grant
}

export function callbackUrl(req, redirect, state) {
  if (req.method !== 'GET' || req.headers.host !== new URL(redirect).host ||
      !req.url?.startsWith('/callback?')) return null
  const url = URL.parse(req.url, redirect)
  if (!url || url.searchParams.get('state') !== state ||
      (!url.searchParams.get('code') && !url.searchParams.get('error'))) return null
  return url.href
}

function codeFromUrl(pending, urlText) {
  const url = URL.parse(urlText)
  if (!url || url.origin + url.pathname !== pending.redirect_uri)
    throw new Error('The callback does not match this Cloudflare sign-in.')
  if (url.searchParams.get('state') !== pending.state) throw new Error('State mismatch')
  const err = url.searchParams.get('error')
  if (err) throw new Error('Cloudflare refused the sign-in.')
  const code = url.searchParams.get('code')
  if (!code) throw new Error('No authorization code in the URL')
  return code
}

async function registerClient(meta, client_name, redirect_uri, scope, resource, state) {
  const reg = await json(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name,
      redirect_uris: [redirect_uri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    }),
  })
  if (!opaque(reg?.client_id)) throw new Error('Cloudflare did not register a client.')
  const verifier = b64url(randomBytes(48))
  const auth = new URL(meta.authorization_endpoint)
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri,
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
    state,
    scope,
    resource,
  }))
    auth.searchParams.set(k, v)
  return { url: auth.href, pending: { client_id: reg.client_id, redirect_uri, verifier, state, scope } }
}

// The hub keeps the PKCE verifier and binding in memory, consumes the state
// once on callback, and stores the resulting grant directly in the local login.
export async function beginD1Consent({ profile, account, database, redirect }) {
  d1Profile(profile)
  const callback = URL.parse(redirect)
  if (!d1Binding(account, database) || callback?.protocol !== 'https:' ||
      callback.origin + callback.pathname !== redirect)
    throw new Error('Invalid D1 reader or callback.')
  const meta = profiles.d1OAuth
  const client = `Aico D1 reader (${profile})`
  const { url, pending } = await registerClient(meta, client, redirect, meta.scope, DEFAULT_MCP_URL, b64url(randomBytes(32)))
  return { url, pending: { ...pending, profile, account_id: account, database_id: database } }
}

export async function finishD1Consent(pending, code) {
  const profile = d1Profile(pending?.profile)
  if (!d1Binding(pending.account_id, pending.database_id) || pending.scope !== profiles.d1OAuth.scope ||
      ![pending.client_id, pending.verifier, pending.state, code].every(opaque))
    throw new Error('Invalid D1 consent.')
  const grant = await exchangeCode(profile, pending, code, profiles.d1OAuth)
  return JSON.stringify(grant)
}

async function login(profile, flags) {
  if (profile.name && !flags.account) throw new Error(`The named profile requires --account ID. Run: ${loginHint(profile)}`)
  const scope = flags.scopes || profile.scopes
  checkScopes(profile, scope)
  const meta = await metadata()
  const state = b64url(randomBytes(32))
  let finish
  const done = new Promise((resolve, reject) => {
    finish = { resolve, reject }
  })
  const server = createServer((req, res) => {
    const url = callbackUrl(req, redirect_uri, state)
    if (!url) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('Aico received the response. Check the terminal for the sign-in result.')
    finish.resolve(url)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const redirect_uri = `http://127.0.0.1:${server.address().port}/callback`
  const client = profile.name ? `Aico st cloudflare (${profile.name})` : 'Aico st cloudflare'
  const consent = await registerClient(meta, client, redirect_uri, scope, mcpUrl(), state)
  const pending = { ...consent.pending, profile: profile.name, account_id: flags.account }
  writeFileSync(pendingFile(profile), JSON.stringify(pending), { mode: 0o600 })
  chmodSync(pendingFile(profile), 0o600)
  const instruction = profile.name ? `Select only the ${profile.label} account and approve the read permissions.` : 'Approve in your browser.'
  process.stdout.write(`${instruction}\n${consent.url}\n\nWaiting for approval (Ctrl-C to stop)...\n`)
  const timer = setTimeout(() => finish.reject(new Error('No approval within 60 minutes')), 3600_000)
  try {
    const url = await done
    await exchange(profile, pending, codeFromUrl(pending, url))
    process.stdout.write(`Signed in. Grant saved as the Aico login ${profile.login}.\n`)
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

async function finishLogin(profile, flags, urlText, readInput) {
  if (profile.name && urlText !== '-') throw new Error('Use finish - with the callback on standard input.')
  if (!urlText) throw new Error('Usage: st cloudflare finish - (read the callback on standard input)')
  if (!existsSync(pendingFile(profile))) throw new Error(`No login in progress. Run: ${loginHint(profile)}`)
  const pending = readJson(readFileSync(pendingFile(profile), 'utf8'))
  checkProfile(profile, pending, flags)
  if (urlText === '-') urlText = readInput().trim()
  await exchange(profile, pending, codeFromUrl(pending, urlText))
  process.stdout.write(`Signed in. Grant saved as the Aico login ${profile.login}.\n`)
}

// ---- MCP client ----------------------------------------------------------------------------

async function accessToken(state) {
  const grant = state.grant
  if (grant.access_token && grant.expires_at - Date.now() > 60_000 && !state.forceRefresh) return grant.access_token
  if (!grant.refresh_token || state.verifying) throw new Error(`The grant expired. Run: ${loginHint(state.profile)}`)
  if (state.profile.d1 && (state.refreshed || !state.refresh)) throw new Error('Cannot refresh D1 grant.')
  const meta = state.profile.d1 ? profiles.d1OAuth : await metadata()
  const tokens = await tokenRequest(meta, {
    grant_type: 'refresh_token',
    refresh_token: grant.refresh_token,
    client_id: grant.client_id,
    resource: mcpUrl(state.profile),
  }).catch((e) => {
    throw new Error(`${e.message}. Run: ${loginHint(state.profile)}`)
  })
  const refreshed = grantFrom(tokens, grant)
  checkProfile(state.profile, refreshed, {})
  if (state.profile.name) await verifyAccount(state.profile, refreshed)
  state.grant = refreshed
  state.forceRefresh = false
  state.refreshed = true
  if (state.refresh) await state.refresh(JSON.stringify(state.grant))
  else await saveGrant(state.profile, state.grant, true).catch(() => {
    process.stderr.write('Warning: could not save the refreshed grant.\n')
  })
  return state.grant.access_token
}

async function rpc(state, method, params, id) {
  const d1 = state.profile.d1 && !state.verifying
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(state).catch((error) => {
      if (d1) throw d1Failure('refresh')
      throw error
    })
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    }
    if (state.session) headers['mcp-session-id'] = state.session
    const res = await fetch(mcpUrl(state.profile), {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }),
    })
    if (res.status === 401 && attempt === 0) {
      state.forceRefresh = true
      continue
    }
    const text = await res.text()
    if (d1 && !res.ok) throw d1Failure(providerFailureStage(String(res.status), 'transport'))
    if (res.status === 403) {
      throw new Error(`Cloudflare says the grant lacks a permission. Run: ${loginHint(state.profile)}`)
    }
    if (!res.ok) throw new Error(`Cloudflare MCP failed (HTTP ${res.status}).`)
    if (id === undefined) return undefined
    state.session = res.headers.get('mcp-session-id') || state.session
    let msg
    try { msg = parseRpc(text, res.headers.get('content-type'), id) }
    catch (error) {
      if (d1) throw d1Failure('protocol')
      throw error
    }
    if (d1 && !msg?.result) throw d1Failure(providerFailureStage(msg?.error?.message, 'protocol'))
    if (msg.error) throw providerFailure(msg.error, 'MCP protocol')
    return msg.result
  }
  throw new Error(`Cloudflare refused the grant. Run: ${loginHint(state.profile)}`)
}

async function connect(profile, grant, verifying = false, refresh) {
  const state = { profile, grant, verifying, refresh }
  await rpc(state, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'st-cloudflare', version: '1' },
  }, 1)
  await rpc(state, 'notifications/initialized', {})
  return state
}

const textOf = (result) => (result.content || []).map((c) => c.text ?? '').join('\n')

// Never copy provider diagnostics, which can include the request or a stack.
function providerFailure(value, category) {
  const codes = Array.isArray(value?.errors) ? value.errors.map((e) => e?.code) : [value?.code]
  const code = codes.find((n) => profiles.providerErrorCodes.includes(n))
  return new Error(`Cloudflare ${category} failed${code ? ` (code ${code})` : ''}.`)
}

async function callTool(state, name, args) {
  const result = await rpc(state, 'tools/call', { name, arguments: args }, 2)
  if (state.profile.d1 && !state.verifying) {
    if (result.truncated === true || result._meta?.truncated === true) throw d1Failure('size')
    if (!Array.isArray(result.content)) throw d1Failure('protocol')
    if (result.isError) throw d1Failure(providerFailureStage(textOf(result), 'tool'))
  }
  if (result.isError) {
    const text = textOf(result)
    let details = result.structuredContent
    try { details ??= JSON.parse(text) } catch { /* Unstructured errors stay private. */ }
    const category = /insufficient_scope|missing (?:permission|scope)|forbidden|\b403\b/i.test(text) ? 'permission check' :
      /authentication|unauthorized|\b401\b/i.test(text) ? 'authentication' :
      /rate limit|\b429\b/i.test(text) ? 'rate limit check' : 'MCP tool request'
    if (!details) {
      const match = /\bcode["']?\s*[:=]\s*(\d+)\b/i.exec(text)
      if (match) details = { code: Number(match[1]) }
    }
    throw providerFailure(details, category)
  }
  return result
}

// The MCP account selector alone is not proof that the grant excludes other
// accounts. Ask for two, without an account filter, before storing the grant.
async function verifyAccount(profile, grant) {
  const state = await connect(profile, grant, true)
  const result = await callTool(state, 'execute', {
    code: requestCode({path: '/accounts?per_page=2'}),
    account_id: grant.account_id,
    truncate: false,
  })
  const response = readJson(textOf(result))
  const info = response.result_info ?? {}
  if (response.success !== true || (response.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length)) ||
      !Array.isArray(response.result) || response.result.length !== 1 ||
      response.result[0]?.id !== grant.account_id || (info.total_count ?? 1) !== 1 ||
      (info.count ?? 1) !== 1 || (info.total_pages ?? 1) !== 1 || (info.page ?? 1) !== 1 ||
      (info.total_count == null && info.total_pages == null && (info.per_page ?? 2) < 2))
    throw new Error('Choose only the requested Cloudflare account. No grant was saved.')
}

function readerOutput(reader, output, ...grants) {
  for (const grant of grants)
    for (const secret of [grant.access_token, grant.refresh_token])
      if (secret && (output.includes(secret) || output.includes(JSON.stringify(secret).slice(1, -1))))
        throw (grant.database_id ? d1Failure('output') : new Error('Unsafe Cloudflare response.'))
  return reader.output(output + '\n')
}

async function readD1(profile, database, readInput, reader) {
  const login = projectLogin(profile.name, profile.login)
  const value = reader.load(login, database)
  let grant
  try { grant = readJson(value) } catch { throw d1Failure('grant') }
  if (grant?.profile !== profile.name) throw d1Failure('grant')
  const rest = Object.hasOwn(grant, 'api_token')
  if (rest ? ('access_token' in grant || 'refresh_token' in grant || 'scope' in grant)
    : !isD1OAuthGrant(grant, profile.name)) throw d1Failure('grant')

  // Validate the target and SELECT before connecting or rotating a grant.
  let current = grant
  const execute = async (request) => {
    const state = await connect(profile, grant, false, (value) => reader.refresh(login, value))
    const result = await callTool(state, 'execute', {
      account_id: grant.account_id, truncate: false, code: requestCode(request),
    })
    current = state.grant
    const text = textOf(result)
    try { return readJson(text) }
    catch { throw d1Failure(/truncat|too large/i.test(text) ? 'size' : 'json') }
  }
  const output = await queryD1(profiles.d1Api, grant, database, await readInput(), rest ? undefined : execute)
  return readerOutput(reader, output, grant, current)
}

// Only exact collection GETs. Filter even --raw and api GET results so a new
// provider field (e.g. bindings) cannot accidentally widen project output.
const metadataLists = {
  workers: { suffix: '/workers/workers', scope: 'workers-scripts.metadata_read', fields: ['id', 'name', 'created_on', 'updated_on'] },
  'worker-scripts': { suffix: '/workers/scripts', scope: 'workers-scripts.metadata_read', fields: ['id', 'created_on', 'modified_on', 'compatibility_date'] },
  'worker-domains': { suffix: '/workers/domains', scope: 'workers-scripts.metadata_read', fields: ['id', 'service', 'hostname', 'zone_id', 'enabled', 'previews_enabled', 'environment'] },
  'worker-routes': { suffix: '/workers/routes', scope: 'workers-routes.read', fields: ['id', 'pattern', 'script'], zone: true },
  'r2-buckets': { suffix: '/r2/buckets', scope: 'workers-r2.metadata_read', fields: ['name', 'creation_date', 'location', 'jurisdiction', 'storage_class'], buckets: true },
}

function metadataList(account, route) {
  return Object.values(metadataLists).find((spec) => spec.zone
    ? /^\/zones\/[0-9a-f]{32}\/workers\/routes$/i.test(route)
    : route === `/accounts/${account}${spec.suffix}`)
}

function metadataPage(response, spec) {
  const rows = spec.buckets ? response.result?.buckets : response.result
  if (response.success !== true || !Array.isArray(rows)) throw providerFailure(response, 'metadata read')
  const pick = (row, keys) => Object.fromEntries(keys
    .filter((k) => ['string', 'number', 'boolean'].includes(typeof row?.[k])).map((k) => [k, row[k]]))
  const records = rows.map((row) => pick(row, spec.fields))
  const info = pick(response.result_info, ['cursor', 'page', 'per_page', 'count', 'total_count', 'total_pages'])
  return { success: true, result: spec.buckets ? { buckets: records } : records, result_info: info }
}

/** Write-capable and arbitrary-code tools remain on the personal profile. */
function scopedPath(account, {method = 'GET', path, body}) {
  if (method !== 'GET' || body !== undefined)
    throw new Error('The selected profile supports read-only GET requests.')
  const [route, query] = path.split(/\?(.*)/s)
  const suffix = route.slice(`/accounts/${account}`.length)
  const allowedAccount = route.startsWith(`/accounts/${account}`) &&
    /^(?:\/(?:cfd_tunnel|access\/(?:apps|policies|groups))(?:\/[\da-f-]+)?)?$/i.test(suffix)
  const allowedZone = /^\/zones(?:\/[\da-f]{32}(?:\/dns_records(?:\/[\da-f]{32})?)?)?$/i.test(route)
  const list = metadataList(account, route)
  if (!accountId(account) || (!allowedAccount && !allowedZone && !list) || path.includes('#'))
    throw new Error('Use the selected account’s metadata, DNS, Access or tunnel read endpoints.')
  const params = new URLSearchParams(query)
  if (list) {
    for (const [key, value] of params) {
      if ((list.buckets && key === 'cursor') || (['page', 'per_page'].includes(key) && /^\d+$/.test(value))) continue
      throw new Error('Only pagination is supported on metadata lists.')
    }
  }
  for (const [key, value] of params)
    if (/^account/i.test(key) && (key !== 'account.id' || value !== account))
      throw new Error('This request does not match the selected Cloudflare account.')
  if (route === '/zones') params.set('account.id', account)
  return route + (params.size ? `?${params}` : '')
}

async function api(state, flags, request) {
  const account = flags.account || state.grant.account_id
  if (state.profile.name) request = { ...request, path: scopedPath(account, request) }
  const list = state.profile.name && metadataList(account, request.path.split('?')[0])
  if (list && !state.grant.scope.split(/\s+/).includes(list.scope))
    throw new Error(`The ${state.profile.label} grant needs owner consent for ${list.scope}.`)
  const args = { code: requestCode(request), truncate: false }
  if (account) args.account_id = account
  const out = textOf(await callTool(state, 'execute', args))
  if (state.profile.name) {
    const response = readJson(out)
    if (response?.success !== true || response?.errors?.length) throw providerFailure(response, 'API request')
    if (list) return JSON.stringify(metadataPage(response, list), null, flags.raw ? 0 : 2)
  }
  try {
    return flags.raw ? out : JSON.stringify(JSON.parse(out), null, 2)
  } catch {
    return out
  }
}

function accountOr(state, flags) {
  const account = flags.account || state.grant.account_id
  if (!account) throw new Error('No account. Pass --account ID, or sign in with: st cloudflare login --account ID')
  return account
}

async function zoneId(state, flags, name) {
  const found = readJson(
    await api(state, { ...flags, raw: true }, { path: `/zones?name=${encodeURIComponent(name)}`, project: projections.zones }),
  )
  const zone = found.zones?.find((item) => item.name?.toLowerCase() === name.toLowerCase())
  if (!zone) throw new Error(`No zone named ${name} visible to this grant`)
  if (state.profile.name && !accountId(zone.id)) throw new Error('Cloudflare returned an invalid zone ID.')
  return zone.id
}

async function verifyZone(state, flags, path) {
  const id = /^\/zones\/([a-f\d]{32})(?:[/?]|$)/i.exec(path)?.[1]
  if (!id) return
  const zone = readJson(await api(state, { ...flags, raw: true }, {
    path: `/zones/${id}`,
    project: '(r) => ({ id: r.result?.id, account: r.result?.account?.id, success: r.success })',
  }))
  if (!zone.success || zone.id !== id || zone.account !== state.grant.account_id)
    throw new Error('This zone does not belong to the selected account.')
}

// The CLI supplies only the proposed difference. No credential, request ID,
// requester, arbitrary body or MCP program is accepted on the write path.
async function changeDns(profile, flags, rest) {
  const required = ['profile', 'account', 'zone', 'name', 'from', 'to']
  if (!profile.name || rest.length || Object.keys(flags).length !== required.length || required.some((k) => !flags[k]))
    throw new Error('Use dns-change --profile NAME --account ID --zone DOMAIN --name FQDN --from OLD --to NEW.')
  const socket = createConnection(process.env.AICO_GRANTS_SOCKET || profiles.grantSocket)
  const lines = createInterface({ input: socket })
  try {
    socket.write(JSON.stringify({ op: 'cloudflare-dns', ...flags }) + '\n')
    for await (const line of lines) {
      const reply = readJson(line)
      if (reply.error) throw new Error(reply.error)
      if (reply.state === 'pending' && /^[a-f0-9]{32}$/.test(reply.id)) {
        process.stdout.write(`Waiting for Aico approval (${reply.id}). Keep this command running.\n`)
      } else if (reply.state === 'changed') {
        process.stdout.write('Cloudflare CNAME changed and verified.\n')
        return
      } else if (['revoked', 'denied', 'expired'].includes(reply.state)) {
        throw new Error(`DNS change ${reply.state}. No write sent.`)
      } else break
    }
    throw new Error('No confirmation from Aico. Check the record before another change.')
  } finally {
    lines.close()
    socket.destroy()
  }
}

const HELP = `Usage: st cloudflare <command> [--profile ${profiles.named.map((p) => p.name).join('|')}]
  login [--account ID] [--scopes "A B"]  one-time OAuth in your browser
  finish -                               read the callback URL from standard input if the browser could not reach this host
  status                                 who the grant is, scopes, expiry (no secrets)
  tunnels [--account ID]                 list Cloudflare Tunnels (read-only)
  access-apps [--account ID]             list Access apps and their policies (read-only)
  access-policies [--account ID]         list reusable Access policies (read-only)
  zones                                  list zones
  workers | worker-scripts | r2-buckets  project metadata page (requires --profile)
  d1-read --profile NAME --database UUID one SELECT from stdin, private JSON results on stdout
  worker-domains                         project Worker custom domains (requires --profile)
  worker-routes --zone DOMAIN            project routes (requires --profile)
  dns [--zone summitflow.dev] [--type A] [--name host]   list DNS records (read-only)
  dns-change --profile NAME --account ID --zone DOMAIN --name FQDN --from OLD --to NEW
                                         ask Aico for one configured CNAME change and wait
  api METHOD PATH [--json BODY]          any Cloudflare API call, e.g. api GET /accounts/ID/cfd_tunnel
  tools                                  the server's tools (docs, search, execute, whoami)
  call TOOL --json '{"code":"..."}'      raw MCP tool call (search spec.paths, then execute)
Use --raw for compact JSON. Without --profile, commands use the existing personal login.
For a named profile use login --profile NAME --account ID and select only that account.
Use the same --profile with every command. DNS requires --zone DOMAIN.
This profile allows metadata, DNS, Access and tunnel reads. Use api GET instead of raw execute.`

export async function main(argv, launch = false, readInput = () => readFileSync(0, 'utf8'), reader) {
  const { _: [cmd, ...rest], flags, profile } = parseArgs(argv)
  if (!cmd || cmd === 'help' || flags.help) return process.stdout.write(`${HELP}\n`)
  if (profile.name && mcpUrl() !== DEFAULT_MCP_URL)
    throw new Error('The named profile requires the official Cloudflare MCP server.')
  if (flags.database && cmd !== 'd1-read') throw new Error('Use --database only with d1-read.')
  if (cmd === 'd1-read') {
    if (!profile.name || !profile.d1Login || rest.length || !databaseId(flags.database) ||
        Object.keys(flags).some((k) => !['profile', 'database'].includes(k)))
      throw new Error('Use d1-read --profile NAME --database UUID with one SELECT on stdin.')
    if (launch) return projectReader(profile, argv)
    if (!reader) throw new Error('Use the Aico project reader.')
    const d1 = d1Profile(profile.name, reader.job, reader.selectD1?.(profile.name, flags.database))
    return locked(d1, () => readD1(d1, flags.database, readInput, reader))
  }
  const job = process.env.AICO_JOB_KIND
  if (reader || (launch && job && readerProfiles().some((p) => p.job === job))) {
    if (!profile.name || cmd !== 'api' || rest.length !== 2 || rest[0] !== 'GET' ||
        Object.keys(flags).some((k) => !['profile', 'raw'].includes(k)))
      throw new Error('Scheduled Cloudflare metadata requires a named profile and api GET.')
    if (launch) return projectReader(profile, argv)
    const login = projectLogin(profile.name, profile.login)
    return locked(profile, async () => {
      const grant = readJson(reader.load(login))
      checkProfile(profile, grant, flags)
      const path = scopedPath(grant.account_id, { path: rest[1] })
      const state = await connect(profile, grant, false, (value) => reader.refresh(login, value))
      await verifyZone(state, flags, path)
      const output = await api(state, flags, { path })
      return readerOutput(reader, output, grant, state.grant)
    })
  }
  if (cmd === 'dns-change') return changeDns(profile, flags, rest)
  if (flags.from || flags.to) throw new Error('Use --from and --to only with dns-change.')
  if (cmd === 'login') return login(profile, flags)
  if (cmd === 'finish') return finishLogin(profile, flags, rest[0], readInput)
  const list = Object.hasOwn(metadataLists, cmd) && metadataLists[cmd]
  if (list && (!profile.name || rest.length || Object.keys(flags).some((k) =>
    !['raw', 'profile', 'account', ...(list.zone ? ['zone'] : [])].includes(k))))
    throw new Error('Use a named profile and only the documented metadata options.')
  if (profile.name && (cmd === 'dns' || list?.zone) && !flags.zone)
    throw new Error('Use --zone DOMAIN with a named profile.')
  if (profile.name && cmd === 'call' && !['search', 'docs', 'whoami'].includes(rest[0]))
    throw new Error('Use api GET for a scoped read instead of raw execution.')
  if (launch) return locked(profile, () => injected(profile, argv))
  const grant = loadGrant(profile, flags)
  const args = flags.json !== undefined ? readJson(flags.json) : undefined
  const [method, path] = rest
  const request = { method: method?.toUpperCase(), path, body: args }
  if (cmd === 'api') {
    if (!method || !path) throw new Error('Usage: st cloudflare api METHOD PATH [--json BODY]')
    if (profile.name) scopedPath(grant.account_id, request)
  }
  if (profile.name && cmd === 'call' && args?.account_id !== undefined && args.account_id !== grant.account_id)
    throw new Error('This request does not match the selected Cloudflare account.')
  const state = await connect(profile, grant)
  const print = (s) => process.stdout.write(`${s}\n`)
  if (cmd === 'tools') {
    const { tools } = await rpc(state, 'tools/list', {}, 3)
    return print(tools.map((t) => `${t.name}: ${String(t.description).split('\n')[0]}`).join('\n'))
  }
  if (cmd === 'status') {
    const g = state.grant
    const who = textOf(await callTool(state, 'whoami', {}))
    const selected = profile.name ? `profile: ${profile.name}\n` : ''
    return print(`${selected}${who}\nscopes: ${g.scope}\naccount: ${g.account_id || '(not set)'}\naccess token expires: ${new Date(g.expires_at).toISOString()}`)
  }
  if (cmd === 'call') {
    if (!rest[0]) throw new Error('Usage: st cloudflare call TOOL --json ARGS')
    return print(textOf(await callTool(state, rest[0], args ?? {})))
  }
  if (cmd === 'api') {
    if (profile.name) await verifyZone(state, flags, path)
    return print(await api(state, flags, request))
  }
  if (list) {
    let root = `/accounts/${accountOr(state, flags)}`
    if (list.zone) {
      root = `/zones/${await zoneId(state, flags, flags.zone)}`
      await verifyZone(state, flags, root)
    }
    return print(await api(state, flags, { path: root + list.suffix }))
  }
  if (cmd === 'tunnels')
    return print(await api(state, flags, { path: `/accounts/${accountOr(state, flags)}/cfd_tunnel?is_deleted=false&per_page=100`, project: projections.tunnels }))
  if (cmd === 'access-apps')
    return print(await api(state, flags, { path: `/accounts/${accountOr(state, flags)}/access/apps?per_page=100`, project: projections.apps }))
  if (cmd === 'access-policies')
    return print(await api(state, flags, { path: `/accounts/${accountOr(state, flags)}/access/policies?per_page=100`, project: projections.policies }))
  if (cmd === 'zones')
    return print(await api(state, flags, { path: `/zones?per_page=50${state.grant.account_id || flags.account ? `&account.id=${accountOr(state, flags)}` : ''}`, project: projections.zones }))
  if (cmd === 'dns') {
    const id = await zoneId(state, flags, flags.zone || 'summitflow.dev')
    const query = new URLSearchParams({ per_page: '500' })
    if (flags.type) query.set('type', flags.type)
    if (flags.name) query.set('name', flags.name)
    return print(await api(state, flags, { path: `/zones/${id}/dns_records?${query}`, project: projections.dns }))
  }
  throw new Error(`Unknown command.\n${HELP}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const launch = process.argv[2] === '--launcher'
  main(process.argv.slice(launch ? 3 : 2), launch).then(
    (result) => process.exit(typeof result === 'number' ? result : 0),
    (e) => {
      process.stderr.write(`st cloudflare: ${e.message}\n`)
      process.exit(1)
    },
  )
}

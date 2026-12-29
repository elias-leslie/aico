import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain ESM script, no types
import * as cf from '../../../native/cloudflare/cloudflare.mjs'

describe('st cloudflare', () => {
  it('derives the RFC 7636 S256 challenge', () => {
    expect(cf.challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    )
  })

  it('reads the reply for the request id from JSON or an event stream', () => {
    const msg = { jsonrpc: '2.0', id: 2, result: { ok: true } }
    expect(cf.parseRpc(JSON.stringify(msg), 'application/json', 2)).toEqual(msg)
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`
    expect(cf.parseRpc(sse, 'text/event-stream', 2)).toEqual(msg)
    expect(() => cf.parseRpc(sse, 'text/event-stream', 9)).toThrow('No reply')
    expect(() => cf.parseRpc('invalid remote reply', 'application/json', 9)).toThrow(
      /^Invalid JSON\.$/,
    )
    expect(() => cf.parseRpc('data: invalid remote reply', 'text/event-stream', 9)).toThrow(
      /^Invalid JSON\.$/,
    )
  })

  it('builds execute code that quotes the path and projects server side', () => {
    const code = cf.requestCode({ path: '/zones?name=a"b', project: cf.projections.zones })
    expect(code).toContain('cloudflare.request({ method: "GET", path: "/zones?name=a\\"b" })')
    expect(code).toContain('return (')
    expect(cf.requestCode({ method: 'POST', path: '/x', body: { a: 1 } })).toContain(
      'body: {"a":1}',
    )
  })

  it('requests only DNS, Access and Tunnel scopes plus read basics', () => {
    const scopes = cf.DEFAULT_SCOPES.split(' ')
    expect(scopes).toEqual(
      expect.arrayContaining(['dns.write', 'access-app.write', 'argotunnel.write']),
    )
    expect(scopes.some((s: string) => /^(zone\.write|account\.write|workers|r2|d1)/.test(s))).toBe(
      false,
    )
  })
})

describe('Cloudflare profiles', () => {
  const profile = ['--profile', 'seeyousunday']
  const personal = 'cloudflare-mcp-oauth'
  const named = personal + '-seeyousunday'
  const account = '1'.repeat(32)
  const other = '2'.repeat(32)
  const zone = '3'.repeat(32)
  const database = '11111111-2222-3333-4444-555555555555'
  const issuer = 'https://mcp.cloudflare.com'
  const scope = 'offline_access account:read d1.read'
  const target = {
    account,
    database,
    profile: 'seeyousunday',
    redirect: 'https://hub.example/api/logins/cloudflare/callback',
  }
  const d1 = {
    name: 'cloudflare-d1-read-seeyousunday',
    project: target.profile,
    job: 'seeyousunday-d1',
    d1: true,
  }
  const grant = {
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    profile: target.profile,
    account_id: account,
    database_id: database,
    client_id: 'public-client',
    scope,
    expires_at: 0,
  }
  const rotated = {
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    expires_in: 3600,
  }
  const data = {
    success: true,
    results: [{ value: 'fixture' }],
    meta: { rows_written: 0, changed_db: false },
  }
  const query = ['d1-read', ...profile, '--database', database]
  const launch = fileURLToPath(new URL('../../../native/cloudflare/st-cloudflare', import.meta.url))
  const saved = {
    profile: 'seeyousunday',
    account_id: account,
    scope: 'account:read dns.read',
    access_token: 'synthetic',
    expires_at: 0,
    refresh_token: 'synthetic',
  }
  let dir: string, aico: string, calls: string, pending: string
  const executions: { account_id: string; code: string }[] = []
  let accounts: unknown
  let zoneAccount: string
  let page: unknown
  let toolError: string
  const mocked = vi.fn(async (url: string, init: RequestInit) => {
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
    if (url === `${issuer}/register`) return json({ client_id: grant.client_id })
    if (url === `${issuer}/token`) return json(rotated)
    if (url.endsWith('/.well-known/oauth-authorization-server'))
      return json({ token_endpoint: 'https://oauth.invalid/token' })
    if (url === 'https://oauth.invalid/token')
      return json({ access_token: 'synthetic', expires_in: 3600 })
    const { method, params, id } = JSON.parse(String(init.body))
    if (method !== 'tools/call') return json({ id, result: {} })
    if (toolError) return json({ id, result: { isError: true, content: [{ text: toolError }] } })
    const args = params.arguments
    if (params.name === 'execute') executions.push(args)
    const value = args.code?.includes('/accounts?')
      ? accounts
      : args.code?.includes('/zones?')
        ? { success: true, zones: [{ name: 'unit.example', id: zone }] }
        : args.code?.includes('r.result?.account?.id')
          ? { success: true, id: zone, account: zoneAccount }
          : page
    return json({ id, result: { content: [{ text: JSON.stringify(value) }] } })
  })
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cf-profile-'))
    calls = join(dir, 'actions')
    aico = join(dir, 'fake-aico')
    pending = join(dir, 'st-cloudflare-login-seeyousunday.json')
    // Record only the selected login name. Never echo arguments, input or environment.
    writeFileSync(
      aico,
      `#!/usr/bin/env bash
set -eu
test "$1" = logins
test -z "${'${CLOUDFLARE_MCP_OAUTH:-}'}"
case "$2" in
run) test "$3" = --with; echo "${'${4%=*}'}" >> "$XDG_RUNTIME_DIR/actions" ;;
show) exit 1 ;;
set|rotate) cat >/dev/null; echo "$2 $3" >> "$XDG_RUNTIME_DIR/actions" ;;
*) exit 1 ;;
esac
`,
      { mode: 0o700 },
    )
    vi.stubEnv('AICO_BIN', aico)
    vi.stubEnv('XDG_RUNTIME_DIR', dir)
    vi.stubEnv('CLOUDFLARE_MCP_URL', undefined)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', undefined)
    vi.stubGlobal('fetch', mocked)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    executions.length = 0
    zoneAccount = account
    page = { success: true }
    toolError = ''
    vi.stubEnv('HOME', dir)
    accounts = { success: true, result: [{ id: account }], result_info: { count: 1, per_page: 2 } }
    mocked.mockClear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  it('launches the one selected login, whether the flag comes first or last', () => {
    const run = (...args: string[]) =>
      spawnSync(launch, args, {
        env: {
          PATH: '/usr/bin:/bin',
          HOME: dir,
          AICO_NODE: process.execPath,
          AICO_BIN: aico,
          XDG_RUNTIME_DIR: dir,
          CLOUDFLARE_MCP_OAUTH: 'must not inherit',
        },
      }).status
    expect(run('status')).toBe(0)
    expect(run(...profile, 'tunnels')).toBe(0)
    expect(run('zones', '--profile=seeyousunday')).toBe(0)
    expect(run('status', '--profile', 'other')).not.toBe(0)
    expect(run('status', '--profile=')).not.toBe(0)
    expect(run('status', '--profile', '--raw')).not.toBe(0)
    expect(run('status', '--raw=--profile', 'seeyousunday')).not.toBe(0)
    expect(run('status', ...profile, ...profile)).not.toBe(0)
    expect(run('login', ...profile)).not.toBe(0)
    expect(run('dns', ...profile)).not.toBe(0)
    expect(run('status', '--account', 'invalid')).not.toBe(0)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([personal, named, named])
  })

  it.each(['elias', 'nate', 'hunt'])(
    'resolves only an intact %s development pair from the approved inventory',
    (name) => {
      const worker = 'seeyousunday-development-' + name
      const db = '11111111-2222-3333-4444-555555555555'
      const national = '11111111-2222-3333-4444-666666666666'
      const databases = [
        { name: worker + '-accounts', uuid: db },
        { name: worker + '-directory', uuid: national },
      ]
      const catalog = { workers: [worker], databases, development: { [name]: { db, national } } }
      expect(cf.developmentBindings('seeyousunday', catalog)).toEqual(
        new Map(databases.map((d) => [d.name, d.uuid])),
      )
      expect(cf.developmentBindings('other', catalog).size).toBe(0)
      expect(
        cf.developmentBindings('seeyousunday', { ...catalog, databases: databases.slice(1) }).size,
      ).toBe(0)
      expect(
        cf.developmentBindings('seeyousunday', {
          ...catalog,
          databases: [...databases, { name: 'other', uuid: db }],
        }).size,
      ).toBe(0)
      for (const { name } of databases)
        expect(cf.projectLogin('seeyousunday', 'cloudflare-d1-backup-' + name)).toMatchObject({
          selector: name,
          d1: true,
          backupOnly: true,
          job: 'seeyousunday-d1',
        })
    },
  )

  it('selects only Hunt’s current master alongside his registered development pair', () => {
    const worker = 'seeyousunday-development-hunt'
    const selector = worker + '-master'
    const national = '22222222-2222-3333-4444-666666666666'
    const id = 'aaaaaaaa-2222-3333-4444-777777777777'
    const pair = { db: database, national }
    const entry = { ...pair, master: { id } }
    const databases = [
      { name: worker + '-accounts', uuid: database },
      { name: worker + '-directory', uuid: national },
      { name: selector, uuid: id },
    ]
    const catalog = { workers: { [worker]: {} }, databases, development: { hunt: entry } }
    const login = 'cloudflare-d1-backup-' + selector
    expect(cf.projectLogin('seeyousunday', login)).toMatchObject({
      job: 'seeyousunday-d1',
      selector,
      backupOnly: true,
      d1: true,
    })
    expect(cf.developmentBindings('seeyousunday', catalog)).toEqual(
      new Map(databases.map((d) => [d.name, d.uuid])),
    )
    for (const target of ['nate', 'elias']) {
      expect(() => cf.projectLogin('seeyousunday', login.replace('hunt', target))).toThrow()
      const other = JSON.parse(JSON.stringify(catalog).replaceAll('hunt', target))
      expect(cf.developmentBindings('seeyousunday', other).size).toBe(2)
    }

    // A staged catalog can still introduce an ordinary pair, never the pilot master.
    const empty = { workers: {}, databases: [] }
    expect(cf.developmentBindings('seeyousunday', empty, catalog)).toEqual(
      new Map(databases.slice(0, 2).map((d) => [d.name, d.uuid])),
    )
    for (const change of [
      { workers: [] },
      { databases: databases.slice(1) },
      { databases: databases.slice(0, 2) },
      { databases: [...databases.slice(0, 2), { name: selector + '-other', uuid: id }] },
      { databases: [...databases, { name: 'other', uuid: id.toUpperCase() }] },
      { development: { hunt: pair } },
      { development: { hunt: { ...entry, db: national } } },
      { development: { hunt: { ...pair, master: id } } },
      { development: { hunt: { ...pair, master: { id: national } } } },
      { development: { hunt: { ...pair, master: { id, name: 'other' } } } },
    ]) {
      expect(
        cf.developmentBindings('seeyousunday', { ...catalog, ...change }, catalog).has(selector),
      ).toBe(false)
    }
  })

  it('accepts only a distinct Hunt migration and cannot stage a replacement or change its sources', () => {
    const worker = 'seeyousunday-development-hunt'
    const selector = worker + '-migration'
    const uuid = (n: number) => `aaaaaaaa-0000-0000-0000-00000000000${n}`
    const databases = ['accounts', 'directory', 'master'].map((suffix, i) => ({
      name: worker + '-' + suffix,
      uuid: uuid(i),
    }))
    const hunt = { db: uuid(0), national: uuid(1), master: { id: uuid(2) } }
    const current = { workers: [worker], databases, development: { hunt } }
    const migration = { id: uuid(3), schemaSha256: 'a'.repeat(64), seedSha256: 'b'.repeat(64) }
    const candidate = { name: selector, uuid: migration.id }
    const staged = {
      ...current,
      databases: [...databases, candidate],
      development: { hunt: { ...hunt, migration } },
    }
    const resolve = (live: unknown, stage?: unknown) =>
      cf.developmentBindings('seeyousunday', live, stage)
    const all = new Map(staged.databases.map((d) => [d.name, d.uuid]))
    expect(resolve(current).has(selector)).toBe(false)
    expect(resolve(current, staged)).toEqual(all)
    expect(resolve(staged)).toEqual(all)
    expect(resolve({ workers: [], databases: [] }, staged).has(selector)).toBe(false)
    const login = 'cloudflare-d1-backup-' + selector
    expect(cf.projectLogin('seeyousunday', login)).toMatchObject({
      selector,
      job: 'seeyousunday-d1',
      backupOnly: true,
      d1: true,
    })
    for (const target of ['nate', 'elias']) {
      expect(() => cf.projectLogin('seeyousunday', login.replace('hunt', target))).toThrow()
      expect(resolve(JSON.parse(JSON.stringify(staged).replaceAll('hunt', target))).size).toBe(2)
    }
    for (const change of [
      { workers: [] },
      { databases: [...databases, { ...candidate, name: 'different' }] },
      { databases: [...staged.databases, { name: 'other', uuid: migration.id.toUpperCase() }] },
      { development: { hunt: { ...hunt, migration: { ...migration, name: 'different' } } } },
      { development: { hunt: { ...hunt, migration: { ...migration, id: hunt.master.id } } } },
      {
        development: {
          hunt: { ...hunt, migration: { ...migration, id: migration.id.toUpperCase() } },
        },
      },
    ]) {
      const invalid = { ...staged, ...change }
      expect(resolve(invalid, staged).has(selector)).toBe(false)
      expect(resolve(current, invalid).has(selector)).toBe(false)
    }
    for (const id of [hunt.db, hunt.national, hunt.master.id]) {
      const changed = JSON.parse(JSON.stringify(staged).replaceAll(id, uuid(9)))
      expect(resolve(current, changed).has(selector)).toBe(false)
    }
    for (const change of [
      { development: { hunt: { ...hunt, migration: null } } },
      { databases: [...databases, { name: 'other', uuid: migration.id }] },
      { databases: [...databases, { name: selector, uuid: uuid(7) }] },
    ])
      expect(resolve({ ...current, ...change }, staged).has(selector)).toBe(false)
    const replacement = JSON.parse(JSON.stringify(staged).replaceAll(migration.id, uuid(8)))
    expect(resolve(staged, replacement)).toEqual(all)
    expect(
      resolve(current, {
        ...staged,
        development: { hunt: { ...hunt, migration: { id: uuid(3) } } },
      }).has(selector),
    ).toBe(false)
  })

  it.each(['review', 'production'])('isolates the %s master inventory addition', (target) => {
    const project = 'seeyousunday'
    const key = target + 'Master'
    const selector = project + '-' + target + '-master'
    const directory = project + '-' + target + '-directory'
    const national =
      target === 'review'
        ? 'seeyousunday-review-search-20261216-points'
        : 'seeyousunday-production-search'
    const uuid = (n: number) => `aaaaaaaa-0000-0000-0000-00000000000${n}`
    const databases = [directory, national, 'unrelated'].map((name, i) => ({ name, uuid: uuid(i) }))
    const current = {
      workers: { [directory]: { versions: [1] }, other: {} },
      development: { hunt: { db: uuid(2) } },
      databases,
    }
    const pin = { id: uuid(3), schemaSha256: 'a'.repeat(64), seedSha256: 'b'.repeat(64) }
    const entry = { name: selector, uuid: pin.id }
    const staged = { ...current, databases: [...databases, entry], [key]: pin }
    const resolve = (live: unknown, stage?: unknown) =>
      cf.developmentBindings(project, live, stage).get(selector)
    const login = 'cloudflare-d1-backup-' + selector
    expect(cf.projectLogin(project, login)).toMatchObject({
      selector,
      job: 'seeyousunday-d1',
      d1: true,
      backupOnly: true,
    })
    for (const name of ['migration', 'master-copy'])
      expect(() => cf.projectLogin(project, login.replace('master', name))).toThrow()
    expect(resolve(current)).toBeUndefined()
    expect(resolve(current, staged)).toBe(pin.id)
    expect(resolve(staged)).toBe(pin.id)
    expect(cf.developmentBindings('other', current, staged).size).toBe(0)
    for (const change of [
      { workers: { other: {} } },
      { databases: staged.databases.filter((d) => d.name !== national) },
      { databases: staged.databases.filter((d) => d.name !== directory) },
      { databases: [...databases, { ...entry, name: selector + '-other' }] },
      { databases: [...staged.databases, { name: 'alias', uuid: pin.id.toUpperCase() }] },
      { databases: [...staged.databases, { name: selector, uuid: uuid(8) }] },
      { [key]: { ...pin, id: uuid(1) } },
      { [key]: { ...pin, id: pin.id.toUpperCase() } },
      { [key]: { ...pin, schemaSha256: null } },
      { [key]: { ...pin, seedSha256: 'short' } },
      { [key]: { ...pin, name: 'wrong' } },
    ]) {
      const invalid = { ...staged, ...change }
      expect(resolve(invalid)).toBeUndefined()
      expect(resolve(current, invalid)).toBeUndefined()
    }
    for (const change of [
      { development: {} },
      { workers: { [directory]: { versions: [1] } } },
      { databases: [...databases.slice(0, 2), entry] },
      { databases: [...staged.databases, { name: 'extra', uuid: uuid(8) }] },
      { databases: [{ name: directory, uuid: uuid(8) }, ...staged.databases.slice(1)] },
    ])
      expect(resolve(current, { ...staged, ...change })).toBeUndefined()
    expect(resolve({ ...current, [key]: null }, staged)).toBeUndefined()
    expect(resolve({ ...current, databases: staged.databases }, staged)).toBeUndefined()
    const replacement = JSON.parse(JSON.stringify(staged).replaceAll(pin.id, uuid(7)))
    expect(resolve(staged, replacement)).toBe(pin.id)
  })

  it('keeps production backup-only while Review uses its own master', () => {
    const uuid = (n: number) => 'aaaaaaaa-0000-0000-0000-00000000000' + n
    const pin = (n: number) => ({
      id: uuid(n),
      schemaSha256: 'a'.repeat(64),
      seedSha256: 'b'.repeat(64),
    })
    const review = 'seeyousunday-review-master'
    const production = 'seeyousunday-production-master'
    const workers = ['seeyousunday-review-directory', 'seeyousunday-production-directory']
    const databases = [
      ...workers,
      'seeyousunday-review-search-20261216-points',
      'seeyousunday-production-search',
      review,
    ].map((name, i) => ({ name, uuid: uuid(i) }))
    const current = { workers, databases, reviewMaster: pin(4), reviewActive: 'master' }
    const stage = {
      ...current,
      databases: [...databases, { name: production, uuid: uuid(5) }],
      productionMaster: pin(5),
    }
    const resolve = (live: unknown, staged?: unknown) =>
      cf.developmentBindings('seeyousunday', live, staged)
    expect(resolve(current, stage)).toEqual(
      new Map([
        [review, uuid(4)],
        [production, uuid(5)],
      ]),
    )
    expect(resolve(current, { ...stage, reviewActive: 'pair' })).toEqual(
      new Map([[review, uuid(4)]]),
    )
    for (const change of [
      { productionActive: 'master' },
      { productionActive: null },
      { workers: [...workers, production] },
    ]) {
      expect(resolve({ ...stage, ...change })).toEqual(new Map([[review, uuid(4)]]))
      expect(resolve({ ...current, ...change }, { ...stage, ...change }).has(production)).toBe(
        false,
      )
    }
  })

  it('binds the D1 reader only to a configured project, its own login and a complete target', () => {
    const reader = d1.name
    expect(cf.readerProfiles()).toEqual(
      expect.arrayContaining([cf.projectLogin(target.profile, named), d1]),
    )
    expect(cf.projectLogin('seeyousunday', reader)).toMatchObject({
      d1: true,
      job: 'seeyousunday-d1',
    })
    expect(() => cf.projectLogin('other', reader)).toThrow()
    expect(() => cf.projectLogin('seeyousunday', personal)).toThrow()
    expect(cf.d1Binding(account, database)).toBe(true)
    expect(cf.d1Binding(account, `${database}/query`)).toBe(false)
    expect(cf.d1Binding('invalid', database)).toBe(false)
  })

  it('keeps D1 consent on the official issuer and the verifier and grant on the hub', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_URL', 'https://other.invalid/mcp')
    const { url, pending: attempt } = await cf.beginD1Consent(target)
    const auth = new URL(url)
    expect(auth.origin + auth.pathname).toBe(`${issuer}/authorize`)
    expect(attempt.state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Object.fromEntries(auth.searchParams)).toEqual({
      response_type: 'code',
      client_id: grant.client_id,
      redirect_uri: target.redirect,
      code_challenge: cf.challengeFor(attempt.verifier),
      code_challenge_method: 'S256',
      state: attempt.state,
      scope,
      resource: `${issuer}/mcp`,
    })
    expect(JSON.parse(String(mocked.mock.calls[0][1].body))).toMatchObject({
      redirect_uris: [target.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
      scope,
    })
    const issued = JSON.parse(await cf.finishD1Consent(attempt, 'authorization-code'))
    expect(issued).toEqual({
      ...grant,
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
      expires_at: expect.any(Number),
    })
    expect(cf.isD1OAuthGrant(issued, target.profile)).toBe(true)
    expect(mocked.mock.calls.map(([url]) => url)).toEqual(
      ['register', 'token', 'mcp', 'mcp', 'mcp'].map((path) => `${issuer}/${path}`),
    )
    expect(mocked.mock.calls.every(([, init]) => init.redirect === 'error')).toBe(true)
    expect(Object.fromEntries(mocked.mock.calls[1][1].body as URLSearchParams)).toEqual({
      grant_type: 'authorization_code',
      code: 'authorization-code',
      redirect_uri: target.redirect,
      client_id: grant.client_id,
      code_verifier: attempt.verifier,
      resource: `${issuer}/mcp`,
    })
    expect(executions).toEqual([
      {
        account_id: account,
        truncate: false,
        code: cf.requestCode({ path: '/accounts?per_page=2' }),
      },
    ])
    const next = await cf.beginD1Consent(target)
    expect(next.pending.state).not.toBe(attempt.state)
    expect(next.pending.verifier).not.toBe(attempt.verifier)
    expect(existsSync(calls) || existsSync(pending)).toBe(false)
    expect(process.stdout.write).not.toHaveBeenCalled()
  })

  it('accepts the required Cloudflare User Read baseline on D1 consent and refresh', async () => {
    const returned = 'user:read account:read d1.read offline_access'
    const { pending } = await cf.beginD1Consent(target)
    mocked.mockResolvedValueOnce(Response.json({ ...rotated, scope: returned }))
    const actual = JSON.parse(await cf.finishD1Consent(pending, 'code'))
    expect(actual.scope).toBe(returned)
    const reader = {
      load: () => JSON.stringify({ ...actual, expires_at: 0 }),
      refresh: vi.fn(),
      output: vi.fn(),
    }
    page = { success: true, result: [data] }
    mocked.mockResolvedValueOnce(Response.json({ ...rotated, scope: returned }))
    await cf.main(query, false, () => 'SELECT 1', reader)
    expect(reader.refresh).toHaveBeenCalledOnce()
    expect(reader.output).toHaveBeenCalledOnce()
  })

  it('refuses unbound D1 consent, broader permissions and the wrong account', async () => {
    for (const bad of [
      { profile: 'unknown' },
      { account: 'invalid' },
      { database: `${database}/query` },
      { redirect: 'http://hub.example/callback' },
      { redirect: `${target.redirect}?state=other` },
    ])
      await expect(cf.beginD1Consent({ ...target, ...bad })).rejects.toThrow()
    expect(mocked).not.toHaveBeenCalled()
    const { pending } = await cf.beginD1Consent(target)
    for (const fields of [
      { scope: `${scope} d1.write` },
      { scope: `${scope} user:read dns.read` },
      { scope: `${scope} user:read user:read` },
      { scope: `${scope} user:write` },
      { scope: 'offline_access account:read user:read' },
      { scope: 'offline_access account:read' },
      { scope: '' },
      { refresh_token: '' },
    ]) {
      mocked.mockResolvedValueOnce(Response.json({ ...rotated, ...fields }))
      await expect(cf.finishD1Consent(pending, 'code')).rejects.toThrow(/D1 grant/)
    }
    expect(executions).toHaveLength(0)
    accounts = { success: true, result: [{ id: other }] }
    await expect(cf.finishD1Consent(pending, 'code')).rejects.toThrow(/only/)
    expect(existsSync(calls)).toBe(false)
  })

  it('serializes D1 refresh before reading the grant and sends one complete query per read', async () => {
    let stored = JSON.stringify(grant)
    const reader = {
      load: vi.fn(() => stored),
      output: vi.fn(),
      refresh: vi.fn((_login: unknown, value: string) => {
        stored = value
      }),
    }
    page = { success: true, result: [data] }
    const sql = `SELECT 'a;"--' AS value`
    const read = () => cf.main(query, false, () => `${sql};`, reader)
    await Promise.all([read(), read()])
    expect(reader.load).toHaveBeenCalledWith(d1, database)
    expect(reader.refresh).toHaveBeenCalledExactlyOnceWith(d1, stored)
    expect(JSON.parse(stored)).toEqual({
      ...grant,
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
      expires_at: expect.any(Number),
    })
    expect(mocked.mock.calls[0][0]).toBe(`${issuer}/token`)
    expect(Object.fromEntries(mocked.mock.calls[0][1].body as URLSearchParams)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: grant.refresh_token,
      client_id: grant.client_id,
      resource: `${issuer}/mcp`,
    })
    expect(mocked.mock.calls.slice(1).every(([url]) => url === `${issuer}/mcp`)).toBe(true)
    const request = {
      account_id: account,
      truncate: false,
      code: cf.requestCode({
        method: 'POST',
        path: `/accounts/${account}/d1/database/${database}/query`,
        body: { sql },
      }),
    }
    expect(executions).toEqual([
      expect.objectContaining({ code: expect.stringContaining('/accounts?per_page=2') }),
      request,
      request,
    ])
    expect(reader.output).toHaveBeenCalledTimes(2)
    expect(reader.output).toHaveBeenCalledWith(`${JSON.stringify({ results: data.results })}\n`)
    expect(existsSync(calls)).toBe(false)
  })

  it('refreshes at most once across the D1 MCP session after an unexpected 401', async () => {
    const denied = () => new Response('', { status: 401 })
    mocked.mockResolvedValueOnce(denied())
    const reader = {
      load: () => JSON.stringify({ ...grant, expires_at: Date.now() + 3600000 }),
      refresh: vi.fn(() => {
        // After the refreshed account was verified, initialization succeeds
        // on retry but the next MCP call also gets a 401.
        mocked
          .mockResolvedValueOnce(Response.json({ id: 1, result: {} }))
          .mockResolvedValueOnce(denied())
      }),
      output: vi.fn(),
    }
    await expect(cf.main(query, false, () => 'SELECT 1', reader)).rejects.toThrow(/D1 read failed/)
    expect(mocked.mock.calls.filter(([url]) => url === `${issuer}/token`)).toHaveLength(1)
    expect(reader.refresh).toHaveBeenCalledOnce()
    expect(reader.output).not.toHaveBeenCalled()
  })

  it('checks the D1 target, SQL, permissions and refreshed account before querying', async () => {
    const reader = { load: vi.fn(() => JSON.stringify(grant)), output: vi.fn(), refresh: vi.fn() }
    const read = (sql = 'SELECT 1') => cf.main(query, false, () => sql, reader)
    await expect(read('SELECT 1; DROP TABLE t')).rejects.toThrow()
    for (const fields of [
      { database_id: database.replace('1', 'd') },
      { profile: 'other' },
      { scope: `${scope} dns.read` },
      { api_token: 'ambiguous' },
    ]) {
      reader.load.mockReturnValueOnce(JSON.stringify({ ...grant, ...fields }))
      await expect(read()).rejects.toThrow()
    }
    expect(mocked).not.toHaveBeenCalled()
    mocked.mockResolvedValueOnce(Response.json({ ...rotated, scope: `${scope} d1.write` }))
    await expect(read()).rejects.toThrow()
    accounts = { success: true, result: [{ id: account }, { id: other }] }
    await expect(read()).rejects.toThrow()
    expect(reader.refresh).not.toHaveBeenCalled()
    expect(reader.output).not.toHaveBeenCalled()
    expect(executions).toHaveLength(1)
    expect(executions[0].code).toContain('/accounts?')
  })

  it('fails closed on incomplete D1 replies, provider text and echoed grants', async () => {
    const reader = { load: () => JSON.stringify(grant), output: vi.fn(), refresh: vi.fn() }
    const read = () => cf.main(query, false, () => 'SELECT 1', reader)
    for (const result of [
      [data, data],
      [{ ...data, meta: { changed_db: true, rows_written: 1 } }],
      ...[grant.access_token, grant.refresh_token, rotated.access_token, rotated.refresh_token].map(
        (value) => [{ ...data, results: [{ value }] }],
      ),
    ]) {
      page = { success: true, result }
      await expect(read()).rejects.toThrow(/^(D1 read failed|Unsafe Cloudflare response)/)
    }
    toolError = 'private SQL and provider details'
    // The expired login must pass the account check before any query is sent.
    await expect(read()).rejects.toThrow(/^D1 read failed \[d1-refresh\]\./)
    expect(reader.output).not.toHaveBeenCalled()
    expect(process.stdout.write).not.toHaveBeenCalled()
  })

  it('keeps D1 MCP errors and partial rows private while reporting the failed stage', async () => {
    const reader = {
      load: () => JSON.stringify({ ...grant, expires_at: Date.now() + 3600000 }),
      refresh: vi.fn(),
      output: vi.fn(),
    }
    const secret = 'private provider diagnostic'
    const read = () => cf.main(query, false, () => 'SELECT 1', reader)
    for (const [stage, result] of [
      ['tool', { content: [{ text: secret }], isError: true }],
      ['size', { content: [{ text: 'response truncated ' + secret }], isError: true }],
      [
        'size',
        { content: [{ text: JSON.stringify({ success: true, result: [data] }) }], truncated: true },
      ],
      ['permission', { content: [{ text: 'insufficient_scope ' + secret }], isError: true }],
      ['json', { content: [{ text: '{"result":[' + secret }] }],
      ['protocol', { unexpected: secret }],
    ] as const) {
      mocked
        .mockResolvedValueOnce(Response.json({ id: 1, result: {} }))
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({ id: 2, result }))
      const message = await read().catch(cf.d1FailureMessage)
      expect(message).toContain(`[d1-${stage}]`)
      expect(message).not.toContain(secret)
    }
    expect(cf.d1FailureMessage(new Error(secret))).toBeUndefined()
    expect(reader.output).not.toHaveBeenCalled()
  })

  it('sends SQL only over stdin to the fixed reader and returns large results intact', () => {
    const sql = "SELECT 'private fixture'"
    writeFileSync(
      aico,
      `#!/usr/bin/env bash
set -eu
test "$1 $2 $3 $4 $5" = "-P seeyousunday logins cloudflare-read d1-read"
test "$#" = 9
test -z "\${CLOUDFLARE_MCP_OAUTH:-}"
exec "$AICO_NODE" -e "const s=require('fs').readFileSync(0,'utf8');process.stdout.write(JSON.stringify({results:[{s,pad:'x'.repeat(400000)}]}))"
`,
    )
    const run = (project: string, ...args: string[]) =>
      spawnSync(launch, args, {
        env: {
          HOME: dir,
          PATH: '/usr/bin:/bin',
          AICO_NODE: process.execPath,
          AICO_BIN: aico,
          ST_EXTENSION_CONTEXT: JSON.stringify({ project_id: project }),
          CLOUDFLARE_MCP_OAUTH: 'unrelated',
        },
        input: sql,
        encoding: 'utf8',
      })
    const args = ['d1-read', ...profile, '--database', database]
    const result = run('seeyousunday', ...args)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).results[0]).toEqual({ s: sql, pad: 'x'.repeat(400000) })
    for (const rejected of [
      run('other', ...args),
      run('seeyousunday', ...args, sql),
      run('seeyousunday', 'd1-read', '--database', database),
    ]) {
      expect(rejected.status).not.toBe(0)
      expect(rejected.stdout).toBe('')
      expect(rejected.stderr).not.toContain(sql)
    }
  })

  it('uses the scheduled reader for a scoped GET and saves OAuth refresh only through its adapter', async () => {
    const load = vi.fn(() => JSON.stringify(saved))
    const output = vi.fn()
    const refresh = vi.fn()
    page = { success: true, result: [] }
    await cf.main(['api', 'GET', `/accounts/${account}`, ...profile], false, undefined, {
      load,
      output,
      refresh,
    })
    expect(load).toHaveBeenCalledWith({
      name: named,
      project: 'seeyousunday',
      job: 'seeyousunday-sites',
      d1: false,
    })
    expect(refresh).toHaveBeenCalledOnce()
    expect(JSON.parse(output.mock.calls[0]?.[0])).toEqual(page)
    expect(existsSync(calls)).toBe(false)
    const path = `/accounts/${account}/d1/database`
    for (const args of [
      ['api', 'POST', path],
      ['api', 'GET', path],
      ['call', 'execute'],
      ['dns-change'],
      ['login'],
    ])
      await expect(
        cf.main([...args, ...profile], false, undefined, { load, output, refresh }),
      ).rejects.toThrow()
    expect(output).toHaveBeenCalledOnce()
  })

  it('rejects missing, mismatched or overbroad settings before making any request', async () => {
    await expect(cf.main([...profile, 'login'])).rejects.toThrow(/account/)
    await expect(
      cf.main([...profile, 'login', '--account', account, '--scopes', 'dns.write']),
    ).rejects.toThrow(/read/)
    await expect(cf.main([...profile, 'status'])).rejects.toThrow(/signed in/)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify({ ...saved, profile: undefined }))
    await expect(cf.main([...profile, 'status'])).rejects.toThrow(/profile/)
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    await expect(cf.main(['status'])).rejects.toThrow(/profile/)
    await expect(cf.main([...profile, 'status', '--account', other])).rejects.toThrow(/account/)
    await expect(cf.main([...profile, 'dns'])).rejects.toThrow(/zone/)
    await expect(cf.main([...profile, 'call', 'execute'])).rejects.toThrow(/api GET/)
    await expect(
      cf.main([...profile, 'call', 'docs', '--json', JSON.stringify({ account_id: other })]),
    ).rejects.toThrow(/account/)
    for (const path of [
      `/accounts/${other}`,
      `/accounts/${account}/members`,
      `/accounts/${account}/billing`,
      `/accounts/${account}/../${other}`,
      `/zones?account.id=${other}`,
      `/zones?account_id=${other}`,
    ])
      await expect(cf.main([...profile, 'api', 'GET', path])).rejects.toThrow()
    await expect(cf.main([...profile, 'api', 'POST', '/zones'])).rejects.toThrow(/read-only/)
    expect(mocked).not.toHaveBeenCalled()
    expect(existsSync(calls)).toBe(false)
  })

  it('keeps the account selection on refresh, zone lookup and DNS read', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    await cf.main(['dns', '--zone', 'unit.example', ...profile])
    expect(readFileSync(calls, 'utf8').trim()).toBe('rotate ' + named)
    expect(executions.map((a) => a.account_id)).toEqual([account, account, account])
    expect(executions[0].code).toContain('/accounts?per_page=2')
    expect(executions[1].code).toContain(`/zones?name=unit.example&account.id=${account}`)
    expect(executions[2].code).toContain(`/zones/${zone}/dns_records`)
  })

  it('does not save or use a refreshed grant if its account list changed', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify(saved))
    accounts = { success: true, result: [{ id: account }, { id: other }] }
    await expect(cf.main([...profile, 'tunnels'])).rejects.toThrow(/only/)
    expect(executions).toHaveLength(1)
    expect(executions[0].code).toContain('/accounts?per_page=2')
    expect(existsSync(calls)).toBe(false)
  })

  it('checks zone ownership before reading a direct records path', async () => {
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, expires_at: Date.now() + 3600000 }),
    )
    zoneAccount = other
    const command = [...profile, 'api', 'GET', `/zones/${zone}/dns_records`]
    await expect(cf.main(command)).rejects.toThrow(/belong/)
    expect(executions).toHaveLength(1)
    expect(executions[0].code).not.toContain('dns_records')
    zoneAccount = account
    await cf.main(command)
    expect(executions[2].code).toContain('dns_records')
  })

  it('ignores unrelated callback requests so the pending approval remains usable', () => {
    const redirect = 'http://127.0.0.1:4567/callback'
    const req = {
      method: 'GET',
      headers: { host: '127.0.0.1:4567' },
      url: '/callback?state=test&code=example',
    }
    for (const change of [
      { method: 'POST' },
      { headers: { host: 'anything.example' } },
      { url: '/else?state=test&code=example' },
      { url: '/callback?state=wrong&code=example' },
      { url: '/callback?state=test' },
    ])
      expect(cf.callbackUrl({ ...req, ...change }, redirect, 'test')).toBeNull()
    expect(cf.callbackUrl(req, redirect, 'test')).toBe(redirect + '?state=test&code=example')
  })

  it('keeps the new metadata reads project-only and limits even raw pages to safe fields', async () => {
    const scopes = [
      'workers-scripts.metadata_read',
      'workers-routes.read',
      'workers-r2.metadata_read',
    ]
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, scope: scopes.join(' '), expires_at: Date.now() + 3600000 }),
    )
    const domain = {
      id: 'abc',
      service: 'demo',
      hostname: 'demo.unit.example',
      zone_id: zone,
      enabled: true,
      previews_enabled: false,
      environment: 'production',
    }
    const row = {
      ...domain,
      name: 'demo',
      script: 'demo',
      pattern: 'unit.example/*',
      log: 'hidden',
      code: 'hidden',
      bindings: ['hidden'],
    }
    for (const [cmd, path] of [
      ['workers', `/accounts/${account}/workers/workers`],
      ['worker-scripts', `/accounts/${account}/workers/scripts`],
      ['worker-domains', `/accounts/${account}/workers/domains`],
      ['worker-routes', `/zones/${zone}/workers/routes`],
      ['r2-buckets', `/accounts/${account}/r2/buckets`],
    ] as const) {
      const buckets = cmd === 'r2-buckets'
      page = {
        success: true,
        result: buckets ? { buckets: [row], objects: 'hidden' } : [row],
        result_info: { page: 1, cursor: 'next', extra: 'hidden' },
      }
      await expect(cf.main([cmd])).rejects.toThrow(/profile/)
      const options = cmd === 'worker-routes' ? ['--zone', 'unit.example'] : []
      await cf.main([...profile, cmd, '--raw', ...options])
      expect(executions.at(-1)?.code).toContain(path)
      expect(executions.at(-1)?.account_id).toBe(account)
      for (const args of [[], ['api', 'GET', path + (buckets ? '?cursor=next' : '')]]) {
        if (args.length) await cf.main([...profile, ...args])
        const output = String(vi.mocked(process.stdout.write).mock.lastCall?.[0])
        expect(output).not.toContain('hidden')
        expect(JSON.parse(output).result_info.cursor).toBe('next')
        if (cmd === 'worker-domains') expect(JSON.parse(output).result).toEqual([domain])
        expect(output).toContain(buckets ? 'demo' : 'abc')
      }
    }
    zoneAccount = other
    await expect(cf.main([...profile, 'worker-routes', '--zone', 'unit.example'])).rejects.toThrow(
      /belong/,
    )
    await expect(cf.main([...profile, 'worker-routes'])).rejects.toThrow(/zone/)
    mocked.mockClear()
    for (const suffix of [
      'workers/domains/abc',
      'workers/domains?service=demo',
      'workers/scripts/demo',
      'workers/scripts/demo/content',
      'workers/workers/id/versions',
      'workers/scripts/demo/tails',
      'workers/observability/telemetry/query',
      'r2/buckets/demo/objects',
      'workers/scripts?include=code',
      'r2/buckets?account.id=other',
    ]) {
      await expect(
        cf.main([...profile, 'api', 'GET', `/accounts/${account}/${suffix}`]),
      ).rejects.toThrow()
    }
    expect(mocked).not.toHaveBeenCalled()
  })

  it('leaves existing project reads working while a new list needs additional consent', async () => {
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, expires_at: Date.now() + 3600000 }),
    )
    await cf.main([...profile, 'zones'])
    for (const command of ['workers', 'worker-domains']) {
      await expect(cf.main([...profile, command])).rejects.toThrow(
        /consent for workers-scripts.metadata_read/,
      )
    }
    expect(executions).toHaveLength(1)
    expect(existsSync(calls)).toBe(false)
  })

  it('preserves personal raw calls and explicit personal API methods', async () => {
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, profile: undefined, expires_at: Date.now() + 3600000 }),
    )
    await cf.main(['call', 'execute', '--json', '{"code":"async () => 1"}'])
    await cf.main(['api', 'PATCH', '/synthetic', '--json', '{"test":true}'])
    expect(executions[0].code).toBe('async () => 1')
    expect(executions[1].code).toContain('method: "PATCH"')
    expect(existsSync(calls)).toBe(false)
  })

  it('only reports a failure category and known numeric provider codes', async () => {
    vi.stubEnv(
      'CLOUDFLARE_MCP_OAUTH',
      JSON.stringify({ ...saved, expires_at: Date.now() + 3600000 }),
    )
    toolError = JSON.stringify({ errors: [{ code: 10000, message: 'private' }], stack: 'private' })
    await expect(cf.main([...profile, 'access-apps'])).rejects.toThrow(
      /^Cloudflare MCP tool request failed \(code 10000\)\.$/,
    )
    toolError = 'HTTP 403: {"code":9109,"message":"private"}'
    await expect(cf.main([...profile, 'access-apps'])).rejects.toThrow(
      /^Cloudflare permission check failed \(code 9109\)\.$/,
    )
    toolError = 'insufficient_scope at private-endpoint\nprivate stack'
    await expect(cf.main([...profile, 'access-policies'])).rejects.toThrow(
      /^Cloudflare permission check failed\.$/,
    )
    toolError = ''
    page = { success: false, errors: [{ code: 9999999, message: 'private' }] }
    await expect(cf.main([...profile, 'access-policies', '--raw'])).rejects.toThrow(
      /^Cloudflare API request failed\.$/,
    )
    expect(process.stdout.write).not.toHaveBeenCalled()
  })

  it('preserves MX priority, including zero, without adding priority to other records', () => {
    const project = runInNewContext(cf.projections.dns)
    const result = project({
      result: [{ type: 'MX', priority: 0 }, { type: 'MX', priority: 10 }, { type: 'CNAME' }],
    })
    expect(JSON.parse(JSON.stringify(result)).records).toEqual([
      { type: 'MX', priority: 0 },
      { type: 'MX', priority: 10 },
      { type: 'CNAME' },
    ])
  })

  it.each(['expired', '401'])(
    'serializes parallel launches before reading a rotating login (%s)',
    async (reason) => {
      const hook = join(dir, 'provider.mjs')
      const initialExpiry = reason === 'expired' ? 0 : Date.now() + 3600000
      // Real launcher and child processes. The fake store keeps only a generation marker.
      writeFileSync(
        aico,
        `#!/usr/bin/env bash
set -eu
case "$2" in
run)
  shift 5
  export CLOUDFLARE_MCP_OAUTH='${JSON.stringify({ ...saved, expires_at: initialExpiry })}'
  if test -e "$HOME/rotated"; then export CLOUDFLARE_MCP_OAUTH='${JSON.stringify({ ...saved, access_token: 'new', expires_at: Date.now() + 3600000 })}'; fi
  exec "$@" ;;
rotate) cat >/dev/null; touch "$HOME/rotated"; echo rotate >> "$HOME/actions" ;;
*) exit 1 ;;
esac
`,
      )
      writeFileSync(
        hook,
        `
globalThis.fetch = async (url, init) => {
  if(url.endsWith('oauth-authorization-server')) return Response.json({ token_endpoint:'https://unit.invalid/token' })
  if(url.endsWith('/token')) return Response.json({access_token:'new',refresh_token:'rotated',expires_in:3600})
  if(init.headers.authorization !== 'Bearer new') return new Response('', {status:401})
  const {method,id} = JSON.parse(init.body)
  const value = {success:true,result:[{id:'${account}'}]}
  return Response.json({id,result:method === 'tools/call' ? {content:[{text:JSON.stringify(value)}]} : {}})
}
`,
      )
      const env = {
        PATH: '/usr/bin:/bin',
        HOME: dir,
        AICO_NODE: process.execPath,
        AICO_BIN: aico,
        NODE_OPTIONS: '--import=' + hook,
      }
      const read = () => promisify(execFile)(launch, [...profile, 'zones'], { env })
      await Promise.all([read(), read(), read()])
      expect(readFileSync(calls, 'utf8').trim()).toBe('rotate')
    },
  )

  it('routes a single exact CNAME proposal to Aico without a login, including denial', async () => {
    const socket = join(dir, 'grant.sock')
    vi.stubEnv('AICO_GRANTS_SOCKET', socket)
    const argv = [
      'dns-change',
      ...profile,
      '--account',
      account,
      '--zone',
      'unit.example',
      '--name',
      'www.unit.example',
      '--from',
      'old.example',
      '--to',
      'new.example',
    ]
    const requests: unknown[] = []
    const server = createServer((peer) =>
      peer.once('data', (data) => {
        requests.push(JSON.parse(data.toString()))
        peer.write(JSON.stringify({ state: 'pending', id: 'a'.repeat(32) }) + '\n')
        peer.end(JSON.stringify({ state: requests.length === 1 ? 'denied' : 'changed' }) + '\n')
      }),
    )
    await new Promise<void>((resolve) => server.listen(socket, resolve))
    try {
      await expect(cf.main(argv, true)).rejects.toThrow(/denied/)
      await cf.main(argv, true)
      await expect(cf.main([...argv, '--json', '{}'], true)).rejects.toThrow()
      await expect(cf.main([argv[0], ...argv.slice(3)], true)).rejects.toThrow()
      expect(requests).toHaveLength(2)
      expect(requests[0]).toEqual({
        op: 'cloudflare-dns',
        profile: 'seeyousunday',
        account,
        zone: 'unit.example',
        name: 'www.unit.example',
        from: 'old.example',
        to: 'new.example',
      })
      expect(existsSync(calls)).toBe(false)
      expect(mocked).not.toHaveBeenCalled()
    } finally {
      server.close()
    }
  })

  it('preserves the original personal login, default zone and refresh destination', async () => {
    vi.stubEnv('CLOUDFLARE_MCP_OAUTH', JSON.stringify({ ...saved, profile: undefined }))
    await expect(cf.main(['dns'])).rejects.toThrow('No zone')
    expect(readFileSync(calls, 'utf8').trim()).toBe('rotate ' + personal)
    expect(executions[0].code).toContain('/zones?name=summitflow.dev')
  })

  it('keeps pending approvals separate and verifies exactly one selected account before saving', async () => {
    const original = join(dir, 'st-cloudflare-login.json')
    writeFileSync(original, '{}')
    const redirect_uri = 'http://127.0.0.1:4567/callback'
    const input = () => redirect_uri + '?state=test&code=example'
    const finish = (...extra: string[]) =>
      cf.main([...profile, 'finish', '-', ...extra], false, input)
    await expect(cf.main([...profile, 'finish', input()])).rejects.toThrow(/standard input/)
    await expect(finish()).rejects.toThrow('No login')
    writeFileSync(
      pending,
      JSON.stringify({
        profile: saved.profile,
        scope: saved.scope,
        account_id: account,
        state: 'test',
        redirect_uri,
      }),
    )
    await expect(finish('--account', other)).rejects.toThrow(/account/)
    expect(mocked).not.toHaveBeenCalled()
    for (const response of [
      { success: true, result: [{ id: other }] },
      { success: true, result: [{ id: account }, { id: other }] },
      { success: true, result: [{ id: account }], result_info: { total_count: 2 } },
      { success: true, result: [{ id: account }], result_info: { total_pages: 2 } },
    ]) {
      accounts = response
      await expect(finish()).rejects.toThrow(/only/)
      expect(existsSync(calls)).toBe(false)
    }
    accounts = { success: true, result: [{ id: account }], result_info: { count: 1, per_page: 2 } }
    await finish()
    expect(readFileSync(calls, 'utf8').trim()).toBe('set ' + named)
    expect(existsSync(pending)).toBe(false)
    expect(readFileSync(original, 'utf8')).toBe('{}')
  })
})

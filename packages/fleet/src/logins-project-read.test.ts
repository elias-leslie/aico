import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type LoginCaller, LoginStore, loginMachine } from './logins'
import { type LoginsIo, runLogins } from './logins-cli'
import { writePrivate } from './secret-files'
import { fleetFile } from './settings'

const project = 'seeyousunday'
const database = '11111111-2222-3333-4444-555555555555'
const account = 'a'.repeat(32)
const name = 'cloudflare-d1-read-seeyousunday'
const oauth = 'cloudflare-mcp-oauth-seeyousunday'
const job = 'seeyousunday-d1'
const owner = { machine: loginMachine(), role: 'owner', owner: true }
const caller: LoginCaller = { machine: loginMachine(), role: 'agent', project }
const enable = ['project-read', name, '--project', project]
const create = [...enable, '--account', account, '--database', database]
const bindOAuth = ['project-read', oauth, '--project', project]
const query = ['cloudflare-read', 'd1-read', '--profile', project, '--database', database]
const sql =
  "SELECT name FROM sqlite_schema WHERE name = 'a;it''s--text' UNION ALL SELECT json_object('a', t.a) FROM (SELECT a FROM t ORDER BY a) t;"
const synthetic = 'synthetic-read-token'
const target = { account, database }
const directory = { name, job, project, d1: true }
const metadata = { name: oauth, project, job: 'seeyousunday-sites', d1: false }
const siteGrant = { profile: project, account_id: account, access_token: synthetic }
const directoryGrant = Buffer.from(JSON.stringify({ ...siteGrant, database_id: database }))
const success = {
  success: true,
  result: [
    {
      success: true,
      results: [{ row: '{"ok":true}', count: 1 }],
      meta: { rows_written: 0, changed_db: false },
    },
  ],
}
const request = vi.fn()
let home: string, env: NodeJS.ProcessEnv, store: LoginStore
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'project-read-'))
  env = { HOME: home, AICO_JOB_KIND: job }
  store = new LoginStore(env)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLOUDFLARE_MCP_URL', undefined)
  vi.stubGlobal('fetch', request)
  request.mockReset().mockImplementation(async () => Response.json(success))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})
async function run(args: string[], overrides: Partial<LoginsIo> = {}) {
  let out = '',
    err = ''
  const execute = vi.fn()
  const code = await runLogins(args, env, {
    caller,
    input: async () => sql,
    out: (s) => {
      out += s
    },
    err: (s) => {
      err += s
    },
    readerPipe: () => true,
    outputSafe: () => false,
    execute,
    jobUnit: () => `aico-job-${env.AICO_JOB_KIND}.service`,
    ...overrides,
  })
  expect(execute).not.toHaveBeenCalled()
  expect(out + err).not.toContain(synthetic)
  return { code, out, err }
}
async function provision() {
  expect(await run(create, { caller: owner, input: async () => synthetic })).toMatchObject({
    code: 0,
  })
}

const ask = ['request-read', '--project', project]
const localAgent = {
  caller: { ...caller, project: 'aico', session: 'local', personalOwnerAgent: true },
  localSession: () => true,
}
const approval = `https://hub.example/grants?request=${'b'.repeat(32)}`
function configureHub() {
  env.AICO_IDENTITY_FILE = join(home, 'identity.json')
  env.AICO_WEB_URL = 'https://other.example'
  env.AICO_API_BASE = 'https://other.example/api'
  writePrivate(
    env.AICO_IDENTITY_FILE,
    JSON.stringify({ runtime: { backend_port: 3456 }, hosts: { browser_frontend: 'hub.example' } }),
  )
}

it('requests a signed owner decision through the hub itself without sending credentials', async () => {
  configureHub()
  const input = vi.fn(async () => synthetic)
  for (const [reader, enabled] of [
    ['both', true],
    ['metadata', true],
    ['d1', true],
    ['metadata', false],
    ['d1', false],
  ] as const) {
    const args = reader === 'both' ? ask : [...ask, '--reader', reader]
    request.mockResolvedValueOnce(Response.json({ url: approval, extra: synthetic }))
    const result = await run(enabled ? args : [...args, '--off'], { ...localAgent, input })
    expect(result.code).toBe(0)
    expect(result.out).toContain(approval)
    expect(request).toHaveBeenLastCalledWith(
      'http://127.0.0.1:3456/api/logins/cloudflare/readers/request',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({ project, reader, enabled }),
      },
    )
  }
  request.mockResolvedValueOnce(Response.json({ ok: true, extra: synthetic }))
  const already = await run([...ask, '--reader', 'both'], { caller: owner, input })
  expect(already.code).toBe(0)
  expect(already.out).toMatch(/already configured/i)
  expect(input).not.toHaveBeenCalled()
  expect(store.audit(owner)).toEqual([])
})

it('rejects invalid options, unverified callers, shared hosts and workers before making any request', async () => {
  configureHub()
  for (const args of [
    ['request-read'],
    ['request-read', '--project', 'unknown'],
    [...ask, '--project', project],
    [...ask, '--off'],
    [...ask, '--reader', 'both', '--off'],
    [...ask, '--reader', 'd1', '--off', '--off'],
    [...ask, '--reader', 'd1', '--reader', 'metadata'],
    [...ask, '--reader', 'write'],
    [...ask, '--account', account],
    [...ask, '--database', database],
    [...ask, '--url', 'https://other.example'],
    [...ask, '--', 'extra'],
  ])
    expect((await run(args, localAgent)).code).toBe(1)
  for (const override of [
    { ...localAgent, localSession: () => false },
    ...[
      { collaborator: true },
      { personalOwnerAgent: false },
      { session: '' },
      { role: 'hunting' },
      { machine: 'remote' },
    ].map((patch) => ({ ...localAgent, caller: { ...localAgent.caller, ...patch } })),
  ])
    expect((await run(ask, override)).code).toBe(1)
  writePrivate(
    fleetFile(env),
    JSON.stringify({
      machine: loginMachine(),
      stateDir: home,
      mode: 'worker',
      allowlist: join(home, 'pins'),
      listen: { address: '127.0.0.1', port: 11001 },
      peers: [],
      syncSocket: '/sync',
      peerRoot: `/run/user/${process.getuid?.()}/aico/fleet`,
    }),
  )
  expect((await run(ask, localAgent)).code).toBe(1)
  expect(request).not.toHaveBeenCalled()
})

it('shows only the hub approval link and never provider responses, error details or query strings', async () => {
  configureHub()
  expect((await run(['request-read', '--help'])).out).toContain('request-read --project')
  for (const url of [
    approval.replace('https:', 'http:'),
    approval.replace('hub.example', 'other.example'),
    approval.replace('hub.example', 'me@hub.example'),
    approval.replace('/grants', '/other'),
    approval.slice(0, -1),
    `${approval}&code=${synthetic}`,
    `${approval}#${synthetic}`,
  ]) {
    request.mockResolvedValueOnce(Response.json({ url }))
    expect((await run(ask, localAgent)).code).toBe(1)
  }
  request.mockResolvedValueOnce(
    Response.json({ url: approval, detail: synthetic }, { status: 403 }),
  )
  request.mockResolvedValueOnce(new Response(synthetic))
  request.mockResolvedValueOnce(Response.json({ ok: false, detail: synthetic }))
  request.mockRejectedValueOnce(new Error(synthetic))
  for (let i = 0; i < 4; i++) expect((await run(ask, localAgent)).code).toBe(1)
})

it('saves both reader bindings with one local deposit, keeps independent revocation and private access', () => {
  store.set(oauth, JSON.stringify(siteGrant), { kind: 'tool login' }, owner)
  store.deposit(name, directoryGrant, 'tool login', owner, '', directory, metadata)
  for (const reader of [directory, metadata]) {
    expect(store.projectReadState(reader, owner, target).enabled).toBe(true)
    expect(() => store.value(reader.name, caller)).toThrow()
    expect(store.audit(owner)).toContainEqual(
      expect.objectContaining({ action: 'scope', name: reader.name, actor: 'owner' }),
    )
  }
  expect(JSON.stringify(store.snapshot('mirror', true))).not.toContain('projectReads')
  store.projectRead(directory, owner, false)
  expect(store.projectReadState(metadata, owner, target).enabled).toBe(true)
  store.projectRead(metadata, owner, false)
  store.projectRead(directory, owner, true, target, metadata)
  for (const reader of [directory, metadata])
    expect(store.projectReadState(reader, owner, target).enabled).toBe(true)
})

it('leaves both readers untouched if the saved settings login is missing or for another account', async () => {
  const deposit = () =>
    store.deposit(name, directoryGrant, 'tool login', owner, '', directory, metadata)
  expect(deposit).toThrow()
  store.set(
    oauth,
    JSON.stringify({ ...siteGrant, account_id: 'b'.repeat(32) }),
    { kind: 'tool login' },
    owner,
  )
  expect(deposit).toThrow()
  expect(store.projectReadState(directory, owner, target).present).toBe(false)
  await provision()
  store.projectRead(directory, owner, false)
  const before = store.audit(owner)
  expect(() => store.projectRead(directory, owner, true, target, metadata)).toThrow()
  expect(store.audit(owner)).toEqual(before)
  for (const reader of [directory, metadata])
    expect(store.projectReadState(reader, owner, target).enabled).toBe(false)
})

it('requires an explicit matching D1 and settings pair for enabling only', () => {
  store.set(oauth, JSON.stringify(siteGrant), { kind: 'tool login' }, owner)
  expect(() =>
    store.deposit(name, directoryGrant, 'tool login', owner, '', undefined, metadata),
  ).toThrow()
  for (const invalid of [directory, { ...metadata, project: 'other' }])
    expect(() =>
      store.deposit(name, directoryGrant, 'tool login', owner, '', directory, invalid),
    ).toThrow()
  const wrong = Buffer.from(
    JSON.stringify({ ...siteGrant, profile: 'other', database_id: database }),
  )
  expect(() => store.deposit(name, wrong, 'tool login', owner, '', directory, metadata)).toThrow()
  store.deposit(name, directoryGrant, 'tool login', owner, '', directory)
  for (const invalid of [
    () => store.projectRead(directory, owner, false, target, metadata),
    () => store.projectRead(directory, owner, true, undefined, metadata),
    () => store.projectRead(metadata, owner, true, target, directory),
    () => store.projectRead(directory, owner, true, { ...target, database: 'other' }, metadata),
    () => store.projectRead(directory, caller, true, target, metadata),
    () => store.projectRead(directory, { ...owner, machine: 'other' }, true, target, metadata),
  ])
    expect(invalid).toThrow()
  expect(store.projectReadState(directory, owner, target).enabled).toBe(true)
  expect(store.projectReadState(metadata, owner, target).enabled).toBe(false)
})

it('rolls back both reader scopes and their audit if a new D1 file loses the publish race', () => {
  store.set(oauth, JSON.stringify(siteGrant), { kind: 'tool login' }, owner)
  const before = store.audit(owner)
  const racing = new LoginStore(env, () => {
    writePrivate(join(store.folder, `.deposit-${name}`), 'independent')
    return '2026-12-18T00:00:00Z'
  })
  expect(() =>
    racing.deposit(name, directoryGrant, 'tool login', owner, '', directory, metadata),
  ).toThrow('never replaced')
  expect(store.audit(owner)).toEqual(before)
  expect(store.projectReadState(directory, owner, target).present).toBe(false)
  expect(store.projectReadState(metadata, owner, target).enabled).toBe(false)
})
it('requires explicit owner setup, prompts only for a valid binding, never overwrites or repurposes a login', async () => {
  const input = vi.fn(async () => synthetic)
  for (const args of [
    [...create, '--off'],
    [...create, '--database', database],
    [...create.slice(0, -1), 'bad'],
    [...create.slice(0, 1), 'cloudflare-mcp-oauth', ...create.slice(2)],
    [...enable.slice(0, 3), 'other'],
  ])
    expect((await run(args, { caller: owner, input })).code).toBe(1)
  expect((await run(create, { input })).code).toBe(1)
  expect(input).not.toHaveBeenCalled()
  expect((await run(query)).code).toBe(1)
  await provision()
  expect((await run(create, { caller: owner, input })).code).toBe(1)
  expect(readFileSync(store.path, 'utf8')).not.toContain(synthetic)
  expect(store.show(name, owner)).toMatchObject({ localOnly: true, roles: [], projects: [project] })
  expect(store.snapshot('mirror', true).entries).toEqual([])
  expect(() => store.value(name, caller)).toThrow()
  expect(request).not.toHaveBeenCalled()
})
it('returns only complete D1 rows on a matching scheduled read and revokes the reader independently', async () => {
  await provision()
  const result = await run(query)
  expect(result).toMatchObject({ code: 0, err: '' })
  expect(JSON.parse(result.out)).toEqual({ results: success.result[0]?.results })
  expect(request).toHaveBeenCalledExactlyOnceWith(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ sql: sql.slice(0, -1) }),
    }),
  )
  expect(request.mock.calls[0]?.[1].headers.authorization === `Bearer ${synthetic}`).toBe(true)
  expect((await run([...enable, '--off'], { caller: owner })).code).toBe(0)
  expect((await run(query)).code).toBe(1)
  expect(request).toHaveBeenCalledTimes(1)
  expect((await run(enable, { caller: owner })).code).toBe(0)
  expect((await run(query)).code).toBe(0)
  expect(JSON.stringify(store.audit(owner))).not.toContain(sql)
})
it('requires an actual matching scheduled unit or a verified local owner session in that project', async () => {
  await provision()
  const session = { ...caller, session: 'session' }
  for (const overrides of [
    { caller: { ...caller, project: 'other' } },
    { caller: { ...caller, machine: 'remote' } },
    { caller: { ...caller, collaborator: true } },
    { caller: { ...caller, role: 'hunting' } },
    { jobUnit: () => 'aico-job-another.service' },
    { readerPipe: () => false, outputSafe: () => true },
    { caller: session, localSession: () => true, sessionProject: () => 'other' },
    { caller: session, localSession: () => false, sessionProject: () => project },
  ])
    expect((await run(query, overrides)).code).toBe(1)
  env.AICO_JOB_KIND = 'seeyousunday-sites'
  expect((await run(query)).code).toBe(1)
  delete env.AICO_JOB_KIND
  expect((await run(query)).code).toBe(1)
  expect(request).not.toHaveBeenCalled()
  expect(
    (await run(query, { caller: session, localSession: () => true, sessionProject: () => project }))
      .code,
  ).toBe(0)
})
it('keeps a secondary database exclusive to its approved backup job', async () => {
  configureHub()
  const backupJob = 'seeyousunday-review-d1'
  const backupName = 'cloudflare-d1-backup-seeyousunday-review'
  const second = database.replace('1', '9')
  const read = [...query.slice(0, -1), second]
  request.mockResolvedValueOnce(Response.json({ url: approval }))
  expect((await run([...ask, '--reader', backupJob], localAgent)).out).toContain(approval)
  expect((await run([...ask, '--reader', job], localAgent)).code).toBe(1)
  request.mockClear()
  await provision()
  const options = ['project-read', backupName, '--project', project]
  expect(
    (
      await run([...options, '--account', account, '--database', second], {
        caller: owner,
        input: async () => synthetic,
      })
    ).code,
  ).toBe(0)
  expect((await run(read)).code).toBe(1)
  env.AICO_JOB_KIND = backupJob
  expect((await run(query)).code).toBe(1)
  expect((await run(read, { jobUnit: () => `aico-job-${job}.service` })).code).toBe(1)
  expect(
    (
      await run(read, {
        caller: { ...caller, session: 'local' },
        localSession: () => true,
        sessionProject: () => project,
      })
    ).code,
  ).toBe(1)
  expect(request).not.toHaveBeenCalled()
  expect((await run(read)).code).toBe(0)
  expect((await run([...options, '--off'], { caller: owner })).code).toBe(0)
  expect((await run(read)).code).toBe(1)
  env.AICO_JOB_KIND = job
  expect((await run(query)).code).toBe(0)
})
it.each(['review', 'production'])('limits the %s master to the shared D1 job', async (target) => {
  configureHub()
  await provision()
  const selector = 'seeyousunday-' + target + '-master'
  const profile = {
    ...directory,
    selector,
    name: 'cloudflare-d1-backup-' + selector,
    backupOnly: true as const,
  }
  const uuid = database.replace('1', '8')
  const grant = { profile: project, account_id: account, database_id: uuid, api_token: synthetic }
  store.deposit(profile.name, Buffer.from(JSON.stringify(grant)), 'API key', owner, '', profile)
  const read = [...query.slice(0, -1), uuid]
  const agent = {
    caller: { ...caller, session: 'local' },
    localSession: () => true,
    sessionProject: () => project,
  }
  expect((await run(read, agent)).code).toBe(1)
  for (const kind of ['seeyousunday-review-d1', 'seeyousunday-production-d1']) {
    env.AICO_JOB_KIND = kind
    expect((await run(read)).code).toBe(1)
  }
  expect(request).not.toHaveBeenCalled()
  env.AICO_JOB_KIND = job
  expect((await run(read)).code).toBe(0)
  expect(request.mock.calls.at(-1)?.[0]).toContain('/database/' + uuid + '/query')
  expect((await run(query)).code).toBe(0)
  expect(request.mock.calls.at(-1)?.[0]).toContain('/database/' + database + '/query')
})

it('selects a single approved UUID for each database in the same job, independently of agent access', async () => {
  configureHub()
  await provision()
  const selection = (suffix: string) => {
    const selector = 'seeyousunday-development-' + suffix
    return {
      ...directory,
      selector,
      name: 'cloudflare-d1-backup-' + selector,
      backupOnly: true as const,
    }
  }
  const accounts = selection('hunt-accounts')
  const national = selection('hunt-directory')
  const second = database.replace('1', '8')
  const third = database.replace('1', '9')
  const read = (uuid: string) => [...query.slice(0, -1), uuid]
  const setup = (profile: typeof accounts, uuid: string) => {
    const grant = { profile: project, account_id: account, database_id: uuid, api_token: synthetic }
    store.deposit(profile.name, Buffer.from(JSON.stringify(grant)), 'API key', owner, '', profile)
  }
  for (const profile of [accounts, national]) {
    request.mockResolvedValueOnce(Response.json({ url: approval }))
    expect((await run([...ask, '--reader', profile.selector], localAgent)).code).toBe(0)
    expect(request.mock.calls.at(-1)?.[1].body).toBe(
      JSON.stringify({ project, reader: profile.selector, enabled: true }),
    )
  }
  request.mockClear()
  expect(
    (
      await run(
        [
          'project-read',
          accounts.name,
          '--project',
          project,
          '--account',
          account,
          '--database',
          second,
        ],
        { caller: owner },
      )
    ).code,
  ).toBe(1)
  setup(accounts, second)
  expect((await run(read(third))).code).toBe(1)
  setup(national, third)
  const local = {
    caller: { ...caller, session: 'local' },
    localSession: () => true,
    sessionProject: () => project,
  }
  expect((await run(read(second), local)).code).toBe(1)
  expect((await run(read(third), local)).code).toBe(1)
  expect((await run(read(second), { jobUnit: () => 'aico-job-another.service' })).code).toBe(1)
  expect(request).not.toHaveBeenCalled()
  for (const uuid of [third, database, second]) {
    expect((await run(read(uuid))).code).toBe(0)
    expect(request.mock.calls.at(-1)?.[0]).toContain('/database/' + uuid + '/query')
  }
  store.projectRead(accounts, owner, false)
  expect((await run(read(second))).code).toBe(1)
  expect((await run(read(third))).code).toBe(0)
  setup(selection('nate-accounts'), third)
  expect((await run(read(third))).code).toBe(1)
  expect(request).toHaveBeenCalledTimes(4)
  expect((await run(query, local)).code).toBe(0)
})

it('denies wrong targets, write attempts, multiple statements, comments and command injection before transport', async () => {
  await provision()
  for (const bad of [
    '',
    'UPDATE t SET a=1',
    'SELECT 1; DROP TABLE t',
    'SELECT 1; SELECT 2;',
    'SELECT 1--x',
    'SELECT 1/*x*/',
    'SELECT load_extension(1)',
    'SELECT "writefile"(1)',
    "SELECT 'x",
    'SELECT 1\0; DELETE FROM t',
    'SELECT 1; /* a */',
  ])
    expect((await run(query, { input: async () => bad })).code).toBe(1)
  for (const args of [
    [...query, '--json', '{}'],
    [...query, '--account', account],
    [...query, '--raw'],
    [...query, '--', 'other'],
    [...query.slice(0, -1), database.replace('1', 'd')],
    ['cloudflare-read', 'call', 'execute'],
    ['cloudflare-read', 'login', '--profile', project],
  ])
    expect((await run(args)).code).toBe(1)
  expect(request).not.toHaveBeenCalled()
})
it('fails closed without printing a partial result, provider text, SQL or credentials', async () => {
  await provision()
  const row = success.result[0]
  for (const [stage, response] of [
    ['provider', { success: false, errors: [{ message: synthetic }] }],
    ['envelope', { result: [row] }],
    ['count', { ...success, result: [row, row] }],
    ['statement', { ...success, result: [{ ...row, success: false }] }],
    ['metadata', { ...success, result: [{ ...row, meta: { rows_written: 0 } }] }],
    ['change', { ...success, result: [{ ...row, meta: { rows_written: 1, changed_db: true } }] }],
    ['output', { ...success, result: [{ ...row, results: [{ row: synthetic }] }] }],
    ['rows', { ...success, result: [{ ...row, results: [null] }] }],
  ] as const) {
    request.mockResolvedValueOnce(Response.json(response))
    expect(await run(query)).toMatchObject({
      code: 1,
      out: '',
      err: expect.stringContaining(`[d1-${stage}]`),
    })
  }
  request.mockRejectedValueOnce(new Error(synthetic + sql))
  expect(await run(query)).toMatchObject({
    code: 1,
    out: '',
    err: expect.stringContaining('[d1-transport]'),
  })
  expect((await run(query, { readerPipe: () => false })).err).toContain('[d1-context]')
  expect((await run(query, { jobUnit: () => 'other' })).err).toContain('[d1-access]')
})
it('scopes the existing login to a sites GET adapter only, preserving ordinary grants and rotation', async () => {
  const saved = {
    profile: project,
    account_id: account,
    scope: 'account:read',
    access_token: synthetic,
    expires_at: Date.now() + 600000,
  }
  store.set(oauth, JSON.stringify(saved), { kind: 'tool login' }, owner)
  const args = ['cloudflare-read', 'api', 'GET', `/accounts/${account}`, '--profile', project]
  env.AICO_JOB_KIND = 'seeyousunday-sites'
  expect((await run(args)).code).toBe(1)
  expect((await run(bindOAuth, { caller: owner })).code).toBe(0)
  expect(() => store.value(oauth, caller)).toThrow()
  expect((await run(args.map((a) => (a === 'GET' ? 'POST' : a)))).code).toBe(1)
  expect((await run(args.map((a) => (a.includes(account) ? `${a}/d1/database` : a)))).code).toBe(1)
  expect(request).not.toHaveBeenCalled()
  request.mockImplementation(async (_url, { body }) => {
    const { id } = JSON.parse(body)
    return Response.json({ id, result: { content: [{ text: '{"success":true,"result":[]}' }] } })
  })
  expect((await run(args)).code).toBe(0)
  const reader = { name: oauth, project, job: 'seeyousunday-sites', d1: false }
  store.refreshProjectOAuth(reader, caller, JSON.stringify({ ...saved, access_token: 'rotated' }))
  expect(JSON.parse(store.value(oauth, owner).toString()).access_token === 'rotated').toBe(true)
  expect(() => store.value(oauth, caller)).toThrow()
  expect(JSON.stringify(store.snapshot('mirror', true))).not.toContain('projectReads')
  store.grant(oauth, 'role', 'agent', false, owner)
  expect((await run(args)).code).toBe(1)
  expect((await run([...bindOAuth, '--off'], { caller: owner })).code).toBe(0)
  expect(() => store.refreshProjectOAuth(reader, caller, 'invalid')).toThrow()
})

it('passes a scheduled D1 read through the approved OAuth path with the mandatory user scope', async () => {
  const grant = {
    ...siteGrant,
    database_id: database,
    client_id: 'test-client',
    scope: 'user:read offline_access account:read d1.read',
    refresh_token: 'test-refresh',
    expires_at: Date.now() + 100000,
  }
  store.deposit(name, Buffer.from(JSON.stringify(grant)), 'tool login', owner, '', directory)
  const payload = 'x'.repeat(400000)
  const page = { ...success, result: [{ ...success.result[0], results: [{ payload }] }] }
  request.mockImplementation(async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body)
    if (method !== 'tools/call') return Response.json({ id, result: {} })
    expect(params.arguments.truncate).toBe(false)
    return Response.json({ id, result: { content: [{ text: JSON.stringify(page) }] } })
  })
  const result = await run(query)
  expect(result).toMatchObject({ code: 0, err: '' })
  expect(JSON.parse(result.out)).toEqual({ results: [{ payload }] })
  expect(request).toHaveBeenCalledTimes(3)
  expect(() => store.value(name, caller)).toThrow()
  store.projectRead(directory, owner, false)
  expect((await run(query)).err).toContain('[d1-access]')
  expect(request).toHaveBeenCalledTimes(3)
})

it('keeps D1 OAuth local, reader-only and bound across refresh and revocation', () => {
  const reader = { name, job, project, d1: true }
  const saved = {
    profile: project,
    account_id: account,
    database_id: database,
    client_id: 'test-client',
    scope: 'offline_access account:read d1.read',
    access_token: synthetic,
    refresh_token: 'test-refresh',
    expires_at: Date.now() + 100000,
  }
  store.deposit(name, Buffer.from(JSON.stringify(saved)), 'tool login', owner, '', reader)
  expect(store.projectReadState(reader, owner, { account, database })).toEqual({
    present: true,
    enabled: true,
    changed: false,
  })
  expect(store.snapshot('mirror', true).entries).toEqual([])
  for (const who of [caller, owner]) {
    expect(() => store.value(name, who)).toThrow()
    expect(() => store.toolValue(name, who)).toThrow()
    expect(() => store.allow(name, { role: 'agent' }, who)).toThrow()
    expect(() => store.grant(name, 'role', 'agent', true, who)).toThrow()
    expect(() => store.setScope(name, who, { localOnly: false })).toThrow()
    expect(() => store.set(name, 'replacement', {}, who, true)).toThrow()
  }
  const refresh = (patch: Record<string, unknown>) =>
    store.refreshProjectOAuth(reader, caller, JSON.stringify({ ...saved, ...patch }))
  for (const patch of [
    { profile: 'other' },
    { account_id: 'b'.repeat(32) },
    { database_id: database.replace('1', '8') },
    { client_id: 'different' },
    { scope: saved.scope + ' d1.write' },
    { api_token: 'invalid' },
    { expires_at: null },
    { refresh_token: '' },
  ])
    expect(() => refresh(patch)).toThrow()
  refresh({ access_token: 'rotated', scope: 'account:read d1.read offline_access' })
  expect(JSON.parse(store.projectValue(reader, caller).toString()).access_token === 'rotated').toBe(
    true,
  )
  store.projectRead(reader, owner, false)
  expect(() => refresh({ access_token: 'late' })).toThrow()
  expect(() => store.projectValue(reader, caller)).toThrow()
  expect(readFileSync(store.path, 'utf8')).not.toContain(synthetic)
})

it('accepts only the requested project reader on the configured Aico host', async () => {
  configureHub()
  const reader = 'seeyousunday-development-hunt-master'
  const args = [...ask, '--reader', reader]
  const url = 'https://hub.example/recovery-keys/reader/' + reader
  request.mockResolvedValueOnce(Response.json({ url }))
  expect((await run(args, localAgent)).out).toContain(url)
  const legacy = 'https://hub.example/recovery-keys#reader-' + reader
  request.mockResolvedValueOnce(Response.json({ url: legacy }))
  expect((await run(args, localAgent)).out).toContain(legacy)
  for (const wrong of [
    url.replace('hunt', 'nate'),
    url.replace('hub.example', 'other.example'),
    url + '?other',
  ]) {
    request.mockResolvedValueOnce(Response.json({ url: wrong }))
    expect((await run(args, localAgent)).code).toBe(1)
  }
})

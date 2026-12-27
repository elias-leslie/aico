import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fingerprint, publicKeyOf } from '@aico/fleet/identity'
import { parseNotice } from '@aico/notify'
import { planData, planItems } from '@aico/shared/project-plan'
import type { SessionDescriptor } from '@aico/tether-client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CollabStateSync } from './collab-state-sync'
import { changeReviewVersion, WebStore } from './db'
import { Router } from './http'
import { signedRecord } from './project-record-format'
import { registerProjectRecords } from './project-records'
import { registerProjectTeam } from './project-team'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

function account(name: string, role: RequestUser['role'], projects = ['app']): RequestUser {
  return {
    name,
    email: name + '@example.com',
    role,
    mode: 'cloudflare-access',
    multiUser: true,
    permissions: resolvePermissions(role, { projects, viewChanges: true, reviewChanges: true }),
  }
}
const owner = account('owner', 'owner')
const editor = account('editor', 'collaborator')
const reader = account('reader', 'collaborator')
const stranger = account('stranger', 'collaborator')
const outsider = account('outsider', 'collaborator', ['other'])
const sync = { action: 'sync' }
const workflow = {
  title: 'Form',
  summary: 'Ask before sending',
  questions: ['What time?'],
  steps: [
    { title: 'Ask', detail: 'Once', position: { x: 3, y: 6 }, branches: [{ label: 'Yes', to: 2 }] },
    { title: 'Finish', detail: 'Thank them', branches: [], terminal: true },
  ],
}
const github = 'https://github.com/team/records'
const ref = 'refs/heads/aico-records-v1'
const save = (kind: string, data: unknown, id?: string, parents?: string[]) => ({
  action: 'save',
  kind,
  data,
  id,
  parents,
})
const decision = save('decision', { title: 'Pilot', body: 'Start on Tuesday' })
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aico-project-records-'))
  const repo = join(root, 'records.git')
  git(root, 'init', '--bare', repo)
  const keys = { alpha: generateKeyPairSync('ed25519'), beta: generateKeyPairSync('ed25519') }
  const devices = {
    alpha: {
      role: 'editor',
      authors: ['alex', 'ali'],
      publicKey: publicKeyOf(keys.alpha.publicKey),
    },
    beta: { role: 'editor', authors: ['beck'], publicKey: publicKeyOf(keys.beta.publicKey) },
  }
  const grant = {
    repoUrl: repo,
    repoId: 1234,
    patLoginName: 'app-pat',
    devices,
    members: {
      'editor@example.com': { role: 'editor', author: 'ali' },
      'reader@example.com': { role: 'reader', author: 'rick' },
    },
  }
  const users = new UserDirectory({
    users: [owner, editor, reader, stranger, outsider].map((u) => ({ ...u, email: u.email! })),
  })
  const opened = new Set<WebStore>()
  const fetchFn = vi.fn<typeof fetch>()
  const secrets = { hasSecret: () => true, readSecret: () => 'fixture-login' }
  onTestFinished(() => {
    for (const store of opened) store.close()
    rmSync(root, { recursive: true, force: true })
  })

  function hub(hostName: 'alpha' | 'beta') {
    const path = join(root, hostName + '.json')
    const config = { ...grant, owner: hostName === 'alpha' ? 'alex' : 'beck' }
    function configure(override: Record<string, unknown> = {}) {
      writeFileSync(path, JSON.stringify({ projects: { app: { ...config, ...override } } }), {
        mode: 0o600,
      })
    }
    configure()
    const dataDir = join(root, hostName)
    const store = new WebStore(join(dataDir, 'web.db'), { hostName })
    opened.add(store)
    const router = new Router()
    const project = { id: 'app', name: 'App', archived: false }
    let clock = hostName === 'alpha' ? 200000 : 1000
    const controls = registerProjectRecords(router, {
      dataDir,
      hostName,
      store,
      registry: { get: () => project },
      users: () => users,
      configPath: path,
      allowLocalRepo: true,
      fetchFn,
      secrets,
      identity: { key: keys[hostName].privateKey, publicKey: devices[hostName].publicKey },
      now: () => clock,
    })
    async function chat(
      pageSize?: number,
      extra?: { launch?: (path: string) => Promise<void>; canOpenDesktop?: () => boolean },
    ) {
      const sessions: Partial<SessionDescriptor>[] = []
      const peers: { name: string; pin: string; read: () => Promise<unknown> }[] = []
      const receive = vi.fn<(notice: unknown, via: 'local') => unknown>()
      const team = registerProjectTeam(router, {
        store,
        hostName,
        dataDir,
        maxBytes: 4096,
        pageSize,
        records: controls,
        users: () => users,
        registry: { get: (id) => (id === project.id ? project : null), list: () => [project] },
        now: () => clock,
        publicHost: 'example.test',
        notifier: { receive },
        teamPeers: () => peers,
        tether: { listSessions: async () => sessions as SessionDescriptor[] },
        launch: extra?.launch,
        canOpenDesktop: extra?.canOpenDesktop,
      })
      let caller = owner
      const server = createServer((req, res) => {
        void router.handle(req, res, new URL(req.url ?? '/', 'http://localhost'), caller)
      })
      await once(server.listen(0, '127.0.0.1'), 'listening')
      onTestFinished(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api'
      async function request(
        input?: unknown,
        user = owner,
        status = 200,
        path = '/projects/app/team',
      ) {
        caller = user
        if (input && typeof input === 'object' && status !== 403) {
          const { roomId } = await request(undefined, user)
          if (input instanceof FormData) {
            if (!path.includes('?')) path += '?roomId=' + roomId
          } else input = { roomId, ...input }
        }
        const response = await fetch(
          base + path,
          input
            ? { method: 'POST', body: input instanceof FormData ? input : JSON.stringify(input) }
            : {},
        )
        const content = await response.text()
        expect(response.status, content).toBe(status)
        return response.headers.get('content-type')?.includes('application/json')
          ? JSON.parse(content)
          : content
      }
      return {
        request,
        sessions,
        receive,
        peers,
        team,
        advance: (ms: number) => {
          clock += ms
        },
        local: () => writeFileSync(path, JSON.stringify({ projects: {} })),
        unread: (user = owner) => request(undefined, user, 200, '/team/unread'),
      }
    }
    async function call(
      input?: unknown,
      user = owner,
      project = 'app',
      status = 200,
      endpoint = '/records',
    ) {
      const req = Readable.from(
        input ? [Buffer.from(JSON.stringify(input))] : [],
      ) as IncomingMessage
      req.method = input ? 'POST' : 'GET'
      let payload = ''
      const res = {
        setHeader() {},
        end(body: string) {
          payload = body
        },
      } as unknown as ServerResponse
      const url = new URL('https://example.test/api/projects/' + project + endpoint)
      expect(await router.handle(req, res, url, user)).toBe(true)
      expect(res.statusCode, payload).toBe(status)
      return JSON.parse(payload)
    }
    return {
      call,
      pairing: (input?: unknown, user = owner, status = 200) =>
        call(input, user, 'app', status, '/records/pairing'),
      path,
      store,
      configure,
      controls,
      chat,
      project,
      close: () => {
        controls.stop()
        store.close()
        opened.delete(store)
      },
    }
  }
  return { root, repo, devices, hub, fetchFn, secrets, users }
}

it('requires a live per-member Status grant and both host grants for an individual link', () => {
  const { hub, users, devices } = fixture()
  const { configure, controls, project } = hub('alpha')
  const user = { ...editor, permissions: { ...editor.permissions, hosts: ['beta'] } }
  const grant = { role: 'editor', author: 'ali', status: true, backupReaders: true }
  const update = (member: object) =>
    configure({
      members: {
        'editor@example.com': member,
        'reader@example.com': { role: 'reader', author: 'rick' },
      },
      devices: { ...devices, beta: { ...devices.beta, authors: ['ali'] } },
    })
  expect(controls.statusAccess(user).size).toBe(0)
  expect(controls.canManageReaders('app', user)).toBe(false)
  update({ ...grant, backupReaders: false })
  expect(controls.canManageReaders('app', user)).toBe(false)
  update(grant)
  expect(controls.canManageReaders('app', user)).toBe(true)
  expect(controls.canManageReaders('app', reader)).toBe(false)
  expect(controls.canManageReaders('app', { ...user, mode: 'local' })).toBe(false)
  expect(controls.statusAccess(user).get('app')).toEqual([])
  users.replace({ users: [owner, user, reader].map((u) => ({ ...u, email: u.email! })) })
  expect(controls.statusAccess(user).get('app')).toEqual(['beta'])
  expect(controls.statusAccess(reader).size).toBe(0)
  expect(controls.statusAccess({ ...user, mode: 'local' }).size).toBe(0)
  expect(
    controls.statusAccess({ ...user, permissions: { ...user.permissions, projects: [] } }).size,
  ).toBe(0)
  update({ ...grant, expiresAt: 100 })
  expect(controls.canManageReaders('app', user)).toBe(false)
  expect(controls.statusAccess(user).size).toBe(0)
  update(grant)
  project.archived = true
  expect(controls.statusAccess(user).size).toBe(0)
  project.archived = false
  users.replace({ users: [{ ...owner, email: owner.email! }] })
  expect(controls.statusAccess(user).size).toBe(0)
})

it('publishes through a private outbox after restart, keeps both offline versions across clock skew and resolves by ancestry', async () => {
  const { repo, hub } = fixture()
  const a = hub('alpha')
  let b = hub('beta')
  const shared = await a.call(save('workflow', workflow))
  expect(shared).toMatchObject({ pending: 1, state: 'saved', lastSyncAt: null })
  const [
    {
      id,
      heads: [{ version }],
    },
  ] = shared.records
  expect(await a.call(sync)).toMatchObject({ state: 'published', pending: 0 })
  expect(await b.call(sync)).toMatchObject({
    state: 'applied',
    records: [{ id, heads: [{ version, data: workflow }] }],
  })
  const patch = (title: string) => save('workflow', { ...workflow, title }, id, [version])
  await a.call(patch('Change A'))
  await b.call(patch('Change B'))
  await b.call(patch('Change B'))
  await b.call(patch('Stale'), owner, 'app', 409)
  await a.call(sync)
  renameSync(repo, repo + '.offline')
  expect(await b.call(sync)).toMatchObject({ state: 'off', pending: 1 })
  b.close()
  b = hub('beta')
  expect(await b.call()).toMatchObject({
    state: 'saved',
    pending: 1,
    records: [{ heads: [{ data: { title: 'Change B' } }] }],
  })
  renameSync(repo + '.offline', repo)
  expect(await b.call(sync)).toMatchObject({ state: 'conflict', pending: 0 })
  const [both] = (await a.call(sync)).records
  expect(both.history).toHaveLength(1)
  expect(both.heads.map((h: { author: string }) => h.author).sort()).toEqual(['alex', 'beck'])
  const chosen = save(
    'workflow',
    { ...workflow, title: 'Agreed' },
    id,
    both.heads.map((h: { version: string }) => h.version),
  )
  await a.call(chosen)
  await a.call(sync)
  const latest = (await b.call(sync)).records[0]
  expect(latest.heads).toMatchObject([{ data: { title: 'Agreed' } }])
  expect(latest.history).toHaveLength(3)
  await b.call({ action: 'remove', kind: 'workflow', id, parents: [latest.heads[0].version] })
  await b.call(sync)
  expect((await a.call(sync)).records[0].heads).toMatchObject([{ data: null }])
  expect(git(repo, 'ls-tree', '--name-only', ref).split('\n')).toHaveLength(5)
})

it('imports only explicitly selected versioned public fields, never private billing, notes, contacts or device credentials', async () => {
  const { hub, repo } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const id = randomUUID()
  const version = randomUUID()
  a.store.saveOwnerBilling('project-workflow:' + id, {
    projectId: 'app',
    workflow: {
      ...workflow,
      id,
      version,
      notes: 'private-notes',
      editors: ['listed@example.com'],
      source: 'local-only',
    },
  })
  const mile = randomUUID()
  a.store.saveOwnerBilling('project-milestone:' + mile, {
    projectId: 'app',
    notice: 'private-notice',
    milestone: {
      id: mile,
      version,
      title: 'Launch',
      target: '2026-12-27',
      confirmed: true,
      done: false,
      scope: 'private-scope',
      checkOn: '2026-11-15',
      review: 'private-review',
    },
  })
  a.store.saveOwnerBilling('billing-evidence:app', 'private-invoice')
  a.store.saveOwnerBilling('timeline-feedback:app:reply', 'private-feedback')
  a.store.saveOwnerBilling('project-workflow:another', {
    projectId: 'other',
    workflow: { ...workflow, version },
  })
  const share = { action: 'share', kind: 'workflow', id, version }
  await a.call({ ...share, version: 'stale' }, owner, 'app', 409)
  await a.call({ ...share, id: 'another' }, owner, 'app', 409)
  await a.call(share, editor, 'app', 403)
  await a.call(share)
  await a.call({ ...share, kind: 'milestone', id: mile }, owner, 'app', 409)
  expect(a.store.ownerBilling('project-milestone:' + mile)).toContain('private-scope')
  expect((await a.call(sync)).pending).toBe(0)
  const output = await b.call(sync)
  expect(output.records).toHaveLength(1)
  const files = git(repo, 'ls-tree', '--name-only', ref).split('\n')
  const content = files.map((name) => git(repo, 'show', ref + ':' + name)).join('')
  expect(content).not.toContain('Launch')
  expect(content).toContain('Ask before sending')
  expect(content).not.toMatch(
    /private-|@example|local-only|fixture-login|editors|notes|feedback|billing|scope|checkOn|alpha/,
  )
  expect(b.store.ownerBilling('project-milestone:' + mile)).toBeNull()
  expect(a.store.ownerBilling('project-workflow:' + id)).toContain('private-notes')
  const legacy = new CollabStateSync({
    dataDir: repo,
    hostName: 'alpha',
    configPath: repo + '.json',
    allowLocalRepo: true,
    reservedRepo: a.controls.reservedRepo,
  })
  expect(() => legacy.updateConfig({ repoUrl: repo })).toThrow('separate')
})

it('checks project, user, role, active author and signer each time, including for queued edits', async () => {
  const { hub, devices } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  expect(await a.call(undefined, owner, 'other')).toMatchObject({ enabled: false, records: [] })
  await a.call(decision, editor, 'other', 403)
  await a.call(decision, stranger, 'app', 403)
  await a.call(undefined, outsider, 'app', 403)
  await a.call(decision, { ...editor, mode: 'local' }, 'app', 403)
  await a.call(decision, reader, 'app', 403)
  await a.call({ ...decision, author: 'forged' }, editor)
  expect(await a.call(undefined, reader)).toMatchObject({
    canEdit: false,
    records: [{ heads: [{ author: 'ali' }] }],
  })
  a.configure({ members: {} })
  expect(await a.call(sync)).toMatchObject({ state: 'blocked', pending: 1 })
  expect((await b.call(sync)).records).toEqual([])
  a.configure()
  expect((await a.call(sync)).pending).toBe(0)
  b.configure({ devices: { beta: devices.beta } })
  expect(await b.call(sync)).toMatchObject({ state: 'blocked', records: [] })
  b.configure({ devices: { ...devices, beta: { ...devices.beta, expiresAt: 999 } } })
  expect(await b.call()).toMatchObject({ enabled: false, state: 'blocked', records: [] })
  // The device may expire after the Team session check but before Plan resolves the signer.
  for (const change of [undefined, save('milestone', { title: 'Blocked item' })])
    expect(() => b.controls.guestPlan('app', owner, change)).toThrow(
      expect.objectContaining({
        status: 409,
        detail: 'Check the project records configuration and device access.',
      }),
    )
  expect(b.store.projectRecords('app:1234', 'milestones')).toEqual([])
})

it('blocks credential-shaped values, unknown fields, local paths and unsafe destinations before journaling', async () => {
  const { hub, fetchFn } = fixture()
  const a = hub('alpha')
  for (const data of [
    { ...workflow, editors: ['someone'] },
    { ...workflow, notes: 'private' },
    { ...workflow, steps: [{ ...workflow.steps[1], script: 'run' }] },
  ])
    await a.call(save('workflow', data), owner, 'app', 422)
  for (const data of [
    { body: '<script>bad</script>' },
    { body: 'password=sample' },
    { body: '/home/user/docs' },
    { files: ['../outside'] },
    { body: 'notes@example.org' },
    { url: 'https://ex.org/?code=123' },
    { url: 'file:///private' },
    { url: 'https://127.0.0.1/path' },
    { invoiceId: 'invoice' },
    { timeZone: 'Wrong' },
  ])
    await a.call(save('decision', { ...(decision.data as object), ...data }), owner, 'app', 422)
  expect((await a.call()).records).toEqual([])
  a.configure({ repoUrl: github })
  for (const changes of [
    { private: false },
    { id: 1211 },
    { full_name: 'wrong/records' },
    { fork: true },
  ]) {
    fetchFn.mockResolvedValueOnce(
      Response.json({
        private: true,
        id: 1234,
        full_name: 'team/records',
        fork: false,
        ...changes,
      }),
    )
    const result = await a.call(sync)
    expect(result.state).toBe('blocked')
    expect(JSON.stringify(result)).not.toContain('fixture-login')
  }
})

it('recovers from a lost publish acknowledgment without a second commit or duplicate version', async () => {
  const { hub, repo } = fixture()
  let a = hub('alpha')
  await a.call(decision)
  const accept = a.store.acceptProjectRecords.bind(a.store)
  vi.spyOn(a.store, 'acceptProjectRecords').mockImplementation((scope, rows, checkpoint) => {
    if (rows.length) throw new Error('Interrupted after push')
    accept(scope, rows, checkpoint)
  })
  expect(await a.call(sync)).toMatchObject({ state: 'off', pending: 1 })
  const pushed = git(repo, 'rev-parse', ref)
  a.close()
  a = hub('alpha')
  expect(await a.call(sync)).toMatchObject({
    state: 'published',
    pending: 0,
    records: [{ history: [] }],
  })
  expect(git(repo, 'rev-parse', ref)).toBe(pushed)
})

it('publishes from a verified local tip without another fetch and repairs a missing cache', async () => {
  const { root, hub } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const cache = join(root, 'alpha/project-record-repos/app-1234')
  await a.call(decision)
  expect(await a.call(sync)).toMatchObject({ state: 'published' })
  const marker = join(cache, 'FETCH_HEAD')
  writeFileSync(marker, '')
  await a.call(save('knowledge', { title: 'Terms', body: 'Start with a pilot.' }))
  expect(await a.call(sync)).toMatchObject({ state: 'published' })
  expect(readFileSync(marker, 'utf8')).toBe('')
  rmSync(cache, { recursive: true })
  await a.call(save('knowledge', { title: 'Scope', body: 'One project.' }))
  expect(await a.call(sync)).toMatchObject({ state: 'published' })
  expect(readFileSync(marker, 'utf8')).not.toBe('')
  expect((await b.call(sync)).records).toHaveLength(3)
})

it('rejects forged content even when the filename matches its hash, detects rewind and retains the accepted local copy', async () => {
  const { hub, root, repo } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  await a.call(decision)
  await a.call(sync)
  const first = git(repo, 'rev-parse', ref)
  await a.call(save('knowledge', { title: 'Terms', body: 'A pilot means a trial.' }))
  await a.call(sync)
  const current = git(repo, 'rev-parse', ref)
  const approved = await b.call(sync)
  expect(approved.records).toHaveLength(2)
  git(repo, 'update-ref', ref, first)
  expect(await b.call(sync)).toMatchObject({ state: 'blocked', records: approved.records })
  git(repo, 'update-ref', ref, current)
  const copy = join(root, 'forged')
  git(root, 'clone', '-b', 'aico-records-v1', repo, copy)
  const original = a.store.projectRecords('app:1234')[0].document
  const edited = original.replace('Start on Tuesday', 'Changed without signing')
  const name = createHash('sha256').update(edited).digest('hex') + '.json'
  writeFileSync(join(copy, name), edited)
  git(copy, 'add', name)
  git(copy, 'commit', '-m', 'Synthetic invalid signature')
  git(copy, 'push', 'origin', 'HEAD:' + ref)
  expect(await b.call(sync)).toMatchObject({ state: 'blocked', records: approved.records })
  expect(b.store.projectCheckpoint('app:1234')?.tip).toBe(current)
})

it('preserves each commit assessment, gates review visibility, rejects impersonation and never applies reviews to billing or deployment', async () => {
  const { hub } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const revision = '12345678abcdef0987654321ff00112233445566'
  const input = {
    changeKey: 'app:' + revision,
    projectId: 'app',
    updatedByEmail: editor.email,
    status: 'reviewed' as const,
    note: 'Ready for another look',
  }
  const saved = a.store.setChangeReview(input)
  const share = {
    action: 'share',
    kind: 'review',
    id: input.changeKey,
    version: changeReviewVersion(saved),
  }
  await a.call(share, owner, 'app', 403)
  await a.call({ ...share, version: saved.updated_at }, editor, 'app', 409)
  await a.call(share, editor)
  await a.call(share, editor)
  await a.call(sync)
  const { records } = await b.call(sync)
  expect(records).toHaveLength(1)
  const [
    {
      id,
      heads: [head],
    },
  ] = records
  expect(head.data).toMatchObject({ revision, status: 'reviewed', body: input.note })
  expect(b.store.listChangeReviews().size).toBe(0)
  const withdraw = save('review', { ...head.data, status: 'withdrawn' }, id, [head.version])
  await b.call(withdraw, owner, 'app', 422)
  await a.call({ ...withdraw, data: { ...head.data, revision: 'another' } }, editor, 'app', 422)
  const restricted = { ...editor, permissions: { ...editor.permissions, viewChanges: false } }
  expect((await a.call(undefined, restricted)).records).toEqual([])
  await a.call(withdraw, restricted, 'app', 403)
  await a.call(withdraw, editor)
  await a.call(sync)
  expect((await b.call(sync)).records).toMatchObject([
    {
      heads: [{ author: 'ali', data: { status: 'withdrawn' } }],
      history: [{ data: { status: 'reviewed' } }],
    },
  ])
})

it('keeps an archived project and an unconfigured host inactive even with queued work', async () => {
  const { hub, repo } = fixture()
  const a = hub('alpha')
  await a.call(decision)
  a.project.archived = true
  a.controls.start()
  await a.call(sync, owner, 'app', 404)
  await a.call(undefined, owner, 'app', 404)
  a.controls.stop()
  expect(git(repo, 'for-each-ref')).toBe('')
  a.project.archived = false
  a.configure({ repoId: 2345 })
  expect(await a.call()).toMatchObject({ records: [], pending: 0 })
  a.configure()
  expect((await a.call()).pending).toBe(1)
})

it('will not deliver a legacy billing outbox to a reserved project repo, including after a settings change', async () => {
  const { hub, repo, root, secrets } = fixture()
  const a = hub('alpha')
  a.configure({ repoUrl: github })
  const legacy = new CollabStateSync({
    dataDir: join(root, 'old'),
    hostName: 'alpha',
    configPath: join(root, 'legacy.json'),
    allowLocalRepo: true,
    reservedRepo: a.controls.reservedRepo,
    secrets,
  })
  legacy.updateConfig({ repoUrl: repo })
  await legacy.appendTimeEntry(
    {
      id: 'private',
      project_id: 'app',
      minutes: 25,
      started_at: '2026-11-05',
    },
    { push: false },
  )
  a.configure()
  expect((await legacy.syncNow()).state).not.toBe('synced')
  expect(git(repo, 'for-each-ref')).toBe('')
  expect((await a.call(sync)).records).toEqual([])
  await a.call(decision)
  expect((await a.call(sync)).pending).toBe(0)
  // A hub without the new local project config must still detect an existing
  // records branch before trying to publish its legacy 'main' branch.
  a.configure({ repoUrl: github })
  expect((await legacy.syncNow()).state).not.toBe('synced')
  expect(git(repo, 'for-each-ref', '--format=%(refname)')).toBe(ref)
})

it('automatically publishes a saved handoff and applies it on reconnect without opening an owner session', async () => {
  const { hub } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const data = {
    title: 'Church form',
    body: 'The pilot can begin',
    assignee: 'sam',
    branch: 'sam/pilot',
    next: 'Confirm time',
    blocker: 'Room',
    source: 'Meeting',
    timeZone: 'America/New_York',
    commit: 'df12346',
    files: ['src/form.ts'],
    checks: ['Unit tests passed'],
    dependencies: ['Review'],
    url: 'https://preview.example.org/pilot',
  }
  const observed = (store: WebStore) => {
    const accept = store.acceptProjectRecords.bind(store)
    return new Promise<void>((resolve) => {
      vi.spyOn(store, 'acceptProjectRecords').mockImplementation((scope, rows, checkpoint) => {
        accept(scope, rows, checkpoint)
        if (rows.length) resolve()
      })
    })
  }
  const acknowledged = observed(a.store)
  a.controls.start()
  const request = save('handoff', data, randomUUID())
  await a.call(request)
  await acknowledged
  a.controls.stop()
  const applied = observed(b.store)
  b.controls.start()
  await applied
  b.controls.stop()
  expect(await b.call()).toMatchObject({
    pending: 0,
    records: [{ heads: [{ data, state: 'applied' }] }],
  })
})

it('rejects a replay with noncanonical signature encoding and valid records bound to another repository', async () => {
  const { hub, root, repo } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  await a.call(decision)
  await a.call(sync)
  b.configure({ repoId: 2345 })
  expect(await b.call(sync)).toMatchObject({ state: 'blocked', records: [] })
  b.configure()
  expect((await b.call(sync)).records).toHaveLength(1)
  const copy = join(root, 'replay')
  git(root, 'clone', '-b', 'aico-records-v1', repo, copy)
  const original = JSON.parse(a.store.projectRecords('app:1234')[0].document)
  original.signature += ' '
  const replay = JSON.stringify(original)
  const name = createHash('sha256').update(replay).digest('hex') + '.json'
  writeFileSync(join(copy, name), replay)
  git(copy, 'add', name)
  git(copy, 'commit', '-m', 'Synthetic duplicate')
  git(copy, 'push', 'origin', 'HEAD:' + ref)
  expect(await b.call(sync)).toMatchObject({
    state: 'blocked',
    records: [{ heads: [{ author: 'alex' }] }],
  })
})

it('keeps a local project room private, marks reads per person and expires each browser independently', async () => {
  const { users, hub } = fixture()
  const a = hub('alpha')
  const { request, local, unread, receive, advance, sessions } = await a.chat()
  local()
  const reduced = {
    ...stranger,
    permissions: resolvePermissions('collaborator', { projects: ['app'], viewChanges: true }),
  }
  users.replace({
    users: [owner, editor, reader, reduced, outsider].map((u) => ({ ...u, email: u.email! })),
  })
  expect(await unread(outsider)).toEqual({ projects: [] })
  expect(await unread(reduced)).toEqual({ projects: [] })
  await request(undefined, reduced, 403)
  await request(undefined, outsider, 403)
  const viewId = randomUUID()
  const pulse = { action: 'heartbeat', active: true, viewId, focus: 'Testing the layout' }
  const first = await request(pulse, editor)
  expect(first.remote).toBe(false)
  expect(first.members.map((m: { name: string }) => m.name)).toEqual(['owner', 'editor', 'reader'])
  const editorId = first.me
  const member = async () =>
    (await request()).members.find((m: { id: string }) => m.id === editorId)
  expect(await member()).toMatchObject({ state: 'online', focus: pulse.focus })
  expect((await unread()).projects[0]).toMatchObject({ online: 1, unread: 0, latestId: null })
  await request({ ...pulse, viewId: randomUUID(), active: false, focus: '' }, editor)
  expect((await member()).state).toBe('online')
  await request({ action: 'leave', viewId }, editor)
  expect(await member()).toMatchObject({ state: 'away', focus: null })
  await request(pulse, editor)
  advance(15000)
  expect((await member()).state).toBe('away')
  advance(15000)
  expect(await member()).toMatchObject({ state: 'offline', focus: null, lastSeen: null })
  const session = {
    id: 's',
    name: 'Visible',
    projectId: 'app',
    host: 'alpha',
    state: 'working',
    status: 'running',
    doing: 'private',
  }
  sessions.push(
    session as SessionDescriptor,
    { ...session, id: 'o', host: 'other' } as SessionDescriptor,
    { ...session, id: 'h', projectId: 'hidden' } as SessionDescriptor,
    { ...session, id: 'p', peer: 'remote' } as unknown as SessionDescriptor,
  )
  for (const sid of ['s', 'o', 'h', 'p']) a.store.setSessionOwner(sid, owner.email!, owner.name)
  const as = (yourSessions: 'watch' | 'hidden') => ({
    ...editor,
    permissions: resolvePermissions('collaborator', {
      ...editor.permissions,
      hosts: ['alpha'],
      yourSessions,
    }),
  })
  expect(JSON.stringify(await request(undefined, as('hidden')))).not.toContain('Visible')
  const visible = await request(undefined, as('watch'))
  expect(visible.members[0].sessions).toEqual([{ id: 's', name: 'Visible', state: 'working' }])
  expect(JSON.stringify(visible)).not.toMatch(/private|@example/)
  const send = {
    action: 'send',
    id: randomUUID(),
    text: 'Ready to review',
    notify: ['owner'],
    author: 'owner',
  }
  await request({ ...send, text: '  ' }, editor, 422)
  await request({ ...send, notify: ['unknown'] }, editor, 422)
  await request({ ...send, text: '<script>no</script>' }, editor, 422)
  await request({ ...send, text: 'https://example.org/?login=private' }, editor, 422)
  expect((await request(send, editor)).messages[0]).toMatchObject({
    author: editorId,
    state: 'local',
    unread: false,
  })
  await request(send, editor)
  await request({ ...send, text: 'Changed' }, editor, 409)
  expect(receive).toHaveBeenCalledTimes(1)
  const notification = receive.mock.calls[0][0]
  expect(parseNotice(notification)).toMatchObject({ source: 'project-chat', push: 'tray' })
  expect(JSON.stringify(notification)).not.toContain(send.text)
  expect((await unread()).projects).toEqual([
    {
      id: 'app',
      roomId: expect.any(String),
      name: 'App',
      online: 0,
      unread: 1,
      latestId: send.id,
      notified: true,
    },
  ])
  expect((await request({ action: 'read', ids: [send.id] })).unread).toBe(0)
  expect((await unread(reader)).projects[0]).toMatchObject({ unread: 1, notified: false })
  expect(a.store.listTimeActivity({ projectId: 'app' })).toEqual([])
  expect(a.store.listTimeEntries()).toEqual([])
  users.replace({ users: [owner, reader].map((u) => ({ ...u, email: u.email! })) })
  await request(undefined, editor, 403)
  expect((await request()).messages[0].name).toBe('Former member')
  a.configure()
  expect((await request()).messages).toEqual([])
  a.project.archived = true
  expect(await unread()).toEqual({ projects: [] })
})

it('delivers signed messages and mentions across offline hubs and keeps the actual uploads on their authorized origin', async () => {
  const { hub, devices, repo } = fixture()
  const a = hub('alpha'),
    b = hub('beta')
  const alpha = await a.chat(),
    beta = await b.chat()
  const path = '/projects/app/team/files'
  const form = new FormData()
  form.append('file', new Blob(['file contents'], { type: 'text/plain' }), 'local-name.txt')
  const file = await alpha.request(form, editor, 200, path)
  const download = path + '/' + file.id
  await alpha.request(undefined, owner, 403, download)
  const send = {
    action: 'send',
    id: randomUUID(),
    text: 'Could you check?',
    attachments: [file.id],
    notify: ['beck'],
  }
  await alpha.request(send, owner, 422)
  await alpha.request(send, reader, 403)
  await alpha.request(send, stranger, 403)
  expect((await alpha.request(undefined, reader)).canSend).toBe(false)
  const first = await alpha.request(send, editor)
  expect(first.messages).toMatchObject([{ state: 'saved', attachments: [file], author: 'ali' }])
  expect(await alpha.request(undefined, reader, 200, download)).toBe('file contents')
  await alpha.request(undefined, stranger, 403, download)
  await alpha.request(send, editor)
  await a.call(save('message', { text: 'bypass', files: [], notify: [] }), editor, 'app', 403)
  expect((await a.call()).records).toEqual([])
  renameSync(repo, repo + '.offline')
  expect((await a.call(sync)).state).toBe('off')
  renameSync(repo + '.offline', repo)
  await a.call(sync)
  expect((await alpha.request()).messages).toMatchObject([{ state: 'published' }])
  const records = git(repo, 'ls-tree', '--name-only', ref).split('\n')
  expect(records).toHaveLength(1)
  const envelope = git(repo, 'show', ref + ':' + records[0])
  expect(envelope).toContain(file.id)
  expect(envelope).not.toMatch(/local-name|file contents|example.com|project-chat/)
  expect((await b.call(sync)).records).toEqual([])
  const incoming = (await beta.request()).messages
  expect(incoming).toMatchObject([
    {
      author: 'ali',
      state: 'applied',
      text: send.text,
      remoteFiles: { count: 1, urls: [] },
      attachments: [],
      notified: true,
      unread: true,
    },
  ])
  expect(beta.receive).toHaveBeenCalledTimes(1)
  await beta.request(undefined, owner, 403, download)
  b.configure({
    devices: { ...devices, alpha: { ...devices.alpha, hubUrl: 'https://alpha.example.org' } },
  })
  expect((await beta.request()).messages[0].remoteFiles.urls).toEqual([
    'https://alpha.example.org/api' + download,
  ])
  await beta.request({ action: 'send', text: 'Checked', id: randomUUID(), notify: ['ali'] })
  await b.call(sync)
  await a.call(sync)
  expect((await alpha.request(undefined, editor)).messages[0]).toMatchObject({
    text: 'Checked',
    notified: true,
  })
  expect(alpha.receive).not.toHaveBeenCalled()
  a.configure({ members: {} })
  await alpha.request(undefined, editor, 403, download)
  expect((await alpha.request()).members.map((m: { id: string }) => m.id)).not.toContain('ali')
  b.configure({
    devices: { ...devices, alpha: { ...devices.alpha, hubUrl: 'http://alpha.example.org' } },
  })
  await beta.request(undefined, owner, 403)
})

it('shares only an ephemeral, named focus with a matching pinned device and project', async () => {
  const { hub, devices } = fixture()
  const a = hub('alpha'),
    b = hub('beta')
  const alpha = await a.chat(),
    beta = await b.chat()
  const pin = fingerprint(devices.beta.publicKey)
  const pull = () => alpha.team.presence('beta', pin, 'app', 1234)
  await alpha.request({ action: 'heartbeat', active: true, focus: 'Reviewing forms' }, editor)
  expect(pull()).toEqual({
    members: [{ author: 'ali', active: true, focus: 'Reviewing forms' }],
    tip: null,
  })
  expect(() => alpha.team.presence('beta', 'wrong', 'app', 1234)).toThrow()
  expect(() => alpha.team.presence('beta', pin, 'app', 55)).toThrow()
  beta.peers.push({
    name: 'alpha',
    pin: fingerprint(devices.alpha.publicKey),
    read: async () => ({
      ...pull(),
      members: [...pull().members, { author: 'beck', active: true }],
    }),
  })
  const snapshot = await beta.request({ action: 'heartbeat', active: false }, reader)
  expect(snapshot.members.find((m: { id: string }) => m.id === 'ali')).toMatchObject({
    state: 'online',
    focus: 'Reviewing forms',
  })
  expect(snapshot.members[0]).toMatchObject({ id: 'beck', state: 'offline' })
  expect(
    beta.team.presence('alpha', fingerprint(devices.alpha.publicKey), 'app', 1234).members,
  ).toEqual([])
  a.configure({ devices: { ...devices, beta: { ...devices.beta, expiresAt: 1000 } } })
  expect(pull).toThrow()
  beta.advance(30000)
  expect((await beta.unread()).projects[0].online).toBe(0)
})

it('allows code discussion and source lines without accepting arbitrary anchors or malformed metadata', async () => {
  const { hub, fetchFn } = fixture()
  const a = hub('alpha')
  const value = {
    title: 'Parser',
    body: 'Run parse<T> with pnpm@12.13.0',
    url: 'https://example.org/team/code.ts#L9-L17',
  }
  await a.call(save('reference', value))
  await a.call(
    save('reference', { ...value, url: 'https://example.org/#login' }),
    owner,
    'app',
    422,
  )
  a.configure({ repoUrl: github })
  fetchFn.mockResolvedValueOnce(new Response('truncated'))
  expect(await a.call(sync)).toMatchObject({ state: 'blocked', pending: 1 })
})

it('retains accepted history but never trusts an unseen record on the signer’s own time alone', async () => {
  const { hub, devices } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  await b.call(decision)
  await b.call(sync)
  expect((await a.call(sync)).records).toHaveLength(1)
  await b.call(save('handoff', { title: 'Handoff', body: 'Ready' }))
  await b.call(sync)
  a.configure({ devices: { ...devices, beta: { ...devices.beta, expiresAt: 100000 } } })
  const result = await a.call(sync)
  expect(result.state).toBe('blocked')
  expect(result.records).toHaveLength(1)
  expect(result.records[0].kind).toBe('decision')
})

it('reads local status and unread counts without initiating a remote exchange', async () => {
  const { hub, fetchFn } = fixture()
  const a = hub('alpha')
  const chat = await a.chat()
  chat.local()
  a.controls.start()
  try {
    a.configure({ repoUrl: github })
    expect((await a.call()).enabled).toBe(true)
    expect((await chat.unread()).projects).toHaveLength(1)
    expect((await chat.request()).messages).toHaveLength(0)
    expect(fetchFn).not.toHaveBeenCalled()
  } finally {
    a.controls.stop()
  }
})

it('guards drafts against changed recipients and keeps earlier local messages and files with their original readers', async () => {
  const { hub, users } = fixture()
  const a = hub('alpha')
  const { request, local } = await a.chat()
  local()
  const roster = (members: RequestUser[]) =>
    users.replace({ users: members.map((u) => ({ ...u, email: u.email! })) })
  roster([owner, editor])
  const { roomId } = await request()
  const path = '/projects/app/team'
  const form = new FormData()
  form.append('file', new Blob(['early text'], { type: 'text/plain' }), 'early.txt')
  const file = await request(form, owner, 200, path + '/files')
  const send = {
    action: 'send',
    id: randomUUID(),
    text: 'Before enrollment',
    roomId,
    attachments: [file.id],
  }
  await request(send)
  await request({ action: 'heartbeat', active: true, focus: 'Early draft', roomId })
  roster([owner, editor, reader])
  await request({ ...send, id: randomUUID() }, owner, 409)
  await request(form, owner, 409, path + '/files?roomId=' + roomId)
  await request({ action: 'heartbeat', active: true, focus: 'New', roomId }, owner, 409)
  const newReader = await request(undefined, reader)
  expect(newReader.messages).toEqual([])
  expect(newReader.members[0].focus).toBeNull()
  await request(undefined, reader, 403, path + '/files/' + file.id)
  a.configure()
  const current = await request()
  expect(current).toMatchObject({ messages: [], localHistory: true })
  await request({ ...send, id: randomUUID() }, owner, 409)
  await request({ action: 'read', roomId, ids: [send.id] }, owner, 409)
  await request(undefined, owner, 409, path + '/history?local=1&roomId=' + roomId)
  const history = async (user: RequestUser) =>
    request(
      undefined,
      user,
      200,
      path + '/history?local=1&roomId=' + (await request(undefined, user)).roomId,
    )
  expect((await history(editor)).messages).toMatchObject([
    { text: send.text, attachments: [file], unread: false, notified: false },
  ])
  expect((await request(undefined, reader)).localHistory).toBe(false)
  expect((await history(reader)).messages).toEqual([])
  await request(undefined, reader, 403, path + '/files/' + file.id)
  expect(await request(undefined, editor, 200, path + '/files/' + file.id)).toBe('early text')
  expect(a.store.projectRecords('app:1234')).toEqual([])
})

it('pages by date and ID, tracks new arrivals separately, and reuses unchanged chat on heartbeat', async () => {
  const { hub } = fixture()
  const { request, local, unread } = await hub('alpha').chat(2)
  local()
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort()
  for (const id of [ids[1], ids[2], ids[0]]) {
    await request(
      { action: 'send', text: id.slice(0, 8), id, notify: id === ids[1] ? ['owner'] : [] },
      editor,
    )
  }
  const view = await request()
  expect(view).toMatchObject({ older: true, unread: 3, messages: [{ id: ids[1] }, { id: ids[2] }] })
  const summary = (await unread()).projects[0]
  expect(summary).toMatchObject({ latestId: ids[0], notified: true, unread: 3 })
  const pulse = { action: 'heartbeat', active: true, knownRevision: view.revision }
  expect(await request(pulse)).toMatchObject({ unchanged: true, messages: [] })
  const history = await request(
    undefined,
    owner,
    200,
    '/projects/app/team/history?before=' + ids[1] + '&roomId=' + view.roomId,
  )
  expect(history).toMatchObject({ older: false, messages: [{ id: ids[0] }] })
  await request({ action: 'read', ids: [ids[1]] })
  expect(await request(pulse)).toMatchObject({ unchanged: false, unread: 2 })
  expect((await unread()).projects[0].notified).toBe(false)
})

it('enables desktop attachment open only for local owner sessions and enforces message membership', async () => {
  const { hub } = fixture()
  const a = hub('alpha')
  const launch = vi.fn(async (_path: string) => {})
  let desktopAvailable = true
  const { request, local } = await a.chat(undefined, {
    launch,
    canOpenDesktop: () => desktopAvailable,
  })
  local()
  const localOwner: RequestUser = { ...owner, mode: 'local' }
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const uploadForm = (bytes: Buffer | string, name: string, type: string) => {
    const form = new FormData()
    form.append('file', new Blob([bytes], { type }), name)
    return form
  }

  // Collaborator uploads a screenshot and an HTML file, but has not sent them yet.
  const shot = await request(
    uploadForm(png, 'bug-screen.png', 'image/png'),
    editor,
    200,
    '/projects/app/team/files',
  )
  const html = await request(
    uploadForm('<script>x</script>', 'bad.html', 'text/html'),
    editor,
    200,
    '/projects/app/team/files',
  )

  // Unsent files cannot be opened even by the local owner (teamHasFile enforced).
  await request({}, localOwner, 403, `/projects/app/team/files/${shot.id}/open-in-app`)

  // Once sent in chat, local owner sees desktopOpen: true and desktop: true only on safe files.
  await request(
    {
      action: 'send',
      id: randomUUID(),
      text: 'Look at this screenshot',
      attachments: [shot.id, html.id],
      notify: [],
    },
    editor,
  )
  const localSnap = await request(undefined, localOwner)
  expect(localSnap.desktopOpen).toBe(true)
  expect(localSnap.messages[0].attachments).toEqual([{ ...shot, desktop: true }, html])

  // Local owner opens the collaborator's screenshot in the system default app.
  const opened = await request(
    {},
    localOwner,
    200,
    `/projects/app/team/files/${shot.id}/open-in-app`,
  )
  expect(opened).toEqual({ host: 'alpha' })
  expect(launch).toHaveBeenCalledTimes(1)
  expect(launch.mock.calls[0][0]).toMatch(/team-files\/opened\/.*\/bug-screen\.png$/)

  // HTML attachment is still refused with 415.
  await request({}, localOwner, 415, `/projects/app/team/files/${html.id}/open-in-app`)

  // Remote owner (Cloudflare Access) and collaborator never get desktopOpen and are refused 403.
  const remoteSnap = await request(undefined, owner)
  expect(remoteSnap.desktopOpen).toBe(false)
  expect(remoteSnap.messages[0].attachments).toEqual([shot, html])
  await request({}, owner, 403, `/projects/app/team/files/${shot.id}/open-in-app`)

  const collabSnap = await request(undefined, editor)
  expect(collabSnap.desktopOpen).toBe(false)
  expect(collabSnap.messages[0].attachments).toEqual([shot, html])
  await request({}, editor, 403, `/projects/app/team/files/${shot.id}/open-in-app`)

  // Headless local server advertises desktopOpen: false.
  desktopAvailable = false
  expect((await request(undefined, localOwner)).desktopOpen).toBe(false)
  expect(launch).toHaveBeenCalledTimes(1)
})

it('pairs editor devices from public files and synchronizes records and Team in both directions', async () => {
  const { hub, devices } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  a.configure({ devices: { alpha: devices.alpha } })
  const unrelated = {
    repoId: 777,
    repoUrl: github,
    owner: 'beck',
    members: {},
    devices: { beta: devices.beta },
    patLoginName: 'other-login',
  }
  writeFileSync(b.path, JSON.stringify({ projects: { other: unrelated } }))
  await a.pairing(undefined, editor, 403)
  await b.pairing({ action: 'enroll' }, stranger, 403)
  const info = await a.pairing()
  expect(info.editors.map((item: { email: string }) => item.email)).toEqual([
    '',
    editor.email,
    stranger.email,
  ])
  const { device, code } = await b.pairing()
  expect(device).toEqual({ name: 'beta', publicKey: devices.beta.publicKey })
  // An existing Mac kit includes the human confirmation code in its aico-peer file.
  // It must still be supplied independently and cannot choose a different alias.
  const file =
    'aico-peer:' +
    Buffer.from(JSON.stringify({ ...device, role: 'full', code, dial: true })).toString('base64url')
  const invite = { action: 'invite', email: editor.email, author: 'ali', file, code }
  const before = readFileSync(a.path, 'utf8')
  await a.pairing({ ...invite, code: 'NO' }, owner, 422)
  await a.pairing({ ...invite, author: 'alex' }, owner, 403)
  await a.pairing({ ...invite, email: reader.email }, owner, 403)
  await a.pairing({ ...invite, email: outsider.email }, owner, 403)
  await a.pairing({ ...invite, email: stranger.email, author: 'alex' }, owner, 409)
  expect(readFileSync(a.path, 'utf8')).toBe(before)
  const invitation = await a.pairing(invite)
  expect(await a.pairing(invite)).toEqual(invitation)
  expect(JSON.stringify(invitation)).not.toMatch(/@|app-pat|fixture-login|dial/)
  expect(invitation.file.projects.app).toMatchObject({
    members: {},
    owner: 'ali',
    patLoginName: 'app-records',
    devices: { beta: { role: 'editor', authors: ['ali'] } },
  })
  const enrollment = {
    action: 'enroll',
    file: JSON.stringify(invitation.file),
    code: invitation.code,
    login: 'local-app',
  }
  const beforeJoin = readFileSync(b.path, 'utf8')
  await b.pairing({ ...enrollment, code: 'NO' }, owner, 422)
  await b.pairing({ ...enrollment, file: enrollment.file.replace('alex', 'eve') }, owner, 422)
  await b.pairing(
    { ...enrollment, file: enrollment.file.replace('app-records', 'some-other-login') },
    owner,
    422,
  )
  expect(readFileSync(b.path, 'utf8')).toBe(beforeJoin)
  await a.call(decision)
  await a.call(sync)
  expect(await b.pairing(enrollment)).toMatchObject({
    enabled: true,
    canEdit: true,
    author: 'ali',
    state: 'applied',
    records: [{ heads: [{ author: 'alex' }] }],
  })
  expect(statSync(b.path).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(b.path, 'utf8')).projects).toEqual({
    other: unrelated,
    app: { ...invitation.file.projects.app, patLoginName: 'local-app' },
  })
  await b.pairing(enrollment, owner, 409)
  await b.call(save('decision', { title: 'Ready', body: 'Connected from this device.' }))
  await b.call(sync)
  expect(
    (await a.call(sync)).records.map(
      (item: { heads: { author: string }[] }) => item.heads[0].author,
    ),
  ).toContain('ali')
  const alpha = await a.chat(),
    beta = await b.chat()
  await alpha.request({ action: 'send', id: randomUUID(), text: 'Welcome' })
  await a.call(sync)
  await b.call(sync)
  expect((await beta.request()).messages).toMatchObject([{ author: 'alex', text: 'Welcome' }])
  await beta.request({ action: 'send', id: randomUUID(), text: 'Connected' })
  await b.call(sync)
  await a.call(sync)
  expect((await alpha.request()).messages).toContainEqual(
    expect.objectContaining({ author: 'ali', text: 'Connected' }),
  )
})

it('keeps project records disconnected if the private repository, login, signer or previous settings cannot be verified', async () => {
  const { hub, devices, fetchFn, secrets } = fixture()
  const a = hub('alpha'),
    b = hub('beta')
  a.configure({ devices: { alpha: devices.alpha }, repoUrl: github })
  writeFileSync(b.path, '{"projects":{}}')
  const { device, code } = await b.pairing()
  const invitation = await a.pairing({
    action: 'invite',
    email: stranger.email,
    author: 'beck',
    file: JSON.stringify(device),
    code,
  })
  expect(JSON.parse(readFileSync(a.path, 'utf8')).projects.app.members[stranger.email!]).toEqual({
    role: 'editor',
    author: 'beck',
  })
  expect(invitation.file.projects.app.devices.alpha.authors).toContain('beck')
  const enrollment = {
    action: 'enroll',
    file: JSON.stringify(invitation.file),
    code: invitation.code,
  }
  secrets.hasSecret = () => false
  await b.pairing(enrollment, owner, 409)
  expect(fetchFn).not.toHaveBeenCalled()
  secrets.hasSecret = () => true
  for (const bad of [
    { id: 777 },
    { private: false },
    { fork: true },
    { full_name: 'other/site' },
  ]) {
    fetchFn.mockResolvedValueOnce(
      Response.json({ id: 1234, private: true, fork: false, full_name: 'team/records', ...bad }),
    )
    await b.pairing(enrollment, owner, 409)
  }
  expect(readFileSync(b.path, 'utf8')).toBe('{"projects":{}}')
  expect(await b.call()).toMatchObject({ enabled: false })
})

it('can finish an exact preinstalled invitation with an explicit local GitHub CLI account and no stored login', async () => {
  const { root, hub, devices, secrets } = fixture()
  const a = hub('alpha'),
    b = hub('beta')
  a.configure({ devices: { alpha: devices.alpha } })
  const { device, code } = await b.pairing()
  const invitation = await a.pairing({
    action: 'invite',
    email: editor.email,
    author: 'ali',
    file: JSON.stringify(device),
    code,
  })
  const enrollment = {
    action: 'enroll',
    githubCli: true,
    file: JSON.stringify(invitation.file),
    code: invitation.code,
  }
  const unrelated = {
    repoId: 777,
    repoUrl: github,
    owner: 'beck',
    members: {},
    devices: { beta: devices.beta },
    patLoginName: 'other-login',
  }
  const current = { projects: { ...invitation.file.projects, other: unrelated } }
  writeFileSync(b.path, JSON.stringify(current))
  await b.pairing(enrollment, owner, 409)
  expect(JSON.parse(readFileSync(b.path, 'utf8'))).toEqual(current)
  secrets.hasSecret = () => false
  const changed = structuredClone(current)
  changed.projects.app.devices.alpha.authors.push('extra')
  writeFileSync(b.path, JSON.stringify(changed))
  await b.pairing(enrollment, owner, 409)
  expect(JSON.parse(readFileSync(b.path, 'utf8'))).toEqual(changed)
  writeFileSync(b.path, JSON.stringify(current))
  await b.call(decision)
  writeFileSync(
    join(root, 'gh'),
    '#!/bin/sh\n[ "$*" = "api --hostname github.com user" ] && echo \'{"id":123,"login":"sam"}\'\n',
    { mode: 0o700 },
  )
  vi.stubEnv('PATH', root + ':' + process.env.PATH)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  expect(await b.pairing(enrollment)).toMatchObject({
    enabled: true,
    state: 'published',
    pending: 0,
    author: 'ali',
  })
  const after = JSON.parse(readFileSync(b.path, 'utf8')).projects
  expect(after.other).toEqual(unrelated)
  expect(after.app.githubCli).toEqual({ login: 'sam', id: 123 })
  expect(after.app.patLoginName).toBeUndefined()
  expect(after.app.devices).toEqual(current.projects.app.devices)
  await b.pairing(enrollment, owner, 409)
})

it('appends parentless messages via indexed lookup without scanning the full project while preserving duplicate, conflict, auth, signing and sync semantics', async () => {
  const { hub, devices } = fixture()
  const a = hub('alpha')
  const scope = 'app:1234'
  const device = fingerprint(devices.alpha.publicKey)
  const seedKey = generateKeyPairSync('ed25519').privateKey

  // Seed a real on-disk WebStore with 2,000 records (1,800 messages + 200 decisions).
  const seed: { version: string; document: string; state: 'saved' | 'published' | 'applied' }[] = []
  for (let i = 0; i < 1800; i++) {
    seed.push(
      signedRecord(
        {
          schema: 'aico.project.v1',
          project: 'app',
          repo: 1234,
          kind: 'message',
          id: randomUUID(),
          device,
          author: i % 2 === 0 ? 'alex' : 'ali',
          at: 100000 + i,
          parents: [],
          data: {
            text: `Seeded message #${i} checking preview deployment and records sync.`,
            files: [],
            notify: [],
          },
        },
        seedKey,
      ),
    )
  }
  for (let i = 0; i < 200; i++) {
    seed.push(
      signedRecord(
        {
          schema: 'aico.project.v1',
          project: 'app',
          repo: 1234,
          kind: 'decision',
          id: randomUUID(),
          device,
          author: 'alex',
          at: 100000 + i,
          parents: [],
          data: { title: `Decision #${i}`, body: 'Detailed rationale '.repeat(40) },
        },
        seedKey,
      ),
    )
  }
  a.store.acceptProjectRecords(scope, seed, { tip: null, at: 150000 })
  expect(a.store.projectRecords(scope)).toHaveLength(2000)

  // Verify SQLite uses the partial expression index without scanning or sorting.
  const plan = a.store
    .syncHandle()
    .db.prepare(
      `EXPLAIN QUERY PLAN
       SELECT version, document, state FROM project_records
       WHERE scope=? AND json_extract(document, '$.change.kind') = 'message'
         AND json_extract(document, '$.change.id') = ?
       ORDER BY rowid`,
    )
    .all(scope, randomUUID()) as { detail: string }[]
  expect(plan.map((step) => step.detail)).toEqual([
    expect.stringContaining('USING INDEX project_records_message_id'),
  ])

  // Same message UUID in another scope must not block appending in this scope.
  const crossScopeId = randomUUID()
  a.store.acceptProjectRecords(
    'other:9999',
    [
      signedRecord(
        {
          schema: 'aico.project.v1',
          project: 'other',
          repo: 9999,
          kind: 'message',
          id: crossScopeId,
          device,
          author: 'alex',
          at: 150000,
          parents: [],
          data: { text: 'Other scope message', files: [], notify: [] },
        },
        seedKey,
      ),
    ],
    { tip: null, at: 150000 },
  )

  const readSpy = vi.spyOn(a.store, 'projectRecords')
  const sentIds: string[] = [crossScopeId]
  a.controls.sendChat('app', owner, crossScopeId, {
    text: 'Same ID in app scope',
    files: [],
    notify: [],
  })
  for (let i = 1; i < 50; i++) {
    const id = randomUUID()
    sentIds.push(id)
    a.controls.sendChat('app', owner, id, { text: `Live message #${i}`, files: [], notify: [] })
  }

  // Idempotent retries with exact same author + payload do not insert duplicates.
  for (let i = 1; i < 10; i++) {
    a.controls.sendChat('app', owner, sentIds[i], {
      text: `Live message #${i}`,
      files: [],
      notify: [],
    })
  }

  // Conflicting payload or different author for an existing message ID throws 409.
  for (let i = 1; i < 10; i++) {
    expect(() =>
      a.controls.sendChat('app', owner, sentIds[i], {
        text: `Conflicting edit #${i}`,
        files: [],
        notify: [],
      }),
    ).toThrow(/changed/i)
  }
  expect(() =>
    a.controls.sendChat('app', editor, sentIds[1], {
      text: 'Live message #1',
      files: [],
      notify: [],
    }),
  ).toThrow(/changed/i)

  // Auth and validation errors remain enforced before writing.
  expect(() =>
    a.controls.sendChat('app', reader, randomUUID(), { text: 'Nope', files: [], notify: [] }),
  ).toThrow(/access/i)
  expect(() =>
    a.controls.sendChat('app', owner, 'not-a-uuid', { text: 'Bad id', files: [], notify: [] }),
  ).toThrow(/fields and version/i)

  // None of the message appends, retries, conflicts, or rejections scanned the full scope.
  expect(readSpy).not.toHaveBeenCalled()

  // Other kinds remain untouched and continue to read full project records.
  await a.call(decision)
  expect(readSpy).toHaveBeenCalled()
  readSpy.mockRestore()
  expect(a.store.projectRecords(scope)).toHaveLength(2051)

  // Reopening an existing DB rebuilds the index if absent and still catches prior message IDs.
  a.store.syncHandle().db.exec('DROP INDEX project_records_message_id')
  a.close()
  const reopened = hub('alpha')
  expect(reopened.store.projectMessageRecords(scope, sentIds[1])).toHaveLength(1)
  reopened.controls.sendChat('app', owner, sentIds[1], {
    text: 'Live message #1',
    files: [],
    notify: [],
  })
  expect(() =>
    reopened.controls.sendChat('app', owner, sentIds[1], {
      text: 'Mutated after reopen',
      files: [],
      notify: [],
    }),
  ).toThrow(/changed/i)
  expect(reopened.store.projectRecords(scope)).toHaveLength(2051)

  // Cross-hub signing, sync, post-publish/post-apply retry & conflict, multi-head conflict, and kind isolation.
  const cross = fixture()
  const c = cross.hub('alpha')
  const d = cross.hub('beta')
  const msgId = randomUUID()
  const payload = { text: 'Cross-hub check', files: [], notify: [] }
  c.controls.sendChat('app', owner, msgId, payload)
  await c.call(sync)
  await d.call(sync)
  // Retry & conflict on published state (c) and applied state (d).
  c.controls.sendChat('app', owner, msgId, payload)
  expect(() =>
    c.controls.sendChat('app', owner, msgId, { text: 'Mutated', files: [], notify: [] }),
  ).toThrow(/changed/i)
  expect(() => d.controls.sendChat('app', owner, msgId, payload)).toThrow(/changed/i)
  expect(c.store.projectRecords(scope)).toHaveLength(1)
  expect(d.store.projectRecords(scope)).toHaveLength(1)
  // Same UUID used for a non-message kind does not collide with the message.
  await c.call(save('decision', { title: 'Same ID', body: 'Distinct kind' }, msgId))
  expect(c.store.projectRecords(scope)).toHaveLength(2)

  // Two offline hubs reusing the same message ID produce two heads after sync:
  // retrying one head stays idempotent, while a new variant still rejects with 409.
  const sharedId = randomUUID()
  const alphaMsg = { text: 'From alpha', files: [], notify: [] }
  const betaMsg = { text: 'From beta', files: [], notify: [] }
  c.controls.sendChat('app', owner, sharedId, alphaMsg)
  d.controls.sendChat('app', owner, sharedId, betaMsg)
  await c.call(sync)
  await d.call(sync)
  await c.call(sync)
  expect(c.store.projectMessageRecords(scope, sharedId)).toHaveLength(2)
  c.controls.sendChat('app', owner, sharedId, alphaMsg)
  expect(() =>
    c.controls.sendChat('app', owner, sharedId, { text: 'Third version', files: [], notify: [] }),
  ).toThrow(/changed/i)
  expect(c.store.projectMessageRecords(scope, sharedId)).toHaveLength(2)
})

it('finds signed discussion headers even before the current page, without reading or exposing other history', async () => {
  const { hub } = fixture()
  const { request, local } = await hub('alpha').chat(2)
  local()
  const ids = Array.from({ length: 5 }, () => randomUUID()).sort()
  const lines = [
    '[#Home page]\nHero',
    '[#Mobile]\nTap',
    'This is [#Home page]',
    '[#Home page]\nFooter',
    '[#Other]\nBody',
  ]
  for (const [index, text] of lines.entries())
    await request({ action: 'send', text, id: ids[index] }, editor)
  const view = await request()
  const path = '/projects/app/team/'
  const get = (query: string, status = 200) =>
    request(
      undefined,
      owner,
      status,
      path + query + (query.includes('?') ? '&' : '?') + 'roomId=' + view.roomId,
    )
  expect((await get('discussions')).topics).toContainEqual({
    name: 'Home page',
    count: 2,
    unread: 2,
  })
  expect((await get('history?topic=Home%20page')).messages).toMatchObject([
    { id: ids[0] },
    { id: ids[3] },
  ])
  expect((await get('history?at=' + ids[2])).messages).toMatchObject([
    { id: ids[1] },
    { id: ids[2] },
  ])
  expect((await get('review-sites')).sites).toEqual([])
  const readAgent = (q: string, status = 200) =>
    request(undefined, owner, status, '/projects/app/team/read?' + q)
  expect(await readAgent('topic=Home%20page')).toMatchObject({
    untrusted: true,
    topic: 'Home page',
    messages: [{ id: ids[0] }, { id: ids[3] }],
  })
  expect(await readAgent('at=' + ids[1])).toMatchObject({
    anchor: ids[1],
    messages: ids.map((id) => ({ id })),
  })
  await readAgent('at=' + randomUUID(), 404)
  await readAgent('at=' + ids[1] + '&topic=Mobile', 422)
  await get('history?at=' + randomUUID(), 404)
  await get('history?topic=Home%0Apage', 422)
  await get('history?at=' + ids[1] + '&topic=Mobile', 422)
  await request(undefined, owner, 409, path + 'discussions?roomId=wrong')
  expect((await request()).unread).toBe(5)
  await request({ action: 'read', ids: [ids[0]] })
  expect(
    await request({ action: 'heartbeat', active: true, knownRevision: view.revision }),
  ).toMatchObject({ unchanged: false, unread: 4 })
  expect((await get('discussions')).topics).toContainEqual({
    name: 'Home page',
    count: 2,
    unread: 1,
  })
})

it('round trips one ordered Plan through two hubs, including dates cleared by an editor', async () => {
  const { hub } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const id = randomUUID()
  const data = planData({
    title: 'Review launch',
    done: false,
    target: '2027-01-02',
    confirmed: false,
    lane: 'now',
    rank: 1,
    phase: 'Launch',
    messageId: 'a'.repeat(64),
  })
  await a.call(save('milestone', data, id), editor)
  expect(a.controls.planTop('app', reader)).toBe('Review launch')
  expect(a.controls.planTop('app', stranger)).toBeNull()
  await a.call(sync)
  const [remote] = planItems((await b.call(sync)).records)
  expect(remote).toMatchObject({ id, lane: 'now', phase: 'Launch', target: '2027-01-02' })
  await b.call(
    save('milestone', planData({ ...remote, target: null }, remote.data), id, [remote.version]),
  )
  await b.call(sync)
  const [revised] = planItems((await a.call(sync)).records)
  expect(revised).toMatchObject({ id, phase: 'Launch', messageId: 'a'.repeat(64), target: null })
  const finish = save('milestone', { ...revised.data, done: true }, id, [revised.version])
  await a.call(finish, reader, 'app', 403)
  await a.call({ ...finish, parents: [remote.version] }, editor, 'app', 409)
  await a.call(finish, editor)
  expect(a.controls.planTop('app', owner)).toBeNull()
})

it('projects only active shared work for an authorized member before and after a signed exchange', async () => {
  const { hub } = fixture()
  const a = hub('alpha')
  const b = hub('beta')
  const note = {
    title: 'Map',
    body: 'Map review',
    source: 'team-work',
    status: 'active',
    branch: 'feature',
    files: ['web/maps'],
  }
  const created = await a.call(save('work', { ...note, title: 'Old title' }), editor)
  const [
    {
      id,
      heads: [{ version }],
    },
  ] = created.records
  await a.call(save('work', { ...note, risk: 'other metadata' }, id, [version]), editor)
  await a.call(save('work', { ...note, status: 'done', title: 'Closed' }))
  await a.call(save('work', { ...note, source: 'other', title: 'Other kind' }))
  await a.call(decision)
  expect(a.controls.workSnapshot('app', reader)).toMatchObject({
    enabled: true,
    canEdit: false,
    state: 'saved',
  })
  expect(b.controls.workSnapshot('app', reader).records).toEqual([])
  await a.controls.syncWork('app', editor)
  await b.controls.syncWork('app', reader)
  const shared = b.controls.workSnapshot('app', reader)
  expect(shared).toEqual({
    enabled: true,
    state: 'applied',
    pending: 0,
    lastSyncAt: expect.any(Number),
    canEdit: false,
    records: [
      {
        kind: 'work',
        id,
        conflict: false,
        heads: [{ author: 'ali', at: expect.any(Number), state: 'applied', data: note }],
      },
    ],
  })
  expect(() => b.controls.workSnapshot('app', stranger)).toThrow()
  await expect(b.controls.syncWork('app', outsider)).rejects.toMatchObject({ status: 403 })
  b.configure({ members: {} })
  expect(() => b.controls.workSnapshot('app', reader)).toThrow()
})

import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { publicKeyOf } from '@aico/fleet/identity'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CollabStateSync } from './collab-state-sync'
import { changeReviewVersion, WebStore } from './db'
import { Router } from './http'
import { registerProjectRecords } from './project-records'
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
    const project = { archived: false }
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
      now: () => (hostName === 'alpha' ? 200000 : 1000),
    })
    async function call(input?: unknown, user = owner, project = 'app', status = 200) {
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
      const url = new URL('https://example.test/api/projects/' + project + '/records')
      expect(await router.handle(req, res, url, user)).toBe(true)
      expect(res.statusCode, payload).toBe(status)
      return JSON.parse(payload)
    }
    return {
      call,
      store,
      configure,
      controls,
      project,
      close: () => {
        controls.stop()
        store.close()
        opened.delete(store)
      },
    }
  }
  return { root, repo, devices, hub, fetchFn, secrets }
}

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
  await a.call({ ...share, kind: 'milestone', id: mile })
  expect((await a.call(sync)).pending).toBe(0)
  const output = await b.call(sync)
  expect(output.records).toHaveLength(2)
  const files = git(repo, 'ls-tree', '--name-only', ref).split('\n')
  const content = files.map((name) => git(repo, 'show', ref + ':' + name)).join('')
  expect(content).toContain('Launch')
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

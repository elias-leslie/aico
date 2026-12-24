import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ReviewRejected } from '@aico/checks/review'
import type { TeamThread } from '@aico/shared/team-threads'
import { expect, it, onTestFinished, vi } from 'vitest'
import { matchesLaunchThread, registerFirstLaunch } from './first-launch'
import { candidate as readCandidate } from './first-launch-record'
import { privateLaunchRefresh } from './first-launch-refresh'
import { Router } from './http'
import { type RequestUser, resolvePermissions } from './users'

function setup(me: 'elias' | 'nate' | 'hunt' = 'nate') {
  const dataDir = mkdtempSync(join(tmpdir(), 'aico-first-launch-'))
  onTestFinished(() => rmSync(dataDir, { recursive: true }))
  const folder = join(dataDir, 'first-launch', 'seeyousunday')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const config = join(folder, 'candidate.json')
  const file = join(folder, 'decision.json')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(dataDir, 'fleet-cert.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  const root = {
    id: 'a'.repeat(64),
    author: 'elias',
    agent: 'Laika',
    name: 'Author',
    text: 'Review',
    at: 1,
  }
  const candidate = {
    startsAt: new Date(Date.now() - 3600000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    threadId: root.id,
    threadVersion: createHash('sha256')
      .update(
        JSON.stringify(['aico:first-launch:root:v1', root.id, 'elias', 'Laika', null, 1, 'Review']),
      )
      .digest('hex'),
    revision: 'c'.repeat(40),
    siteVersion: randomUUID(),
    directoryVersion: randomUUID(),
    zoneId: 'd'.repeat(32),
    emailStatus: 'Mail suspended',
    accessStatus: 'Staff only',
    limitations: 'Test version',
    approvers: {
      elias: 'test.one@gmail.com',
      nate: 'test.two@gmail.com',
      hunt: 'test.three@gmail.com',
    },
  }
  function configure(changes = {}) {
    writeFileSync(config, JSON.stringify({ ...candidate, ...changes }), { mode: 0o600 })
  }
  const thread: TeamThread = {
    id: candidate.threadId,
    version: 'b'.repeat(64),
    root,
    requested: ['elias'],
    planIds: [],
    references: [],
    replies: [],
    updatedAt: 1,
  }
  const team = { me, roomId: 'test-room', canSend: true, thread }
  const role = me === 'elias' ? 'owner' : 'collaborator'
  const user: RequestUser = {
    email: candidate.approvers[me],
    mode: 'cloudflare-access',
    multiUser: true,
    name: me,
    role,
    permissions: resolvePermissions(role),
  }
  const publicHost = 'hub.example.test'
  const router = new Router()
  const notify = vi.fn()
  const pending = registerFirstLaunch(
    router,
    { dataDir, publicHost, hostName: 'hub', identity: privateKey },
    () => team,
    notify,
  )
  const room = {
    ...team,
    id: 'seeyousunday',
    emails: new Map(Object.entries(candidate.approvers).map(([actor, email]) => [email, actor])),
  }
  router.on(
    'GET',
    '/api/team/requests',
    (ctx) => {
      const launch = pending(
        ctx,
        { ...room, me: team.me, canSend: team.canSend },
        'SeeYouSunday',
      )?.request(new Map([[team.thread.id, team.thread]]))
      return { requests: launch ? [launch] : [] }
    },
    { collaborator: true },
  )
  const pin = () =>
    writeFileSync(
      join(folder, 'relay.json'),
      JSON.stringify({ candidateId: readCandidate(folder).id, deliveryRevision: 'c'.repeat(40) }),
      { mode: 0o600 },
    )
  let cookie = ''
  async function request(body?: unknown, headers = {}, query = '', inbox = false) {
    const url = new URL(
      'https://' +
        publicHost +
        '/api/projects/seeyousunday/team/threads/' +
        candidate.threadId +
        '/first-launch?roomId=test-room&version=' +
        candidate.threadId +
        query,
    )
    if (inbox) {
      url.pathname = '/api/team/requests'
      url.search = ''
    }
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as IncomingMessage
    req.method = body ? 'POST' : 'GET'
    req.headers = {
      host: publicHost,
      origin: url.origin,
      'sec-fetch-site': 'same-origin',
      'cf-access-jwt-assertion': 'test',
      cookie,
      ...headers,
    }
    let result = ''
    const res = {
      setHeader(name: string, value: string) {
        if (name === 'Set-Cookie') {
          expect(inbox).toBe(false)
          expect(value).toContain('Secure; HttpOnly; Path=/; SameSite=Strict')
          cookie = value.split(';')[0]
        }
      },
      end(data: string) {
        result = data
      },
    } as ServerResponse
    expect(await router.handle(req, res, url, user)).toBe(true)
    expect(result).not.toContain('@gmail.com')
    expect(result).not.toContain('signature')
    return { status: res.statusCode, data: JSON.parse(result) }
  }
  function run(action: string, expected?: unknown, intent?: string) {
    const argv = [join(import.meta.dirname, '../scripts/first-launch.mjs'), action, dataDir]
    if (intent) argv.push(intent)
    const { stdout, status } = spawnSync(process.execPath, argv, {
      input: JSON.stringify(expected),
      encoding: 'utf8',
    })
    expect(stdout).not.toContain('@gmail.com')
    return { status, data: stdout && JSON.parse(stdout) }
  }
  const requests = async (headers = {}) =>
    (await request(undefined, headers, '', true)).data.requests
  return {
    folder,
    dataDir,
    config,
    configure,
    request,
    user,
    file,
    team,
    notify,
    run,
    candidate,
    publicKey,
    requests,
    room,
    pin,
  }
}

function updateFixture(actor: 'elias' | 'nate' | 'hunt' = 'hunt') {
  const ui = setup(actor)
  ui.configure()
  ui.pin()
  const pair = {
    site: randomUUID(),
    directory: randomUUID(),
    revision: 'f'.repeat(40),
    build: '305',
  }
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  const first = gate()
  const ready = gate()
  const receipt = vi.fn(async () => {
    await ready.promise
    return {
      state: 'published',
      run: 208,
      active: pair.site,
      directory: { active: pair.directory },
      candidate: pair,
      checks: {
        routesChanged: false,
        site: true,
        directory: true,
        mail: true,
        projections: true,
        alternateUrlsDisabled: true,
        source: true,
      },
    }
  })
  const enable = vi.fn()
  const submit = vi.fn(async (action: string, auth: () => string) => {
    expect(action).toBe('preflight')
    expect(auth()).toBe('')
    return 104
  })
  const observe = vi.fn(async () => {
    await first.promise
    return { state: 'verified' as const, run: 104, build: pair.build }
  })
  const connect = vi.fn(async () => ({ enable, submit, observe, locate: async () => 104 }))
  const current = vi.fn(() => true)
  const hub = () =>
    privateLaunchRefresh({ dataDir: ui.dataDir, root: () => '/fixture', current, connect, receipt })
  const service = hub()
  const invoke = service.forPeer(actor === 'elias' ? undefined : 'collab-' + actor + '-mac')
  const call = {
    op: 'production-delivery' as const,
    project: 'seeyousunday',
    source: 'Example/source',
    action: 'production' as const,
    revision: pair.revision,
    version: pair.site,
  }
  const publish = vi.fn(async (before: () => void) => {
    before()
    return 208
  })
  const recheck = vi.fn()
  const send = (run?: number) => invoke(actor, { ...call, run }, recheck, publish)
  return {
    ui,
    first,
    ready,
    receipt,
    enable,
    submit,
    observe,
    hub,
    service,
    pair,
    send,
    publish,
    current,
  }
}

it.each(['hunt', 'nate', 'elias'] as const)(
  'updates private Launch for %s without reusing an old confirmation',
  async (actor) => {
    const { ui, first, ready, enable, pair, send, publish, receipt, submit } = updateFixture(actor)
    const old = readCandidate(ui.folder)
    const prior = (await ui.request()).data.proof
    expect(await send()).toMatchObject({ state: 'submitted', run: 104 })
    expect(await send(104)).toMatchObject({ state: 'pending' })
    expect(await send()).toMatchObject({ state: 'submitted', run: 104 })
    expect(submit).toHaveBeenCalledTimes(1)
    first.resolve()
    await vi.waitFor(() => expect(receipt).toHaveBeenCalledOnce())
    expect(await ui.requests()).toEqual([])
    expect((await ui.request({ choice: 'approve', proof: prior })).status).toBe(409)
    ready.resolve()
    await vi.waitFor(async () =>
      expect(await send(104)).toMatchObject({
        state: 'published',
        privatePreview: true,
        decisionUpdated: true,
        run: 208,
      }),
    )
    const next = readCandidate(ui.folder)
    expect(next.details).toEqual({
      ...old.details,
      revision: pair.revision,
      siteVersion: pair.site,
      directoryVersion: pair.directory,
    })
    expect(next.approvers).toEqual(old.approvers)
    expect(next.threadId).toBe(old.threadId)
    expect(next.expiresAt).toBe(old.expiresAt)
    expect((await ui.request({ choice: 'approve', proof: prior })).status).toBe(403)
    expect(await ui.requests()).toHaveLength(1)
    expect(await send()).toMatchObject({ state: 'unchanged' })
    const { proof } = (await ui.request()).data
    expect((await ui.request({ choice: 'hold', proof })).status).toBe(200)
    await expect(send()).rejects.toThrow()
    expect(publish).toHaveBeenCalledOnce()
    expect(enable).not.toHaveBeenCalled()
  },
)

it('reconciles a lost dispatch response using the signed workflow and preflight without replay', async () => {
  const { first, ready, receipt, send, publish, ui, pair } = updateFixture()
  publish.mockImplementationOnce(async (before) => {
    before()
    throw Error('lost response')
  })
  await send()
  first.resolve()
  ready.resolve()
  await vi.waitFor(async () =>
    expect(await send(104)).toMatchObject({ state: 'published', run: 208 }),
  )
  expect(receipt).toHaveBeenCalledWith(
    '/fixture',
    'hunt',
    'collab-hunt-mac',
    expect.objectContaining({ run: undefined, version: pair.site }),
    expect.objectContaining({ ticket: 104 }),
  )
  expect(readCandidate(ui.folder).details.siteVersion).toBe(pair.site)
  expect(publish).toHaveBeenCalledOnce()
})

it('keeps the original approval available after a definitive dispatch rejection', async () => {
  const { first, send, publish, receipt, ui } = updateFixture()
  const initial = readCandidate(ui.folder)
  publish.mockImplementationOnce(async (before) => {
    before()
    throw new ReviewRejected('rejected')
  })
  await send()
  first.resolve()
  await vi.waitFor(() => expect(existsSync(join(ui.folder, 'last-refresh.json'))).toBe(true))
  expect(readCandidate(ui.folder).id).toBe(initial.id)
  expect(receipt).not.toHaveBeenCalled()
  expect(await ui.requests()).toHaveLength(1)
})

it('stops before activation when access changes during preflight', async () => {
  const { first, send, current, publish, ui } = updateFixture()
  await send()
  current.mockReturnValue(false)
  first.resolve()
  await vi.waitFor(() => expect(existsSync(join(ui.folder, 'last-refresh.json'))).toBe(true))
  expect(publish).not.toHaveBeenCalled()
  expect(await ui.requests()).toHaveLength(1)
})

it('honors an intervening human decision during a read-only preflight', async () => {
  const { ui, first, send, publish } = updateFixture()
  await send()
  const { proof } = (await ui.request()).data
  await ui.request({ choice: 'hold', proof })
  first.resolve()
  await vi.waitFor(() => expect(existsSync(join(ui.folder, 'last-refresh.json'))).toBe(true))
  expect(publish).not.toHaveBeenCalled()
  expect((await ui.request()).data.decision.choice).toBe('hold')
})

it('resumes the existing receipt after restart without a second private publication', async () => {
  const { first, ready, receipt, send, publish, hub, service, ui, pair } = updateFixture()
  await send()
  first.resolve()
  await vi.waitFor(() => expect(receipt).toHaveBeenCalledOnce())
  service.stop()
  const recovered = hub()
  const finished = recovered.start()
  ready.resolve()
  await finished
  expect(readCandidate(ui.folder).details.siteVersion).toBe(pair.site)
  expect(publish).toHaveBeenCalledOnce()
  expect(existsSync(ui.file)).toBe(false)
  expect(await ui.requests()).toHaveLength(1)
})

it('requires a private, configured candidate and active authenticated same-origin session', async () => {
  const { config, configure, request, user, file, team } = setup()
  expect((await request()).data).toBeNull()
  configure()
  chmodSync(config, 0o644)
  expect((await request()).status).toBe(409)
  chmodSync(config, 0o600)
  const { proof } = (await request()).data
  const vote = { proof, choice: 'approve' }
  for (const headers of [
    { host: 'localhost' },
    { origin: 'https://another.example.test' },
    { 'cf-access-jwt-assertion': '' },
    { 'sec-fetch-site': 'cross-site' },
    { cookie: '' },
  ])
    expect((await request(vote, headers)).status).toBe(403)
  expect((await request(vote, {}, '&session=agent')).status).toBe(403)
  expect((await request({ ...vote, session: 'agent' })).status).toBe(403)
  expect((await request({ ...vote, proof: 'invalid' })).status).toBe(403)
  expect((await request({ ...vote, choice: 'yes' })).status).toBe(403)
  user.mode = 'local'
  expect((await request(vote)).status).toBe(403)
  user.mode = 'cloudflare-access'
  user.multiUser = false
  expect((await request(vote)).status).toBe(403)
  user.multiUser = true
  user.email = 'different@gmail.com'
  expect((await request(vote)).status).toBe(403)
  team.canSend = false
  expect((await request(vote)).status).toBe(409)
  expect(existsSync(file)).toBe(false)
})

it('rejects changed releases, removed approvers and edits, conflicts or settlement', async () => {
  const { configure, team, request, file, candidate } = setup()
  configure()
  const vote = { choice: 'approve', proof: (await request()).data.proof }
  configure({ siteVersion: randomUUID() })
  expect((await request(vote)).status).toBe(403)
  configure({ approvers: { ...candidate.approvers, nate: 'other@gmail.com' } })
  expect((await request(vote)).status).toBe(403)
  configure()
  const original = team.thread
  const outcome = { by: 'hunt', at: 2, outcome: 'dismissed' as const }
  for (const change of [
    { id: 'f'.repeat(64) },
    { conflict: outcome },
    { settled: outcome },
    { revisions: [{ id: 'edit', at: 2, text: 'New instructions' }] },
    { root: { ...original.root, text: 'Replaced' } },
    { root: { ...original.root, agent: undefined } },
    { root: { ...original.root, id: 'e'.repeat(64) } },
  ]) {
    team.thread = { ...original, ...change }
    expect(matchesLaunchThread(team.thread, candidate.threadId, candidate.threadVersion)).toBe(
      false,
    )
    expect((await request(vote)).status).toBe(409)
  }
  expect(existsSync(file)).toBe(false)
})

it('keeps the same approval and relay binding across ordinary discussion and answers', async () => {
  const { configure, team, request, candidate, run } = setup()
  configure()
  const { proof } = (await request()).data
  const { thread } = team
  thread.requested = []
  thread.replies.push({ ...thread.root, id: 'reply', text: 'Ready to review' })
  thread.version = 'e'.repeat(64)
  expect((await request()).data.proof).toBe(proof)
  expect((await request({ choice: 'approve', proof })).status).toBe(200)
  thread.replies.push({
    id: 'answer',
    author: 'elias',
    name: 'Author',
    text: 'Seen',
    answer: true,
    at: 3,
  })
  thread.version = 'f'.repeat(64)
  const { actual } = run('inspect').data
  expect(actual.threadVersion).toBe(candidate.threadVersion)
  expect(matchesLaunchThread(thread, actual.threadId, actual.threadVersion)).toBe(true)
  expect((await request()).data.decision.by).toBe('nate')
  expect(run('verify', actual).status).toBe(0)
})

it.each(['elias', 'nate', 'hunt'] as const)(
  'lets %s decide once on an agent-authored post regardless of Team requests',
  async (me) => {
    const { configure, request, file, notify, run } = setup(me)
    configure()
    const { proof } = (await request()).data
    const answer = await request({ choice: 'hold', proof })
    expect(answer.data.decision).toMatchObject({ by: me, choice: 'hold' })
    expect(answer.data.proof).toBeUndefined()
    expect((await request({ choice: 'approve', proof })).status).toBe(409)
    expect((await request()).data).toEqual(answer.data)
    expect(notify).toHaveBeenCalledOnce()
    expect(JSON.parse(readFileSync(file, 'utf8')).proofs).toBeUndefined()
    const inspected = run('inspect').data
    expect(inspected.choice).toBe('hold')
    expect(run('consume', inspected.actual).status).toBe(1)
  },
)

it('displays the consent windows and rejects an approval too old to start delivery', async () => {
  const { configure, request, run } = setup()
  configure()
  const { proof, candidate } = (await request()).data
  expect(candidate.scope).toContain('within 10 minutes of approval')
  expect(candidate.scope).toContain('first hour after launch starts')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.now() - 11 * 60_000)
    expect((await request({ choice: 'approve', proof })).status).toBe(200)
  } finally {
    vi.useRealTimers()
  }
  const { actual, choice } = run('inspect').data
  expect(choice).toBe('approve')
  expect(run('verify', actual).status).toBe(1)
  expect(run('consume', actual).status).toBe(1)
  expect(run('inspect').data.consumed).toBe(false)
})

it('only consumes a matching signed approval once and emits separate private delivery proofs', async () => {
  const { configure, request, run, publicKey, file } = setup()
  configure()
  const { proof } = (await request()).data
  expect((await request({ choice: 'approve', proof })).status).toBe(200)
  const { actual, by, at } = run('inspect').data
  expect(run('verify', actual).data).toMatchObject({ consumed: false, choice: 'approve' })
  expect(run('proof', actual, 'launch').status).toBe(1)
  for (const key of Object.keys(actual)) {
    expect(run('consume', { ...actual, [key]: 'changed' }).status).toBe(1)
  }
  configure({ accessStatus: 'changed' })
  expect(run('consume', actual).status).toBe(1)
  configure()
  expect(run('consume', actual).data.consumed).toBe(true)
  expect(run('consume', actual).status).toBe(1)
  expect(run('proof', actual, 'rollback').status).toBe(1)
  for (const action of ['launch', 'rollback']) {
    const { payload, signature } = run('proof', actual, action).data
    expect(run('proof', actual, action).status).toBe(1)
    expect(payload).toEqual({ action, by, at, ...actual })
    expect(Object.keys(payload)).toEqual([
      'action',
      'by',
      'at',
      'candidateId',
      'decisionId',
      'threadId',
      'threadVersion',
      'revision',
      'siteVersion',
      'directoryVersion',
      'zoneId',
    ])
    const bytes = Buffer.from(
      JSON.stringify(['aico:first-launch:delivery:v1', 'seeyousunday', payload]),
    )
    expect(verify(null, bytes, publicKey, Buffer.from(signature, 'base64'))).toBe(true)
  }
  const record = JSON.parse(readFileSync(file, 'utf8'))
  record.payload.by = 'hunt'
  writeFileSync(file, JSON.stringify(record))
  expect(run('proof', actual, 'launch').status).toBe(1)
  expect((await request()).status).toBe(409)
})

it('enforces the start and expiry on both viewing and submitting without hiding a prior decision', async () => {
  const active = setup()
  active.configure()
  const { proof, candidate } = (await active.request()).data
  expect(candidate.scope).toContain('Pacific time')
  const recorded = setup('hunt')
  recorded.configure()
  const hold = { choice: 'hold', proof: (await recorded.request()).data.proof }
  expect((await recorded.request(hold)).status).toBe(200)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    for (const when of [
      Date.parse(active.candidate.startsAt) - 1,
      Date.parse(active.candidate.expiresAt),
    ]) {
      vi.setSystemTime(when)
      expect((await active.request()).status).toBe(409)
      expect((await active.request({ proof, choice: 'approve' })).status).toBe(409)
    }
    vi.setSystemTime(Date.parse(recorded.candidate.expiresAt))
    expect((await recorded.request()).data.decision.choice).toBe('hold')
    expect(existsSync(active.file)).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('reports only validated delivery status tied to this signed decision', async () => {
  const { configure, request, run, file } = setup()
  configure()
  const { proof } = (await request()).data
  await request({ choice: 'approve', proof })
  const { candidateId, decisionId } = run('inspect').data.actual
  const deliveryRevision = 'f'.repeat(40)
  const pin = { candidateId, deliveryRevision }
  const save = (name: string, data: unknown) =>
    writeFileSync(join(file, '..', name), JSON.stringify(data), { mode: 0o600 })
  save('relay.json', pin)
  expect((await request()).data.delivery).toBe('pending')
  const runs = { preflight: 73, launch: 82 }
  const state = { ...pin, decisionId, runs, phase: 'launched' }
  for (const [phase, expected] of [
    ['checking-launch', 'running'],
    ['launched', 'verified'],
    ['restored', 'restored'],
    ['unconfirmed', 'attention'],
  ]) {
    save('relay-status.json', { ...state, phase })
    const result = (await request()).data
    expect(result.delivery).toBe(expected)
    expect(result).not.toHaveProperty('runs')
    expect(JSON.stringify(result)).not.toContain(decisionId)
    expect(JSON.stringify(result)).not.toContain(deliveryRevision)
  }
  save('relay-status.json', { ...state, phase: 'rolled-back', runs: { ...runs, rollback: 100 } })
  expect((await request()).data.delivery).toBe('restored')
  for (const invalid of [
    { runs: { preflight: 73 } },
    { runs: { ...runs, launch: -2 } },
    { decisionId: 'wrong' },
    { candidateId: 'wrong' },
    { deliveryRevision: 'wrong' },
  ]) {
    save('relay-status.json', { ...state, ...invalid })
    expect((await request()).data.delivery).toBe('attention')
  }
})

it.each(['approve', 'hold'])(
  'projects one shared request for each signed-in member and clears it for all on %s',
  async (choice) => {
    const { team, configure, pin, user, candidate, requests, notify, file, request } = setup()
    team.thread.requested = []
    configure()
    expect(await requests()).toEqual([])
    pin()
    const members = ['elias', 'nate', 'hunt'] as const
    function as(me: (typeof members)[number]) {
      team.me = me
      user.email = candidate.approvers[me]
      user.role = me === 'elias' ? 'owner' : 'collaborator'
    }
    for (const me of members) {
      as(me)
      const rows = await requests()
      expect(rows).toEqual([
        {
          project: 'seeyousunday',
          projectName: 'SeeYouSunday',
          threadId: team.thread.id,
          title: 'Review public launch',
          at: 1,
          from: 'Author',
          decision: {
            kind: 'first-launch',
            version: expect.any(String),
            expiresAt: candidate.expiresAt,
          },
        },
      ])
    }
    expect(notify).not.toHaveBeenCalled()
    expect(existsSync(file)).toBe(false)
    const { proof } = (await request()).data
    const [winner, loser] = await Promise.all([
      request({ choice, proof }),
      request({ choice: choice === 'approve' ? 'hold' : 'approve', proof }),
    ])
    expect([winner.status, loser.status].sort()).toEqual([200, 409])
    expect(notify).toHaveBeenCalledTimes(1)
    for (const me of members) {
      as(me)
      expect(await requests()).toEqual([])
      expect((await request()).data.decision).toEqual(
        expect.objectContaining({ by: 'hunt', choice }),
      )
    }
  },
)

it('omits shared decisions without current browser, room, release and signed authority', async () => {
  const { team, configure, pin, user, candidate, requests, room, notify } = setup()
  expect(await requests()).toEqual([])
  configure()
  pin()
  expect(await requests()).toHaveLength(1)
  expect(await requests({ 'cf-access-jwt-assertion': '' })).toEqual([])
  expect(await requests({ 'sec-fetch-site': 'cross-site' })).toEqual([])
  expect(await requests({ host: 'other.test' })).toEqual([])
  user.mode = 'local'
  expect(await requests()).toEqual([])
  user.mode = 'cloudflare-access'
  user.email = 'other@example.test'
  expect(await requests()).toEqual([])
  user.email = candidate.approvers.nate
  room.id = 'other'
  expect(await requests()).toEqual([])
  room.id = 'seeyousunday'
  team.canSend = false
  expect(await requests()).toEqual([])
  team.canSend = true
  team.thread.root.text = 'New content'
  expect(await requests()).toEqual([])
  team.thread.root.text = 'Review'
  configure({ revision: 'd'.repeat(40) })
  expect(await requests()).toEqual([])
  configure({ expiresAt: new Date(Date.now() - 1000).toISOString() })
  pin()
  expect(await requests()).toEqual([])
  configure({ siteVersion: 'wrong' })
  expect(await requests()).toEqual([])
  expect(notify).not.toHaveBeenCalled()
})

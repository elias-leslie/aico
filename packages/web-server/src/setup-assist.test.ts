import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebStore } from './db'
import { Router } from './http'
import { registerSetupAssist, wakeSetupSupport } from './setup-assist'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

// Keep sockets in the test's temporary directory even on hosts without /run/user.
const socketPaths = vi.hoisted(() => new Map<string, string>())
vi.mock('node:path', async (original) => {
  const path = await original<typeof import('node:path')>()
  return {
    ...path,
    join(...parts: string[]) {
      const joined = path.join(...parts)
      return socketPaths.get(joined) ?? joined
    },
  }
})

function user(
  name: string,
  role: RequestUser['role'] = 'collaborator',
  projects = ['app'],
): RequestUser & { email: string } {
  return {
    role,
    email: name + '@example.com',
    name,
    permissions: resolvePermissions(role, { projects }),
    mode: 'cloudflare-access',
    multiUser: true,
  }
}
const alice = user('alice')
const bob = user('bob')
const owner = user('owner', 'owner')
const fleetGuest = 'collab-mac'
const fleetUser = {
  ...alice,
  permissions: resolvePermissions('collaborator', {
    projects: ['app'],
    hosts: [fleetGuest],
    interactiveTerminals: true,
  }),
}
const dedicatedHosts = { [fleetGuest]: alice.email }
const start = { action: 'start', project: 'app' }
const failure = () => ({
  id: randomUUID(),
  step: 'lima',
  state: 'failed',
  detail: 'VM stopped before health check',
})
function fixture(connector?: Parameters<typeof registerSetupAssist>[1]['connector']) {
  const users = new UserDirectory({
    users: [owner, { ...alice, permissions: { ...alice.permissions, linkPeerHub: true } }],
  })
  const dir = mkdtempSync(join(tmpdir(), 'setup-assist-'))
  const store = new WebStore(':memory:')
  const file = join(dir, 'Mac.zip')
  const config = join(dir, 'setup-assist.json')
  const kit = { file, sha256: createHash('sha256').update('kit').digest('hex') }
  writeFileSync(file, 'kit')
  function setPolicy(guest?: string) {
    writeFileSync(
      config,
      JSON.stringify({
        projects: {
          app: {
            supportProject: 'aico',
            members: { [alice.email]: { kit, connect: kit, fleetGuest: guest } },
          },
        },
      }),
      { mode: 0o600 },
    )
  }
  setPolicy()
  onTestFinished(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const wake = vi.fn<Parameters<typeof registerSetupAssist>[1]['wake']>(async () => 'started')
  function boot(router = new Router()) {
    registerSetupAssist(router, {
      connector,
      users: () => users,
      store,
      config,
      registry: {
        list: () => [
          { id: 'app', name: 'App' },
          { id: 'other', name: 'Other' },
        ],
      },
      wake,
    })
    return async (caller: RequestUser, input?: unknown, status = 200, suffix = '') => {
      const req = Readable.from(
        input ? [Buffer.from(JSON.stringify(input))] : [],
      ) as IncomingMessage
      req.method = input ? 'POST' : 'GET'
      let out = ''
      const res = {
        setHeader() {},
        end(data: Buffer | string) {
          out = data.toString()
        },
      } as unknown as ServerResponse
      expect(
        await router.handle(
          req,
          res,
          new URL('http://localhost/api/setup-assist' + suffix),
          caller,
        ),
      ).toBe(true)
      expect(res.statusCode, out).toBe(status)
      return out === 'kit' || out.startsWith('#!/usr/bin/env node') ? out : JSON.parse(out)
    }
  }
  const router = new Router()
  return { req: boot(router), boot, wake, config, dir, file, router, users, setPolicy }
}
it('rechecks the live grant when a claim finishes after revocation', async () => {
  const connector = vi.fn(async () => {
    users.replace({ users: [owner, alice] })
    return { sealed: 'must not be returned' }
  })
  const { req, users } = fixture(connector)
  const caller = { ...alice, permissions: { ...alice.permissions, linkPeerHub: true } }
  const {
    thread: { id },
  } = await req(caller, start)
  const { viewer } = await req(caller)
  const result = req(
    caller,
    { id, viewer, project: 'app', request: { stage: 'claim' } },
    403,
    '/connector',
  )
  expect(await result).not.toHaveProperty('sealed')
  expect(connector).toHaveBeenCalledOnce()
})
it('keeps a connector exchange out of reports and restricts it to the current authenticated recipient', async () => {
  const connector = vi.fn(async () => ({ sealed: 'opaque' }))
  const { req, config } = fixture(connector)
  const recipient = { ...alice, permissions: { ...alice.permissions, linkPeerHub: true } }
  const {
    thread: { id },
  } = await req(recipient, start)
  const { viewer } = await req(recipient)
  const payload = { id, viewer, project: 'app', request: { stage: 'inspect', guest: 'collab-mac' } }
  for (const caller of [
    owner,
    bob,
    { ...recipient, permissions: { ...recipient.permissions, linkPeerHub: false } },
    { ...recipient, permissions: { ...recipient.permissions, projects: [] } },
  ])
    await req(caller, payload, 403, '/connector')
  await req(recipient, { ...payload, project: 'other' }, 403, '/connector')
  expect(connector).not.toHaveBeenCalled()
  expect(await req(recipient, payload, 200, '/connector')).toEqual({ sealed: 'opaque' })
  expect((await req(recipient)).threads[0].events).toEqual([])
  await req(recipient, { action: 'close', id })
  await req(recipient, payload, 403, '/connector')
  const next = await req(recipient, start)
  writeFileSync(config, '{}')
  await req(recipient, { ...payload, id: next.thread.id }, 403, '/connector')
  expect(connector).toHaveBeenCalledTimes(1)
})

it('requires current dedicated ownership and named grants for a fleet claim', async () => {
  const connector = vi.fn(async () => {
    users.replace({ users: [owner, fleetUser] })
    return { sealed: 'opaque' }
  })
  const { req, setPolicy, users } = fixture(connector)
  const live = { users: [owner, fleetUser, bob], dedicatedHosts }
  users.replace(live)
  const {
    thread: { id },
  } = await req(fleetUser, start)
  const { viewer } = await req(fleetUser)
  const request = { purpose: 'fleet', stage: 'claim', guest: fleetGuest }
  const payload = { id, viewer, project: 'app', request }
  await req(fleetUser, payload, 403, '/connector')
  setPolicy(fleetGuest)
  await req(
    fleetUser,
    { ...payload, request: { ...request, guest: 'collab-other' } },
    403,
    '/connector',
  )
  await req(
    fleetUser,
    { ...payload, request: { ...request, purpose: undefined } },
    403,
    '/connector',
  )
  for (const caller of [owner, bob, { ...fleetUser, mode: 'local' } as const])
    await req(caller, payload, 403, '/connector')
  for (const change of [{ projects: [] }, { hosts: [] }, { interactiveTerminals: false }]) {
    const revoked = { ...fleetUser, permissions: { ...fleetUser.permissions, ...change } }
    await req(revoked, payload, 403, '/connector')
    users.replace({ ...live, users: [owner, revoked] })
    await req(fleetUser, payload, 403, '/connector')
    users.replace(live)
  }
  users.replace({ ...live, dedicatedHosts: { [fleetGuest]: bob.email } })
  await req(fleetUser, payload, 403, '/connector')
  expect(connector).not.toHaveBeenCalled()
  users.replace(live)
  expect(await req(fleetUser, payload, 403, '/connector')).not.toHaveProperty('sealed')
  expect(connector).toHaveBeenCalledOnce()
})

it('relays only fleet inspect and claim fields through a private thread socket', async () => {
  const { req, dir, setPolicy, users } = fixture()
  setPolicy(fleetGuest)
  users.replace({ users: [owner, fleetUser], dedicatedHosts })
  const {
    thread: { id },
  } = await req(fleetUser, start)
  const { viewer } = await req(fleetUser)
  const path = join(dir, 'fleet.sock')
  const runtimePath = `/run/user/${process.getuid?.()}/aico-fleet-${id.replaceAll('-', '')}.sock`
  socketPaths.set(runtimePath, path)
  const frames: unknown[] = []
  const socketServer = createSocketServer({ allowHalfOpen: true }, (socket) => {
    let body = ''
    socket.setEncoding('utf8').on('data', (part) => (body += part))
    socket.on('end', () => {
      const frame = JSON.parse(body)
      frames.push(frame)
      const reply = frame.stage === 'inspect' ? { offer: 'offer' } : { sealed: 'sealed' }
      socket.end(JSON.stringify({ ...reply, ignored: true }))
    })
  })
  socketServer.listen(path)
  onTestFinished(async () => {
    socketPaths.delete(runtimePath)
    await new Promise<void>((resolve) => socketServer.close(() => resolve()))
  })
  await once(socketServer, 'listening')
  const signer = generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64')
  const uid = 501
  const request = { purpose: 'fleet', stage: 'inspect', guest: fleetGuest, signer, uid }
  const payload = { id, viewer, project: 'app', request }
  await req(fleetUser, { ...payload, request: { ...request, uid: 0 } }, 422, '/connector')
  await req(
    fleetUser,
    { ...payload, request: { ...request, signer: 'A'.repeat(59) + '=' } },
    422,
    '/connector',
  )
  await req(fleetUser, { ...payload, request: { ...request, stage: 'other' } }, 422, '/connector')
  chmodSync(path, 0o666)
  await req(fleetUser, payload, 409, '/connector')
  expect(frames).toEqual([])
  chmodSync(path, 0o600)
  expect(await req(fleetUser, payload, 200, '/connector')).toEqual({ offer: 'offer' })
  const proof = {
    approval: 'a'.repeat(64),
    recipient: 'b'.repeat(59),
    signature: 'c'.repeat(86),
  }
  expect(
    await req(
      fleetUser,
      { ...payload, request: { ...request, ...proof, stage: 'claim', ignored: true } },
      200,
      '/connector',
    ),
  ).toEqual({ sealed: 'sealed' })
  const frame = { id, project: 'app', owner: viewer, guest: fleetGuest, signer, uid }
  expect(frames).toEqual([
    { ...frame, stage: 'inspect' },
    { ...frame, stage: 'claim', ...proof },
  ])
  expect((await req(fleetUser)).threads[0].events).toEqual([])
})

it('keeps the conversation private, resumes after reboot, and applies current project grants', async () => {
  const { req, boot } = fixture()
  const {
    thread: { id },
  } = await req(alice, start)
  expect((await boot()(alice, start)).thread.id).toBe(id)
  expect((await req(bob)).threads).toEqual([])
  const { viewer } = await req(alice)
  await req(bob, { ...start, viewer }, 403)
  await req(owner, { action: 'reply', id, viewer, detail: 'stale' }, 403)
  expect((await req(owner)).threads[0]).toMatchObject({ id, mine: false })
  expect(JSON.stringify(await req(owner))).not.toContain('alice@example')
  await req(bob, { action: 'report', id, report: failure() }, 403)
  await req(alice, { action: 'reply', id, detail: 'pretend' }, 403)
  await req(owner, { action: 'report', id, report: failure() }, 403)
  const revoked = user('alice', 'collaborator', [])
  await req(revoked, { action: 'report', id, report: failure() }, 403)
  expect((await req(revoked)).threads).toEqual([])
  const reply = await req(owner, { action: 'reply', id, detail: 'Retry the VM check' })
  expect(reply.thread.events[0]).toMatchObject({ step: 'support', state: 'reply' })
  await req(alice, { action: 'close', id })
  await req(alice, { action: 'report', id, report: failure() }, 409)
  expect((await req(alice, start)).thread.id).not.toBe(id)
})
it('keeps helper activity separate from reports and records only confirmed reply receipts', async () => {
  const { req, boot, wake } = fixture()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1800000000000)
  onTestFinished(() => clock.mockRestore())
  const { viewer } = await req(alice)
  const { thread } = await req(alice, start)
  const id = thread.id
  const pulse = { action: 'helper', id, project: 'app', viewer }
  const manual = { ...failure(), state: 'passed' }
  await req(alice, { action: 'report', id, report: manual })
  const reply = await req(owner, { action: 'reply', id, detail: 'Check your VM.' })
  const replyId = reply.thread.events.at(-1).id
  expect(reply.thread.helper).toEqual({ connected: false })
  await req(owner, { ...pulse, viewer: (await req(owner)).viewer }, 403)
  await req(bob, { ...pulse, viewer: (await req(bob)).viewer }, 403)
  await req(alice, { ...pulse, project: 'other' }, 403)
  await req(alice, { ...pulse, viewer: undefined }, 403)
  await req(alice, { ...pulse, savedReplyIds: [replyId, manual.id] }, 422)
  await req(alice, { ...pulse, returnedReplyIds: [replyId] }, 422)
  expect((await req(owner)).threads[0].helper.connected).toBe(false)
  const legacy = (await req(alice, pulse)).thread
  expect(legacy.helper).toMatchObject({ connected: true, receipts: false })
  expect(legacy.events.at(-1).helperSavedAt).toBeUndefined()
  clock.mockReturnValue(1800000001000)
  await req(alice, { ...pulse, savedReplyIds: [replyId] })
  clock.mockReturnValue(1800000002000)
  await req(alice, { ...pulse, savedReplyIds: [replyId] })
  const active = (await req(owner)).threads[0]
  expect(active.helper).toEqual({ connected: true, receipts: true, lastSeenAt: 1800000002000 })
  expect(active.updatedAt).toBe(reply.thread.updatedAt)
  expect(active.events.at(-1).helperSavedAt).toBe(1800000001000)
  expect(active.events.at(-1).helperReturnedAt).toBeUndefined()
  await req(alice, { ...pulse, returnedReplyIds: [manual.id] }, 422)
  await req(alice, { ...pulse, savedReplyIds: [replyId], returnedReplyIds: [replyId] })
  expect(wake).not.toHaveBeenCalled()
  clock.mockReturnValue(1800000014000)
  expect((await req(owner)).threads[0].helper.connected).toBe(false)
  await req(alice, pulse)
  const restarted = (await boot()(owner)).threads[0]
  expect(restarted.helper.connected).toBe(false)
  expect(restarted.events.at(-1).helperSavedAt).toBe(1800000001000)
  expect(restarted.events.at(-1).helperReturnedAt).toBe(1800000002000)
  await req(owner, { action: 'close', id })
  expect((await req(alice, pulse)).thread).toMatchObject({
    closed: true,
    helper: { connected: false },
  })
})

it('recognizes current and legacy participant page checks without inferring delivery', async () => {
  const { req, boot, wake } = fixture()
  const now = 1800000000000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  const {
    thread: { id },
  } = await req(alice, start)
  const { thread } = await req(owner, { action: 'reply', id, detail: 'Check the browser.' })
  const page = `?project=app&id=${id}`
  const status = async () => (await req(owner)).threads[0]
  await req(alice, undefined, 200, '?project=app')
  await req(alice, undefined, 200, `?id=${id}`)
  await req(alice, undefined, 200, `?project=other&id=${id}`)
  await req(alice, undefined, 200, page + '&project=other')
  await req(owner, undefined, 200, page)
  await req(bob, undefined, 200, page)
  await req(user('alice', 'collaborator', []), undefined, 200, page)
  expect((await status()).pageChecking).toBeUndefined()

  await req(alice, undefined, 200, '?project=app&page=1')
  expect(await status()).toEqual({ ...thread, pageChecking: true })
  clock.mockReturnValue(now + 12000)
  expect(await status()).toEqual(thread)
  clock.mockReturnValue(now)
  await req(alice, undefined, 200, page)
  expect(await status()).toEqual({ ...thread, pageChecking: true })
  expect((await boot()(owner)).threads[0].pageChecking).toBeUndefined()
  clock.mockReturnValue(now + 12000)
  expect(await status()).toEqual(thread)
  await req(alice, { action: 'helper', project: 'app', id, viewer: (await req(alice)).viewer })
  await req(alice, undefined, 200, page)
  expect((await status()).helper).toMatchObject({ connected: true, receipts: false })
  expect((await status()).pageChecking).toBeUndefined()
  await req(owner, { action: 'close', id })
  await req(alice, undefined, 200, page)
  expect((await status()).pageChecking).toBeUndefined()
  expect(wake).not.toHaveBeenCalled()
})

it('wakes only for opted-in failures, deduplicates delivery and separates each repair attempt', async () => {
  const { req, wake } = fixture()
  const {
    thread: { id },
  } = await req(alice, start)
  const report = failure()
  const send = (item: unknown) => req(alice, { action: 'report', id, report: item })
  await send({ ...failure(), state: 'working' })
  const other = (await req(bob, start)).thread
  await req(bob, { action: 'report', id: other.id, report: failure() })
  expect(wake).not.toHaveBeenCalled()
  await Promise.all([send(report), send(report)])
  await send(failure())
  expect(wake.mock.calls.map((call) => call.slice(0, 4))).toEqual([['app', 'aico', id, report.id]])
  expect((await req(alice)).threads[0]).toMatchObject({ wake: 'sent', events: expect.any(Array) })
  await req(owner, { action: 'reply', id, detail: 'Please run the check again.' })
  await send(report)
  expect(wake).toHaveBeenCalledTimes(1)
  await send(failure())
  expect(wake).toHaveBeenCalledTimes(2)
})
async function ownerWait(router: Router, id: string) {
  const server = createServer((request, response) => {
    void router.handle(request, response, new URL(request.url ?? '/', 'http://localhost'), owner)
  })
  server.listen(0, '127.0.0.1')
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  const url = `http://127.0.0.1:${address.port}/api/setup-assist/wait?project=app&id=${id}`
  return { server, url }
}
it('keeps the support listener through queued and live progress until a blocked or failed report', async () => {
  const { req, wake, router } = fixture()
  const { id } = (await req(alice, start)).thread
  const { url } = await ownerWait(router, id)
  const send = (report: unknown) => req(alice, { action: 'report', id, report })
  const { thread } = await req(owner, { action: 'reply', id, detail: 'Check your VM.' })
  const after = thread.events.at(-1).id
  const vm = { ...failure(), step: 'vm', state: 'passed', detail: 'VM running' }
  const sync = { ...failure(), step: 'sync', state: 'passed', detail: 'Up to date' }
  const tools = { ...failure(), step: 'tools', state: 'blocked', detail: 'Needs permission' }
  const progress = await fetch(url)
  await send(vm)
  expect(await progress.json()).toMatchObject({ events: [vm] })
  const filtered = url + '&until=blocked&after=' + after
  const listener = await fetch(filtered)
  await send(sync)
  await send(tools)
  expect(await listener.json()).toMatchObject({ id, events: [vm, sync, tools] })
  expect(wake).not.toHaveBeenCalled()
  expect((await req(owner)).threads[0].wake).toBe('sent')
  expect(await (await fetch(filtered)).json()).toMatchObject({ events: [vm, sync, tools] })
  await req(owner, { action: 'reply', id, forReport: tools.id, detail: 'Try again.' })

  const next = await fetch(url + '&until=blocked')
  const failed = failure()
  await send(failed)
  expect(await next.json()).toMatchObject({ events: [failed] })
  expect(wake).not.toHaveBeenCalled()

  const closing = await fetch(url + '&until=blocked&after=' + failed.id)
  const working = { ...vm, id: randomUUID(), state: 'working' }
  await send(working)
  await req(alice, { action: 'close', id })
  expect(await closing.json()).toMatchObject({ closed: true, events: [working] })
})
it('hands the failure to a waiting owner once and launches support again after disconnect', async () => {
  const { req, wake, router } = fixture()
  const { id } = (await req(alice, start)).thread
  const { server, url } = await ownerWait(router, id)
  const listener = await fetch(url)
  const report = { ...failure(), state: 'blocked' }
  const send = () => req(alice, { action: 'report', id, report })
  await Promise.all([send(), send()])
  expect(await listener.json()).toMatchObject({ id, events: [report] })
  expect((await req(alice)).threads[0].wake).toBe('sent')
  expect(wake).not.toHaveBeenCalled()
  const reply = { action: 'reply', id, forReport: report.id, detail: 'Check the VM.' }
  await req(owner, reply)

  // The connection can drop between the initial check and the response finishing.
  server.once('request', (_, res) => {
    vi.spyOn(res, 'end').mockImplementationOnce(() => res.destroy())
  })
  const interrupted = await fetch(url)
  const failed = failure()
  await req(alice, { action: 'report', id, report: failed })
  await expect(interrupted.json()).rejects.toThrow()
  await vi.waitFor(() =>
    expect(wake.mock.calls.map((call) => call.slice(0, 4))).toEqual([
      ['app', 'aico', id, failed.id],
    ]),
  )
  await req(owner, { ...reply, forReport: failed.id })
  wake.mockClear()

  // A command that stopped waiting must not absorb the next failure.
  const disconnected = once(server, 'request')
  const next = await fetch(url + '&until=blocked')
  const [, response] = await disconnected
  const closed = once(response, 'close')
  await next.body?.cancel()
  await closed
  const latest = failure()
  await req(alice, { action: 'report', id, report: latest })
  expect(wake.mock.calls.map((call) => call.slice(0, 4))).toEqual([['app', 'aico', id, latest.id]])
  await req(owner, reply, 409)
})
it('drops late automated replies without replacing guidance or clearing a newer request', async () => {
  const { req } = fixture()
  const { id } = (await req(alice, start)).thread
  const first = failure()
  const next = failure()
  const stale = { action: 'reply', id, forReport: first.id, detail: 'Old advice' }
  await req(alice, { action: 'report', id, report: first })
  await req(owner, { action: 'reply', id, detail: 'Current guidance' })
  await req(owner, stale, 409)
  await req(alice, { action: 'report', id, report: next })
  await req(owner, stale, 409)
  await req(alice, { ...stale, forReport: next.id }, 403)
  const reply = { ...stale, forReport: next.id, detail: 'Updated guidance' }
  const { thread } = await req(owner, reply)
  expect(thread.events.map((e: { detail: string }) => e.detail)).toEqual([
    first.detail,
    'Current guidance',
    next.detail,
    'Updated guidance',
  ])
  expect(thread.wake).toBe('idle')
  await req(owner, reply, 409)
})
it('preserves failed notifications for an idempotent retry, with no raw logs', async () => {
  const { req, wake } = fixture()
  wake.mockRejectedValueOnce(new Error('offline'))
  const {
    thread: { id },
  } = await req(alice, start)
  const send = (report: unknown, status = 200) =>
    req(alice, { action: 'report', id, report }, status)
  await send({ ...failure(), step: 'support' }, 422)
  await send({ ...failure(), detail: 'password=example-for-test' }, 422)
  await send({ ...failure(), detail: 'line one\nline two' }, 422)
  await send({ ...failure(), detail: 'x'.repeat(501) }, 422)
  expect((await send(failure())).thread.wake).toBe('pending')
  await vi.waitFor(async () => expect((await req(alice)).threads[0].wake).toBe('failed'))
  expect((await req(alice, { action: 'retry', id })).thread.wake).toBe('pending')
  await vi.waitFor(async () => expect((await req(alice)).threads[0].wake).toBe('sent'))
  expect(wake.mock.calls[0]?.slice(0, 4)).toEqual(wake.mock.calls[1]?.slice(0, 4))
})

it('recovers the pinned support root when a launch receipt was interrupted by a restart', async () => {
  const { req, boot, wake } = fixture()
  let finishLaunch!: () => void
  const interrupted = new Promise<'started'>((resolve) => {
    finishLaunch = () => resolve('started')
  })
  const { id } = (await req(alice, start)).thread
  const report = failure()
  const root = { project: 'aico', requestId: `setup-assist-${id}-${report.id}` }
  wake.mockImplementationOnce(async (_project, _support, _id, _event, dispatch) => {
    dispatch.remember(root)
    return interrupted
  })
  await req(alice, { action: 'report', id, report })
  await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce())
  const restarted = boot()
  const { threads } = await restarted(alice)
  expect(threads[0]).toMatchObject({ wake: 'failed' })
  expect(threads[0]).not.toHaveProperty('supportRoot')
  await restarted(alice, { action: 'retry', id })
  await vi.waitFor(async () => expect((await restarted(alice)).threads[0].wake).toBe('sent'))
  expect(wake.mock.calls[1]?.[4].root).toEqual(root)
  finishLaunch()
  await restarted(owner, { action: 'reply', id, detail: 'Try again.' })
  await boot()(alice, { action: 'report', id, report: failure() })
  expect(wake.mock.calls[2]?.[4].root).toEqual(root)
})
it('offers the standalone message helper without a Mac kit, scoped to accessible projects', async () => {
  const { req } = fixture()
  const url = '/kit?project=app&download=helper'
  const script = await req(bob, undefined, 200, url)
  expect(script).toContain('node setup-assist.mjs start')
  await req(user('bob', 'collaborator', []), undefined, 403, url)
  await req(bob, undefined, 403, url.replace('app', 'other'))
  await req(bob, undefined, 403, url.replace('helper', '../setup-assist.mjs'))
})

it('serves only the signed-in recipient’s pinned kit, checks changes and revocation on read', async () => {
  const { req, file, config } = fixture()
  const suffix = '/kit?project=app'
  expect((await req(alice)).projects[0].kit.url).toBe('/api/setup-assist' + suffix)
  expect((await req(bob)).projects[0].kit).toBeUndefined()
  await req(bob, undefined, 403, suffix)
  expect(await req(alice, undefined, 200, suffix)).toBe('kit')
  const connection = suffix + '&download=connect'
  expect((await req(alice)).projects[0].connect.url).toBe('/api/setup-assist' + connection)
  expect((await req(bob)).projects[0].connect).toBeUndefined()
  await req(bob, undefined, 403, connection)
  await req(alice, undefined, 403, suffix + '&download=unknown')
  expect(await req(alice, undefined, 200, connection)).toBe('kit')
  writeFileSync(file, 'other')
  await req(alice, undefined, 409, connection)
  await req(alice, undefined, 409, suffix)
  writeFileSync(config, '{}')
  await req(alice, undefined, 403, suffix)
  await req(alice, undefined, 403, connection)
})

it('keeps support agents in owner-only projects and verifies a running launch before claiming delivery', async () => {
  const roots: string[] = []
  const prompts: string[] = []
  const queued: (string | undefined)[] = []
  let existing: { project: string; requestId: string } | undefined
  let retained = false
  const hostIdentity = '1234abcd'
  let status = 'pending'
  const tether = {
    projects: async () => [{ id: 'aico', root: '/app' }],
    getSession: async (id: string) => ({
      id,
      rootRequestId: existing?.requestId,
      generation: 'g',
      projectId: 'aico',
      status,
    }),
    request: async (
      _method: string,
      path: string,
      body?: { requestId: string; initialPrompt?: string; line?: string },
    ) => {
      if (path === '/v1/tools') return { body: { defaultSlug: 'test' } }
      if (path.startsWith('/v1/roots/'))
        return retained
          ? {
              body: {
                requestId: existing?.requestId,
                owner: 'aico',
                role: 'setup-assist',
                hostIdentity,
                generation: 'g',
                status,
              },
            }
          : { status: 404 }
      if (path === `/v1/sessions/${hostIdentity}/deliveries`) {
        queued.push(body?.line)
        return { body: { id: 'queued', sessionId: hostIdentity } }
      }
      if (body) {
        roots.push(body.requestId)
        if (body.initialPrompt) prompts.push(body.initialPrompt)
      }
      return {
        body: {
          hostIdentity,
          status,
          requestId: body?.requestId,
          role: 'setup-assist',
          owner: 'aico',
        },
      }
    },
  } as unknown as Parameters<typeof wakeSetupSupport>[0]
  const id = randomUUID(),
    event = randomUUID()
  const launch = (projects: string[], report = event, pending = () => true) =>
    wakeSetupSupport(
      tether,
      {
        list: () => [
          { ...alice, email: 'test@example.com', permissions: { ...alice.permissions, projects } },
        ],
      },
      'app',
      'aico',
      id,
      report,
      {
        root: existing,
        pending,
        remember: (root) => {
          existing = root
        },
      },
    )
  await expect(launch(['Aico'])).rejects.toThrow('owner-only')
  expect(roots).toEqual([])
  await expect(launch(['app'])).rejects.toThrow('could not start')
  status = 'uncertain'
  await expect(launch(['app'])).rejects.toThrow('could not start')
  status = 'running'
  await launch(['app'])
  expect(new Set(roots).size).toBe(1)
  expect(prompts.at(-1)).toContain(`reply ${id} --for-report ${event}`)
  expect(prompts.at(-1)).toContain('tether ask create')
  expect(prompts.at(-1)).toContain('acknowledge it in Setup Assist')
  expect(prompts.at(-1)).toContain('Do not publish')
  expect(prompts.at(-1)).toContain('Never request credentials')
  retained = true
  const created = roots.length
  expect(await launch(['app'])).toBe('started')
  expect(roots).toHaveLength(created)
  const next = randomUUID()
  expect(await launch(['app'], next, () => false)).toBeUndefined()
  expect(queued).toEqual([])
  expect(await launch(['app'], next)).toBe('queued')
  expect(queued).toEqual([expect.stringContaining(`reply ${id} --for-report ${next}`)])
  expect(queued[0]).toContain('tether ask create')
  expect(roots).toHaveLength(created)
})

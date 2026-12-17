// st check vitest -- --config scripts/vitest.config.mjs scripts/setup-assist.test.mjs
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { expect, it, onTestFinished, vi } from 'vitest'

const script = fileURLToPath(new URL('./setup-assist.mjs', import.meta.url))
const hub = 'https://aico.example.test'
const project = 'example-project'
const pageScript = (html) => /<script nonce="[^"]+">([\s\S]+)<\/script>/.exec(html)[1]

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'setup-assist-test-'))
  const state = join(dir, 'state')
  const env = { ...process.env, AICO_SETUP_ASSIST_DIR: state }
  delete env.AICO_SETUP_ASSIST_HUB
  delete env.AICO_SETUP_ASSIST_PROJECT
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const cli = (...args) =>
    execFileSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
  const launch = (...args) => {
    const processHandle = spawn(process.execPath, [script, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const exited = once(processHandle, 'exit')
    onTestFinished(async () => {
      if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill()
      await exited
    })
    const lines = createInterface({ input: processHandle.stdout })[Symbol.asyncIterator]()
    return { processHandle, lines, exited }
  }
  return {
    cli,
    pinned(selected, ...args) {
      return execFileSync(process.execPath, [script, ...args], {
        env: { ...env, AICO_SETUP_ASSIST_HUB: hub, AICO_SETUP_ASSIST_PROJECT: selected },
        encoding: 'utf8',
      })
    },
    launch,
    state,
    rejected(...args) {
      const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
      expect(result.status).toBe(1)
      return result.stderr
    },
    async start(selected = project, site = hub, fresh = false) {
      const child = launch(
        'start',
        '--hub',
        site,
        '--project',
        selected,
        '--print-url',
        ...(fresh ? ['--new-session'] : []),
      )
      expect((await child.lines.next()).value).toContain('click Connect')
      const address = new URL((await child.lines.next()).value)
      expect(address.origin).toBe(site)
      expect(address.pathname).toBe('/setup-assist')
      expect(address.searchParams.get('project')).toBe(selected)
      const port = address.searchParams.get('port')
      expect(port).toMatch(/^\d+$/)
      expect(address.hash).toBe('')
      const local = new URL(`http://127.0.0.1:${port}`)
      return { ...child, local, address }
    },
  }
}

function simulateBrowser(source, local, opener = {}) {
  const outbound = []
  const firstPulse = Promise.withResolvers()
  const parent = Object.assign(opener, {
    postMessage(message, destination) {
      outbound.push({ message, destination })
      firstPulse.resolve()
    },
  })
  const status = { textContent: '' }
  let handler
  let pulse
  const clear = vi.fn()
  const localFetch = vi.fn((route, init) =>
    fetch(new URL(route, local), {
      ...init,
      headers: { ...init.headers, Origin: local.origin },
    }),
  )
  runInNewContext(source, {
    window: {
      opener: parent,
      addEventListener(event, selected) {
        if (event === 'message') handler = selected
      },
    },
    document: {
      getElementById() {
        return status
      },
    },
    fetch: localFetch,
    ArrayBuffer,
    setInterval(selected) {
      pulse = selected
      return 1
    },
    clearInterval: clear,
  })
  return {
    outbound,
    ready: firstPulse.promise,
    localFetch,
    status,
    clear,
    parent,
    tick: () => pulse(),
    update: (thread, overrides = {}) =>
      handler({
        source: parent,
        origin: hub,
        data: { type: 'aico-setup-update', project, ack: null, thread, ...overrides.data },
        ...overrides.event,
      }),
  }
}

function wrongHost(local) {
  return new Promise((resolve, reject) => {
    const req = request(local, { headers: { Host: 'rebind.example.test' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
}

it('checks the opener, retries unacknowledged reports and recovers explicit rejections', async () => {
  const { cli, rejected, start, state } = fixture()
  const { local, exited, address } = await start()
  expect(lstatSync(state).mode & 0o777).toBe(0o700)
  expect(lstatSync(join(state, 'active.json')).mode & 0o777).toBe(0o600)
  expect(rejected('start', '--hub', hub, '--project', 'other', '--print-url')).toContain(
    'already running',
  )

  const first = JSON.parse(cli('report', 'lima', 'blocked', 'The Lima VM could not start.')).report
  const second = JSON.parse(cli('report', 'vm', 'working', 'The VM is starting.')).report
  const third = JSON.parse(cli('report', 'tools', 'passed')).report
  expect(JSON.parse(cli('status'))).toMatchObject({
    running: true,
    connected: false,
    setupUrl: address.href,
    pending: 3,
    thread: null,
  })

  expect(await wrongHost(local)).toBe(403)
  const attemptedCrossOrigin = await fetch(new URL('/bridge', local), {
    method: 'POST',
    headers: { Origin: 'https://untrusted.example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'next' }),
  })
  expect(attemptedCrossOrigin.status).toBe(403)
  expect(attemptedCrossOrigin.headers.has('access-control-allow-origin')).toBe(false)
  expect((await fetch(new URL('/stop', local), { method: 'POST' })).status).toBe(403)

  const response = await fetch(local)
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  const html = await response.text()
  expect(html).not.toContain(first.detail)
  const browser = simulateBrowser(pageScript(html), local)
  await browser.ready
  expect(browser.outbound).toEqual([
    {
      message: {
        type: 'aico-setup-report',
        project,
        popupId: expect.any(String),
        savedReplyIds: [],
        threadId: null,
        report: null,
      },
      destination: hub,
    },
  ])
  const thread = { id: randomUUID(), closed: false, events: [] }
  await browser.update(thread, { event: { origin: 'https://untrusted.example.test' } })
  await browser.update(thread, { event: { source: {} } })
  await browser.update(thread, { data: { project: 'other' } })
  expect(browser.localFetch).toHaveBeenCalledTimes(1)
  await browser.tick()
  expect(browser.outbound.at(-1).message.report).toBeNull()

  await browser.update(thread)
  expect(browser.status.textContent).toBe('Connected to Aico Setup Assist.')
  browser.localFetch.mockRejectedValueOnce(new Error('Local helper stopped'))
  await browser.tick()
  expect(browser.outbound.at(-1)).toEqual({
    message: { type: 'aico-setup-unavailable', project },
    destination: hub,
  })
  await browser.tick()
  expect(browser.outbound.at(-1)).toEqual({
    message: {
      type: 'aico-setup-report',
      project,
      popupId: browser.outbound[0].message.popupId,
      savedReplyIds: [],
      threadId: thread.id,
      report: first,
    },
    destination: hub,
  })
  await browser.update(thread, { data: { rejected: second.id } })
  await browser.tick()
  expect(browser.outbound.at(-1).message.report).toEqual(first)
  expect(JSON.parse(cli('status')).pending).toBe(3)

  const reply = {
    id: randomUUID(),
    step: 'support',
    state: 'reply',
    detail: 'Try the VM health check.\nWhat does it show?',
    at: 1,
  }
  thread.events.push(reply)
  await browser.update(thread, { data: { ack: first.id } })
  expect(browser.outbound.at(-1).message.report).toEqual(second)
  expect(browser.outbound.at(-1).message.savedReplyIds).toEqual([reply.id])
  expect(JSON.parse(cli('wait'))).toMatchObject({ reply: { id: reply.id } })
  await browser.update(thread, { data: { rejected: second.id } })
  expect(browser.outbound.at(-1).message.report).toEqual(third)
  expect(browser.outbound.at(-1).message.returnedReplyIds).toEqual([reply.id])
  expect(browser.status.textContent).toContain('Submit it again with a shorter, plain description.')
  const next = { ...reply, id: randomUUID(), detail: 'Setup is ready.', at: 2 }
  thread.events.push(next, next)
  await browser.update(thread, { data: { ack: third.id } })
  expect(browser.outbound.at(-1).message.report).toBeNull()
  expect(JSON.parse(cli('wait', '--after', reply.id))).toEqual({
    thread: thread.id,
    reply: { id: next.id, detail: next.detail, at: next.at },
  })
  const status = cli('status')
  expect(status).not.toContain(second.detail)
  expect(JSON.parse(status)).toMatchObject({
    pending: 0,
    connected: true,
    rejected: [{ id: second.id, step: second.step, state: second.state }],
    thread: { id: thread.id, replies: [{ detail: reply.detail }, { detail: next.detail }] },
  })
  const latest = { ...next, id: randomUUID(), detail: 'Use this newer link.', at: 3 }
  thread.events.push(latest)
  await browser.update(thread)
  expect(browser.outbound.at(-1).message.savedReplyIds).toEqual([reply.id, next.id, latest.id])
  expect(JSON.parse(cli('wait', '--after', reply.id))).toMatchObject({
    thread: thread.id,
    reply: { id: latest.id },
    replies: [{ id: next.id }, { id: latest.id }],
  })
  expect(JSON.parse(cli('status')).thread.replies.map((item) => item.id)).toEqual([
    reply.id,
    next.id,
    latest.id,
  ])
  await browser.update({ ...thread, closed: true })
  expect(browser.clear).toHaveBeenCalled()
  expect(JSON.parse(cli('wait'))).toEqual({ thread: thread.id, closed: true })
  browser.parent.closed = true
  await browser.tick()
  expect(browser.status.textContent).toContain('click Connect')
  const speculative = connect(Number(local.port), local.hostname)
  onTestFinished(() => speculative.destroy())
  await once(speculative, 'connect')
  expect(cli('stop')).toContain('stopped')
  await exited
  expect(JSON.parse(cli('status')).running).toBe(false)
})

it('rejects raw details and keeps the offline queue across stops without leaking it to another project or hub', async () => {
  const { cli, start, rejected, pinned } = fixture()
  expect(rejected('start', '--hub', 'http://aico.example.test', '--project', project)).toContain(
    'HTTPS origin',
  )
  const first = await start()
  const html = await (await fetch(first.local)).text()
  const originalThread = { id: randomUUID(), closed: false, events: [] }
  const browser = simulateBrowser(pageScript(html), first.local)
  await browser.ready
  await browser.update(originalThread)
  expect(rejected('report', 'unsupported', 'failed')).toContain('supported step')
  expect(rejected('report', 'kit', 'failed', 'line one\nline two')).toContain('single line')
  expect(rejected('report', 'kit', 'failed', `password${'='}test-secret`)).toContain(
    'Remove credentials',
  )
  expect(rejected('report', 'kit', 'failed', 'a'.repeat(501))).toContain('500 characters')
  expect(rejected('report', 'kit', 'failed', 'Kit extracted at /Users/example/project.')).toContain(
    'Remove home paths',
  )
  cli('stop')
  await first.exited
  cli('report', 'kit', 'passed', 'The kit was verified.')
  expect(JSON.parse(cli('status'))).toMatchObject({ pending: 1, running: false, connected: false })

  for (const [selected, site] of [
    ['other', hub],
    [project, 'https://other.example.test'],
    [project, hub],
  ]) {
    const { exited } = await start(selected, site)
    const same = site === hub && selected === project
    expect(JSON.parse(cli('status'))).toMatchObject({
      project: selected,
      hub: site,
      pending: same ? 2 : 0,
      thread: null,
    })
    if (selected === 'other') {
      pinned(project, 'report', 'agent', 'working')
      expect(JSON.parse(cli('status')).pending).toBe(0)
      expect(JSON.parse(pinned(project, 'status')).pending).toBe(2)
    }
    cli('stop')
    await exited
  }
})

it('keeps offline reports and private replies bound through account switches and closure', async () => {
  const { cli, start, state } = fixture()
  const first = await start()
  const queued = JSON.parse(cli('report', 'kit', 'working', 'Original setup progress.')).report
  const original = {
    id: randomUUID(),
    closed: false,
    events: [
      {
        id: randomUUID(),
        step: 'support',
        state: 'reply',
        detail: 'Private first-account reply.',
        at: 1,
      },
    ],
  }
  const connect = async (run) => {
    const page = await (await fetch(run.local)).text()
    const relay = simulateBrowser(pageScript(page), run.local)
    await relay.ready
    return relay
  }
  const originalBrowser = await connect(first)
  expect(originalBrowser.outbound.at(-1).message).toMatchObject({ threadId: null, report: null })
  await originalBrowser.update(original)
  expect(JSON.parse(cli('status')).thread.replies[0].detail).toBe(original.events[0].detail)
  cli('stop')
  await first.exited
  expect(JSON.parse(cli('status')).thread).toBeNull()
  cli('report', 'lima', 'working')

  const resumed = await start()
  const switched = await connect(resumed)
  expect(switched.outbound.at(-1).message).toMatchObject({ threadId: original.id, report: null })
  expect(JSON.parse(cli('status')).thread).toBeNull()
  const other = { id: randomUUID(), closed: false, events: [] }
  await switched.update(other)
  expect(switched.status.textContent).toContain('--new-session')
  expect(JSON.parse(cli('status'))).toMatchObject({
    thread: null,
    pending: 2,
    problem: expect.stringContaining('--new-session'),
  })
  await switched.tick()
  expect(switched.outbound).toHaveLength(1)

  const refused = await connect(resumed)
  await refused.update(null, { data: { type: 'aico-setup-refused', reason: 'thread-mismatch' } })
  expect(refused.status.textContent).toContain('--new-session')
  expect(JSON.parse(cli('wait'))).toMatchObject({
    problem: expect.stringContaining('--new-session'),
  })

  const closed = await connect(resumed)
  expect(closed.outbound.at(-1).message).toMatchObject({ threadId: original.id, report: null })
  const busyPulse = closed.tick()
  await closed.update({ ...original, closed: true })
  await busyPulse
  expect(closed.outbound).toHaveLength(2)
  await closed.update({ ...original, closed: true })
  await closed.tick()
  expect(closed.outbound).toHaveLength(2)
  expect(JSON.parse(cli('status'))).toMatchObject({
    pending: 2,
    thread: { id: original.id, closed: true },
  })
  cli('stop')
  await resumed.exited

  const fresh = await start(project, hub, true)
  const freshBrowser = await connect(fresh)
  expect(freshBrowser.outbound.at(-1).message).toMatchObject({ threadId: null, report: null })
  await freshBrowser.update(other)
  expect(JSON.parse(cli('status'))).toMatchObject({
    pending: 0,
    thread: { id: other.id, replies: [] },
  })
  const originalScope = createHash('sha256').update(JSON.stringify({ hub, project })).digest('hex')
  const preserved = readdirSync(join(state, originalScope, 'queue'))
  expect(preserved).toHaveLength(2)
  expect(preserved.some((file) => file.includes(queued.id))).toBe(true)
  cli('stop')
  await fresh.exited
})

it('returns a saved reply after an abrupt helper restart and consumes its cursor for the next wait', async () => {
  const { cli, start, launch } = fixture()
  const first = await start()
  const browser = simulateBrowser(pageScript(await (await fetch(first.local)).text()), first.local)
  await browser.ready
  const thread = { id: randomUUID(), closed: false, events: [] }
  const reply = {
    id: randomUUID(),
    step: 'support',
    state: 'reply',
    detail: 'Check the VM.',
    at: 1,
  }
  await browser.update({ ...thread, events: [reply] })
  first.processHandle.kill('SIGKILL')
  await first.exited
  expect(JSON.parse(cli('wait'))).toMatchObject({ thread: thread.id, reply: { id: reply.id } })

  const wait = launch('wait')
  const restarted = await start()
  expect(restarted.local.origin).toBe(first.local.origin)
  await browser.tick()
  const next = { ...reply, id: randomUUID(), detail: 'Try the next check.', at: 2 }
  await browser.update({ ...thread, events: [reply, next] })
  const result = []
  for await (const line of { [Symbol.asyncIterator]: () => wait.lines }) result.push(line)
  expect(await wait.exited).toEqual([0, null])
  expect(JSON.parse(result.join('\n'))).toMatchObject({ thread: thread.id, reply: { id: next.id } })
})

it('relays only the matching in-memory connector exchange for the authenticated local command', async () => {
  const { start, cli, state } = fixture()
  const { local } = await start()
  const browser = simulateBrowser(pageScript(await (await fetch(local)).text()), local)
  await browser.ready
  const thread = { id: randomUUID(), events: [], closed: false }
  await browser.update(thread)
  const url = new URL('/connector', local)
  expect((await fetch(url, { method: 'POST' })).status).toBe(403)
  const { key } = JSON.parse(readFileSync(join(state, 'active.json')))
  const request = { stage: 'claim', guest: 'collab-mac' }
  const outdated = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: JSON.stringify({ stage: 'inspect', guest: 'collab-mac' }),
  })
  expect(outdated.status).toBe(426)
  expect((await outdated.json()).error).toContain('Reload')
  await browser.update(thread, { data: { connectorVersion: 1 } })
  const pending = fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: JSON.stringify(request),
  })
  const connector = await vi.waitFor(async () => {
    await browser.tick()
    const msg = browser.outbound.at(-1).message.connector
    expect(msg?.request).toEqual(request)
    return msg
  })
  const data = {
    type: 'aico-setup-connector',
    threadId: thread.id,
    id: connector.id,
    result: { sealed: 'opaque' },
  }
  await browser.update(null, {
    data: { ...data, id: randomUUID(), result: { sealed: 'unexpected' } },
  })
  await browser.update(null, { data })
  expect(await (await pending).json()).toEqual(data.result)
  expect(cli('status')).not.toContain('opaque')
  await browser.tick()
  expect(browser.outbound.at(-1).message.connector).toBeUndefined()
  cli('stop')
})

it('downloads a single verified ZIP through the connected tab only on local request', async () => {
  const { start, cli, rejected, launch, state } = fixture()
  const { local, exited } = await start()
  const browser = simulateBrowser(pageScript(await (await fetch(local)).text()), local)
  await browser.ready
  const payload = new Uint8Array(1024 * 1024).fill(17)
  const digest = createHash('sha256').update(payload).digest('hex')
  const thread = { id: randomUUID(), events: [], closed: false, connectSha256: digest }
  await browser.update(thread)
  expect(rejected('download-connect')).toContain('No connection download')
  await browser.tick()
  await browser.update(thread)
  expect(JSON.parse(cli('status')).connectionPackage).toContain('download-connect')
  expect((await fetch(new URL('/download-connect', local), { method: 'POST' })).status).toBe(403)
  expect(browser.outbound.at(-1).message.connectRequest).toBeUndefined()
  const request = async () => {
    const child = launch('download-connect')
    const id = await vi.waitFor(async () => {
      await browser.tick()
      const value = browser.outbound.at(-1).message.connectRequest
      expect(value).toBeTruthy()
      return value
    })
    return {
      child,
      data: {
        type: 'aico-setup-package',
        connectRequest: id,
        threadId: thread.id,
        bytes: payload.buffer,
      },
    }
  }
  const { child, data } = await request()
  expect(rejected('download-connect')).toContain('already in progress')
  const attempts = browser.localFetch.mock.calls.length
  await browser.update(null, { data, event: { origin: 'https://other.example.test' } })
  await browser.update(null, { data: { ...data, threadId: randomUUID() } })
  await browser.update(null, { data: { ...data, connectRequest: randomUUID() } })
  expect(browser.localFetch.mock.calls.length).toBe(attempts)
  const ack = browser.update(thread)
  await browser.update(null, { data })
  await ack
  const result = JSON.parse((await child.lines.next()).value)
  expect(await child.exited).toEqual([0, null])
  expect(result.sha256).toBe(digest)
  expect(result.file.startsWith(state + '/')).toBe(true)
  expect(lstatSync(result.file).mode & 0o777).toBe(0o600)
  expect(readFileSync(result.file).equals(payload)).toBe(true)
  const second = await request()
  await browser.update(null, { data: { ...second.data, bytes: new ArrayBuffer(3) } })
  expect(await second.child.exited).toEqual([1, null])
  const interrupted = await request()
  browser.localFetch.mockRejectedValueOnce(new Error('Upload unavailable'))
  await browser.update(null, { data: interrupted.data })
  await browser.tick()
  expect(await interrupted.child.exited).toEqual([1, null])
  expect(JSON.parse(cli('status')).connected).toBe(true)
  const third = await request()
  await browser.update({ ...thread, closed: true })
  expect(await third.child.exited).toEqual([1, null])
  await browser.update(null, { data: third.data })
  expect(
    readdirSync(state, { recursive: true }).filter((name) => name.endsWith('.zip')),
  ).toHaveLength(1)
  cli('stop')
  await exited
})

it('offers a project-pinned MCP tool surface over stdio', async () => {
  const { launch, start, cli } = fixture()
  const node = await start()
  const mcp = launch('mcp', '--hub', hub, '--project', project)
  let id = 0
  async function rpc(method, params) {
    id++
    mcp.processHandle.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    const reply = JSON.parse((await mcp.lines.next()).value)
    expect(reply).toMatchObject({ id, jsonrpc: '2.0' })
    return reply
  }
  expect((await rpc('initialize', { protocolVersion: '2024-11-05' })).result.protocolVersion).toBe(
    '2024-11-05',
  )
  expect((await rpc('tools/list')).result.tools.map(({ name }) => name)).toEqual([
    'setup_download_connect',
    'setup_status',
    'setup_report',
    'setup_wait',
  ])
  const result = await rpc('tools/call', {
    name: 'setup_report',
    arguments: { step: 'agent', state: 'working' },
  })
  expect(JSON.parse(result.result.content[0].text)).toMatchObject({
    project,
    report: { step: 'agent', state: 'working' },
  })
  expect((await rpc('tools/call', { name: 'exec' })).error.code).toBe(-32602)
  expect(
    (await rpc('tools/call', { name: 'setup_status', arguments: { project: 'other' } })).error.code,
  ).toBe(-32602)
  expect(JSON.parse(cli('status')).pending).toBe(1)
  cli('stop')
  await node.exited
  const wait = await rpc('tools/call', { name: 'setup_wait' })
  expect(JSON.parse(wait.result.content[0].text)).toEqual({ running: false })
  const fresh = await start(project, hub, true)
  const stale = await rpc('tools/call', {
    name: 'setup_report',
    arguments: { step: 'agent', state: 'passed' },
  })
  expect(stale.result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('Restart this MCP connection') }],
  })
  expect(JSON.parse(cli('status')).pending).toBe(0)
  cli('stop')
  await fresh.exited
  mcp.processHandle.stdin.end()
  await mcp.exited
})

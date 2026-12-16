// st check vitest -- --config scripts/vitest.config.mjs scripts/setup-assist.test.mjs
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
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
    launch,
    state,
    rejected(...args) {
      const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' })
      expect(result.status).toBe(1)
      return result.stderr
    },
    async start(selected = project, site = hub) {
      const child = launch('start', '--hub', site, '--project', selected, '--print-url')
      expect((await child.lines.next()).value).toContain('click Connect')
      const address = new URL((await child.lines.next()).value)
      expect(address.origin).toBe(site)
      expect(address.pathname).toBe('/setup-assist')
      expect(address.searchParams.get('project')).toBe(selected)
      expect(address.hash).toMatch(/^#port=\d+$/)
      const local = new URL(`http://127.0.0.1:${address.hash.slice('#port='.length)}`)
      return { ...child, local, address }
    },
  }
}

function simulateBrowser(source, local, opener = {}) {
  const outbound = []
  const parent = Object.assign(opener, {
    postMessage(message, destination) {
      outbound.push({ message, destination })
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
    setInterval(selected) {
      pulse = selected
      return 1
    },
    clearInterval: clear,
  })
  return {
    outbound,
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
  const { local, exited } = await start()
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
  expect(browser.outbound).toEqual([
    {
      message: { type: 'aico-setup-report', project, report: null },
      destination: hub,
    },
  ])
  const thread = { id: randomUUID(), closed: false, events: [] }
  await browser.update(thread, { event: { origin: 'https://untrusted.example.test' } })
  await browser.update(thread, { event: { source: {} } })
  await browser.update(thread, { data: { project: 'other' } })
  expect(browser.localFetch).not.toHaveBeenCalled()
  await browser.tick()
  expect(browser.outbound.at(-1).message.report).toBeNull()

  await browser.update(thread)
  expect(browser.status.textContent).toBe('Connected to Aico Setup Assist.')
  await browser.tick()
  expect(browser.outbound.at(-1)).toEqual({
    message: { type: 'aico-setup-report', project, report: first },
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
  await browser.update(thread, { data: { rejected: second.id } })
  expect(browser.outbound.at(-1).message.report).toEqual(third)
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
  await browser.update({ ...thread, closed: true })
  expect(browser.clear).toHaveBeenCalled()
  expect(JSON.parse(cli('wait'))).toEqual({ thread: thread.id, closed: true })
  browser.parent.closed = true
  await browser.tick()
  expect(browser.status.textContent).toContain('click Connect')
  expect(cli('stop')).toContain('stopped')
  await exited
  expect(JSON.parse(cli('status')).running).toBe(false)
})

it('rejects raw details and keeps the offline queue across stops without leaking it to another project or hub', async () => {
  const { cli, start, rejected } = fixture()
  expect(rejected('start', '--hub', 'http://aico.example.test', '--project', project)).toContain(
    'HTTPS origin',
  )
  const first = await start()
  const html = await (await fetch(first.local)).text()
  const originalThread = { id: randomUUID(), closed: false, events: [] }
  await simulateBrowser(pageScript(html), first.local).update(originalThread)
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
    const { exited, local } = await start(selected, site)
    const same = site === hub && selected === project
    expect(JSON.parse(cli('status'))).toMatchObject({
      project: selected,
      hub: site,
      pending: same ? 1 : 0,
      thread: same ? { id: originalThread.id } : null,
    })
    if (same) {
      const newThread = { ...originalThread, id: randomUUID() }
      const page = await (await fetch(local)).text()
      await simulateBrowser(pageScript(page), local).update(newThread)
      expect(JSON.parse(cli('status')).thread).toEqual({
        id: newThread.id,
        closed: false,
        replies: [],
      })
    }
    cli('stop')
    await exited
  }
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
  mcp.processHandle.stdin.end()
  await mcp.exited
})

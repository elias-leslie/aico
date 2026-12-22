import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TetherError } from '@aico/tether-client'
import { FLEET_BIN } from '@aico/tether-client/term/remote'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { AccessVerifier } from './access'
import { Router } from './http'
import { createWebServer } from './server'
import { SessionControl } from './session-control'
import {
  deviceLabel,
  historyLinesOf,
  type LinkOptions,
  parseClientMessage,
  RECONNECT_CODE,
  reseedLogLine,
  retryDelay,
  SESSION_DEAD_CODE,
  type Size,
  sizeOf,
  type TerminalDeps,
  TerminalHub,
  type TerminalLink,
} from './terminal'
import { FakeTether } from './testing'
import { UserDirectory } from './users'

class FakeLink {
  pid = 4242
  cols: number
  rows: number
  closed = false
  refusedByHost = false
  readonly written: string[] = []
  readonly pasted: string[] = []
  readonly resized: Size[] = []
  reseeds = 0
  repaints = 0
  historyLines: number[] = []
  readonly ready = Promise.resolve()
  private data: ((text: string) => void)[] = []
  private exits: (() => void)[] = []

  constructor(
    readonly argv: string[],
    readonly size: Size | null,
    readonly options: LinkOptions,
  ) {
    this.cols = size?.cols ?? 0
    this.rows = size?.rows ?? 0
  }
  write(text: string) {
    this.written.push(text)
  }
  paste(text: string) {
    this.pasted.push(text)
  }
  reseed() {
    this.reseeds += 1
  }
  repaint() {
    this.repaints += 1
  }
  setHistoryLines(lines: number) {
    this.historyLines.push(lines)
  }
  resize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return
    this.cols = cols
    this.rows = rows
    this.resized.push({ cols, rows })
  }
  settleSize() {}
  async windowState() {
    return windowState
  }
  delivered() {}
  kill() {
    if (this.closed) return
    this.closed = true
    for (const exit of this.exits) exit()
  }
  onData(listener: (text: string) => void) {
    this.data.push(listener)
  }
  onExit(listener: () => void) {
    this.exits.push(listener)
  }
  emit(text: string) {
    for (const listener of this.data) listener(text)
  }
}

let tether: FakeTether
let hub: TerminalHub
let deps: TerminalDeps
let users: UserDirectory
let access: AccessVerifier
let links: FakeLink[]
let activity: string[]
/** What tmux says of the session's window: unclaimed unless a test says so. */
let windowState: { cols: number; rows: number; pinned: boolean; clients: number[] } | null
let server: Server
let port: number
const ORIGIN = 'http://127.0.0.1:3002'

beforeEach(async () => {
  tether = new FakeTether()
  links = []
  activity = []
  windowState = { cols: 80, rows: 24, pinned: false, clients: [4242] }
  users = new UserDirectory(null)
  access = new AccessVerifier(null)
  deps = {
    tether: tether.client,
    historyLines: 123,
    touched: () => {},
    onActivity: ({ kind }) => activity.push(kind),
    retryDelay: () => 5,
    openLink: (argv, _env, size, options) => {
      const link = new FakeLink(argv, size, options)
      link.pid = 4242 + links.length
      links.push(link)
      return link as unknown as TerminalLink
    },
  }
  hub = new TerminalHub(deps)
  server = createWebServer(
    { allowedHostnames: ['127.0.0.1'], allowedOrigins: [ORIGIN] },
    new Router(),
    hub,
    undefined,
    access,
    users,
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  vi.useRealTimers()
  hub.stop()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

interface Frames {
  ws: WebSocket
  controls: Record<string, unknown>[]
  data: string[]
  closed: Promise<{ code: number; reason: string }>
  next(match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>
}

function open(id: string, headers: Record<string, string> = { Origin: ORIGIN }): Frames {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}`, { headers })
  const controls: Record<string, unknown>[] = []
  const data: string[] = []
  const waiters: [
    (frame: Record<string, unknown>) => boolean,
    (f: Record<string, unknown>) => void,
  ][] = []
  ws.on('message', (raw: Buffer) => {
    if (raw[0] === 0x01) data.push(raw.subarray(1).toString())
    if (raw[0] !== 0x02) return
    const frame = JSON.parse(raw.subarray(1).toString()) as Record<string, unknown>
    controls.push(frame)
    for (const [index, [match, resolve]] of waiters.entries())
      if (match(frame)) {
        waiters.splice(index, 1)
        resolve(frame)
        break
      }
  })
  ws.on('error', () => {})
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })
  return {
    ws,
    controls,
    data,
    closed,
    next: (match) => {
      const found = controls.find(match)
      if (found) return Promise.resolve(found)
      return new Promise((resolve) => waiters.push([match, resolve]))
    },
  }
}

const ctrl = (message: Record<string, unknown>) => JSON.stringify({ __ctrl: true, ...message })
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5))
  expect(check()).toBe(true)
}

describe('desktop clipboard', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['codex', null, '', true],
    ['claude-code', null, '', true],
    ['shell', null, '', false],
    ['codex', 'guest', '', false],
    ['codex', null, '192.0.2.8', false],
  ] as const)(
    'advertises image paste for %s on %s forwarded by %s only on the same desktop',
    async (tool, host, ip, allowed) => {
      vi.stubEnv('DISPLAY', ':0')
      deps.sessionOwner = () => ({ email: 'owner@example.test', name: 'Owner' })
      const directory = new UserDirectory({
        users: [{ email: 'owner@example.test', name: 'Owner', role: 'owner' }],
      })
      vi.spyOn(users, 'resolve').mockReturnValue(
        directory.resolve({ email: null, viaCloudflare: false }),
      )
      const session = tether.add({ tool, host })
      const view = open(session.id, { Origin: ORIGIN, ...(ip ? { 'X-Forwarded-For': ip } : {}) })
      const frame = await view.next((f) => 'access_mode' in f)
      view.ws.close()
      expect(frame.native_image_paste === true).toBe(allowed)
    },
  )

  it('withdraws native paste when watching even a local Codex', async () => {
    vi.stubEnv('DISPLAY', ':0')
    const session = tether.add({ tool: 'codex' })
    const view = open(session.id + '?mode=watch')
    const watch = await view.next((f) => f.access_mode === 'watch')
    view.ws.send(ctrl({ interactive: true }))
    const join = await view.next((f) => f.access_mode === 'interactive')
    view.ws.close()
    expect(watch.native_image_paste).toBeUndefined()
    expect(join.native_image_paste).toBe(true)
  })
})

describe('frames', () => {
  it('tells control JSON from typed input', () => {
    expect(parseClientMessage(Buffer.from('ls\r'), false)).toEqual({ kind: 'data', text: 'ls\r' })
    expect(parseClientMessage(Buffer.from('{"a":1}'), false)).toEqual({
      kind: 'data',
      text: '{"a":1}',
    })
    expect(parseClientMessage(Buffer.from('{"__ctrl":true,"ping":true}'), false)).toEqual({
      kind: 'control',
      message: { __ctrl: true, ping: true },
    })
    expect(parseClientMessage(Buffer.from([0x01, 0x61]), true)).toEqual({ kind: 'data', text: 'a' })
    expect(parseClientMessage(Buffer.from([0x09]), true)).toBeNull()
  })

  it('clamps sizes and ignores malformed ones', () => {
    expect(sizeOf({ resize: { cols: 9999, rows: 0 } })).toEqual({ cols: 512, rows: 1 })
    expect(sizeOf({ resize: { cols: 80.7, rows: 24 } })).toEqual({ cols: 80, rows: 24 })
    expect(sizeOf({ resize: { cols: '80', rows: 24 } })).toBeNull()
    expect(sizeOf({ resize: null })).toBeNull()
  })

  it('names the device from the user agent', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',
      ),
    ).toBe('Chrome on Android')
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone')
    expect(
      deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0'),
    ).toBe('Firefox on Linux')
    expect(deviceLabel(undefined)).toBe('Browser')
  })
})

describe('history and reseed log', () => {
  it('clamps a history request to what the server carries', () => {
    expect(historyLinesOf({ history_lines: 2000 }, 20_000)).toBe(2000)
    expect(historyLinesOf({ history_lines: 1e9 }, 20_000)).toBe(20_000)
    expect(historyLinesOf({ history_lines: -5 }, 20_000)).toBe(0)
    expect(historyLinesOf({ history_lines: '2000' }, 20_000)).toBeNull()
    expect(historyLinesOf({}, 20_000)).toBeNull()
  })

  it('logs each read of the pane with its cause and size', () => {
    expect(
      reseedLogLine(
        'abc',
        {
          reason: 'resize',
          kind: 'repaint',
          target: '$1',
          readMs: 4,
          seedBytes: 3100,
          historyLines: 0,
          historySize: 190_000,
          sinceInputMs: -1,
        },
        true,
      ),
    ).toBe(
      '[aico-web] reseed session=abc wire=deflate reason=resize kind=repaint bytes=3100 history=0/190000 readMs=4 sinceInputMs=-1',
    )
  })
})

describe('terminal history', () => {
  const report = (kind: 'seed' | 'screen' | 'repaint', lines: number, size: number) => ({
    reason: 'attach' as const,
    kind,
    target: '$1',
    readMs: 1,
    seedBytes: 10,
    historyLines: lines,
    historySize: size,
    sinceInputMs: -1,
  })

  it('carries the history the page asks for and says what each seed held', async () => {
    const session = tether.add()
    const view = open(session.id)
    view.ws.on('open', () =>
      view.ws.send(ctrl({ resize: { cols: 80, rows: 24 }, history_lines: 50 })),
    )
    await until(() => links.length === 1)
    const link = links[0]
    expect(link.options.historyLines).toBe(50)
    // The socket negotiated compression.
    expect(view.ws.extensions).toContain('permessage-deflate')
    link.options.onReseed(report('seed', 50, 900))
    const notice = await view.next((f) => 'history' in f)
    // Total is what the server could carry, not all tmux holds.
    expect(notice.history).toEqual({ lines: 50, total: 123 })
    link.options.onReseed(report('repaint', 0, 900))
    link.options.onReseed(report('seed', 0, 3))
    await until(() => view.controls.filter((f) => 'history' in f).length === 2)
    expect(view.controls.filter((f) => 'history' in f).at(-1)?.history).toEqual({
      lines: 0,
      total: 3,
    })
    const grid = { cols: 110, rows: 30 }
    link.options.onReseed({ ...report('screen', 0, 900), historyGrid: grid })
    await until(() => view.controls.filter((f) => 'history' in f).length === 3)
    expect(view.controls.filter((f) => 'history' in f).at(-1)?.history).toEqual({
      lines: 0,
      total: 123,
      grid,
    })
  })

  it('a page that asks for nothing gets all the server carries', async () => {
    const session = tether.add()
    const view = open(session.id)
    view.ws.on('open', () => view.ws.send(ctrl({ resize: { cols: 80, rows: 24 } })))
    await until(() => links.length === 1)
    expect(links[0].options.historyLines).toBe(123)
  })

  it('repaints the screen, or reseeds with more history, as the page asks', async () => {
    const session = tether.add()
    const view = open(session.id)
    view.ws.on('open', () =>
      view.ws.send(ctrl({ resize: { cols: 80, rows: 24 }, history_lines: 20 })),
    )
    await until(() => links.length === 1)
    const link = links[0]
    view.ws.send(ctrl({ refresh: 'screen' }))
    await until(() => link.repaints === 1)
    expect(link.reseeds).toBe(0)
    view.ws.send(ctrl({ refresh: true, history_lines: 70 }))
    await until(() => link.reseeds === 1)
    expect(link.historyLines).toEqual([70])
  })
})

describe('what the owner sent to an agent session', () => {
  const started = async (tool: string) => {
    const session = tether.add(tool === 'shell' ? {} : { tool })
    const view = open(session.id)
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: { cols: 100, rows: 40 } }))
    await until(() => links.length === 1)
    return { session, view, link: links[0] as FakeLink }
  }

  it.each(['codex', 'claude', 'agy', 'pi', 'shell'])(
    'forwards automatic terminal reports for %s without recording human input',
    async (tool) => {
      const { view, link } = await started(tool)
      const reports = [
        '\x1b[I',
        '\x1b[O',
        '\x1b[0n\x1b[21;48R\x1b[?1;2c',
        '\x1b[?3;8R\x1b[>0;276;0c',
        '\x1b[?2004;1$y\x1b[8;24;80t\x1b[?0u',
        '\x1b]11;rgb:0000/0000/0000\x07',
        '\x1b]4;1;rgb:ffff/ffff/ffff\x1b\\',
        '\x1bP1$r0m\x1b\\\x1b[I',
      ]
      view.ws.send(ctrl({ probe: true }))
      for (const report of reports) view.ws.send(report)
      view.ws.send(Buffer.from('\x01\x1b[O'))
      await until(() => link.written.length === reports.length + 1)
      expect(link.written).toEqual([...reports, '\x1b[O'])
      expect(activity).toEqual(['ws_visible', 'ws_visible'])
    },
  )

  it('keeps keys, mouse actions, text mixed with reports, explicit pastes and attention', async () => {
    const { view, link } = await started('codex')
    const keys = ['\x1b', '\x1b[A', '\x1b[<64;2;3M', '\x1b[Ihello', 'ok\x1b[O', '\r']
    for (const key of keys) view.ws.send(key)
    view.ws.send(ctrl({ paste: '\x1b[I' }))
    view.ws.send(ctrl({ paste: '' }))
    view.ws.send(ctrl({ attention: true }))
    await until(() => activity.includes('attention'))
    expect(link.written).toEqual(keys)
    expect(link.pasted).toEqual(['\x1b[I'])
    expect(activity).toEqual(['ws_visible', ...keys.map(() => 'ws_input'), 'ws_input', 'attention'])
  })

  it('records a sent line and a composer paste, and still relays them', async () => {
    const { session, view, link } = await started('claude')
    view.ws.send('hello\r')
    view.ws.send(ctrl({ paste: 'from the composer' }))
    view.ws.send('\r')
    await until(() => tether.callsOf('recordInput').length === 2)
    expect(tether.callsOf('recordInput')).toEqual([
      [session.id, { text: 'hello', state: 'sent' }],
      [session.id, { text: 'from the composer', state: 'sent' }],
    ])
    expect(link.written).toEqual(['hello\r', '\r'])
    expect(link.pasted).toEqual(['from the composer'])
  })

  it('records what was still being typed when the socket closed', async () => {
    const { session, view, link } = await started('claude')
    view.ws.send('half a tho')
    await until(() => link.written.length === 1)
    view.ws.close()
    await until(() => tether.callsOf('recordInput').length === 1)
    expect(tether.callsOf('recordInput')).toEqual([
      [session.id, { text: 'half a tho', state: 'typed' }],
    ])
  })

  it('only offers complete, unambiguous human sends for beneficiary matching', async () => {
    const sends: string[] = []
    deps.onActivity = ({ submitted }) => {
      if (submitted !== undefined) sends.push(submitted)
    }
    const { view, link } = await started('codex')
    view.ws.send('Part')
    view.ws.send(' two\r')
    view.ws.send(ctrl({ paste: 'Pasted' }))
    view.ws.send('\r')
    view.ws.send('Edited\x1b[D\r')
    view.ws.send('Multiple\rsubmissions\r')
    await until(() => link.written.length === 5)
    expect(sends).toEqual(['Part two', 'Pasted', '', ''])
  })

  it('never records a shell session', async () => {
    const { view, link } = await started('shell')
    view.ws.send('hunter2\r')
    view.ws.send('half')
    await until(() => link.written.length === 2)
    view.ws.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(tether.callsOf('recordInput')).toEqual([])
  })

  it('a slow or failing record never holds up input', async () => {
    const { view, link } = await started('claude')
    tether.recordInput = async () => {
      throw new Error('tether is restarting')
    }
    view.ws.send('still goes\r')
    await until(() => link.written.length === 1)
    expect(link.written).toEqual(['still goes\r'])
  })
})

describe('terminal socket', () => {
  it('starts at the first size, relays input and output, and takes a size nobody holds', async () => {
    const session = tether.add()
    const view = open(session.id, {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36',
    })
    const transport = await view.next((f) => f.transport === 'control')
    expect(transport).toEqual({ __ctrl: true, transport: 'control', history_lines: 123 })
    view.ws.send(ctrl({ resize: { cols: 100, rows: 40 }, capabilities: ['binary_protocol'] }))
    await until(() => links.length === 1)
    const link = links[0]
    expect(link.size).toEqual({ cols: 100, rows: 40 })
    expect(link.argv[3]).toBe('attach-session')

    const held = await view.next((f) => 'size_holder' in f)
    expect(held.size_holder).toEqual({
      here: true,
      viewer: { app: 'web', device: 'Chrome on Linux' },
    })
    expect(tether.callsOf('resizeClaim')).toEqual([
      [session.id, 'g1', 4242, 100, 40, { app: 'web', device: 'Chrome on Linux' }],
    ])

    view.ws.send('echo hi\r')
    view.ws.send(Buffer.from([0x01, ...Buffer.from('x')]))
    view.ws.send(ctrl({ paste: 'line1\nline2' }))
    view.ws.send(ctrl({ resize: { cols: 80, rows: 24 } }))
    view.ws.send(ctrl({ refresh: true }))
    view.ws.send(ctrl({ ping: true }))
    await until(() => link.reseeds === 1)
    expect(link.written).toEqual(['echo hi\r', 'x'])
    expect(link.pasted).toEqual(['line1\nline2'])
    expect(link.resized).toEqual([{ cols: 80, rows: 24 }])
    expect(tether.callsOf('resizeClaim')).toHaveLength(1)

    link.emit('hello')
    await until(() => view.data.includes('hello'))

    // Another client takes the size: the notice names it.
    hub.event({
      seq: 1,
      bootId: 'b',
      type: 'session.resized',
      at: 0,
      data: {
        id: session.id,
        generation: 'g1',
        clientPid: 9,
        cols: 50,
        rows: 20,
        changed: true,
        viewer: { app: 'web', device: 'davion' },
      },
    })
    const other = await view.next(
      (f) => (f.size_holder as { here?: boolean } | undefined)?.here === false,
    )
    expect(other.size_holder).toEqual({
      here: false,
      viewer: { app: 'web', device: 'davion' },
      size: { cols: 50, rows: 20 },
    })

    // "Use here": a claim at the current size.
    view.ws.send(ctrl({ resize: { cols: 80, rows: 24 }, claim: true }))
    await until(() => tether.callsOf('resizeClaim').length === 2)

    view.ws.close()
    await until(() => link.closed)
    expect(hub.openCount).toBe(0)
  })

  it('starts unsized when no size arrives, and says who holds the size', async () => {
    const session = tether.add()
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 7,
        cols: 90,
        rows: 30,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'box' },
      },
    }
    windowState = { cols: 90, rows: 30, pinned: true, clients: [4242, 7] }
    const view = open(session.id)
    await view.next((f) => f.transport === 'control')
    view.ws.send('typed early')
    const held = await view.next((f) => 'size_holder' in f)
    expect(held.size_holder).toEqual({
      here: false,
      viewer: { app: 'web', device: 'box' },
      size: { cols: 90, rows: 30 },
    })
    expect(links[0].size).toBeNull()
    expect(links[0].written).toEqual(['typed early'])
    view.ws.close()
  })

  it('looking at a session another client holds takes nothing; a claim from the page does', async () => {
    const session = tether.add()
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 7,
        cols: 120,
        rows: 40,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'box' },
      },
    }
    windowState = { cols: 120, rows: 40, pinned: true, clients: [4242, 7] }
    const view = open(session.id)
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: { cols: 44, rows: 30 }, capabilities: ['binary_protocol'] }))
    const held = await view.next((f) => 'size_holder' in f)
    expect(held.size_holder).toEqual({
      here: false,
      viewer: { app: 'web', device: 'box' },
      size: { cols: 120, rows: 40 },
    })
    view.ws.send('x')
    await until(() => links[0].written.length === 1)
    expect(tether.callsOf('resizeClaim')).toHaveLength(0)
    // The page claims once it is used (typing, Use here).
    view.ws.send(ctrl({ resize: { cols: 44, rows: 30 }, claim: true }))
    await until(() => tether.callsOf('resizeClaim').length === 1)
    view.ws.close()
  })

  it('a pinned window with no known holder counts as held; a gone holder does not', async () => {
    const session = tether.add()
    windowState = { cols: 120, rows: 40, pinned: true, clients: [4242] }
    const first = open(session.id)
    await first.next((f) => f.transport === 'control')
    first.ws.send(ctrl({ resize: { cols: 44, rows: 30 } }))
    const held = await first.next((f) => 'size_holder' in f)
    expect(held.size_holder).toEqual({ here: false, viewer: null, size: { cols: 120, rows: 40 } })
    first.ws.close()

    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 7,
        cols: 120,
        rows: 40,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'box' },
      },
    }
    const second = open(session.id)
    await second.next((f) => f.transport === 'control')
    second.ws.send(ctrl({ resize: { cols: 44, rows: 30 } }))
    await until(() => tether.callsOf('resizeClaim').length === 1)
    second.ws.close()
  })

  it("flags a holder that is another socket of this browser, not another device's", async () => {
    const session = tether.add()
    const chrome = { Origin: ORIGIN, 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/141.0' }
    // The owner's other tab took the size (it attached first, so nobody held it).
    const tab = open(session.id, chrome)
    await tab.next((f) => f.transport === 'control')
    tab.ws.send(ctrl({ resize: { cols: 120, rows: 40 }, viewer_id: 'browser-one' }))
    await tab.next((f) => 'size_holder' in f)
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 4242,
        cols: 120,
        rows: 40,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'Chrome on Linux' },
      },
    }
    windowState = { cols: 120, rows: 40, pinned: true, clients: [4242, 4243, 4244] }

    const main = open(session.id, chrome)
    await main.next((f) => f.transport === 'control')
    main.ws.send(ctrl({ resize: { cols: 150, rows: 50 }, viewer_id: 'browser-one' }))
    const mine = await main.next((f) => 'size_holder' in f)
    expect(mine.size_holder).toEqual({
      here: false,
      viewer: { app: 'web', device: 'Chrome on Linux' },
      size: { cols: 120, rows: 40 },
      same_browser: true,
    })

    // Another device (its own browser id) is told who holds it, nothing more.
    const phone = open(session.id, {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/141.0 Mobile',
    })
    await phone.next((f) => f.transport === 'control')
    phone.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, viewer_id: 'phone-two' }))
    const theirs = await phone.next((f) => 'size_holder' in f)
    expect(theirs.size_holder).toEqual({
      here: false,
      viewer: { app: 'web', device: 'Chrome on Linux' },
      size: { cols: 120, rows: 40 },
    })
    expect(tether.callsOf('resizeClaim')).toHaveLength(1)
    for (const view of [tab, main, phone]) view.ws.close()
  })

  it('an automated browser opens unsized and claims only a size no real view holds', async () => {
    const session = tether.add()
    const headless = {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/147.0.0.0 Safari/537.36',
    }
    // Nobody holds it: opening takes nothing; Use here does.
    const agent = open(session.id, headless)
    await agent.next((f) => f.transport === 'control')
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, viewer_id: 'agent-browser' }))
    const held = await agent.next((f) => 'size_holder' in f)
    expect(held.size_holder).toEqual({ here: false, viewer: null, size: { cols: 80, rows: 24 } })
    expect(links[0].size).toBeNull()
    expect(tether.callsOf('resizeClaim')).toHaveLength(0)
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, claim: true }))
    await until(() => tether.callsOf('resizeClaim').length === 1)
    expect(tether.callsOf('resizeClaim')[0].slice(2, 5)).toEqual([4242, 46, 37])
    const agentHolds = (pid: number) =>
      hub.event({
        seq: 1,
        bootId: 'b',
        type: 'session.resized',
        at: 0,
        data: {
          id: session.id,
          generation: 'g1',
          clientPid: pid,
          cols: 46,
          rows: 37,
          changed: true,
          viewer: { app: 'web', device: 'Chrome on Linux' },
        },
      })
    agentHolds(4242)
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 4242,
        cols: 46,
        rows: 37,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'Chrome on Linux' },
      },
    }
    windowState = { cols: 46, rows: 37, pinned: true, clients: [4242, 4243] }

    // The owner opens the session: a real view takes it from the agent's.
    const owner = open(session.id, {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/141.0',
    })
    await owner.next((f) => f.transport === 'control')
    owner.ws.send(ctrl({ resize: { cols: 150, rows: 50 }, viewer_id: 'owner-desk' }))
    await until(() => tether.callsOf('resizeClaim').length === 2)
    expect(tether.callsOf('resizeClaim')[1].slice(2, 5)).toEqual([4243, 150, 50])
    hub.event({
      seq: 2,
      bootId: 'b',
      type: 'session.resized',
      at: 0,
      data: {
        id: session.id,
        generation: 'g1',
        clientPid: 4243,
        cols: 150,
        rows: 50,
        changed: true,
        viewer: { app: 'web', device: 'Chrome on Linux' },
      },
    })
    await agent.next(
      (f) => (f.size_holder as { size?: { cols: number } } | undefined)?.size?.cols === 150,
    )
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 4243,
        cols: 150,
        rows: 50,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'Chrome on Linux' },
      },
    }

    // Now a real view holds it: the agent's typing, resizes and Use here take nothing.
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 30 }, claim: true }))
    agent.ws.send('typed')
    await until(() => links[0].written.length === 1)
    await until(() => tether.callsOf('resizeHolder').length === 3)
    expect(links[0].resized).toEqual([{ cols: 46, rows: 37 }])
    expect(tether.callsOf('resizeClaim')).toHaveLength(2)
    agent.ws.close()
    owner.ws.close()
  })

  it('an automated claim counts once the real holder has left', async () => {
    const session = tether.add()
    tether.holder = {
      generation: 'g1',
      holder: {
        clientPid: 7,
        cols: 150,
        rows: 50,
        generation: 'g1',
        claimedAt: '',
        viewer: { app: 'web', device: 'Chrome on Linux' },
      },
    }
    windowState = { cols: 150, rows: 50, pinned: true, clients: [4242, 7] }
    const agent = open(session.id, {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/147.0.0.0 Safari/537.36',
    })
    await agent.next((f) => f.transport === 'control')
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 37 } }))
    await agent.next((f) => 'size_holder' in f)
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, claim: true }))
    await until(() => tether.callsOf('resizeHolder').length === 2)
    expect(tether.callsOf('resizeClaim')).toHaveLength(0)

    // The owner's view closed (its client is gone): Use here takes the size.
    windowState = { cols: 150, rows: 50, pinned: true, clients: [4242] }
    agent.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, claim: true }))
    await until(() => tether.callsOf('resizeClaim').length === 1)
    expect(tether.callsOf('resizeClaim')[0].slice(2, 5)).toEqual([4242, 46, 37])
    agent.ws.close()
  })

  it("the page's automated flag counts as a headless user agent", async () => {
    const session = tether.add()
    const view = open(session.id, {
      Origin: ORIGIN,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/141.0',
    })
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: { cols: 46, rows: 37 }, automated: true }))
    await view.next((f) => 'size_holder' in f)
    expect(links[0].size).toBeNull()
    expect(tether.callsOf('resizeClaim')).toHaveLength(0)
    view.ws.close()
  })

  it('closes 4000 for a session Tether does not have, and when it ends', async () => {
    const missing = open('gone1234')
    const closed = await missing.closed
    expect(closed.code).toBe(SESSION_DEAD_CODE)
    expect(JSON.parse(closed.reason)).toMatchObject({ error: 'session_dead' })

    const session = tether.add()
    const view = open(session.id)
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: { cols: 80, rows: 24 } }))
    await until(() => links.length === 1)
    hub.event({ seq: 2, bootId: 'b', type: 'session.ended', at: 0, data: { id: session.id } })
    expect((await view.closed).code).toBe(SESSION_DEAD_CODE)
  })

  it("closes 4000 when the session's process exits, and asks for a reattach otherwise", async () => {
    const ending = tether.add()
    const view = open(ending.id)
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: { cols: 80, rows: 24 } }))
    await until(() => links.length === 1)
    tether.sessions.delete(ending.id)
    links[0].kill()
    const ended = await view.closed
    expect(ended.code).toBe(SESSION_DEAD_CODE)
    expect(JSON.parse(ended.reason)).toMatchObject({ message: 'Session ended' })

    const running = tether.add()
    const again = open(running.id)
    await again.next((f) => f.transport === 'control')
    again.ws.send(ctrl({ resize: { cols: 80, rows: 24 } }))
    await until(() => links.length === 2)
    links[1].kill()
    expect((await again.closed).code).toBe(RECONNECT_CODE)
  })

  it('refuses an upgrade from a foreign Origin before attaching', async () => {
    const session = tether.add()
    const view = open(session.id, { Origin: 'https://evil.example' })
    const error = await new Promise<Error>((resolve) => view.ws.on('error', resolve))
    expect(error.message).toMatch(/403/)
    expect(tether.callsOf('attach')).toEqual([])
  })

  it('keeps the local terminal usable across a clock change and the next heartbeat', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const view = open(tether.add({}).id)
    await view.next((frame) => frame.transport === 'control')
    view.ws.send(ctrl({ probe: true }))
    await view.next((frame) => frame.pong === true)
    view.controls.length = 0
    vi.setSystemTime(Date.now() + 86_400_000)
    await vi.advanceTimersByTimeAsync(30_000)
    view.ws.send('still local')
    view.ws.send(ctrl({ probe: true }))
    await view.next((frame) => frame.pong === true)
    expect(links[0].written).toEqual(['still local'])
  })
})

describe('single-session Join on a workstation', () => {
  const host = 'davion-sidarli'
  const projectId = 'shared'
  const email = 'guest@example.test'
  const owner = { name: 'Owner', email: 'owner@example.test' }

  function setup() {
    const directory = new UserDirectory({
      users: [
        { ...owner, role: 'owner' },
        {
          email,
          name: 'Guest',
          role: 'collaborator',
          permissions: {
            hosts: [host],
            projects: [projectId],
            yourSessions: 'watch',
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: false,
          },
        },
      ],
    })
    vi.spyOn(users, 'resolve').mockReturnValue(directory.resolve({ email, viaCloudflare: true }))
    deps.localHostName = host
    deps.sessionOwner = () => owner
    const session = tether.add({ projectId, tool: 'codex' })
    const control = new SessionControl({ localHostName: host })
    deps.sessionControl = control
    let enabled = false
    vi.spyOn(control, 'allows').mockImplementation(
      (user, target) =>
        enabled &&
        user?.email === email &&
        target.id === session.id &&
        target.generation === session.generation,
    )
    return {
      session,
      share(grant: boolean) {
        enabled = grant
        hub.disconnectUser(email, session.id)
      },
    }
  }

  it('offers Join only on the selected run, requires opting in and restores Watch on Stop sharing', async () => {
    const { session, share } = setup()
    const viewer = users.resolve({ email, viaCloudflare: true })
    if (!viewer.ok) throw new Error('Missing test viewer')
    const access = () =>
      deps.sessionControl?.joinedInput(viewer.user, {
        id: session.id,
        generation: session.generation,
        project_id: projectId,
        owner_email: owner.email,
        host: null,
      })
    const watch = open(session.id)
    expect(await watch.next((f) => 'access_mode' in f)).toMatchObject({
      access_mode: 'watch',
      can_join: false,
    })
    watch.ws.send(ctrl({ probe: true }))
    await watch.next((f) => f.pong === true)
    share(true)
    expect(JSON.parse((await watch.closed).reason)).toMatchObject({ error: 'permissions_changed' })

    const other = tether.add({ projectId })
    const denied = await open(`${other.id}?mode=join`).closed
    expect(denied.code).toBe(4003)
    expect(JSON.parse(denied.reason).reason).toBe('personal_host')
    const view = open(session.id)
    expect(await view.next((f) => 'access_mode' in f)).toMatchObject({
      access_mode: 'watch',
      can_join: true,
      temporary_join: true,
    })
    view.ws.send('before join')
    expect(access()).toBeNull()
    view.ws.send(ctrl({ paste: 'read only' }))
    view.ws.send(ctrl({ interactive: true }))
    await view.next((f) => f.access_mode === 'interactive')
    expect(access()).toBeTruthy()
    view.ws.send('joined\r')
    view.ws.send(ctrl({ paste: 'pasted' }))
    view.ws.send(ctrl({ probe: true }))
    await view.next((f) => f.pong === true)
    expect(links[1].written).toEqual(['joined\r'])
    expect(links[1].pasted).toEqual(['pasted'])
    view.controls.length = 0
    view.ws.send(ctrl({ interactive: false }))
    await view.next((f) => f.access_mode === 'watch')
    expect(access()).toBeNull()

    share(false)
    expect(JSON.parse((await view.closed).reason)).toMatchObject({ error: 'permissions_changed' })
    const resumed = open(session.id)
    expect(await resumed.next((f) => 'access_mode' in f)).toMatchObject({
      access_mode: 'watch',
      can_join: false,
    })
    resumed.ws.send(ctrl({ interactive: true }))
    resumed.ws.send('revoked')
    resumed.ws.send(ctrl({ probe: true }))
    await resumed.next((f) => f.pong === true)
    expect(links[2].written).toEqual([])
    links[2].emit('still watching')
    await until(() => resumed.data.includes('still watching'))
    expect(tether.sessions.get(session.id)).toBe(session)
  })

  it('closes an explicitly joined socket as soon as the session ends', async () => {
    const { session, share } = setup()
    share(true)
    const view = open(`${session.id}?mode=join`)
    await view.next((f) => f.access_mode === 'interactive')
    view.ws.send(ctrl({ probe: true }))
    await view.next((f) => f.pong === true)
    hub.event({ type: 'session.ended', data: { id: session.id }, seq: 1, bootId: 'test', at: 1 })
    links[0].emit('after end')
    expect((await view.closed).code).toBe(4003)
    expect(view.data).toEqual([])
  })
})

describe('shared machine terminal', () => {
  const host = 'collab-guest'
  const project = 'shared'
  const email = 'guest@example.test'
  const grantor = 'owner@example.test'
  let control: SessionControl
  let allowed: boolean

  beforeEach(() => {
    const directory = new UserDirectory({
      users: [
        { email: grantor, name: 'Owner', role: 'owner' },
        {
          email,
          name: 'Guest',
          role: 'collaborator',
          permissions: {
            hosts: [host],
            projects: [project],
            interactiveTerminals: false,
            managePreviews: false,
            linkPeerHub: false,
          },
        },
      ],
    })
    vi.spyOn(users, 'resolve').mockReturnValue(directory.resolve({ email, viaCloudflare: true }))
    deps.sessionOwner = () => ({ name: 'Owner', email: grantor })
    deps.sessionLinked = () => true
    control = new SessionControl({ localHostName: 'workstation' })
    deps.sessionControl = control
    allowed = true
    vi.spyOn(control, 'allows').mockImplementation(() => allowed)
  })

  const join = async () => {
    const session = tether.add({ host, projectId: project })
    const view = open(`${session.id}?mode=join`)
    await view.next((frame) => frame.access_mode === 'interactive')
    view.ws.send(ctrl({ probe: true }))
    return { session, view }
  }

  const expiringGuest = (lifetimeMs = 10_000) => {
    vi.spyOn(access, 'verify').mockImplementation(async () => ({
      ok: true,
      identity: { email, viaCloudflare: true },
      expiresAt: Date.now() + lifetimeMs,
    }))
  }

  it.each(['input', 'output'])(
    'blocks %s at identity expiry even with a standing grant',
    async (direction) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      expiringGuest()
      const { session, view } = await join()
      await view.next((frame) => frame.pong === true)
      vi.setSystemTime(Date.now() + 10_000)
      if (direction === 'input') view.ws.send('expired')
      else links[0].emit('private')
      await until(() => view.ws.readyState === WebSocket.CLOSED)
      const closed = await view.closed
      expect(closed.code).toBe(4003)
      expect(JSON.parse(closed.reason).error).toBe('permissions_changed')
      expect(links[0].written).toEqual([])
      expect(view.data).toEqual([])
      expect(tether.sessions.has(session.id)).toBe(true)
    },
  )

  it('expires an idle socket and accepts a fresh identity on the same session', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    expiringGuest()
    const { session, view } = await join()
    await view.next((frame) => frame.pong === true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await view.closed).code).toBe(4003)
    const renewed = open(`${session.id}?mode=join`)
    await renewed.next((frame) => frame.access_mode === 'interactive')
    renewed.ws.send('after refresh')
    renewed.ws.send(ctrl({ probe: true }))
    await renewed.next((frame) => frame.pong === true)
    expect(links[1].written).toEqual(['after refresh'])
  })

  it('re-arms an early expiry wake without timing out the outstanding ping', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    expiringGuest(30_001)
    const { view } = await join()
    await view.next((frame) => frame.pong === true)
    // Keep the pong in flight while the expiry timer wakes a millisecond early.
    vi.advanceTimersByTime(30_000)
    vi.setSystemTime(Date.now() - 1)
    vi.advanceTimersByTime(2)
    const closed = await view.closed
    expect(closed.code).toBe(4003)
    expect(JSON.parse(closed.reason).error).toBe('permissions_changed')
  })

  it('does not attach after the verified identity expires while waiting for Tether', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    expiringGuest()
    const attach = tether.attach.bind(tether)
    vi.spyOn(tether, 'attach').mockImplementation(async (id) => {
      const result = await attach(id)
      vi.setSystemTime(Date.now() + 10_000)
      return result
    })
    const { view } = await join()
    expect((await view.closed).code).toBe(4003)
    expect(links).toHaveLength(0)
  })

  it('rechecks before sending output even when an expiry callback has not yet run', async () => {
    const { view } = await join()
    await until(() => links.length === 1)
    links[0].emit('shared')
    await until(() => view.data.includes('shared'))
    allowed = false
    links[0].emit('private')
    expect((await view.closed).code).toBe(4003)
    expect(view.data).toEqual(['shared'])
  })

  it('disconnects idle viewers for only the revoked machine and project', async () => {
    const { view } = await join()
    await view.next((frame) => frame.pong === true)
    const allowedCalls = vi.mocked(control.allows)
    allowedCalls.mockClear()
    hub.disconnectMachine(email, host, project)
    allowed = false
    hub.disconnectMachine(email, host, 'other')
    hub.disconnectMachine(email, 'other', project)
    hub.disconnectMachine('other@example.test', host, project)
    expect(allowedCalls).toHaveBeenCalledTimes(1)
    hub.disconnectMachine(email, host, project)
    expect((await view.closed).code).toBe(4003)
    expect(tether.sessions.size).toBe(1)
  })

  it('blocks input after expiry even before the disconnect callback runs', async () => {
    const { view } = await join()
    await view.next((frame) => frame.pong === true)
    allowed = false
    view.ws.send('after expiry')
    expect((await view.closed).code).toBe(4003)
    expect(links[0].written).toEqual([])
  })

  it('cancels attachment when sharing ends during the Tether call', async () => {
    const attach = tether.attach.bind(tether)
    vi.spyOn(tether, 'attach').mockImplementation(async (id) => {
      const result = await attach(id)
      allowed = false
      return result
    })
    const { view } = await join()
    expect((await view.closed).code).toBe(4003)
    expect(links).toHaveLength(0)
  })

  it('never carries a socket into the next run of a standing share', async () => {
    const { session, view } = await join()
    await until(() => links.length === 1)
    hub.event({
      type: 'session.updated',
      data: { session: { ...session, generation: 'g2' } },
      seq: 1,
      bootId: 'test',
      at: 1,
    })
    links[0].emit('new run')
    expect((await view.closed).code).toBe(4003)
    expect(view.data).toEqual([])
  })
})

describe('a session on another host', () => {
  const HOST = 'agent-work'
  const peer = (state: string) => ({ state, since: 1, listedAt: 1 }) as never
  const hostStates = (view: Frames) =>
    view.controls
      .filter((f) => 'host_state' in f)
      .map((f) => (f.host_state as { state: string }).state)
  // The socket attaches once the page sends its first size.
  const start = async (view: Frames, size = { cols: 80, rows: 24 }) => {
    await view.next((f) => f.transport === 'control')
    view.ws.send(ctrl({ resize: size }))
  }
  const peerEvent = (type: 'peer.state' | 'peer.resync', data: Record<string, unknown>) =>
    hub.event({ seq: 9, bootId: 'b', type, at: 0, data: { host: HOST, ...data } })

  it('backs off exponentially, capped and jittered', () => {
    expect(retryDelay(0, () => 0.5)).toBe(1_000)
    expect(retryDelay(4, () => 0.5)).toBe(16_000)
    expect(retryDelay(9, () => 0)).toBe(15_000)
  })

  it('attaches over ssh and says the session is live on its host', async () => {
    const session = tether.add({ host: HOST })
    const view = open(session.id)
    await start(view)
    await until(() => links.length === 1)
    expect(links[0].argv[0]).toBe(FLEET_BIN)
    await view.next((f) => 'host_state' in f)
    expect(hostStates(view)).toEqual(['live'])
    view.ws.close()
  })

  it('starts ownerless remote sessions in Watch and sends input after the owner joins', async () => {
    const session = tether.add({ host: 'collab-guest', tool: 'codex' })
    const view = open(session.id)
    await start(view)
    expect(await view.next((f) => 'access_mode' in f)).toMatchObject({
      access_mode: 'watch',
      can_join: true,
    })
    await view.next((f) => 'host_state' in f)
    view.ws.send('before join')
    view.ws.send(ctrl({ paste: 'before join' }))
    view.ws.send(ctrl({ interactive: true }))
    await view.next((f) => f.access_mode === 'interactive')
    view.ws.send('after join')
    view.ws.send(ctrl({ probe: true }))
    await view.next((f) => f.pong === true)
    expect(links[0].written).toEqual(['after join'])
    expect(links[0].pasted).toEqual([])
  })

  it('waits for an offline host with no link, then attaches when the hub resyncs', async () => {
    const session = tether.add({ host: HOST, peer: peer('offline') })
    const view = open(`${session.id}?mode=join`)
    await start(view)
    await view.next((f) => 'host_state' in f)
    expect(hostStates(view)).toEqual(['offline'])
    view.ws.send('typed while away')
    view.ws.send(ctrl({ resize: { cols: 90, rows: 30 } }))
    await new Promise((r) => setTimeout(r, 20))
    expect(links).toHaveLength(0)
    expect(tether.callsOf('attach')).toHaveLength(0)
    // Another host's resync is not this one's.
    hub.event({ seq: 9, bootId: 'b', type: 'peer.resync', at: 0, data: { host: 'other' } })
    await new Promise((r) => setTimeout(r, 20))
    expect(links).toHaveLength(0)
    peerEvent('peer.resync', {})
    await until(() => links.length === 1)
    expect(links[0].size).toEqual({ cols: 90, rows: 30 })
    expect(links[0].written).toEqual([])
    await until(() => hostStates(view).at(-1) === 'live')
    view.ws.close()
  })

  it('a host going away drops the link and keeps the socket open', async () => {
    const session = tether.add({ host: HOST })
    const view = open(session.id)
    await start(view)
    await until(() => links.length === 1)
    peerEvent('peer.state', { state: 'powered_off' })
    await until(() => hostStates(view).at(-1) === 'powered_off')
    expect(links[0].closed).toBe(true)
    expect(view.ws.readyState).toBe(WebSocket.OPEN)
    view.ws.close()
  })

  it('a dropped link retries a bounded number of times, then waits for Reconnect', async () => {
    const session = tether.add({ host: HOST })
    const view = open(`${session.id}?mode=join`)
    await start(view)
    await until(() => links.length === 1)
    await until(() => hostStates(view).at(-1) === 'live')
    tether.attachFailures.push(...Array.from({ length: 6 }, () => new Error('ssh failed')))
    links[0].kill()
    await until(() => hostStates(view).at(-1) === 'disconnected')
    expect(tether.callsOf('attach')).toHaveLength(7)
    expect(hostStates(view)).toEqual(['live', 'connecting', 'disconnected'])
    expect(view.ws.readyState).toBe(WebSocket.OPEN)
    view.ws.send(ctrl({ reconnect: true }))
    await until(() => links.length === 2)
    await until(() => hostStates(view).at(-1) === 'live')
    view.ws.send('back')
    await until(() => links[1].written.includes('back'))
    view.ws.close()
  })

  it('a host with no room for another session says so, then waits for Reconnect', async () => {
    const session = tether.add({ host: HOST })
    const view = open(session.id)
    await start(view)
    await until(() => links.length === 1)
    await until(() => hostStates(view).at(-1) === 'live')
    links[0].refusedByHost = true
    links[0].kill()
    await until(() => hostStates(view).at(-1) === 'refused')
    await new Promise((r) => setTimeout(r, 20))
    expect(tether.callsOf('attach')).toHaveLength(1)
    expect(view.ws.readyState).toBe(WebSocket.OPEN)
    view.ws.send(ctrl({ reconnect: true }))
    await until(() => links.length === 2)
    await until(() => hostStates(view).at(-1) === 'live')
    view.ws.close()
  })

  it('a host_unavailable refusal shows the host state instead of closing', async () => {
    const session = tether.add({ host: HOST })
    tether.attachFailures.push(
      new TetherError(409, 'host_unavailable', { host: HOST, state: 'connecting' }),
    )
    const view = open(session.id)
    await start(view)
    await until(() => hostStates(view).at(-1) === 'connecting')
    expect(links).toHaveLength(0)
    expect(view.ws.readyState).toBe(WebSocket.OPEN)
    view.ws.close()
  })

  it('answers a resume probe even while the host is away', async () => {
    const session = tether.add({ host: HOST, peer: peer('offline') })
    const view = open(session.id)
    await start(view)
    await view.next((f) => 'host_state' in f)
    view.ws.send(ctrl({ ping: true, probe: true }))
    await view.next((f) => f.pong === true)
    view.ws.close()
  })
})

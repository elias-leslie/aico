import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TetherError, TetherUnavailable, wakeChoices } from '@aico/tether-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApi } from './api'
import { Asks } from './asks'
import { WebStore } from './db'
import { createWebServer } from './server'
import { Shows } from './shows'
import { TerminalHub } from './terminal'
import { FakeTether } from './testing'
import { QUIET } from './testing-notices'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

let tether: FakeTether
let store: WebStore
let api: ReturnType<typeof buildApi>
let server: Server
let base: string

const guard = {
  allowedHostnames: ['localhost', '127.0.0.1'],
  allowedOrigins: ['http://127.0.0.1:3002'],
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  }
}

beforeEach(async () => {
  tether = new FakeTether()
  store = new WebStore(':memory:')
  api = buildApi({
    tether: tether.client,
    store,
    localHostName: 'workstation',
    machine: 'main-box',
    uploads: {
      dir: '/nonexistent/uploads',
      remoteDir: '~/uploads',
      maxBytes: 1024,
      maxAgeMs: 1000,
    },
    shows: new Shows({ tether: tether.client }),
    asks: new Asks({ tether: tether.client, publicHost: null, notices: QUIET }),
  })
  const hub = new TerminalHub({ tether: tether.client, historyLines: 100, touched: () => {} })
  server = createWebServer(guard, api, hub)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  store.close()
})

describe('guard and headers', () => {
  it('sets the security headers and refuses a foreign host or Origin', async () => {
    const ok = await call('GET', '/api/auth/session')
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({
      localMachine: 'main-box',
      enabled: false,
      mode: 'none',
      authenticated: true,
      identity: 'local',
    })
    expect(ok.headers.get('x-frame-options')).toBe('DENY')
    expect(ok.headers.get('content-security-policy')).toContain("default-src 'none'")

    const foreign = await call('POST', '/api/reset-all', undefined, {
      Origin: 'https://evil.example',
    })
    expect(foreign).toMatchObject({ status: 403, body: { error: 'origin_not_allowed' } })
    expect(tether.calls).toEqual([])
  })

  it('answers unknown paths 404 and wrong methods 405', async () => {
    expect((await call('GET', '/api/nope')).status).toBe(404)
    expect((await call('DELETE', '/api/projects')).status).toBe(405)
    expect((await call('POST', '/api/auth/login', {})).status).toBe(404)
  })
})

describe('check-ins', () => {
  const agent = () => tether.add({ tool: 'claude', state: 'idle' } as never)
  const wakeRow = (id: string, sessionId: string | null, dueAt: number, extra = {}) => ({
    id,
    sessionId,
    dueAt,
    note: 'n',
    createdBy: 'owner' as const,
    createdAt: 1,
    kept: sessionId === null,
    attempts: 0,
    lastError: null,
    ...extra,
  })

  it("carries a session's check-ins in the session list", async () => {
    const at = Date.now() + 3_600_000
    const session = tether.add({
      tool: 'claude',
      wakes: [{ id: 'aaaaaaaaaaaa', dueAt: at, note: 'n', createdBy: 'agent' }],
    } as never)
    const { body } = await call('GET', `/api/sessions/${session.id}`)
    expect(body.check_ins).toEqual([{ id: 'aaaaaaaaaaaa', due_at: at, time: expect.any(String) }])
    const plain = tether.add()
    expect((await call('GET', `/api/sessions/${plain.id}`)).body.check_ins).toEqual([])
  })

  it('says whether a session has armed waits (from waitingOn, not its check-ins)', async () => {
    const has = async (waitingOn?: string | null) =>
      (await call('GET', `/api/sessions/${tether.add({ tool: 'claude', waitingOn } as never).id}`))
        .body.has_waits
    expect(await has('a wait on session "Store lane" (finished)')).toBe(true)
    expect(await has('a wait on job 1234abcd (done)')).toBe(true)
    expect(await has('a check-in at 5:30 PM')).toBe(false)
    expect(await has('a check-in that is due')).toBe(false)
    expect(await has(null)).toBe(false)
    expect(await has()).toBe(false)
  })

  it('offers the quick choices and the pending check-ins', async () => {
    const session = agent()
    const at = Date.now() + 7_200_000
    tether.wakeRows = [
      wakeRow('aaaaaaaaaaaa', session.id, at),
      wakeRow('bbbbbbbbbbbb', 'other000', at),
    ]
    const { status, body } = await call('GET', `/api/sessions/${session.id}/check-ins`)
    expect(status).toBe(200)
    expect(body.status).toBe('ready')
    // Worded on the server's clock ('Tonight' or 'Tomorrow night' depends on the hour).
    expect(body.choices.map((choice: { label: string }) => choice.label)).toEqual(
      wakeChoices(tether.wakePolicy, Date.now()).map((choice) => choice.label),
    )
    expect(body.choices[0].label).toBe('In 1 hour')
    expect(body.choices[0]).toMatchObject({ dueAt: expect.any(Number), time: expect.any(String) })
    expect(body.pending).toEqual([{ id: 'aaaaaaaaaaaa', dueAt: at, time: expect.any(String) }])
  })

  it('says a session whose state Tether cannot read is unsupported', async () => {
    const shell = tether.add({ tool: 'shell' })
    const { body } = await call('GET', `/api/sessions/${shell.id}/check-ins`)
    expect(body.status).toBe('unsupported')
    expect((await call('GET', '/api/sessions/gone1234/check-ins')).status).toBe(404)
  })

  it('sets an owner check-in with the owner note', async () => {
    const session = agent()
    const dueAt = Date.now() + 600_000
    const { status, body } = await call('POST', `/api/sessions/${session.id}/check-ins`, {
      dueAt,
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({ dueAt, time: expect.any(String) })
    expect(tether.callsOf('addWake')).toEqual([
      [session.id, { dueAt, note: expect.stringContaining('owner asked'), createdBy: 'owner' }],
    ])
    expect((await call('POST', `/api/sessions/${session.id}/check-ins`, {})).status).toBe(422)
    expect(
      (await call('POST', `/api/sessions/${session.id}/check-ins`, { dueAt: 'soon' })).status,
    ).toBe(422)
  })

  it("words Tether's refusals plainly", async () => {
    const session = agent()
    const dueAt = Date.now() + 600_000
    tether.failWake = new TetherError(409, 'wake_unsupported', {})
    expect(await call('POST', `/api/sessions/${session.id}/check-ins`, { dueAt })).toMatchObject({
      status: 409,
      body: { detail: "Aico can't tell when this session is idle, so it can't take check-ins" },
    })
    tether.failWake = new TetherError(409, 'too_many_wakes', { max: 5 })
    expect(await call('POST', `/api/sessions/${session.id}/check-ins`, { dueAt })).toMatchObject({
      status: 409,
      body: { detail: 'This session has as many check-ins as it can take' },
    })
    tether.failWake = new TetherError(400, 'invalid_body', {})
    expect(await call('POST', `/api/sessions/${session.id}/check-ins`, { dueAt })).toMatchObject({
      status: 400,
      body: { detail: 'Pick a time from now to a year ahead' },
    })
  })

  it('cancels only a check-in Tether lists', async () => {
    tether.wakeRows = [wakeRow('aaaaaaaaaaaa', 's1', Date.now() + 1000)]
    expect((await call('DELETE', '/api/check-ins/bbbbbbbbbbbb')).status).toBe(404)
    expect((await call('DELETE', '/api/check-ins/not-an-id')).status).toBe(404)
    expect(tether.callsOf('cancelWake')).toEqual([])
    expect((await call('DELETE', '/api/check-ins/aaaaaaaaaaaa')).body).toEqual({
      deleted: true,
      id: 'aaaaaaaaaaaa',
    })
    expect(tether.callsOf('cancelWake')).toEqual([['aaaaaaaaaaaa']])
  })

  it('lists check-ins kept past an End', async () => {
    const at = Date.now() + 86_400_000
    tether.wakeRows = [
      wakeRow('aaaaaaaaaaaa', 's1', at),
      wakeRow('bbbbbbbbbbbb', null, at, {
        endedSession: { id: 's0', name: 'Fix login', tool: 'claude', projectId: 'aico' },
      }),
      wakeRow('cccccccccccc', null, at, {
        endedSession: { id: 's2', name: null, tool: 'codex', projectId: null },
        lastError: 'admission refused',
      }),
    ]
    const { body } = await call('GET', '/api/check-ins/kept')
    expect(body.items).toEqual([
      {
        id: 'bbbbbbbbbbbb',
        dueAt: at,
        time: expect.any(String),
        session: 'Aico — Fix login',
        failed: false,
      },
      {
        id: 'cccccccccccc',
        dueAt: at,
        time: expect.any(String),
        session: 'codex',
        failed: true,
      },
    ])
  })

  it('ends a session keeping its check-ins only when asked', async () => {
    const first = agent()
    await call('DELETE', `/api/sessions/${first.id}`)
    expect(tether.callsOf('end')).toEqual([[first.id, 'g1']])
    const second = agent()
    await call('DELETE', `/api/sessions/${second.id}?keepWakes=true`)
    expect(tether.callsOf('end')[1]).toEqual([second.id, 'g1', { keepWakes: true }])
  })
})

describe('session history', () => {
  it('passes the list, one session and its events through', async () => {
    tether.historyItems = [{ id: 'codex:a' }]
    expect(await call('GET', '/api/history?limit=5&tool=codex')).toMatchObject({
      status: 200,
      body: { items: [{ id: 'codex:a' }] },
    })
    expect(tether.callsOf('history')[0]).toEqual([
      { limit: 5, tool: 'codex', project: undefined, session: undefined },
    ])
    await call('GET', '/api/history?session=abc12345')
    expect(tether.callsOf('history')[1]).toEqual([
      { limit: undefined, tool: undefined, project: undefined, session: 'abc12345' },
    ])
    expect((await call('GET', '/api/history/codex%3Aa')).body).toEqual({ id: 'codex:a' })
    await call('GET', '/api/history/codex%3Aa/events?before=40&limit=20')
    expect(tether.callsOf('historyEvents')[0]).toEqual([
      'codex:a',
      { limit: 20, before: 40, from: undefined },
    ])
  })

  it('searches past sessions and marks test runs', async () => {
    tether.historyItems = [
      { id: 'codex:a', project: 'live-smoke-codex-1', cwd: '/work/x' },
      { id: 'pi:b', project: 'aico', cwd: '/srv/aico' },
    ]
    const found = await call('GET', '/api/history/search?q=backup%20key&limit=5&tool=codex')
    expect(found.status).toBe(200)
    expect(tether.callsOf('historySearch')[0]).toEqual([
      'backup key',
      { limit: 5, tool: 'codex', project: undefined, signal: expect.any(AbortSignal) },
    ])
    expect(
      found.body.items.map((item: { session: { test: boolean } }) => item.session.test),
    ).toEqual([true, false])
    expect(found.body.covers).toEqual(['claude-code', 'codex', 'pi'])
    expect((await call('GET', '/api/history/search?q=a')).status).toBe(400)
    expect((await call('GET', '/api/history/search')).status).toBe(400)
  })

  it('forwards an explicit search scope and rejects blank or malformed session ids', async () => {
    const path = '/api/history/search/messages?q=signifigance&tool=codex&project=demo&session='
    expect((await call('GET', path)).status).toBe(400)
    expect((await call('GET', path + 'bad')).status).toBe(400)
    expect((await call('GET', path + 'ab12cd34')).status).toBe(200)
    expect(tether.callsOf('historySearch')).toEqual([
      [
        'signifigance',
        {
          limit: 30,
          hits: 20,
          skip: 0,
          tool: 'codex',
          project: 'demo',
          session: 'ab12cd34',
          messages: true,
          signal: expect.any(AbortSignal),
        },
      ],
    ])
    await call('GET', '/api/history/codex%3Aa/events?from=1200000000&limit=1&full=1')
    expect(tether.callsOf('historyEvents')[0]).toEqual([
      'codex:a',
      { from: 1200000000, limit: 1, full: 1 },
    ])
  })

  it('answers a missing session and a removed transcript in words', async () => {
    expect((await call('GET', '/api/history/missing')).status).toBe(404)
    expect(await call('GET', '/api/history/gone/events')).toMatchObject({ status: 410 })
    expect((await call('GET', '/api/history?limit=x')).status).toBe(400)
    // Non-chat history keeps Tether's existing limit clamp.
    expect((await call('GET', '/api/history/codex%3Aa/events?limit=0')).status).toBe(200)
  })
})

describe('sessions', () => {
  // Enter both routes in the same turn, before the fake Tether promise settles.
  async function display(path: string, user?: RequestUser) {
    let body = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text: string) {
        body = text
      },
    }
    await api.handle({ method: 'GET' } as never, res as never, new URL(path, base), user)
    return { status: res.statusCode, body: JSON.parse(body) }
  }

  it('shares only overlapping sidebar reads for one viewer and sees later changes', async () => {
    const pane = store.createPane({ projectId: null, name: 'Shell', activeMode: 'shell' })
    const session = tether.add()
    store.link(session.id, pane.id, 'shell')
    const list = vi.spyOn(tether, 'listSessions')
    const pendingPanes = display('/api/panes')
    store.markSeen([session.id], 123)
    const [panes, sessions, guest] = await Promise.all([
      pendingPanes,
      display('/api/sessions'),
      display('/api/sessions', {
        email: 'guest@example.org',
        name: 'Guest',
        role: 'collaborator',
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: resolvePermissions('collaborator'),
      }),
    ])
    expect(list).toHaveBeenCalledTimes(2)
    expect(list.mock.calls).toEqual([[{ display: true }], []])
    expect(panes.body.items[0].sessions[0]).toMatchObject({ id: session.id, seen_at: null })
    expect(sessions.body.items[0]).toMatchObject({ id: session.id, seen_at: 123 })
    expect(guest).toMatchObject({ status: 200, body: { items: [] } })
    tether.sessions.delete(session.id)
    expect((await display('/api/sessions')).body.items).toEqual([])
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('drops a failed sidebar read before the next request', async () => {
    const list = vi
      .spyOn(tether, 'listSessions')
      .mockRejectedValueOnce(new TetherUnavailable('down'))
    const pair = await Promise.all([display('/api/panes'), display('/api/sessions')])
    expect(pair.map((response) => response.status)).toEqual([503, 503])
    expect(list).toHaveBeenCalledTimes(1)
    expect((await display('/api/panes')).status).toBe(200)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('lists every Tether session, linked ones with their tab', async () => {
    const pane = store.createPane({ projectId: null, name: 'Shell', activeMode: 'shell' })
    const linked = tether.add({ tool: 'shell' })
    store.link(linked.id, pane.id, 'shell')
    const other = tether.add({ tool: 'claude', origin: 'aico', statePrevious: 'working' } as never)
    const { body } = await call('GET', '/api/sessions?include_detached=true')
    expect(body.total).toBe(2)
    const byId = Object.fromEntries(body.items.map((s: { id: string }) => [s.id, s]))
    expect(byId[linked.id]).toMatchObject({ pane_id: pane.id, is_external: false, mode: 'shell' })
    expect(byId[other.id]).toMatchObject({
      pane_id: null,
      is_external: true,
      agent_state: 'running',
      activity_previous: 'working',
      source: 'tether',
    })
  })

  it('shares when a session was last open with every device', async () => {
    const session = tether.add({ id: 'abcd1234', tool: 'pi' })
    const before = Date.now()
    const marked = await call('POST', '/api/sessions/seen', { ids: [session.id] })
    expect(marked.status).toBe(200)
    expect(marked.body.seen_at).toBeGreaterThanOrEqual(before)
    // Another browser lists it as opened.
    const { body } = await call('GET', '/api/sessions')
    expect(body.items[0]).toMatchObject({ id: session.id, seen_at: marked.body.seen_at })
    expect((await call('GET', `/api/sessions/${session.id}`)).body.seen_at).toBe(
      marked.body.seen_at,
    )
    // Tether's waiting notice hears it too.
    expect(tether.callsOf('markSeen')).toEqual([[[session.id]]])
    expect((await call('POST', '/api/sessions/seen', { ids: ['../x'] })).status).toBe(400)
    expect((await call('POST', '/api/sessions/seen', {})).status).toBe(400)
  })

  it('renames through Tether with the session generation, and reorders the link', async () => {
    const pane = store.createPane({ projectId: null, name: 'Shell', activeMode: 'shell' })
    const session = tether.add()
    store.link(session.id, pane.id, 'shell')
    const { status, body } = await call('PATCH', `/api/sessions/${session.id}`, {
      name: '  Build  ',
      display_order: 4,
    })
    expect(status).toBe(200)
    expect(tether.callsOf('rename')).toEqual([[session.id, 'g1', 'Build']])
    expect(body).toMatchObject({ task: 'Build', display_order: 4 })
  })

  it('404s a session Tether no longer has', async () => {
    const { status, body } = await call('GET', '/api/sessions/gone1234')
    expect(status).toBe(404)
    expect(body.detail).toBe('Session gone1234 not found')
  })

  it('closing an agent ends its shell companion and the tab', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'claude' })
    const shell = tether.add({ tool: 'shell' })
    const agent = tether.add({ tool: 'claude' })
    store.link(shell.id, pane.id, 'shell')
    store.link(agent.id, pane.id, 'claude')
    const { body } = await call('DELETE', `/api/sessions/${agent.id}`)
    expect(body).toEqual({
      deleted: true,
      id: agent.id,
      next_session_id: null,
      pane_id: pane.id,
      pane_deleted: true,
      is_external: false,
    })
    expect(tether.sessions.size).toBe(0)
    expect(store.getPane(pane.id)).toBeNull()
  })

  it('closing a shell switches the tab to its agent', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const shell = tether.add({ tool: 'shell' })
    const agent = tether.add({ tool: 'claude' })
    store.link(shell.id, pane.id, 'shell')
    store.link(agent.id, pane.id, 'claude')
    const { body } = await call('DELETE', `/api/sessions/${shell.id}`)
    expect(body).toMatchObject({ next_session_id: agent.id, pane_deleted: false })
    expect(store.getPane(pane.id)?.active_mode).toBe('claude')
  })

  it('closing a session another app started only ends it', async () => {
    const session = tether.add()
    expect((await call('DELETE', `/api/sessions/${session.id}`)).body).toMatchObject({
      is_external: true,
    })
    // Already gone: still reported as deleted.
    expect((await call('DELETE', `/api/sessions/${session.id}`)).status).toBe(200)
  })

  it('resets by respawn, refusing a root', async () => {
    const session = tether.add({ tool: 'claude' })
    const root = tether.add({ tool: 'claude', rootRequestId: 'r1' })
    expect((await call('POST', `/api/sessions/${session.id}/reset`)).body.generation).toBe('g1+')
    expect((await call('POST', `/api/sessions/${root.id}/reset`)).status).toBe(409)
  })

  it('reset-all respawns linked sessions and skips refusals', async () => {
    const pane = store.createPane({ projectId: null, name: 'x', activeMode: 'shell' })
    const one = tether.add()
    const root = tether.add({ rootRequestId: 'r1' })
    store.link(one.id, pane.id, 'shell')
    store.link(root.id, pane.id, 'shell')
    store.link('vanished', pane.id, 'shell')
    expect((await call('POST', '/api/reset-all')).body).toEqual({ reset_count: 1 })
  })

  it('reports agent state and starts a stopped agent', async () => {
    const stopped = tether.add({ tool: 'claude', status: 'stopped' as never })
    const shell = tether.add({ tool: 'shell' })
    const root = tether.add({ tool: 'claude', rootRequestId: 'r' })
    expect((await call('GET', `/api/sessions/${stopped.id}/agent-state`)).body).toEqual({
      session_id: stopped.id,
      agent_state: 'not_started',
      claude_state: 'not_started',
    })
    expect((await call('POST', `/api/sessions/${stopped.id}/start-agent`)).body).toMatchObject({
      started: true,
      message: 'Agent restarted',
      agent_state: 'running',
    })
    expect((await call('POST', `/api/sessions/${stopped.id}/start-agent`)).body).toMatchObject({
      started: false,
      message: 'Agent is already running',
    })
    expect((await call('POST', `/api/sessions/${shell.id}/start-agent`)).status).toBe(400)
    expect((await call('POST', `/api/sessions/${root.id}/start-agent`)).body.started).toBe(false)
  })

  it('answers Tether being down as 503', async () => {
    tether.listSessions = async () => {
      throw new TetherUnavailable('down')
    }
    const { status, body } = await call('GET', '/api/sessions')
    expect(status).toBe(503)
    expect(body.detail).toMatch(/Tether is not reachable/)
  })
})

describe('panes', () => {
  it('creates a project tab with a shell and the default agent, and remembers the project', async () => {
    const { status, body } = await call('POST', '/api/panes', {
      pane_type: 'project',
      pane_name: 'Aico',
      project_id: 'aico',
      working_dir: '/srv/workspaces/projects/aico/',
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({
      pane_type: 'project',
      project_id: 'aico',
      active_mode: 'claude',
      is_detached: false,
      pane_order: 0,
    })
    expect(body.sessions.map((s: { mode: string }) => s.mode)).toEqual(['claude', 'shell'])
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input)
    expect(creates).toEqual([
      expect.objectContaining({
        origin: 'a-term',
        tool: 'shell',
        projectId: 'aico',
        projectRoot: '/srv/workspaces/projects/aico',
      }),
      expect.objectContaining({ tool: 'claude' }),
    ])
    expect(store.allProjectSettings().get('aico')).toMatchObject({
      enabled: true,
      active_mode: 'claude',
    })

    const list = await call('GET', '/api/panes')
    expect(list.body.total).toBe(1)
    expect((await call('GET', '/api/panes/detached')).body).toMatchObject({ total: 0 })
  })

  it('names the session that opens (the agent) when the owner gives a name', async () => {
    const { status } = await call('POST', '/api/panes', {
      pane_type: 'project',
      pane_name: 'Aico',
      project_id: 'aico',
      working_dir: '/srv/workspaces/projects/aico/',
      session_name: '  Fix login  ',
    })
    expect(status).toBe(200)
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input)
    expect(creates[0]).toMatchObject({ tool: 'shell' })
    expect((creates[0] as { name?: string }).name).toBeFalsy()
    expect(creates[1]).toMatchObject({ tool: 'claude', name: 'Fix login' })
  })

  it('gives the first message to the new agent only, and only to a new agent', async () => {
    const base = { pane_type: 'project', pane_name: 'Aico', project_id: 'aico' }
    const { status } = await call('POST', '/api/panes', {
      ...base,
      agent_tool_slug: 'cc',
      first_message: '  say hi  ',
    })
    expect(status).toBe(200)
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input as { tool: string; initialPrompt?: string })
    expect(creates[0]).toMatchObject({ tool: 'shell' })
    expect(creates[0].initialPrompt).toBeUndefined()
    expect(creates[1]).toMatchObject({ tool: 'claude', initialPrompt: 'say hi' })
    expect(
      (await call('POST', '/api/panes', { ...base, agent_tool_slug: 'shell', first_message: 'hi' }))
        .status,
    ).toBe(400)
    expect(
      (
        await call('POST', '/api/panes', {
          ...base,
          agent_tool_slug: 'cc',
          continue_from: 'a1b2c3d4',
          first_message: 'hi',
        })
      ).status,
    ).toBe(400)
  })

  it('asks Tether to carry on from another session in the new agent only', async () => {
    const { status } = await call('POST', '/api/panes', {
      pane_type: 'project',
      pane_name: 'Aico',
      project_id: 'aico',
      working_dir: '/srv/workspaces/projects/aico/',
      agent_tool_slug: 'cc',
      continue_from: 'a1b2c3d4',
    })
    expect(status).toBe(200)
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input as { tool: string; continueFrom?: string })
    expect(creates[0]).toMatchObject({ tool: 'shell' })
    expect(creates[0].continueFrom).toBeUndefined()
    expect(creates[1]).toMatchObject({ tool: 'claude', continueFrom: 'a1b2c3d4' })
  })

  it('asks Tether to reopen an ended conversation in the new agent only', async () => {
    const base = { pane_type: 'project', pane_name: 'Aico', project_id: 'aico' }
    const resume = '0b9a8f7e-1234-4cde-8abc-0123456789ab'
    expect(
      (await call('POST', '/api/panes', { ...base, agent_tool_slug: 'cc', resume_id: resume }))
        .status,
    ).toBe(200)
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input as { tool: string; resumeId?: string })
    expect(creates[0].resumeId).toBeUndefined()
    expect(creates[1]).toMatchObject({ tool: 'claude', resumeId: resume })
    expect(
      (await call('POST', '/api/panes', { ...base, agent_tool_slug: 'shell', resume_id: resume }))
        .status,
    ).toBe(400)
    expect(
      (
        await call('POST', '/api/panes', {
          ...base,
          agent_tool_slug: 'cc',
          resume_id: resume,
          continue_from: 'a1b2c3d4',
        })
      ).status,
    ).toBe(400)
  })

  it('refuses continue_from that is not a session id or has no agent to start', async () => {
    const base = { pane_type: 'project', pane_name: 'Aico', project_id: 'aico' }
    expect(
      (await call('POST', '/api/panes', { ...base, agent_tool_slug: 'cc', continue_from: 'nope' }))
        .status,
    ).toBe(422)
    expect(
      (
        await call('POST', '/api/panes', {
          ...base,
          agent_tool_slug: 'shell',
          continue_from: 'a1b2c3d4',
        })
      ).status,
    ).toBe(400)
    expect((await call('POST', '/api/panes', { ...base, continue_from: 'a1b2c3d4' })).status).toBe(
      400,
    )
    expect(tether.sessions.size).toBe(0)
  })

  it('ends what it created and drops the tab when Tether refuses a session', async () => {
    tether.failTool = 'claude'
    const { status } = await call('POST', '/api/panes', {
      pane_type: 'project',
      pane_name: 'Aico',
      project_id: 'aico',
    })
    expect(status).toBe(409)
    expect(tether.sessions.size).toBe(0)
    expect(store.listPanes()).toEqual([])
  })

  it('starts a tab on a linked host, and says why when the host is away', async () => {
    tether.hostRows = [
      {
        name: 'agent-work',
        hostname: 'build-box',
        state: 'connected',
        ssh: 'agent-work',
        sessions: 0,
      },
      { name: 'lab', state: 'offline', ssh: 'lab', sessions: 1 },
    ]
    expect((await call('GET', '/api/hosts')).body).toEqual({
      hostname: 'lab-box',
      items: [
        {
          name: 'agent-work',
          hostname: 'build-box',
          state: 'connected',
          since: null,
          sessions: 0,
          error: null,
          wake: null,
        },
        { name: 'lab', state: 'offline', since: null, sessions: 1, error: null, wake: null },
      ],
    })
    const pane = { pane_type: 'project', pane_name: 'Aico', project_id: 'aico' }
    const { status } = await call('POST', '/api/panes', { ...pane, host: 'agent-work' })
    expect(status).toBe(200)
    const creates = tether
      .callsOf('request')
      .filter(([method, path]) => method === 'POST' && path === '/v1/sessions')
      .map(([, , input]) => input)
    expect(creates).toEqual([
      expect.objectContaining({ tool: 'shell', host: 'agent-work' }),
      expect.objectContaining({ tool: 'claude', host: 'agent-work' }),
    ])
    // A shell alone: no agent session beside it.
    const shell = await call('POST', '/api/panes', {
      ...pane,
      agent_tool_slug: 'shell',
      host: 'agent-work',
    })
    expect(shell.body.active_mode).toBe('shell')
    expect(shell.body.sessions.map((s: { mode: string }) => s.mode)).toEqual(['shell'])
    const away = await call('POST', '/api/panes', { ...pane, host: 'lab' })
    expect(away.status).toBe(409)
    expect(away.body.detail).toBe('lab is offline (link down)')
    expect((await call('POST', '/api/panes', { ...pane, host: '../lab' })).status).toBe(422)
  })

  it("passes a host's sign-in state, power and trust through to the hub", async () => {
    const logins = { host: 'agent-work', tools: [], actions: {} }
    tether.hostAnswers.set('GET /v1/hosts/agent-work/logins', { status: 200, body: logins })
    expect((await call('GET', '/api/hosts/agent-work/logins')).body).toEqual(logins)

    tether.hostAnswers.set(
      'POST /v1/hosts/agent-work/power',
      new TetherError(409, 'host_busy', {
        error: 'host_busy',
        sessions: 2,
        reason: '2 sessions running on agent-work',
      }),
    )
    const busy = await call('POST', '/api/hosts/agent-work/power', { action: 'off' })
    expect(busy.status).toBe(409)
    expect(busy.body.detail).toBe('2 sessions running on agent-work')
    tether.hostAnswers.set('POST /v1/hosts/agent-work/power', {
      status: 200,
      body: { host: 'agent-work', state: 'powering_off', sessions: 2 },
    })
    await call('POST', '/api/hosts/agent-work/power', { action: 'off', force: true })
    expect(tether.callsOf('request').at(-1)).toEqual([
      'POST',
      '/v1/hosts/agent-work/power',
      { action: 'off', force: true },
    ])
    expect((await call('POST', '/api/hosts/agent-work/power', { action: 'nap' })).status).toBe(400)

    tether.hostAnswers.set('POST /v1/hosts/agent-work/trust', { status: 200, body: {} })
    expect((await call('POST', '/api/hosts/agent-work/trust')).body).toEqual({ trusted: true })
    expect((await call('GET', '/api/hosts/..%2Fx/logins')).status).toBe(422)
  })

  it('opens a sign-in session on the host as a web session', async () => {
    const session = tether.add({ host: 'agent-work', tool: 'shell', name: 'Sign in: codex' })
    tether.hostAnswers.set('POST /v1/hosts/agent-work/logins/codex', {
      status: 201,
      body: { host: 'agent-work', session },
    })
    const { status, body } = await call('POST', '/api/hosts/agent-work/logins/codex', {
      action: 'sign_in',
    })
    expect(status).toBe(200)
    expect(body.session).toMatchObject({ id: session.id, mode: 'shell' })
    expect(tether.callsOf('request').at(-1)?.[2]).toEqual({ action: 'sign_in', origin: 'a-term' })
    expect(
      (await call('POST', '/api/hosts/agent-work/logins/codex', { action: 'login' })).status,
    ).toBe(400)
  })

  it('distinguishes a separately administered peer hub from a managed VM in the owner roster', async () => {
    const peer = {
      name: 'peer',
      ssh: 'peer',
      state: 'connected',
      sessions: 1,
      peerHub: true,
      canWake: false,
    }
    tether.hostRows = [peer]
    expect((await call('GET', '/api/hosts')).body.items).toMatchObject([
      { name: 'peer', peerHub: true, canWake: false },
    ])
  })

  it('lists no hosts when Tether links to none', async () => {
    expect((await call('GET', '/api/hosts')).body).toEqual({ hostname: 'lab-box', items: [] })
  })

  it('launches a remote-only tool and rolls back a tab when the host can’t launch it', async () => {
    tether.hostRows = [{ name: 'worker', state: 'connected', ssh: 'worker', sessions: 0 }]
    const pane = {
      pane_type: 'project',
      pane_name: 'Aico',
      project_id: 'aico',
      agent_tool_slug: 'worker-agent',
      host: 'worker',
    }
    const started = await call('POST', '/api/panes', pane)
    expect(started.status).toBe(200)
    expect(started.body.active_mode).toBe('worker-agent')
    expect(tether.sessions.size).toBe(2)

    tether.unavailableTool = 'worker-agent'
    expect(await call('POST', '/api/panes', pane)).toMatchObject({
      status: 409,
      body: { detail: 'Launcher is missing.' },
    })
    expect(tether.sessions.size).toBe(2)
    expect(store.listPanes()).toHaveLength(1)
  })

  it('validates the request and the tool', async () => {
    expect(
      (await call('POST', '/api/panes', { pane_type: 'project', pane_name: 'x' })).status,
    ).toBe(400)
    expect(
      (
        await call('POST', '/api/panes', {
          pane_type: 'adhoc',
          pane_name: 'x',
          project_id: 'a',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('POST', '/api/panes', {
          pane_type: 'project',
          pane_name: 'x',
          project_id: 'a',
          agent_tool_slug: 'codex',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call('POST', '/api/panes', {
          pane_type: 'project',
          pane_name: 'x',
          project_id: 'a',
          agent_tool_slug: 'nope',
        })
      ).status,
    ).toBe(404)
    expect((await call('POST', '/api/panes', { pane_type: 'grid', pane_name: 'x' })).status).toBe(
      422,
    )
  })

  it('creates an ad hoc shell tab named after the tab', async () => {
    const { body } = await call('POST', '/api/panes', {
      pane_type: 'adhoc',
      pane_name: 'Scratch',
    })
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0]).toMatchObject({ mode: 'shell', task: 'Scratch' })
    expect((await call('PATCH', `/api/panes/${body.id}`, { active_mode: 'claude' })).status).toBe(
      400,
    )
  })

  it('switches mode, recreating a missing shell, and renames', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'claude' })
    const agent = tether.add({ tool: 'claude', projectRoot: '/p' })
    store.link(agent.id, pane.id, 'claude')
    const { body } = await call('PATCH', `/api/panes/${pane.id}`, {
      active_mode: 'shell',
      pane_name: 'New',
    })
    expect(body).toMatchObject({ active_mode: 'shell', pane_name: 'New' })
    expect(body.sessions.map((s: { mode: string }) => s.mode)).toEqual(['claude', 'shell'])
    expect(
      (await call('PATCH', `/api/panes/${pane.id}`, { active_mode: 'codex' })).body.detail,
    ).toBe("Mode 'codex' not available on this pane")
  })

  it('never replaces an agent behind Shell without confirming that exact launch', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const shell = tether.add()
    const agent = tether.add({ tool: 'codex' })
    store.link(shell.id, pane.id, 'shell')
    store.link(agent.id, pane.id, 'codex')
    const url = `/api/panes/${pane.id}/agent-tool`
    const replace = { id: agent.id, mode: 'codex', generation: 'g1' }
    for (const expected of [
      undefined,
      { ...replace, id: shell.id },
      { ...replace, mode: 'pi' },
      { ...replace, generation: 'old' },
    ]) {
      expect((await call('PUT', url, { agent_tool_slug: 'cc', replace: expected })).status).toBe(
        409,
      )
    }
    expect(tether.callsOf('loadTui')).toEqual([])
    expect(tether.callsOf('end')).toEqual([])
    expect(store.getPane(pane.id)?.active_mode).toBe('shell')
    expect(store.getLink(agent.id)?.mode).toBe('codex')
  })

  it('never ends a retained launch or creates an agent in place of a vanished one', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const agent = tether.add({ tool: 'codex', rootRequestId: 'root' })
    store.link(agent.id, pane.id, 'codex')
    const url = `/api/panes/${pane.id}/agent-tool`
    const change = {
      agent_tool_slug: 'cc',
      replace: { id: agent.id, mode: 'codex', generation: 'g1' },
    }
    expect((await call('PUT', url, change)).status).toBe(409)
    expect(tether.callsOf('end')).toEqual([])
    expect(tether.callsOf('loadTui')).toEqual([])
    tether.sessions.delete(agent.id)
    expect((await call('PUT', url, change)).status).toBe(409)
    expect(tether.sessions.size).toBe(0)
  })

  it('switches only the confirmed agent once, even if the request is repeated', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const agent = tether.add({ tool: 'codex' })
    store.link(agent.id, pane.id, 'codex')
    const change = {
      agent_tool_slug: 'cc',
      replace: { id: agent.id, mode: 'codex', generation: 'g1' },
    }
    const url = `/api/panes/${pane.id}/agent-tool`
    const { body } = await call('PUT', url, change)
    expect((await call('PUT', url, change)).status).toBe(409)
    expect(tether.callsOf('loadTui')).toEqual([[agent.id, 'g1', 'claude']])
    expect(store.getLink(agent.id)?.mode).toBe('claude')
    expect(body.active_mode).toBe('claude')
  })

  it('checks aliases and enablement on the remote machine when starting or replacing an agent', async () => {
    tether.hostRows = [{ name: 'worker', state: 'connected', ssh: 'worker', sessions: 1 }]
    tether.hostAnswers.set('GET /v1/tools?host=worker', {
      status: 200,
      body: {
        items: [
          { slug: 'claude', enabled: false },
          { slug: 'codex', enabled: true },
          { slug: 'worker-agent', enabled: true, aliases: ['cc'] },
        ],
      },
    })
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const shell = tether.add({ host: 'worker', tool: 'shell' })
    store.link(shell.id, pane.id, 'shell')
    const url = `/api/panes/${pane.id}/agent-tool`
    expect((await call('PUT', url, { agent_tool_slug: 'claude' })).status).toBe(400)
    const started = await call('PUT', url, { agent_tool_slug: 'cc' })
    expect(started.body.active_mode).toBe('worker-agent')
    const agent = started.body.sessions.find((s: { mode: string }) => s.mode === 'worker-agent')
    expect(agent.host).toBe('worker')
    const replaced = await call('PUT', url, {
      agent_tool_slug: 'codex',
      replace: { id: agent.id, mode: agent.mode, generation: agent.generation },
    })
    expect(replaced.body.active_mode).toBe('codex')
    expect(tether.callsOf('loadTui')).toEqual([[agent.id, agent.generation, 'codex']])
  })

  it('starts a new agent under the name the row already has, leaving the shell running', async () => {
    const pane = store.createPane({ projectId: 'aico', name: 'Aico', activeMode: 'shell' })
    const shell = tether.add({ name: 'ux-test' })
    store.link(shell.id, pane.id, 'shell')
    const { body } = await call('PUT', `/api/panes/${pane.id}/agent-tool`, {
      agent_tool_slug: 'cc',
    })
    expect(body.sessions.map((s: { mode: string }) => s.mode).sort()).toEqual(['claude', 'shell'])
    expect(body.sessions.find((s: { mode: string }) => s.mode === 'claude').task).toBe('ux-test')
    expect(tether.sessions.has(shell.id)).toBe(true)
  })

  it('deletes a tab by ending its sessions', async () => {
    const pane = store.createPane({ projectId: null, name: 'x', activeMode: 'shell' })
    const shell = tether.add()
    store.link(shell.id, pane.id, 'shell')
    expect((await call('DELETE', `/api/panes/${pane.id}`)).body).toEqual({
      deleted: true,
      id: pane.id,
    })
    expect(tether.sessions.size).toBe(0)
    expect((await call('DELETE', `/api/panes/${pane.id}`)).status).toBe(404)
  })

  it('authorizes continue_from and resume_id sources independently and derives collaborator project cwd server-side (#8)', async () => {
    const collabTether = new FakeTether()
    collabTether.projectList = [
      { id: 'seeyousunday', name: 'SeeYouSunday', root: '/srv/workspaces/projects/seeyousunday' },
      { id: 'private-proj', name: 'Private', root: '/srv/workspaces/projects/private-proj' },
    ]
    const collabStore = new WebStore(':memory:', { hostName: 'collab-kasadis-gem' })
    const users = new UserDirectory({
      users: [
        { email: 'owner@gmail.com', name: 'Owner', role: 'owner' },
        {
          email: 'nate@gmail.com',
          name: 'Nate',
          role: 'collaborator',
          permissions: {
            projects: ['seeyousunday'],
            hosts: ['collab-kasadis-gem'],
            interactiveTerminals: true,
            managePreviews: false,
            linkPeerHub: true,
            yourSessions: 'hidden',
            yourSessionsByProject: {},
          },
        },
      ],
    })

    // Seed sessions: hidden owner session in seeyousunday, owner session in private-proj, and Nate's own session in seeyousunday.
    const ownerHidden = collabTether.add({
      id: 'aaaa1111',
      tool: 'claude',
      projectId: 'seeyousunday',
      projectRoot: '/srv/workspaces/projects/seeyousunday',
      host: null,
    })
    collabStore.setSessionOwner(ownerHidden.id, 'owner@gmail.com', 'Owner')

    const privateSess = collabTether.add({
      id: 'bbbb2222',
      tool: 'claude',
      projectId: 'private-proj',
      projectRoot: '/srv/workspaces/projects/private-proj',
      host: null,
    })
    collabStore.setSessionOwner(privateSess.id, 'nate@gmail.com', 'Nate')

    const nateOwn = collabTether.add({
      id: 'cccc3333',
      tool: 'claude',
      projectId: 'seeyousunday',
      projectRoot: '/srv/workspaces/projects/seeyousunday',
      host: null,
    })
    collabStore.setSessionOwner(nateOwn.id, 'nate@gmail.com', 'Nate')

    // Wire fake history for resume_id checks.
    const ownerConv = '0b9a8f7e-1234-4cde-8abc-012345678901'
    const privateConv = '0b9a8f7e-1234-4cde-8abc-012345678902'
    const nateConv = '0b9a8f7e-1234-4cde-8abc-012345678903'
    collabTether.historySession = async (id: string) => {
      if (id === `claude:${ownerConv}` || id === ownerConv) {
        return {
          id: `claude:${ownerConv}`,
          project: 'seeyousunday',
          cwd: '/srv/workspaces/projects/seeyousunday',
        } as never
      }
      if (id === `claude:${privateConv}` || id === privateConv) {
        return {
          id: `claude:${privateConv}`,
          project: 'private-proj',
          cwd: '/srv/workspaces/projects/private-proj',
        } as never
      }
      if (id === `claude:${nateConv}` || id === nateConv) {
        return {
          id: `claude:${nateConv}`,
          project: 'seeyousunday',
          cwd: '/srv/workspaces/projects/seeyousunday',
        } as never
      }
      throw new TetherError(404, 'unknown_session', {})
    }
    collabTether.history = async (opts: { session?: string } = {}) => {
      if (opts.session === nateOwn.id) {
        return { items: [{ id: `claude:${nateConv}`, project: 'seeyousunday' }] } as never
      }
      if (opts.session === ownerHidden.id) {
        return { items: [{ id: `claude:${ownerConv}`, project: 'seeyousunday' }] } as never
      }
      return { items: [] } as never
    }

    const collabApi = buildApi({
      tether: collabTether.client,
      store: collabStore,
      localHostName: 'collab-kasadis-gem',
      uploads: {
        dir: '/nonexistent/uploads',
        remoteDir: '~/uploads',
        maxBytes: 1024,
        maxAgeMs: 1000,
      },
      shows: new Shows({ tether: collabTether.client }),
      asks: new Asks({ tether: collabTether.client, publicHost: null, notices: QUIET }),
    })
    const collabHub = new TerminalHub({
      tether: collabTether.client,
      historyLines: 100,
      touched: () => {},
    })
    const collabServer = createWebServer(
      {
        allowedHostnames: ['127.0.0.1', 'localhost', 'collab.example'],
        allowedOrigins: ['https://collab.example'],
      },
      collabApi,
      collabHub,
      undefined,
      {
        verify: async () => ({
          ok: true,
          identity: { email: 'nate@gmail.com', viaCloudflare: true },
        }),
      } as never,
      users,
    )
    await new Promise<void>((resolve) => collabServer.listen(0, '127.0.0.1', resolve))
    const collabPort = (collabServer.address() as AddressInfo).port
    const postPane = async (body: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${collabPort}/api/panes`, {
        method: 'POST',
        headers: {
          origin: 'https://collab.example',
          'cf-ray': 'test-ray',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }

    try {
      for (const suffix of ['', '&session=ab12cd34&tool=codex']) {
        const result = await fetch(
          `http://127.0.0.1:${collabPort}/api/history/search/messages?q=hello${suffix}`,
          {
            headers: { origin: 'https://collab.example', 'cf-ray': 'test-ray' },
          },
        )
        expect(result.status).toBe(403)
      }
      expect(collabTether.callsOf('historySearch')).toEqual([])
      // 1. Collaborator cannot override working_dir outside authorized project root.
      const badDir = await postPane({
        pane_type: 'project',
        pane_name: 'Escape Attempt',
        project_id: 'seeyousunday',
        working_dir: '/srv/workspaces/projects/private-proj',
        agent_tool_slug: 'claude',
      })
      expect(badDir.status).toBe(403)
      expect(String(badDir.body.detail)).toContain('working directory')

      // 2. Collaborator cannot continue from a hidden owner session even in an authorized project.
      const hiddenCont = await postPane({
        pane_type: 'project',
        pane_name: 'Steal Owner Recap',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        continue_from: ownerHidden.id,
      })
      expect(hiddenCont.status).toBe(403)
      expect(String(hiddenCont.body.detail)).toContain('hidden')

      // 3. Collaborator cannot continue from a session in an unauthorized project.
      const crossCont = await postPane({
        pane_type: 'project',
        pane_name: 'Cross Project Recap',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        continue_from: privateSess.id,
      })
      expect(crossCont.status).toBe(403)
      expect(String(crossCont.body.detail)).toContain('private-proj')

      // 4. Collaborator cannot resume a hidden owner conversation or a conversation from another project.
      const hiddenResume = await postPane({
        pane_type: 'project',
        pane_name: 'Resume Hidden Owner',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        resume_id: ownerConv,
      })
      expect(hiddenResume.status).toBe(403)
      expect(String(hiddenResume.body.detail)).toContain('hidden')

      const crossResume = await postPane({
        pane_type: 'project',
        pane_name: 'Resume Private Project',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        resume_id: privateConv,
      })
      expect(crossResume.status).toBe(403)
      expect(String(crossResume.body.detail)).toContain('private-proj')

      // 5. Collaborator CAN continue and resume their OWN session in the authorized project, and cwd is derived server-side!
      const okContinue = await postPane({
        pane_type: 'project',
        pane_name: 'Own Continue',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        continue_from: nateOwn.id,
      })
      expect(okContinue.status).toBe(200)
      const createdPayloads = collabTether
        .callsOf('request')
        .filter(([m, p]) => m === 'POST' && p === '/v1/sessions')
        .map(([, , b]) => b as Record<string, unknown>)
      expect(createdPayloads.at(-1)).toMatchObject({
        projectId: 'seeyousunday',
        projectRoot: '/srv/workspaces/projects/seeyousunday',
        continueFrom: nateOwn.id,
        visibility: 'collaborator',
        ownerEmail: 'nate@gmail.com',
        allowedProjects: ['seeyousunday'],
      })

      const okResume = await postPane({
        pane_type: 'project',
        pane_name: 'Own Resume',
        project_id: 'seeyousunday',
        agent_tool_slug: 'claude',
        resume_id: nateConv,
      })
      expect(okResume.status).toBe(200)
    } finally {
      collabServer.closeAllConnections()
      await new Promise<void>((resolve) => collabServer.close(() => resolve()))
      collabStore.close()
    }
  })
})

describe('projects, tools, health', () => {
  it("lists a host's own projects for a session started there", async () => {
    tether.hostProjects['agent-work'] = [{ id: 'lab', name: 'Lab', root: '/home/u/lab' }]
    expect((await call('GET', '/api/projects?host=agent-work')).body).toEqual([
      {
        id: 'lab',
        name: 'Lab',
        root_path: '/home/u/lab',
        enabled: false,
        mode: 'shell',
        display_order: 0,
      },
    ])
    expect((await call('GET', '/api/projects?host=nowhere')).status).toBe(400)
    expect((await call('GET', '/api/projects?host=bad%20host')).status).toBe(422)
  })

  it('merges Tether projects with tab settings and sets a mode', async () => {
    tether.projectList.push({ id: 'zeta', name: 'Zeta', root: '/z' })
    store.upsertProjectSettings('zeta', { enabled: true, displayOrder: -1, activeMode: 'claude' })
    expect((await call('GET', '/api/projects')).body).toEqual([
      {
        id: 'zeta',
        name: 'Zeta',
        root_path: '/z',
        enabled: true,
        mode: 'claude',
        display_order: -1,
      },
      {
        id: 'aico',
        name: 'Aico',
        root_path: '/srv/workspaces/projects/aico',
        enabled: false,
        mode: 'shell',
        display_order: 0,
      },
    ])
    expect((await call('PUT', '/api/projects/aico/mode', { mode: 'codex' })).body).toMatchObject({
      id: 'aico',
      mode: 'codex',
    })
    expect((await call('PUT', '/api/projects/aico/mode', { mode: 'Bad Mode' })).status).toBe(422)
  })

  it('lists agent tools in the old shape', async () => {
    const all = (await call('GET', '/api/agent-tools')).body
    expect(all.map((t: { slug: string }) => t.slug)).toEqual(['shell', 'claude', 'codex'])
    expect(all[1]).toMatchObject({
      id: 'claude',
      name: 'Claude',
      is_default: true,
      aliases: ['cc'],
      status_line: true,
    })
    expect(all[0].status_line).toBe(false)
    const enabled = (await call('GET', '/api/agent-tools?enabled_only=true')).body
    expect(enabled.map((t: { slug: string }) => t.slug)).toEqual(['shell', 'claude'])
  })

  it('reports launchability from the requested host and keeps older answers unknown', async () => {
    tether.hostAnswers.set('GET /v1/tools?host=worker&availability=1', {
      status: 200,
      body: {
        items: [
          { slug: 'worker-agent', launchable: true },
          { slug: 'codex', launchable: false },
          { slug: 'pi' },
        ],
      },
    })
    const { status, body } = await call('GET', '/api/agent-tools?availability=1&host=worker')
    expect(status).toBe(200)
    expect(body).toEqual([
      expect.objectContaining({ slug: 'codex', launchable: false }),
      expect.objectContaining({ slug: 'pi', launchable: null }),
      expect.objectContaining({ slug: 'worker-agent', launchable: true }),
    ])
    expect((await call('GET', '/api/agent-tools?host=../worker')).status).toBe(422)
  })

  it('reports health from Tether', async () => {
    expect((await call('GET', '/health')).body).toMatchObject({
      status: 'healthy',
      tether: { status: 'healthy', apiVersion: 3 },
    })
    tether.version = async () => {
      throw new Error('down')
    }
    expect(await call('GET', '/health')).toMatchObject({
      status: 503,
      body: { status: 'unhealthy' },
    })
  })

  it('lists multiple panes without per-pane linksForPane N+1 queries', async () => {
    for (let i = 0; i < 5; i += 1) {
      const created = await call('POST', '/api/panes', {
        pane_type: 'project',
        project_id: `proj-${i}`,
        pane_name: `Pane ${i}`,
        agent_tool_slug: 'shell',
      })
      expect(created.status).toBe(200)
    }
    const linksForPaneSpy = vi.spyOn(store, 'linksForPane')
    const listed = await call('GET', '/api/panes')
    expect(listed.status).toBe(200)
    expect(listed.body.items).toHaveLength(5)
    expect(linksForPaneSpy).not.toHaveBeenCalled()
  })
})

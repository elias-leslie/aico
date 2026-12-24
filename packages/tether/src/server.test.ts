import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hub } from '@aico/fleet/hub/hub'
import { peerRequest, peerStream } from '@aico/fleet/peer-http'
import { insertWidget } from '@aico/session-engine/catalog'
import { flushSessionEvents } from '@aico/session-engine/engine'
import type { TetherEvent } from '@aico/session-engine/events'
import { resolvePaths, type TetherPaths } from '@aico/session-engine/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callSocket } from './client'
import { type RunningDaemon, startDaemon } from './daemon'
import { ProjectProvider } from './projects'
import { createTetherServer } from './server'
import * as capacity from './session-capacity'

let dir: string
let paths: TetherPaths
let daemon: RunningDaemon

// Never observe, adopt or stop real tmux servers from a unit test.
const TEST_ENV = {
  AICO_TASKS_DB: '/nonexistent/aico/tasks.db',
  TETHER_RECONCILE: 'off',
  HOME: '/nonexistent',
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tether-srv-'))
  paths = resolvePaths({
    instance: 'test',
    env: {
      HOME: dir,
      TETHER_STATE_DIR: join(dir, 'state'),
      TETHER_RUNTIME_DIR: join(dir, 'run'),
      XDG_CONFIG_HOME: join(dir, 'config'),
    },
  })
  daemon = await startDaemon(paths, TEST_ENV)
  await daemon.ready
})

afterEach(async () => {
  await daemon.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = (method: string, path: string, body?: unknown) =>
  callSocket(paths.socket, method, path, body)

it('keeps two full Tethers from recursively federating peer session lists', async () => {
  const sockets = [join(dir, 'full-a.sock'), join(dir, 'full-b.sock')]
  const calls = [0, 0]
  const servers: Server[] = []
  try {
    for (let i = 0; i < 2; i++) {
      const hub = {
        forward: () => false,
        sessions: async () => {
          calls[i]++
          if (calls[i] > 4) throw new Error('Synthetic federation recursion')
          const answer = await peerRequest(sockets[1 - i], 'GET', '/v1/sessions', undefined, 1000)
          if (answer.status !== 200) throw new Error('Synthetic peer list failed')
          return (answer.body as { items: [] }).items
        },
      } as unknown as Hub
      const server = createTetherServer({
        paths,
        store: daemon.store,
        events: daemon.events,
        projects: new ProjectProvider({
          localFile: join(dir, 'projects.json'),
        }),
        projectRoots: new Map(),
        startedAt: 0,
        hub,
      })
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(sockets[i], resolve))
    }
    expect(await callSocket(sockets[0], 'GET', '/v1/sessions')).toMatchObject({
      status: 200,
      body: { items: [] },
    })
    expect(await callSocket(sockets[1], 'GET', '/v1/sessions')).toMatchObject({
      status: 200,
      body: { items: [] },
    })
    expect(calls).toEqual([1, 1])
  } finally {
    for (const server of servers)
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
})

it('sends peers only local replayed and live events', async () => {
  daemon.events.publish('session.updated', { id: 'remote-replay', host: 'other-full' })
  daemon.events.publish('session.updated', { id: 'local-replay' })
  const controller = new AbortController(),
    ids: unknown[] = []
  await peerStream(
    paths.socket,
    '/v1/events?since=0',
    (value) => {
      const event = value as TetherEvent
      if (event.type === 'hello') {
        daemon.events.publish('session.updated', { id: 'remote-live', host: 'other-full' })
        daemon.events.publish('session.updated', { id: 'local-live' })
      }
      if (event.type === 'session.updated') {
        ids.push(event.data.id)
        if (event.data.id === 'local-live') controller.abort()
      }
    },
    controller.signal,
  )
  expect(ids).toEqual(['local-replay', 'local-live'])
})

describe('control socket', () => {
  it('is a 0600 socket in a 0700 directory and refuses a second daemon', async () => {
    expect(statSync(paths.socket).mode & 0o777).toBe(0o600)
    expect(statSync(paths.socketDir).mode & 0o777).toBe(0o700)
    expect(statSync(paths.stateDir).mode & 0o777).toBe(0o700)
    await expect(startDaemon(paths, TEST_ENV)).rejects.toThrow(/already listening/)
  })

  it('answers health and version with the API version', async () => {
    const health = await call('GET', '/v1/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({
      status: 'ok',
      instance: 'test',
      apiVersion: 37,
      schemaVersion: 41,
      lifecycle: 'disabled',
    })
    const version = await call('GET', '/v1/version')
    expect(version.body).toMatchObject({ name: 'tether', apiVersion: 37, minApiVersion: 1 })
  })

  it('reports release-pin.json fail-closed on /v1/health without leaking pinReason', async () => {
    const pinDir = join(dir, 'config', 'aico')
    const pinFile = join(pinDir, 'release-pin.json')
    // Absent => omit pinned.
    const absent = (await call('GET', '/v1/health')).body as Record<string, unknown>
    expect(absent.pinned).toBeUndefined()

    // Explicit false => omit pinned.
    mkdirSync(pinDir, { recursive: true })
    writeFileSync(pinFile, JSON.stringify({ pinned: false }))
    expect(
      ((await call('GET', '/v1/health')).body as Record<string, unknown>).pinned,
    ).toBeUndefined()

    // Pinned true => pinned: true, never exposes reason.
    writeFileSync(pinFile, JSON.stringify({ pinned: true, reason: 'Secret demo note' }))
    const pinnedBody = (await call('GET', '/v1/health')).body as Record<string, unknown>
    expect(pinnedBody.pinned).toBe(true)
    expect(JSON.stringify(pinnedBody)).not.toContain('Secret demo note')

    // Malformed JSON => fail closed (pinned: true).
    writeFileSync(pinFile, '{corrupt')
    expect(((await call('GET', '/v1/health')).body as Record<string, unknown>).pinned).toBe(true)

    // Non-boolean pinned => fail closed.
    writeFileSync(pinFile, JSON.stringify({ pinned: 'false' }))
    expect(((await call('GET', '/v1/health')).body as Record<string, unknown>).pinned).toBe(true)

    // Symlink => fail closed.
    rmSync(pinFile)
    const target = join(pinDir, 'other.json')
    writeFileSync(target, JSON.stringify({ pinned: false }))
    symlinkSync(target, pinFile)
    expect(((await call('GET', '/v1/health')).body as Record<string, unknown>).pinned).toBe(true)
  })

  it('returns 404 and 405 with stable error codes', async () => {
    expect((await call('GET', '/nope')).body).toEqual({ error: 'not_found' })
    expect((await call('DELETE', '/v1/health')).status).toBe(405)
  })

  it('serves the local project list when the registry is empty', async () => {
    const projects = await call('GET', '/v1/projects')
    expect(projects.body).toMatchObject({ source: 'local', projects: [] })
  })
})

describe('projects API', () => {
  it('reads capacity only for a placement request and omits checkout details from that response', async () => {
    const reading = { cpu: 2, memory: 16 * 1024 ** 3 }
    const sample = vi.spyOn(capacity, 'sessionCapacity').mockResolvedValue(reading)
    try {
      const root = join(dir, 'proj')
      mkdirSync(root)
      await call('POST', '/v1/projects', { id: 'proj', root })
      expect((await call('GET', '/v1/projects')).body).not.toHaveProperty('capacity')
      expect(sample).not.toHaveBeenCalled()
      expect((await call('GET', '/v1/projects?placement=1')).body).toEqual({
        projects: [{ id: 'proj' }],
        capacity: reading,
      })
      expect(sample).toHaveBeenCalledOnce()
    } finally {
      sample.mockRestore()
    }
  })

  it('registers a local project and re-reads the local file on refresh', async () => {
    const root = join(dir, 'proj')
    mkdirSync(root)
    const created = await call('POST', '/v1/projects', { id: 'proj', root })
    expect(created).toMatchObject({ status: 201, body: { id: 'proj', name: 'proj', root } })
    expect(statSync(paths.localProjectsFile).mode & 0o777).toBe(0o600)
    expect((await call('POST', '/v1/projects', { id: 'proj', root })).body).toEqual({
      error: 'project_exists',
    })
    expect((await call('POST', '/v1/projects', { id: 'Bad Id', root })).status).toBe(400)
    expect(
      (await call('POST', '/v1/projects', { id: 'gone', root: join(dir, 'absent') })).body,
    ).toEqual({ error: 'invalid_project_root' })
    expect((await call('GET', '/v1/projects')).body).toMatchObject({
      source: 'local',
      projects: [{ id: 'proj', root }],
    })
    writeFileSync(paths.localProjectsFile, '[]\n')
    expect((await call('GET', '/v1/projects?refresh=1')).body).toMatchObject({ projects: [] })
  })

  it("marks st's active project when it is listed", async () => {
    await daemon.close()
    const pointer = join(dir, 'active-project.json')
    daemon = await startDaemon(paths, { ...TEST_ENV, TETHER_ACTIVE_PROJECT_FILE: pointer })
    await daemon.ready
    const root = join(dir, 'proj')
    mkdirSync(root)
    await call('POST', '/v1/projects', { id: 'proj', root })
    expect((await call('GET', '/v1/projects')).body).toMatchObject({
      activeProjectId: null,
      projects: [{ id: 'proj', current: false }],
    })
    writeFileSync(pointer, JSON.stringify({ project_id: 'proj', project_root: root }))
    expect((await call('GET', '/v1/projects')).body).toMatchObject({
      activeProjectId: 'proj',
      projects: [{ id: 'proj', current: true }],
    })
    writeFileSync(pointer, JSON.stringify({ project_id: 'elsewhere', project_root: '/x' }))
    expect((await call('GET', '/v1/projects')).body).toMatchObject({ activeProjectId: null })
    writeFileSync(pointer, '{not json')
    expect((await call('GET', '/v1/projects')).body).toMatchObject({ activeProjectId: null })
  })
})

describe('lifecycle API (no tmux started)', () => {
  it('validates session requests before touching tmux', async () => {
    expect(await call('GET', '/v1/sessions')).toMatchObject({ status: 200, body: { items: [] } })
    const size = { cols: 80, rows: 24 }
    expect(
      (await call('POST', '/v1/sessions', { origin: 'cli', size, tool: 'nope' })).body,
    ).toEqual({ error: 'unknown_tool' })
    expect((await call('POST', '/v1/sessions', { origin: 'root', size })).status).toBe(400)
    expect((await call('POST', '/v1/sessions', { origin: 'cli' })).status).toBe(400)
    expect(
      (await call('POST', '/v1/sessions', { origin: 'cli', size, projectId: 'missing' })).body,
    ).toEqual({ error: 'unknown_project' })
    expect(
      (await call('POST', '/v1/sessions', { origin: 'cli', size, aTermSessionId: 'x' })).status,
    ).toBe(400)
    expect((await call('POST', '/v1/sessions', { origin: 'cli', size, extra: 1 })).status).toBe(400)
    expect((await call('GET', '/v1/sessions/ffffffff')).status).toBe(404)
    expect((await call('GET', '/v1/sessions/NOTANID/report')).status).toBe(404)
    expect((await call('GET', '/v1/sessions/NOTANID/comes-back')).status).toBe(404)
    expect((await call('GET', '/v1/sessions/ffffffff/comes-back')).body).toEqual({
      comesBack: false,
      coordinatorId: null,
      parentId: null,
    })
    // No record of it is no message and unknown context, never zero.
    expect((await call('GET', '/v1/sessions/ffffffff/report')).body).toMatchObject({
      id: 'ffffffff',
      text: null,
      contextPercent: null,
    })
    expect((await call('POST', '/v1/sessions/ffffffff/end', { generation: 'x' })).body).toEqual({
      error: 'invalid_generation',
    })
    expect(
      (await call('POST', '/v1/sessions/ffffffff/end', { generation: 'a'.repeat(64) })).status,
    ).toBe(404)
    const claim = { generation: 'a'.repeat(64), clientPid: 7, cols: 80, rows: 24 }
    const viewer = { app: 'web', device: 'davion-sidarli' }
    expect(
      (await call('POST', '/v1/sessions/ffffffff/resize-claim', { ...claim, viewer })).status,
    ).toBe(404)
    expect(
      (await call('POST', '/v1/sessions/ffffffff/resize-claim', { ...claim, viewer: { app: 1 } }))
        .body,
    ).toEqual({ error: 'invalid_viewer' })
  })

  it('serves roots and widgets, and no legacy session routes', async () => {
    expect((await call('GET', '/v1/roots')).body).toMatchObject({ owner: 'aico', roots: [] })
    expect((await call('GET', '/v1/roots/r1')).status).toBe(404)
    expect(await call('POST', '/v1/roots/r1/show', {})).toEqual({
      status: 410,
      body: { error: 'windows_retired' },
    })
    expect((await call('GET', '/v1/widgets/ffffffff')).status).toBe(404)
    expect((await call('POST', '/v1/roots', { requestId: 'r1' })).body).toEqual({
      error: 'invalid_body',
    })
    // The old web backend's session API is gone.
    expect((await call('GET', '/v1/legacy-sessions')).status).toBe(404)
    expect((await call('POST', '/v1/legacy-sessions/summitflow-x/end', {})).status).toBe(404)
  })

  it('answers the retired desktop client and its health field plainly', async () => {
    const retired = { status: 410, body: { error: 'windows_retired' } }
    expect(await call('GET', '/v1/gui/layout')).toEqual(retired)
    expect(await call('GET', '/v1/gui/channel')).toEqual(retired)
    expect(await call('POST', '/v1/gui/results/x', { applied: true })).toEqual(retired)
    expect(
      await call('POST', '/v1/sessions/ffffffff/show', { generation: 'a'.repeat(64) }),
    ).toEqual(retired)
    expect((await call('GET', '/v1/health')).body).not.toHaveProperty('gui')
  })

  it('validates switch-project, pane-mode and context-check', async () => {
    const generation = 'a'.repeat(64)
    expect((await call('GET', '/v1/sessions/ffffffff/pane-mode')).status).toBe(404)
    expect((await call('POST', '/v1/sessions/ffffffff/context-check')).status).toBe(404)
    const switchTo = (body: Record<string, unknown>) =>
      call('POST', '/v1/sessions/ffffffff/switch-project', { generation, ...body })
    expect((await switchTo({})).status).toBe(400)
    expect((await switchTo({ projectId: 'p', projectRoot: dir })).status).toBe(400)
    expect((await switchTo({ projectRoot: 'relative/dir' })).body).toEqual({
      error: 'invalid_body',
      field: 'projectRoot',
    })
    expect((await switchTo({ projectRoot: dir })).status).toBe(404)
    expect((await switchTo({ projectId: 'p' })).status).toBe(404)
  })

  it('describes sessions with their context hook and sends the snapshot in events', async () => {
    insertWidget('0a1b2c3d', 'codex', 1_000, { origin: 'cli' })
    const listed = await call('GET', '/v1/sessions')
    const [item] = (listed.body as { items: Record<string, unknown>[] }).items
    expect(item).toMatchObject({
      id: '0a1b2c3d',
      status: 'pending',
      contextHook: { state: 'unknown', tool: 'codex', applicable: true, checkedAt: null },
    })
    const seen: TetherEvent[] = []
    const stop = daemon.events.subscribe((event) => seen.push(event))
    const renamed = await call('PATCH', '/v1/sessions/0a1b2c3d', {
      generation: item?.generation,
      name: 'Renamed',
    })
    expect(renamed.status).toBe(200)
    await flushSessionEvents()
    stop()
    // First announcement of a row inserted behind the engine's back: created.
    const updated = seen.find((event) => event.type.startsWith('session.'))
    expect(updated?.data).toMatchObject({
      id: '0a1b2c3d',
      generation: item?.generation,
      session: { id: '0a1b2c3d', name: 'Renamed', label: 'Renamed', status: 'pending' },
    })
  })
})

describe('agent tools API', () => {
  it('identifies a standalone machine without host configuration', async () => {
    expect(await call('GET', '/v1/hosts')).toMatchObject({
      status: 200,
      body: { hostname: hostname(), items: [] },
    })
  })

  it('limits machine fingerprints to local sharing requests', async () => {
    const path = '/v1/hosts?machineFingerprints=1'
    const health = (await call('GET', '/v1/health')).body as { host: { machineId: string | null } }
    const internal = (await call('GET', path)).body as { machineFingerprint?: string }
    if (health.host.machineId) expect(internal.machineFingerprint).toMatch(/^[a-f0-9]{64}$/)
    else expect(internal.machineFingerprint).toBeUndefined()
    expect((await call('GET', '/v1/hosts')).body).not.toHaveProperty('machineFingerprint')
    const peer = await peerRequest(paths.socket, 'GET', path, undefined, 1000)
    expect(peer.body).not.toHaveProperty('machineFingerprint')
  })

  it('checks an executable, an absent launcher and a project-relative launcher', async () => {
    const executable = join(dir, 'test-agent')
    writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    for (const [slug, command] of [
      ['ready-agent', executable],
      ['missing-agent', join(dir, 'missing')],
      ['project-agent', './bin/agent'],
    ]) {
      expect((await call('POST', '/v1/tools', { slug, name: slug, command })).status).toBe(201)
    }
    expect(await call('GET', '/v1/tools?availability=1')).toMatchObject({
      status: 200,
      body: {
        items: expect.arrayContaining([
          expect.objectContaining({ slug: 'ready-agent', launchable: true }),
          expect.objectContaining({ slug: 'missing-agent', launchable: false }),
          expect.objectContaining({ slug: 'project-agent', launchable: null }),
        ]),
      },
    })
  })

  it('lists, creates from a command string, patches and deletes', async () => {
    const list = await call('GET', '/v1/tools')
    expect(list.body).toMatchObject({ defaultSlug: 'codex' })
    expect((list.body as { items: unknown[] }).items.length).toBe(6)
    // Clients take tool names, colours and root capability from here.
    expect(
      (list.body as { items: { slug: string; rootCapable: boolean }[] }).items.map((t) => [
        t.slug,
        t.rootCapable,
      ]),
    ).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['agy', true],
      ['pi', true],
      ['aico-agent', true],
      ['shell', false],
    ])

    // Clients can select agents for queued messages without duplicating the adapter registry.
    expect(
      (list.body as { items: { slug: string; deliveries: boolean }[] }).items.map((tool) => [
        tool.slug,
        tool.deliveries,
      ]),
    ).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['agy', true],
      ['pi', true],
      ['aico-agent', true],
      ['shell', false],
    ])
    // Which tools draw their own status line, so the header leaves context out.
    expect(
      (list.body as { items: { slug: string; statusLine: boolean }[] }).items.map((t) => [
        t.slug,
        t.statusLine,
      ]),
    ).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['agy', false],
      ['pi', false],
      ['aico-agent', false],
      ['shell', false],
    ])

    expect((await call('GET', '/v1/tools/claude')).body).toMatchObject({ slug: 'claude-code' })
    expect((await call('GET', '/v1/tools/opencode')).status).toBe(404)

    const versions = await call('GET', '/v1/tool-versions')
    expect(versions.status).toBe(200)
    expect(versions.body).toMatchObject({
      hostname: expect.any(String),
      checkedAt: expect.any(Number),
      items: expect.arrayContaining([
        expect.objectContaining({
          slug: 'claude-code',
          updateConfig: expect.objectContaining({ inPlaceNpm: expect.any(Boolean) }),
        }),
      ]),
    })

    const created = await call('POST', '/v1/tools', {
      slug: 'aider',
      name: 'Aider',
      command: 'aider --yes',
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      argv: ['aider', '--yes'],
      processName: 'aider',
      rootCapable: false,
    })

    expect(
      (await call('POST', '/v1/tools', { slug: 'x', name: 'X', command: 'a; b' })).body,
    ).toEqual({
      error: 'invalid_command',
    })
    expect((await call('PATCH', '/v1/tools/aider', { slug: 'y' })).body).toEqual({
      error: 'slug_immutable',
    })
    expect((await call('PATCH', '/v1/tools/aider', { bogus: 1 })).status).toBe(400)

    const patched = await call('PATCH', '/v1/tools/aider', { isDefault: true })
    expect(patched.body).toMatchObject({ isDefault: true })
    expect((await call('DELETE', '/v1/tools/aider')).body).toEqual({ error: 'default_tool' })
    await call('PATCH', '/v1/tools/codex', { isDefault: true })
    expect((await call('DELETE', '/v1/tools/aider')).body).toEqual({ deleted: true })
    expect((await call('GET', '/v1/tools/aider')).status).toBe(404)
  })

  it('imports tools in one transaction, with a dry run', async () => {
    const tools = [
      { slug: 'aider', name: 'Aider', command: 'aider --yes' },
      { slug: 'codex', name: 'Codex', argv: ['codex'] },
    ]
    const dry = await call('POST', '/v1/tools/import', { tools, dryRun: true })
    expect(dry.body).toMatchObject({ applied: false, created: ['aider'] })
    expect((dry.body as { differs: { slug: string }[] }).differs.map((d) => d.slug)).toEqual([
      'codex',
    ])
    expect((await call('GET', '/v1/tools/aider')).status).toBe(404)

    const real = await call('POST', '/v1/tools/import', { tools })
    expect(real.body).toMatchObject({ applied: true, created: ['aider'], updated: [] })
    expect((await call('GET', '/v1/tools/codex')).body).toMatchObject({ argv: ['codex', '--yolo'] })
    const again = await call('POST', '/v1/tools/import', { tools: [tools[0]] })
    expect(again.body).toMatchObject({ created: [], unchanged: ['aider'] })

    // One invalid entry rejects the whole batch before anything is written.
    const bad = await call('POST', '/v1/tools/import', {
      tools: [
        { slug: 'ok-tool', name: 'Ok', command: 'ok' },
        { slug: 'x', name: 'X', command: 'a; b' },
      ],
    })
    expect(bad.status).toBe(400)
    expect((await call('GET', '/v1/tools/ok-tool')).status).toBe(404)
  })

  it('requires a JSON content type', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          socketPath: paths.socket,
          method: 'POST',
          path: '/v1/tools',
          headers: { 'content-type': 'text/plain' },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end('{}')
    })
    expect(status).toBe(415)
  })
})

describe('event stream', () => {
  it('streams NDJSON events, replays since a sequence and reports gaps', async () => {
    const lines: TetherEvent[] = []
    const req = request({ socketPath: paths.socket, method: 'GET', path: '/v1/events?since=0' })
    const ready = new Promise<void>((resolve) => {
      req.on('response', (res) => {
        expect(res.headers['content-type']).toMatch(/application\/x-ndjson/)
        let buffer = ''
        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          let index = buffer.indexOf('\n')
          while (index >= 0) {
            lines.push(JSON.parse(buffer.slice(0, index)))
            buffer = buffer.slice(index + 1)
            index = buffer.indexOf('\n')
          }
          if (lines.length === 1) resolve()
        })
      })
    })
    req.end()
    await ready
    await call('PATCH', '/v1/tools/pi', { enabled: false })
    await vi.waitFor(() => expect(lines).toHaveLength(2))
    req.destroy()
    expect(lines[0]).toMatchObject({ type: 'hello', data: { apiVersion: 37, instance: 'test' } })
    expect(lines[1]).toMatchObject({ type: 'tools.changed', seq: 1, data: { slug: 'pi' } })

    const gap = await new Promise<string>((resolve) => {
      const r = request(
        { socketPath: paths.socket, method: 'GET', path: '/v1/events?since=0&bootId=other' },
        (res) => {
          let text = ''
          res.on('data', (chunk: Buffer) => {
            text += chunk.toString('utf8')
            if (text.split('\n').length > 2) {
              resolve(text)
              r.destroy()
            }
          })
        },
      )
      r.end()
    })
    const [hello, gapEvent] = gap
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(hello.type).toBe('hello')
    expect(gapEvent).toMatchObject({ type: 'gap', data: { since: 0 } })
  })
})

describe('memory policy', () => {
  it('serves the defaults and stores a valid update', async () => {
    const first = await call('GET', '/v1/memory-policy')
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      policy: { paneMemoryMaxGib: 12, killOrder: 'largest', killEnabled: true },
      killOrders: ['largest', 'background-first'],
      guard: { running: false },
    })
    const put = await call('PUT', '/v1/memory-policy', {
      killOrder: 'background-first',
      killMinGib: 2,
    })
    expect(put.status).toBe(200)
    expect((await call('GET', '/v1/memory-policy')).body).toMatchObject({
      policy: { killOrder: 'background-first', killMinGib: 2, paneMemoryMaxGib: 12 },
    })
  })

  it('refuses an out-of-range or unknown field and keeps the stored policy', async () => {
    const bad = await call('PUT', '/v1/memory-policy', { paneMemoryMaxGib: 1 })
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: 'invalid_body', field: 'paneMemoryMaxGib' })
    expect((await call('PUT', '/v1/memory-policy', { nope: 1 })).status).toBe(400)
    expect((await call('GET', '/v1/memory-policy')).body).toMatchObject({
      policy: { paneMemoryMaxGib: 12 },
    })
  })
})

describe('session wakes API', () => {
  const at = () => Date.now() + 3600_000
  const idle = () =>
    call('POST', '/v1/sessions/0a1b2c3d/agent-event', { event: 'Stop', agent: 'codex' })

  it('sets, lists, moves and cancels a session’s wakes', async () => {
    insertWidget('0a1b2c3d', 'codex', 1_000, { origin: 'cli' })
    const add = (body: Record<string, unknown>) => call('POST', '/v1/sessions/0a1b2c3d/wakes', body)
    // No agent state yet: Tether could never tell it is idle.
    expect((await add({ dueAt: at(), note: 'check' })).body).toEqual({ error: 'wake_unsupported' })
    await idle()
    expect((await add({ dueAt: Date.now() - 3600_000, note: 'x' })).body).toEqual({
      error: 'invalid_body',
      field: 'dueAt',
    })
    expect((await add({ dueAt: at(), note: '' })).body).toMatchObject({ field: 'note' })
    expect((await add({ dueAt: at(), note: 'x', extra: 1 })).status).toBe(400)
    expect(
      (await call('POST', '/v1/sessions/ffffffff/wakes', { dueAt: at(), note: 'x' })).status,
    ).toBe(404)
    const created = await add({ dueAt: at(), note: 'check\nthe lanes', createdBy: 'owner' })
    expect(created.status).toBe(201)
    const wake = created.body as { id: string; dueAt: number }
    expect(wake).toMatchObject({
      sessionId: '0a1b2c3d',
      note: 'check the lanes',
      createdBy: 'owner',
    })
    const session = (await call('GET', '/v1/sessions/0a1b2c3d')).body as Record<string, unknown>
    expect(session.wakes).toEqual([
      { id: wake.id, dueAt: wake.dueAt, note: 'check the lanes', createdBy: 'owner' },
    ])
    const all = (await call('GET', '/v1/wakes')).body as { items: unknown[]; policy: unknown }
    expect(all.items).toHaveLength(1)
    expect(all.policy).toMatchObject({ laterMinutes: 60, tonightHour: 21, morningHour: 8 })
    const moved = await call('PATCH', `/v1/wakes/${wake.id}`, { dueAt: wake.dueAt + 60_000 })
    expect(moved.body).toMatchObject({ dueAt: wake.dueAt + 60_000 })
    expect((await call('PATCH', '/v1/wakes/000000000000', { dueAt: at() })).status).toBe(404)
    expect((await call('PUT', '/v1/wake-policy', { maxPerSession: 1 })).body).toMatchObject({
      policy: { maxPerSession: 1 },
    })
    expect((await call('PUT', '/v1/wake-policy', { maxPerSession: 0 })).body).toMatchObject({
      field: 'maxPerSession',
    })
    expect((await add({ dueAt: at(), note: 'two' })).body).toEqual({
      error: 'too_many_wakes',
      max: 1,
    })
    expect((await call('DELETE', `/v1/wakes/${wake.id}`)).body).toEqual({ deleted: true })
    expect((await call('GET', '/v1/sessions/0a1b2c3d/wakes')).body).toMatchObject({ items: [] })
  })

  it('End cancels wakes unless asked to keep them', async () => {
    insertWidget('0a1b2c3d', 'codex', 1_000, { origin: 'cli' })
    await idle()
    await call('POST', '/v1/sessions/0a1b2c3d/wakes', { dueAt: at(), note: 'later' })
    const { generation } = (await call('GET', '/v1/sessions/0a1b2c3d')).body as {
      generation: string
    }
    expect(
      (await call('POST', '/v1/sessions/0a1b2c3d/end', { generation, keepWakes: 1 })).status,
    ).toBe(400)
    for (const endedBy of ['nope', 12, 'AAAA0001'])
      expect(
        (await call('POST', '/v1/sessions/0a1b2c3d/end', { generation, endedBy })).body,
      ).toMatchObject({ error: 'invalid_body', field: 'endedBy' })
    const ended = await call('POST', '/v1/sessions/0a1b2c3d/end', {
      generation,
      keepWakes: true,
      endedBy: 'aaaa0001',
    })
    expect(ended.body).toMatchObject({ status: 'ended', keptWakes: 1 })
    const [kept] = ((await call('GET', '/v1/wakes')).body as { items: Record<string, unknown>[] })
      .items
    expect(kept).toMatchObject({
      sessionId: null,
      kept: true,
      endedSession: { id: '0a1b2c3d', tool: 'codex' },
    })

    // Gone from the list, but its kept wake brings it back; a plain End does not.
    expect((await call('GET', '/v1/sessions/0a1b2c3d')).status).toBe(404)
    expect((await call('GET', '/v1/sessions/0a1b2c3d/comes-back')).body).toMatchObject({
      comesBack: true,
    })

    insertWidget('0a1b2c3e', 'codex', 1_000, { origin: 'cli' })
    await call('POST', '/v1/sessions/0a1b2c3e/agent-event', { event: 'Stop', agent: 'codex' })
    await call('POST', '/v1/sessions/0a1b2c3e/wakes', { dueAt: at(), note: 'dropped' })
    const second = (await call('GET', '/v1/sessions/0a1b2c3e')).body as { generation: string }
    expect(
      (await call('POST', '/v1/sessions/0a1b2c3e/end', { generation: second.generation })).body,
    ).toMatchObject({ status: 'ended', keptWakes: 0 })
    expect(((await call('GET', '/v1/wakes')).body as { items: unknown[] }).items).toHaveLength(1)
  })
})

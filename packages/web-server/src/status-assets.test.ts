import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { LAUNCH_SITE } from '@aico/notify'
import { type Monitor, newMonitor } from '@aico/shared/monitors'
import type { StatusAsset } from '@aico/shared/status-assets'
import type { StatusView } from '@aico/status'
import type { HostInfo } from '@aico/tether-client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Router } from './http'
import { registerStatusAssets } from './status-assets'
import { runStatusCli } from './status-cli'
import { directPeers, roundTrips } from './status-connections'
import { type RequestUser, resolvePermissions } from './users'

const project = LAUNCH_SITE.source
const reader: RequestUser = {
  mode: 'cloudflare-access',
  role: 'collaborator',
  multiUser: true,
  permissions: resolvePermissions('collaborator', { projects: [project] }),
  name: 'Reader',
  email: 'reader@example.org',
}
const owner: RequestUser = { ...reader, role: 'owner', mode: 'local' }
const monitor: Monitor = {
  ...newMonitor,
  title: 'private-title',
  id: LAUNCH_SITE.id,
  project,
  next: null,
  latest: { state: 'ok', detail: 'private-text', at: 100, ms: 7, days: null },
  builtin: { source: 'launch', description: 'private-description', intervalMin: 5, phone: false },
}

function fixture() {
  const router = new Router()
  const dir = mkdtempSync(join(tmpdir(), 'status-assets-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const allowed = new Map([[project, ['test-vm']]])
  const inventory = vi.fn(
    async (): Promise<StatusAsset[]> => [
      {
        id: 'private-data',
        detail: 'private-note',
        state: 'ok',
        kind: 'backup',
        label: 'private-label',
        project,
        source: 'test',
      },
    ],
  )
  const recovery = vi.fn(async () => [])
  const action = vi.fn(async () => ({
    uptime: 100,
    count: 1,
    points: [{ at: 100, ms: 7, state: 'ok' as const, raw: 'private-sample' }],
    incidents: [{ start: 20, end: 50, detail: 'private-incident' }],
  }))
  registerStatusAssets(router, {
    dataDir: dir,
    machine: 'private-hub',
    status: { read: () => ({ rows: [] }) as unknown as StatusView },
    monitors: {
      list: () => ({
        builtins: [monitor],
        monitors: [{ ...monitor, builtin: undefined, id: 'site:custom-private' }],
      }),
      action,
    },
    tether: {
      hostRoster: async () => ({
        items: [
          { name: 'test-vm', state: 'powered_off', error: 'private-error', listedAt: null },
          { name: 'private-vm', state: 'connected', listedAt: null },
        ] as HostInfo[],
      }),
    },
    projectHosts: () => ['test-vm'],
    access: (user) => (user.email === reader.email ? allowed : new Map()),
    running: () => [],
    inventory,
    recovery,
  })
  async function call(path: string, user = reader, input?: unknown, origin?: string) {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []) as IncomingMessage
    Object.assign(req, {
      method: input ? 'POST' : 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', origin },
    })
    let payload = ''
    const res = {
      setHeader() {},
      end(data: string) {
        payload = data
      },
    } as unknown as ServerResponse
    expect(
      await router.handle(req, res, new URL('http://localhost/api/status/assets' + path), user),
    ).toBe(true)
    return { status: res.statusCode, data: JSON.parse(payload) }
  }
  return { call, allowed, action, inventory, recovery }
}

it('publishes only the authorized endpoint, own link and safe recovery projection, even for a project-tagged monitor', async () => {
  const { call, allowed, inventory, recovery, action } = fixture()
  const query = '?project=' + project
  expect((await call('')).status).toBe(403)
  expect((await call(query + '&project=other')).status).toBe(403)
  expect((await call(query, { ...reader, email: 'other@example.org' })).status).toBe(403)
  const { data, status } = await call(query)
  expect(status).toBe(200)
  expect(data.scope).toBe('project')
  expect(JSON.stringify(data)).not.toContain('private-')
  expect(data.assets).toContainEqual(expect.objectContaining({ label: 'Your VM', state: 'off' }))
  expect(data.assets).toContainEqual(
    expect.objectContaining({
      label: LAUNCH_SITE.title,
      network: { type: 'public', responseMs: 7 },
    }),
  )
  expect(inventory).not.toHaveBeenCalled()
  expect(recovery).toHaveBeenCalledWith(project, [], 'project', [], ['test-vm'])
  expect((await call('/history' + query + '&id=site:custom-private')).status).toBe(404)
  expect(action).not.toHaveBeenCalled()
  const history = await call('/history' + query + '&id=' + LAUNCH_SITE.id)
  expect(history.data).toEqual({ uptime: 100, count: 1, points: [{ at: 100, ms: 7, state: 'ok' }] })
  allowed.clear()
  expect((await call('/history' + query + '&id=' + LAUNCH_SITE.id)).status).toBe(403)
  expect((await call(query)).status).toBe(403)
})

it('keeps inventory edits local, separate from health and project publication', async () => {
  const { call } = fixture()
  const change = {
    op: 'set',
    id: 'manual:office',
    fields: { label: 'private-office', project, dependsOn: ['private-data'] },
  }
  expect((await call('', reader, change)).status).toBe(403)
  expect((await call('', owner, change, 'https://example.org')).status).toBe(403)
  expect((await call('', owner, { ...change, fields: { state: 'ok' } })).status).toBe(422)
  expect((await call('', owner, change)).status).toBe(200)
  const query = '?project=' + project
  const assets = (await call(query, owner)).data.assets
  expect(assets).toContainEqual(
    expect.objectContaining({ id: 'manual:office', state: 'unknown', dependsOn: ['private-data'] }),
  )
  expect(JSON.stringify(assets)).not.toContain('private-vm')
  expect(JSON.stringify((await call(query)).data)).not.toContain('private-office')
  expect((await call('', owner, { op: 'clear', id: change.id })).status).toBe(200)
  expect(JSON.stringify((await call('', owner)).data)).not.toContain('private-office')
})

it('uses only one unambiguous remote TCP socket, never localhost, a similar address or command duration', () => {
  const peers = directPeers([
    { name: 'direct', endpoint: { address: '10.0.0.1', port: 42 } },
    { name: 'tunnel', endpoint: { address: '127.0.0.1', port: 42 } },
  ])
  const socket = '0 0 10.0.0.2:100 10.0.0.1:42\n cubic rtt:1.23/0.4\n'
  expect([...roundTrips(peers, socket + socket.replace('10.0.0.1:', '127.0.0.1:'))]).toEqual([
    ['direct', 1.23],
  ])
  expect(roundTrips(peers, socket + socket).size).toBe(0)
  expect(roundTrips(peers, socket.replace('10.0.0.1:', '110.0.0.1:')).size).toBe(0)
})

it('routes inventory reads and metadata-only edits through st status', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({ assets: [] }))
  const io = {
    baseUrl: 'http://localhost',
    fetch: request,
    now: Date.now,
    out: vi.fn(),
    err: vi.fn(),
  }
  expect(await runStatusCli(['--assets', '--project', project, '--json'], io)).toBe(0)
  expect(request.mock.calls[0]?.[0]).toBe('http://localhost/api/status/assets?project=' + project)
  expect(
    await runStatusCli(
      ['assets', 'set', 'manual:office', '--label', 'Office', '--depends-on', 'one,two'],
      io,
    ),
  ).toBe(0)
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
    op: 'set',
    id: 'manual:office',
    fields: { label: 'Office', dependsOn: ['one', 'two'] },
  })
  expect(await runStatusCli(['assets', 'set', 'a', '--state', 'ok'], io)).toBe(2)
  expect(request).toHaveBeenCalledTimes(2)
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proxmoxConfig } from '@aico/fleet/proxmox'
import type { ShownRow, StatusView } from '@aico/status'
import type { Place, Project } from '@aico/tasks'
import { afterEach, expect, it, vi } from 'vitest'
import { Router } from './http'
import { type MachinesService, registerMachineRoutes } from './machines'
import { type Inventory, ServiceUnits } from './service-units'
import { registerServiceRoutes, type ServiceDirectoryEntry } from './services'
import type { RequestUser } from './users'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

const node = proxmoxConfig.node
const host: Place = {
  key: 'here',
  kind: 'host',
  label: 'Workstation',
  machine: 'here',
  power: false,
  intent: 'always',
}
const guest = (id: number, machine: string, kind: 'vm' | 'ct' = 'vm'): Place => ({
  id,
  key: machine,
  machine,
  label: machine,
  kind,
  power: true,
  intent: 'on-demand',
})
interface Sample {
  machine: string
  unit: string
  active: string
  sub: string
  file: string
  scope: string
}
const here = (
  unit: string,
  active = 'active',
  file = 'enabled',
  scope = 'user',
  sub = 'running',
): Sample => ({ machine: 'here', unit, active, file, scope, sub })
const remote = (machine: string, unit: string, active = 'active') => ({
  ...here(unit, active, 'enabled', 'system'),
  machine,
})
const identity = (backend: string, workers: string[] = []) => ({
  runtime: {},
  services: { backend, default_workers: workers },
})

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aico-services-'))
  const projects: Project[] = []
  const samples: Sample[] = []
  const reports: ShownRow[] = []
  const inventory: Inventory = {
    items: [],
    hosts: ['here', node].map((machine) => ({
      machine,
      label: machine,
      state: 'running',
      since: null,
    })),
    asOf: new Date().toISOString(),
    failure: null,
  }
  const install = (id: string, data?: unknown, over: Partial<Project> = {}) => {
    const root_path = join(dir, id)
    mkdirSync(root_path)
    if (data)
      writeFileSync(
        join(root_path, 'project.identity.json'),
        JSON.stringify({ project: { id }, ...(data as object) }),
      )
    const project = { id, name: id, root_path, retired_at: null, runtime: [], ...over } as Project
    projects.push(project)
    return { ...project, root_path }
  }
  const addGuest = (place: Place, state: 'running' | 'stopped' = 'running') => {
    if (!place.machine || !place.id) throw new Error('Expected a named guest')
    const value = {
      machine: place.machine,
      vmid: place.id,
      node,
      kind: place.kind as 'vm' | 'ct',
      state,
      since: null,
      busy: null,
      failed: null,
      autostart: false,
      intent: null,
      powerable: true,
      cpus: null,
      memoryMb: null,
      projects: [],
    }
    inventory.items.push(value)
    return value
  }
  const calls: string[][] = []
  const writes: string[][] = []
  const peers = new Set<string>()
  const fail = { read: false, change: false, unchanged: false }
  const run = vi.fn(async (bin: string, args: string[]) => {
    calls.push([bin, ...args])
    const listing = args.includes('list-units') || args.includes('list-unit-files')
    if (!listing) {
      writes.push([bin, ...args])
      if (fail.change) throw new Error('private command output')
      if (fail.unchanged) return ''
      const sample = samples.find((r) => r.machine === 'here' && r.unit === args.at(-1))
      if (!sample) throw new Error('Unknown fake unit')
      switch (args.at(-2)) {
        case 'enable':
          sample.file = 'enabled'
          break
        case 'disable':
          sample.file = 'disabled'
          break
        case 'stop':
          sample.active = 'inactive'
          break
        default:
          sample.active = 'active'
      }
      return ''
    }
    if (fail.read) throw new Error('unavailable')
    const g = inventory.items.find((g) => args.includes(String(g.vmid)))
    const machine = bin === 'ssh' ? (g?.machine ?? node) : 'here'
    const scope = args.includes('--user') ? 'user' : 'system'
    const rows = samples.filter((s) => s.machine === machine && s.scope === scope)
    const text = JSON.stringify(
      args.includes('list-units')
        ? rows.map((r) => ({ unit: r.unit, active: r.active, load: 'loaded', sub: r.sub }))
        : rows.map((r) => ({ unit_file: r.unit, state: r.file })),
    )
    return g?.kind === 'vm' ? JSON.stringify({ exitcode: 0, 'out-data': text }) : text
  })
  const power = vi.fn(async (args: string[]) => {
    if (args[0] !== 'units') {
      writes.push(args)
      return ''
    }
    const online = args.at(-1)?.slice('--peers='.length).split(',')
    return JSON.stringify(
      [...peers]
        .filter((p) => online?.includes(p))
        .map((machine) => ({
          machine,
          units: samples
            .filter((s) => s.machine === machine)
            .map((s) => ({
              unit: s.unit,
              scope: s.scope,
              state: s.active,
              fileState: s.file,
              sub: s.sub,
            })),
        })),
    )
  })
  const router = new Router()
  const machines = {
    guests: () => inventory,
    guestsNow: vi.fn(async () => inventory),
  } as unknown as MachinesService
  const fleet = registerMachineRoutes(router, machines, power)
  const units = new ServiceUnits('here', fleet, 5000, 30000, run)
  const registry = { list: () => projects }
  registerServiceRoutes(router, {
    here: 'here',
    machines,
    registry,
    status: { read: () => ({ rows: reports }) as StatusView },
    units,
  })
  const collaborator: RequestUser = {
    multiUser: true,
    role: 'collaborator',
    mode: 'cloudflare-access',
    name: 'Guest',
    email: null,
    permissions: {
      projects: ['site'],
      hosts: ['here'],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: false,
    },
  }
  const server = createServer(
    (req, res) =>
      void router.handle(
        req,
        res,
        new URL(req.url ?? '/', 'http://test'),
        req.headers.guest ? collaborator : undefined,
      ),
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error()
  const api = async (path = '/services', body?: object, guest = false) => {
    const response = await fetch(`http://127.0.0.1:${addr.port}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: guest ? { guest: 'true' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    return {
      status: response.status,
      data: (await response.json()) as {
        projects: ServiceDirectoryEntry[]
        summary: { total: number }
        canControl: boolean
        message: string
        detail: string
        stale: boolean
      },
    }
  }
  cleanup.push(async () => {
    await new Promise<void>((done) => server.close(() => done()))
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    install,
    samples,
    reports,
    inventory,
    api,
    addGuest,
    peers,
    power,
    calls,
    writes,
    fail,
    poll: () => units.poll(inventory, projects),
  }
}

const target = { unit: 'site-web.service', machine: 'here', unitScope: 'user' }
const action = { ...target, action: 'restart' }
it('merges addresses and environments, never inherited ports, and handles retired and absent identities', async () => {
  const h = await setup()
  h.install('empty', undefined, { frontend_port: 8000 })
  h.install('old', undefined, { retired_at: 1 })
  h.install(
    'seeyousunday',
    { runtime: { health_endpoint: '/api/health', backend_port: 3040 } },
    {
      environments: [
        { id: 'test', name: 'Test', tier: 'test', url: 'http://127.0.0.1:3040' },
        { id: 'dev', name: 'Dev', tier: 'dev', url: 'http://[::1]:3040' },
      ],
    },
  )
  h.install('external', { service: { externallyManaged: true, url: 'https://example.org' } })
  h.install('local', { hosts: { browser_frontend: 'localhost:8080' } })
  h.install('unsafe', { service: { url: 'javascript:alert(1)' } })
  const { data } = await h.api()
  expect(data.summary.total).toBe(6)
  expect(data.projects[0]).toMatchObject({ state: 'none', components: [] })
  expect(data.projects[0].address).toBeUndefined()
  expect(data.projects[1]).toMatchObject({
    id: 'seeyousunday:test',
    tier: 'test',
    state: 'setup-needed',
    canControl: false,
    address: { url: 'http://127.0.0.1:3040', localOnly: true, source: 'environment' },
    healthEndpoint: '/api/health',
  })
  expect(data.projects[2].address?.localOnly).toBe(true)
  expect(data.projects[3].address?.externallyManaged).toBe(true)
  expect(data.projects[4].address?.localOnly).toBe(true)
  expect(data.projects[5].address).toBeUndefined()
  expect((await h.api('/services?all=1')).data.summary.total).toBe(7)
  expect((await h.api('/projects/old/services')).status).toBe(404)
})

it('off beats failures and a forwarding socket, without probing or waking the guest', async () => {
  const h = await setup()
  const place = guest(180, 'portfolio-ai')
  h.install('portfolio-ai', identity('portfolio-backend.service'), { runtime: [place] })
  h.addGuest(place, 'stopped')
  h.samples.push(here('portfolio-prod-api.socket', 'active', 'enabled', 'user', 'listening'))
  h.reports.push({ machine: 'portfolio-ai', project: 'portfolio-ai', shown: 'failed' } as ShownRow)
  await h.poll()
  const { data } = await h.api()
  expect(data.projects[0]).toMatchObject({
    state: 'machine-off',
    canControl: false,
    components: [
      { state: 'machine-off' },
      {
        state: 'listening',
        controls: { start: false, stop: false, restart: false, autostart: false },
      },
    ],
  })
  expect(data.projects[0].note).toMatch(/forwarding/)
  expect(
    (
      await h.api('/services/portfolio-ai/action', {
        ...action,
        machine: 'portfolio-ai',
        unit: 'portfolio-backend.service',
      })
    ).status,
  ).toBe(409)
  expect(
    (await h.api('/services/portfolio-ai/action', { ...action, unit: 'portfolio-prod-api.socket' }))
      .status,
  ).toBe(409)
  expect(h.calls.some((c) => c.includes('180'))).toBe(false)
  expect(h.power.mock.calls.flat().flat().join(' ')).not.toContain('portfolio-ai')
  expect(h.writes).toEqual([])
})

it('a listening socket with an idle service is on demand, independent of the browser VM', async () => {
  const h = await setup()
  const place = guest(100, 'st-browser')
  h.addGuest(place, 'stopped')
  h.install(
    'browser-automation',
    { services: { frontend: 'browser-automation-web.socket' } },
    { runtime: [place] },
  )
  h.samples.push(
    here('browser-automation-web.socket', 'active', 'enabled', 'user', 'listening'),
    here('browser-automation-web.service', 'inactive', 'static', 'user', 'dead'),
  )
  expect((await h.api()).data.projects[0]).toMatchObject({
    state: 'on-demand',
    machine: { id: 'here' },
    components: [{ state: 'listening' }, { state: 'idle', controls: { start: false } }],
  })
})

it.each(['inactive', 'failed'])(
  'active site is partial with a %s worker, with Status evidence kept separate',
  async (state) => {
    const h = await setup()
    h.install('site', identity(target.unit, ['site-worker.service']))
    h.samples.push(here(target.unit), here('site-worker.service', state))
    expect((await h.api()).data.projects[0]).toMatchObject({
      state: 'partial',
      components: [{ state: 'running' }, { state: state === 'failed' ? 'failed' : 'stopped' }],
    })
    h.samples[1].active = 'active'
    h.reports.push({
      project: 'site',
      machine: 'here',
      what: 'Worker',
      shown: 'failed',
    } as ShownRow)
    expect((await h.api('/services?fresh=1')).data.projects[0]).toMatchObject({
      state: 'partial',
      note: expect.stringContaining('Worker'),
    })
    h.reports[0].shown = 'late'
    expect((await h.api()).data.stale).toBe(true)
  },
)

it('shows warnings on a live service without overriding stopped or disabled units', async () => {
  const h = await setup()
  h.install('site', identity(target.unit))
  h.samples.push(here(target.unit))
  h.reports.push({ project: 'site', machine: 'here', what: 'Worker', shown: 'warn' } as ShownRow)
  expect((await h.api()).data.projects[0]).toMatchObject({
    state: 'partial',
    note: expect.stringContaining('Worker'),
  })
  h.samples[0].active = 'inactive'
  h.samples[0].file = 'disabled'
  expect((await h.api('/services?fresh=1')).data.projects[0].state).toBe('stopped')
})

it('keeps a warning visible alongside an OK report for a service without mapped units', async () => {
  const h = await setup()
  h.install('site')
  h.reports.push(
    { project: 'site', machine: 'here', what: 'Web', shown: 'ok' } as ShownRow,
    { project: 'site', machine: 'here', what: 'Worker', shown: 'warn' } as ShownRow,
  )
  expect((await h.api()).data.projects[0].state).toBe('partial')
})

it.each(['cloudflared-site.service', 'site-worker.service'])(
  'shows a failed %s alongside a running backend but allows it to be idle',
  async (unit) => {
    const h = await setup()
    h.install('site', {
      services: { backend: target.unit, optional_workers: ['site-worker.service'] },
    })
    h.samples.push(here(target.unit), here(unit, 'inactive', 'disabled'))
    expect((await h.api()).data.projects[0].state).toBe('running')
    h.samples[1].active = 'failed'
    expect((await h.api('/services?fresh=1')).data.projects[0].state).toBe('partial')
  },
)

it('marks lost peer readings stale while preserving local, background and off states', async () => {
  const h = await setup()
  h.install('site', identity(target.unit))
  h.samples.push(here(target.unit), remote('guest', 'guest-web.service'))
  for (const name of ['peer', 'guest', 'offline']) {
    h.install(name)
    const place = guest(200 + h.inventory.items.length, name)
    h.addGuest(place, name === 'offline' ? 'stopped' : 'running')
    h.reports.push({ project: name, machine: name, shown: 'ok' } as ShownRow)
  }
  h.peers.add('peer')
  await h.poll()
  h.power.mockRejectedValueOnce(new Error('unavailable'))
  const { data } = await h.api('/services?fresh=1')
  expect(data.projects.map((p) => p.state)).toEqual(['running', 'stale', 'running', 'machine-off'])
  expect(data.stale).toBe(true)
  expect((await h.api('/services?fresh=1')).data.stale).toBe(false)
})

it('uses only background guest snapshots for an unmapped VM, optional CT units and a host timer', async () => {
  const h = await setup()
  h.install('dadbot')
  h.addGuest(guest(210, 'dadbot'))
  h.install('blackbox', {
    runtime: { deployment: { kind: 'proxmox', vmid: 140, guest_type: 'lxc', manager: 'system' } },
    services: { backend: 'blackboxd.service', optional_workers: ['blackbox-restic.service'] },
  })
  h.addGuest(guest(140, 'vault', 'ct'))
  h.samples.push(
    remote('dadbot', 'dadbot-web.service'),
    remote('vault', 'blackboxd.service'),
    remote(node, 'blackbox-snapshot.timer'),
  )
  await h.poll()
  const count = h.calls.length
  const { data } = await h.api()
  expect(data.projects[0]).toMatchObject({
    state: 'running',
    canControl: false,
    machine: { guestId: 210 },
    components: [
      { unit: 'dadbot-web.service', controls: { reason: expect.stringContaining('mapping') } },
    ],
  })
  expect(data.projects[1]).toMatchObject({
    state: 'running',
    machine: { guestId: 140 },
    components: [{ state: 'running' }, { state: 'unconfirmed' }, { kind: 'schedule' }],
  })
  expect(
    (
      await h.api('/services/dadbot/action', {
        ...action,
        unit: 'dadbot-web.service',
        unitScope: 'system',
        machine: 'dadbot',
      })
    ).status,
  ).toBe(409)
  await h.api('/services?fresh=1')
  expect(h.calls.slice(count).some((c) => c[0] === 'ssh')).toBe(false)
  expect(h.writes).toEqual([])
})

it('keeps standby distinct and its idle tunnel healthy, using only a pinned peer unit', async () => {
  const h = await setup()
  const standby = guest(190, 'standby', 'ct')
  const item = h.addGuest(standby)
  h.install('site', identity(target.unit), { runtime: [host, standby] })
  h.peers.add('standby')
  h.samples.push(
    here(target.unit),
    { ...here(target.unit), machine: 'standby' },
    remote('standby', 'cloudflared-site.service', 'inactive'),
  )
  const { data } = await h.api()
  expect(data.projects.map((p: { id: string }) => p.id)).toEqual(['site:here', 'site:standby'])
  expect(data.projects[1]).toMatchObject({
    state: 'running',
    note: expect.stringContaining('idle'),
    canControl: true,
  })
  expect((await h.api('/services/site/action', { ...action, machine: 'standby' })).status).toBe(200)
  item.state = 'stopped'
  expect((await h.api('/services/site/action', { ...action, machine: 'standby' })).status).toBe(409)
  expect(h.writes).toEqual([['unit', 'restart', 'user', target.unit, 'standby']])
})

it('filters both GET routes by project and never gives a collaborator control, even on a warm cache', async () => {
  const h = await setup()
  h.install('site', identity(target.unit))
  h.install('other', identity('other.service'))
  h.samples.push(here(target.unit))
  const { data } = await h.api('/services?project=site')
  expect(data.canControl).toBe(true)
  const guest = (await h.api('/services', undefined, true)).data
  expect(guest.summary.total).toBe(1)
  expect(guest.canControl).toBe(false)
  expect(guest.projects[0].components[0].controls).toMatchObject({
    start: false,
    stop: false,
    restart: false,
    autostart: false,
  })
  expect((await h.api('/projects/site/services', undefined, true)).data).toEqual(guest)
  expect((await h.api('/projects/other/services', undefined, true)).status).toBe(403)
  expect(h.power).toHaveBeenCalledTimes(1)
  expect(h.calls).toHaveLength(4)
  expect((await h.api('/services/site/action', action, true)).status).toBe(403)
  expect(
    (await h.api('/services/site/autostart', { ...target, enabled: false }, true)).status,
  ).toBe(403)
  expect(h.writes).toEqual([])
})

it('checks the exact tuple against current installed declarations, rejects unsupported input and isolates failures', async () => {
  const h = await setup()
  const p = h.install('site', identity(target.unit, ['absent.service']))
  h.install('other')
  h.samples.push(here(target.unit))
  for (const patch of [
    { action: 'rebuild' },
    { action: 'enable' },
    { unit: '-f.service' },
    { unitScope: 'guest' },
    { unit: 'bad;service' },
  ])
    expect((await h.api('/services/site/action', { ...action, ...patch })).status).toBe(422)
  for (const patch of [{ machine: 'template' }, { unitScope: 'system' }, { unit: 'other.service' }])
    expect((await h.api('/services/site/action', { ...action, ...patch })).status).toBe(404)
  expect((await h.api('/services/site/action', { ...action, unit: 'absent.service' })).status).toBe(
    409,
  )
  expect((await h.api('/services/other/action', action)).status).toBe(404)
  expect((await h.api('/services/site/autostart', { ...target, enabled: 1 })).status).toBe(422)
  h.fail.read = true
  expect((await h.api('/services/site/action', action)).status).toBe(409)
  h.fail.read = false
  writeFileSync(join(p.root_path, 'project.identity.json'), '{}')
  expect((await h.api('/services/site/action', action)).status).toBe(404)
  expect(h.writes).toEqual([])
})

it('only changes the selected live unit and keeps autostart independent in both directions', async () => {
  const h = await setup()
  h.install('site', identity(target.unit, ['worker.service']))
  h.samples.push(here(target.unit), here('worker.service'))
  const change = async (action: string | boolean, state: string, autostart: boolean) => {
    const { status, data } = await (typeof action === 'boolean'
      ? h.api('/services/site/autostart', { ...target, enabled: action })
      : h.api('/services/site/action', { ...target, action }))
    expect(status).toBe(200)
    expect(data.projects[0].components).toMatchObject([
      { state, autostart },
      { state: 'running', autostart: true },
    ])
    return data.message
  }
  expect(await change('restart', 'running', true)).toContain('Current live release kept')
  await change(false, 'running', false)
  await change('stop', 'disabled', false)
  await change(true, 'stopped', true)
  await change('start', 'running', true)
  expect(h.writes).toEqual(
    ['restart', 'disable', 'stop', 'enable', 'start'].map((op) => [
      'systemctl',
      '--user',
      '--no-ask-password',
      op,
      target.unit,
    ]),
  )
})
it('uses the system manager only for explicitly scoped units and reports unconfirmed changes', async () => {
  const h = await setup()
  h.install('site', { service: { units: [{ unit: target.unit, scope: 'system' }] } })
  h.samples.push(remote('here', target.unit))
  h.fail.change = true
  const result = await h.api('/services/site/action', { ...action, unitScope: 'system' })
  expect(result.status).toBe(502)
  expect(result.data.detail).not.toContain('private')
  expect(h.writes).toEqual([
    ['sudo', '-n', 'systemctl', '--no-ask-password', 'restart', target.unit],
  ])
})

it('keeps environment and scope boundaries, deduplicates shared roles and leaves a URL-only test unmanaged', async () => {
  const h = await setup()
  h.install(
    'site',
    {
      services: { backend: target.unit, frontend: target.unit, manual_workers: ['custom.service'] },
    },
    {
      runtime: [host],
      environments: [
        { name: 'Live', tier: 'prod', id: 'live', machineKey: 'here', url: 'https://site.example' },
        { name: 'Test', tier: 'test', id: 'test', url: 'http://localhost:3040' },
      ],
    },
  )
  h.samples.push(here(target.unit), here('custom.service'))
  const { data } = await h.api('/projects/site/services')
  expect(data.projects[0]).toMatchObject({
    id: 'site:live',
    tier: 'live',
    machine: { id: 'here' },
    state: 'running',
    canControl: true,
  })
  expect(data.projects[0].components).toHaveLength(2)
  expect(data.projects[1]).toMatchObject({
    id: 'site:test',
    state: 'setup-needed',
    canControl: false,
  })
  expect(data.projects[1].components).toEqual([])
})
it.each([
  ['failed', 'failed'],
  ['activating', 'starting'],
  ['deactivating', 'stopping'],
  ['unknown', 'unknown'],
])('preserves %s states', async (active, state) => {
  const h = await setup()
  h.install('site', identity(target.unit))
  h.samples.push(here(target.unit, active))
  const { data } = await h.api()
  expect(data.projects[0].state).toBe(state)
  if (active !== 'failed') expect(data.canControl).toBe(false)
})
it('an unavailable or off physical host cannot be inspected or controlled', async () => {
  const h = await setup()
  h.install('site', identity(target.unit), { runtime: [{ ...host, machine: node }] })
  h.inventory.hosts[1].state = 'stopped'
  h.peers.add(node)
  h.reports.push({ project: 'site', machine: node, shown: 'late' } as ShownRow)
  await h.poll()
  expect((await h.api()).data.projects[0].state).toBe('machine-off')
  expect(
    (await h.api('/services/site/autostart', { ...target, machine: node, enabled: true })).status,
  ).toBe(409)
  expect(h.calls.some((c) => c[0] === 'ssh')).toBe(false)
  expect(h.power.mock.calls.flat().flat().join(' ')).not.toContain(node)
  expect(h.writes).toEqual([])
})
it('a successful command without a matching reading is not reported as confirmed', async () => {
  const h = await setup()
  h.install('site', identity(target.unit))
  h.samples.push(here(target.unit))
  h.fail.unchanged = true
  const result = await h.api('/services/site/autostart', { ...target, enabled: false })
  expect(result.data.message).toContain('unconfirmed')
  expect(result.data.projects[0].components[0].autostart).toBe(true)
})
it('a template or missing VM cannot inherit a local service with the same name', async () => {
  const h = await setup()
  h.install('site', identity(target.unit), { runtime: [guest(9000, 'template')] })
  h.samples.push(here(target.unit))
  expect((await h.api()).data.projects[0]).toMatchObject({ state: 'unknown', canControl: false })
  expect((await h.api('/services/site/action', action)).status).toBe(404)
  expect(
    (await h.api('/services/site/autostart', { ...target, machine: 'template', enabled: false }))
      .status,
  ).toBe(409)
  expect(h.writes).toEqual([])
})

it('reads the configured guest user manager only in the background, without granting an adapter', async () => {
  const h = await setup()
  h.install('site', {
    runtime: { deployment: { kind: 'proxmox', vmid: 150, user: 'app', uid: 1000 } },
    services: { backend: target.unit },
  })
  h.addGuest(guest(150, 'app'))
  h.samples.push({ ...here(target.unit), machine: 'app' })
  await h.poll()
  expect(h.calls.some((args) => args.includes('runuser') && args.includes('--user'))).toBe(true)
  expect((await h.api()).data.projects[0]).toMatchObject({ state: 'running', canControl: false })
  expect((await h.api('/services/site/action', { ...action, machine: 'app' })).status).toBe(409)
  expect(h.writes).toEqual([])
})

it('excludes transient internal session server and deploy units from discovered project services', async () => {
  const h = await setup()
  h.install('aico', identity('aico-web.service'))
  h.samples.push(
    here('aico-web.service'),
    { ...here('aico-tmux-server-e0af6ef8.service'), file: '' },
    { ...here('aico-deploy-b1edda038d7b.service'), file: '' },
  )
  const { data } = await h.api('/projects/aico/services')
  const units = data.projects.flatMap((p: { components: { unit?: string }[] }) =>
    p.components.map((c) => c.unit),
  )
  expect(units).toContain('aico-web.service')
  expect(units).not.toContain('aico-tmux-server-e0af6ef8.service')
  expect(units).not.toContain('aico-deploy-b1edda038d7b.service')
})

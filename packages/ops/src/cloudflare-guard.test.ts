import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { jobEnv, majorOf, parseRow } from '@aico/status'
import { afterEach, expect, it, vi } from 'vitest'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { backups } from './backups'
import { cloudflareGuard } from './cloudflare-guard'

const { baseline, tls } = settings
const day = '2026-12-12'
const start = Date.parse(`${day}T12:00:00Z`)
const after = (days: number) => new Date(start + days * 86_400_000).toISOString()
const fakeId = (n: number) => n.toString(16).padStart(32, '0')
const privateText = 'private-fixture-verification'
const spf = 'v=spf1 -all'
const dmarc = 'v=DMARC1; p=reject'
const pve = {
  tunnelId: '9483e71c-897d-42d3-8049-9fbcf516a917',
  hostname: 'pve.summitflow.dev',
  origin: {
    caPool: '/etc/pve/pve-root-ca.pem',
    originServerName: 'davion-gem',
    noTLSVerify: false,
  },
}
const stripped = 'discard-this-fixture'
const rootDirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of rootDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
type Rule = Record<string, object>
function policy(id: string) {
  return {
    id,
    name: 'Family',
    decision: 'allow',
    include: [] as Rule[],
    exclude: [] as Rule[],
    require: [] as Rule[],
  }
}
function record(
  i: number,
  type: string,
  name: string,
  content: string,
  proxied = false,
  priority?: number,
) {
  return { id: fakeId(i), type, name, content, ttl: 1, proxied, priority }
}
function fixture() {
  const names = Object.keys(baseline.proxiedCnames)
  const dns = Object.entries(baseline.proxiedCnames).map(([name, target], i) =>
    record(i, 'CNAME', name, target, true),
  )
  const zone = baseline.zone.name
  dns.push(
    record(24, 'TXT', zone, privateText),
    record(25, 'TXT', zone, spf),
    record(26, 'TXT', `_dmarc.${zone}`, dmarc),
    record(27, 'MX', zone, '.', false, 0),
  )
  const apps = baseline.apps.map((a) => ({
    id: a.id,
    type: a.type,
    name: a.domains[0],
    domain: a.domains[0],
    destinations: a.domains.map((uri) => ({ uri, type: 'public' })),
    policies: a.policies.map(policy),
  }))
  const tunnels = baseline.tunnels.map((id, i) => ({
    id,
    name: 'Remote',
    tun_type: 'cfd_tunnel',
    connections: 0,
    status: i % 2 === 0 ? 'inactive' : 'down',
    tunnel_secret: stripped,
  }))
  const configurations = tunnels.map((t) => ({
    tunnel_id: t.id,
    version: 1,
    config: {
      'warp-routing': {},
      ingress: [
        ...names
          .filter((n) =>
            baseline.proxiedCnames[n as keyof typeof baseline.proxiedCnames].startsWith(t.id),
          )
          .map((hostname) => ({
            hostname,
            service:
              hostname === pve.hostname
                ? 'https://localhost:8006'
                : settings.fleetTcp.includes(hostname)
                  ? 'tcp://localhost:123'
                  : 'http://localhost:80',
            originRequest: {
              ...(hostname === pve.hostname ? pve.origin : { noTLSVerify: true }),
              client_secret: stripped,
            },
          })),
        { hostname: undefined, service: 'http_status:404' },
      ],
    },
  }))
  return {
    zone: { ...baseline.zone, paused: false, type: 'full', name_servers: ['ns.example.org'] },
    dnssec: { status: 'active' },
    dns,
    apps,
    policies: baseline.policies.map((p) => policy(p.id)),
    groups: [] as ReturnType<typeof policy>[],
    tunnels,
    configurations,
    rdap: {
      ldhName: baseline.zone.name,
      status: [settings.domain.lock],
      events: [{ eventAction: 'expiration', eventDate: after(365) }],
    },
    tlsDays: 90,
    grantExpiry: after(1),
  }
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'cf-guard-'))
  rootDirs.push(root)
  const directory = join(root, 'cloudflare', 'managed')
  const data = fixture()
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const posts: { path: string; body: unknown }[] = []
  const env = { ...jobEnv(settings.job, start, 360, 'run-id'), AICO_WEB_URL: 'http://aico.invalid' }
  const h = {
    data,
    directory,
    posts,
    now: start,
    fail: '',
    short: '',
    postFailure: '',
    text: () => JSON.stringify([log.mock.calls, error.mock.calls, posts]),
    file: (path: string) => readFileSync(join(directory, path), 'utf8'),
    history: () => readdirSync(join(directory, 'history')).sort(),
    notices: () => posts.filter((p) => p.path === '/api/notices').map((p) => p.body),
    rows: () =>
      ((posts.findLast((p) => p.path === '/api/status/rows')?.body ?? []) as unknown[]).map(
        parseRow,
      ),
  }
  const api = (path: string) => {
    if (path.endsWith('/configurations'))
      return data.configurations.find((c) => path.includes(c.tunnel_id))
    if (path.includes('/cfd_tunnel')) return data.tunnels
    if (path.includes('/dns_records')) return data.dns
    if (path.endsWith('/dnssec')) return data.dnssec
    if (path.includes('/access/apps')) return data.apps
    if (path.includes('/access/policies')) return data.policies
    if (path.includes('/access/groups')) return data.groups
    if (path === `/zones/${baseline.zone.id}`) return data.zone
    throw new Error('Unexpected read')
  }
  const run = vi.fn(async (args: string[]) => {
    const [, , verb, , path] = args
    const ok = (out: string) => ({ out, code: 0, err: '' })
    const json = (body: object) =>
      ok(JSON.stringify({ success: true, errors: [], ...body, access_token: stripped }))
    if (h.fail === verb || (h.fail === 'zone' && path === `/zones/${baseline.zone.id}`))
      return { code: 1, out: '', err: stripped }
    if (verb === 'status')
      return ok(
        `scopes: dns.read zone.read\naccount: ${baseline.account}\naccess token expires: ${data.grantExpiry}\nignored: ${stripped}`,
      )
    if (verb === 'zones') return json({ zones: [baseline.zone] })
    if (h.fail.startsWith('/') && path.includes(h.fail))
      return ok(JSON.stringify({ success: false, errors: [{ code: 403, message: stripped }] }))
    const result = api(path)
    const count = Array.isArray(result) ? result.length : 0
    const total_count = h.short && path.includes(h.short) ? count + 1 : count
    return json({ result, result_info: { page: 1, count, total_count } })
  })
  const certificate = vi.fn(async (host: string) => {
    if (h.fail === host) throw new Error(stripped)
    return { host, validFrom: after(-30), validTo: after(data.tlsDays), fingerprint: 'AA:BB' }
  })
  const http: typeof fetch = async (url, request) => {
    if (String(url) === settings.rdapUrl)
      return Response.json(data.rdap, { status: h.fail === 'rdap' ? 503 : 200 })
    const { origin, pathname } = new URL(String(url))
    if (origin !== env.AICO_WEB_URL || request?.method !== 'POST')
      throw new Error('Unexpected HTTP request')
    posts.push({ path: pathname, body: JSON.parse(String(request.body)) })
    return Response.json({}, { status: h.postFailure === pathname ? 500 : 200 })
  }
  const invoke = async (...args: string[]) => {
    const code = await cloudflareGuard(args, env, {
      directory,
      run,
      certificate,
      http,
      now: () => new Date(h.now),
    })
    return { code, output: String(log.mock.calls.at(-1)?.[0] ?? '') }
  }
  const check = (...args: string[]) => invoke('run', '--scheduled', '--json', ...args)
  return Object.assign(h, { invoke, check, run, certificate })
}

it('routes the CLI and refuses an invalid flag before reading or writing', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await backups(['cloudflare', '--help'])).toBe(0)
  expect(log.mock.calls[0][0]).toContain('cloudflare verify-rollback')
  await expect(backups(['cloudflare', 'run', '--dryrun'])).rejects.toMatchObject({ code: 2 })
})

it('reads only Cloudflare metadata, never origins, and a dry run does not create a directory or post', async () => {
  const h = harness()
  const result = await h.check('--dry-run')
  expect(JSON.parse(result.output)).toEqual({
    dryRun: true,
    complete: true,
    unavailable: [],
    findings: [],
  })
  expect(h.posts).toEqual([])
  expect(existsSync(h.directory)).toBe(false)
  expect(h.certificate.mock.calls.map(([host]) => host)).toEqual(tls.hosts)
  expect(h.run.mock.calls.filter(([a]) => a[4]?.endsWith('/configurations'))).toHaveLength(10)
  for (const [args] of h.run.mock.calls) {
    expect(args.slice(0, 2)).toEqual(['st', 'cloudflare'])
    if (!['status', 'zones'].includes(args[2])) expect(args.slice(2, 4)).toEqual(['api', 'GET'])
  }
  expect((await h.invoke('status')).output).toContain('No complete Cloudflare backup')
  expect(existsSync(h.directory)).toBe(false)
})

it('keeps a complete private daily backup, ignores powered-off tunnels and strips nested secrets', async () => {
  const h = harness()
  mkdirSync(dirname(h.directory))
  chmodSync(dirname(h.directory), 0o755)
  Object.assign(h.data.apps[0], { client_secret: stripped, api_token: stripped })
  Object.assign(h.data.policies[0], { name: `Bearer ${stripped}` })
  Object.assign(h.data.dns[0], { comment: stripped })
  const opaque = createHash('sha256').update(stripped).digest('hex')
  h.data.dns.push(record(50, 'TXT', baseline.zone.name, opaque))
  h.data.dns.push(record(51, 'TXT', baseline.zone.name, `client_secret=${stripped}`))
  Object.assign(h.data.configurations[0].config.ingress[0], { path: `?token=${stripped}` })
  expect((await h.invoke('run', '--scheduled')).code).toBe(0)
  expect(h.posts.map((p) => p.path)).toEqual(['/api/status/rows'])
  expect(h.rows()).toMatchObject([
    {
      id: 'davion-sidarli/cloudflare-backup',
      kind: 'backup',
      state: 'ok',
      project: 'aico',
      run_by: 'jobs/cloudflare-guard',
    },
    { id: 'davion-sidarli/cloudflare-drift', kind: 'check', state: 'ok', project: 'aico' },
  ])
  const latest = h.file('latest.json')
  expect(latest).toContain(privateText)
  expect(latest).not.toContain(opaque)
  expect(latest).not.toMatch(/connections|inactive|"down"/)
  expect(h.history()).toEqual([`${day}.json`])
  for (const dir of ['..', '', 'history'])
    expect(statSync(join(h.directory, dir)).mode & 0o777).toBe(0o700)
  for (const file of ['latest.json', 'state.json', 'state.json.lock', `history/${day}.json`]) {
    expect(statSync(join(h.directory, file)).mode & 0o777).toBe(0o600)
    expect(h.file(file)).not.toContain(stripped)
  }
  h.now += 3600000
  h.data.grantExpiry = after(2)
  h.data.tunnels[0].status = 'healthy'
  h.data.tunnels[0].connections = 4
  await h.check()
  expect(h.history()).toHaveLength(1)
  expect(h.file(`history/${day}.json`)).toBe(latest)
  h.now += 86_400_000
  await h.check()
  expect(h.history()).toEqual([`${day}.json`, '2026-12-13.json'])
  const info = JSON.parse((await h.invoke('status', '--json')).output)
  expect(info.lastGood).toMatchObject({ dns: 29, apps: 14, tunnels: 10 })
  expect(info.checks).toEqual(settings.checks)
  expect(h.notices()).toHaveLength(0)
  expect(h.text()).not.toContain(stripped)
  expect(h.text()).not.toContain(privateText)
})

it('backs up TXT, null MX, CAA, SRV and NS quietly and reports only record labels for rollback', async () => {
  const h = harness()
  const noMail = h.data.dns.splice(-3)
  await h.check()
  const dkim = 'v=DKIM1; p=test-public-key'
  const zone = baseline.zone.name
  h.data.dns.push(
    ...noMail,
    record(28, 'TXT', `a._domainkey.${zone}`, dkim),
    record(29, 'CAA', zone, '0 issue "example.org"'),
    record(30, 'SRV', `_service.${zone}`, '1 0 8080 service.example.org'),
    record(31, 'NS', `sub.${zone}`, 'ns.example.org'),
  )
  await h.check()
  expect(h.history()).toHaveLength(2)
  expect(h.history()[0]).toMatch(/^2026-12-12-[a-f0-9]{8}\.json$/)
  await h.check()
  expect(h.history()).toHaveLength(2)
  expect(h.rows().map((r) => r.state)).toEqual(['ok', 'ok'])
  expect(h.notices()).toEqual([])
  const path = join(h.directory, 'history', `${day}.json`)
  const verify = () => h.invoke('verify-rollback', '--snapshot', path, '--json')
  const result = await verify()
  expect(await verify()).toEqual(result)
  const plan = JSON.parse(result.output)
  expect(plan.verified).toBe(true)
  expect(plan.changes).toHaveLength(7)
  expect(plan.changes).toContainEqual({ action: 'remove', resource: `TXT ${zone}` })
  expect(JSON.parse((await h.invoke('verify-rollback', '--json')).output).changes).toEqual([])
  await h.invoke('verify-rollback', '--snapshot', path)
  await h.invoke('status')
  h.data.zone.paused = true
  await h.invoke('run')
  expect(h.notices()).toHaveLength(1)
  for (const value of [privateText, spf, dmarc, dkim]) {
    expect(h.file('latest.json')).toContain(value)
    expect(h.file('state.json')).not.toContain(value)
    expect(h.text()).not.toContain(value)
  }
})

it('keeps the 27-record no-mail baseline quiet and TXT values private', async () => {
  const h = harness()
  await h.check()
  const latest = JSON.parse(h.file('latest.json'))
  expect(latest.data.dns).toHaveLength(27)
  expect(latest.data.dns).toContainEqual(
    expect.objectContaining({
      type: 'MX',
      name: baseline.zone.name,
      content: '.',
      priority: 0,
    }),
  )
  expect(h.rows().map((r) => r.state)).toEqual(['ok', 'ok'])
  expect(h.notices()).toEqual([])
  await h.invoke('status', '--json')
  await h.invoke('verify-rollback', '--json')
  for (const value of [privateText, spf, dmarc]) {
    expect(h.file('latest.json')).toContain(value)
    expect(h.file('state.json')).not.toContain(value)
    expect(h.text()).not.toContain(value)
  }
})

it('allows tightening but flags reattaching the detached service policy to any of the seven apps', async () => {
  const h = harness()
  const shared = 'e828d8b2-d468-48a5-9153-1d738b3a07b6'
  expect(h.data.apps).toHaveLength(14)
  expect(h.data.policies).toHaveLength(26)
  expect(h.data.policies.some((p) => p.id === shared)).toBe(true)
  expect(h.data.apps.flatMap((a) => a.policies).some((p) => p.id === shared)).toBe(false)
  const apps = h.data.apps.filter((a) =>
    ['aico', 'app', 'browser', 'neri', 'bb', 'mf', 'port'].includes(a.domain.split('.')[0]),
  )
  expect(apps).toHaveLength(7)
  apps[0].policies.pop()
  await h.check()
  expect(h.notices()).toEqual([])
  for (const app of apps) app.policies.push({ ...policy(shared), decision: 'non_identity' })
  await h.check()
  expect(h.rows()[1].state).toBe('failed')
  expect(h.notices()).toEqual([
    expect.objectContaining({
      key: 'cloudflare-drift:policy-link',
      interrupt: 'security',
      severity: 'critical',
    }),
  ])
  for (const app of apps)
    expect(h.notices()[0]).toMatchObject({ body: expect.stringContaining(app.name) })
})

it.each([
  'caPool',
  'originServerName',
  'noTLSVerify',
  'missing CA',
  'missing name',
  'missing rule',
  'HTTP',
])('backs up PVE origin TLS, detects a weakened %s and diffs it offline', async (change) => {
  const h = harness()
  await h.check()
  expect(h.notices()).toEqual([])
  const current = JSON.parse(h.file('latest.json'))
  const index = h.data.configurations.findIndex((c) => c.tunnel_id === pve.tunnelId)
  const config = h.data.configurations[index].config
  const rule = config.ingress.find((i) => i.hostname === pve.hostname)
  if (!rule?.hostname) throw new Error('Missing PVE fixture')
  const saved = current.data.configurations[index]
  expect(saved.tunnel_id).toBe(pve.tunnelId)
  expect(saved.config.ingress).toContainEqual(
    expect.objectContaining({ hostname: pve.hostname, originRequest: pve.origin }),
  )
  if (change === 'missing rule') config.ingress.splice(config.ingress.indexOf(rule), 1)
  else if (change === 'missing CA') Reflect.deleteProperty(rule.originRequest, 'caPool')
  else if (change === 'missing name') Reflect.deleteProperty(rule.originRequest, 'originServerName')
  else if (change === 'HTTP') rule.service = 'http://localhost:8006'
  else Object.assign(rule.originRequest, { [change]: change === 'noTLSVerify' ? true : 'changed' })
  await h.check()
  expect(h.rows().map((r) => r.state)).toEqual(['ok', 'failed'])
  expect(h.notices()).toEqual([
    expect.objectContaining({
      key: 'cloudflare-drift:origin-tls',
      interrupt: 'security',
      severity: 'critical',
      body: expect.stringContaining(pve.hostname),
    }),
  ])
  const target = join(h.directory, 'history', `${day}.json`)
  const plan = await h.invoke('verify-rollback', '--snapshot', target, '--json')
  expect(JSON.parse(plan.output)).toMatchObject({
    verified: true,
    changes: [{ action: 'update', resource: `configurations ${pve.tunnelId}` }],
  })
})

it.each([
  ['grant', 'grant', 'status'],
  ['zones', 'zones', 'zones'],
  ['zone', 'zone', 'zone'],
  ['DNSSEC', 'dnssec', '/dnssec'],
  ['policies', 'policies', '/access/policies'],
  ['groups', 'groups', '/access/groups'],
  ['tunnels', 'tunnels', '/cfd_tunnel'],
  ['403', 'apps', '/access/apps'],
  ['503', 'rdap', 'rdap'],
  ['TLS', 'tls', tls.hosts[0]],
  ['tunnel config', 'configurations', '/configurations'],
  ['truncated', 'dns', '/dns_records'],
  ['missing policies', 'apps', ''],
  ['missing RDAP status', 'rdap', ''],
])('preserves last good and open alerts on a partial read (%s)', async (reason, scope, failure) => {
  const h = harness()
  h.data.zone.paused = true
  await h.check()
  const latest = h.file('latest.json')
  const state = JSON.parse(h.file('state.json'))
  expect(state.active).toEqual(['zone'])
  h.posts.length = 0
  h.now += 3600_000
  h.data.zone.paused = false
  h.data.dnssec.status = 'disabled'
  if (reason === 'truncated') h.short = failure
  else if (reason === 'missing policies') Reflect.deleteProperty(h.data.apps[0], 'policies')
  else if (reason === 'missing RDAP status') Reflect.deleteProperty(h.data.rdap, 'status')
  else h.fail = failure
  const result = await h.check()
  expect(result.code).toBe(0)
  expect(JSON.parse(result.output)).toMatchObject({
    complete: false,
    findings: null,
    unavailable: scope === 'tunnels' ? ['configurations', 'tunnels'] : [scope],
  })
  const external = scope === 'tls' || scope === 'rdap'
  const [backup, drift] = h.rows()
  expect(backup).toMatchObject({
    id: 'davion-sidarli/cloudflare-backup',
    state: external ? 'warn' : 'failed',
  })
  expect(majorOf({ ...backup, shown: backup.state }, new Map())).toBe(external ? null : 'data-risk')
  expect(drift.state).toBe('warn')
  expect(h.posts.map((p) => p.path)).toEqual(['/api/status/rows'])
  expect(h.file('latest.json')).toBe(latest)
  expect(h.history()).toHaveLength(1)
  const partial = JSON.parse(h.file('state.json'))
  expect(partial.active).toEqual(['zone'])
  expect(partial.scopes[scope]).toEqual(state.scopes[scope])
  const available = scope === 'zone' ? 'dns' : 'zone'
  expect(partial.scopes[available].at).not.toBe(state.scopes[available].at)
  expect(h.text()).not.toContain(stripped)
})

it('alerts by category only for confirmed critical drift and resolves each key on a clean read', async () => {
  const h = harness()
  const d = h.data
  const newHost = 'outside.example.org'
  d.dns.push(
    record(40, 'A', newHost, '192.0.2.1'),
    record(41, 'AAAA', newHost, '2001:db8::1', true),
  )
  d.apps[1].policies = []
  d.apps[0].policies[0].decision = 'bypass'
  d.policies[0].include.push({ email: { email: 'unexpected@example.org' } })
  d.groups.push({
    ...policy(fakeId(1)),
    require: [{ service_token: { token_id: fakeId(2) } }],
    exclude: [{ geo: { country_code: 'US' } }],
  })
  d.zone.paused = true
  d.dnssec.status = 'pending'
  d.rdap.status = ['active']
  d.tlsDays = 14
  d.rdap.events[0].eventDate = after(30)
  const categories = [
    'public',
    'dns',
    'unproxied',
    'bypass',
    'empty',
    'broad',
    'email',
    'token',
    'dnssec',
    'zone',
    'tls',
    'domain',
    'lock',
  ].sort()
  const keys = categories.map((c) => `cloudflare-drift:${c}`)
  await h.check()
  expect(h.rows().map((r) => r.state)).toEqual(['ok', 'failed'])
  expect(h.notices()).toHaveLength(keys.length)
  for (const key of keys)
    expect(h.notices()).toContainEqual(
      expect.objectContaining({
        v: 1,
        key,
        kind: 'alert',
        source: 'aico',
        interrupt: 'security',
        severity: 'critical',
        cooldown: 21600,
        title: expect.any(String),
        body: expect.any(String),
      }),
    )
  expect(h.text()).not.toContain('unexpected@example.org')
  expect(JSON.parse(h.file('state.json')).active).toEqual(categories)
  h.posts.length = 0
  Object.assign(d, fixture())
  await h.check()
  expect(h.notices()).toEqual([])
  expect(h.posts.filter((p) => p.path === '/api/notices/resolve').map((p) => p.body)).toEqual(
    keys.map((key) => ({ key, source: 'aico', text: expect.any(String) })),
  )
  expect(JSON.parse(h.file('state.json')).active).toEqual([])
  expect(h.rows().map((r) => r.state)).toEqual(['ok', 'ok'])
  h.posts.length = 0
  await h.check()
  expect(h.posts.map((p) => p.path)).toEqual(['/api/status/rows'])
})

it('rejects broad policy and group selectors in every rule list, while a host IP stays narrow', async () => {
  const h = harness()
  const p = h.data.policies[0]
  p.include.push({ ip: { ip: '192.0.2.1/32' } }, { ip: { ip: '2001:db8::1/128' } })
  await h.check()
  expect(h.notices()).toHaveLength(0)
  const broad: Rule[] = [
    { everyone: {} },
    { email_domain: { domain: 'example.org' } },
    { any_valid_service_token: {} },
    { ip: { ip: '0.0.0.0/0' } },
    { ip: { ip: '::/0' } },
    { geo: { country_code: 'US' } },
  ]
  for (const [i, r] of broad.entries()) {
    h.data.groups = [{ ...policy(fakeId(60)), require: i % 2 === 0 ? [r] : [] }]
    p.exclude = i % 2 ? [r] : []
    const { output } = await h.check('--dry-run')
    expect(JSON.parse(output).findings).toEqual([
      { category: 'broad', critical: true, detail: expect.any(String) },
    ])
  }
})

it('checks each ingress hostname, Access paths and changed DNS targets even with a healthy proxy', async () => {
  const h = harness()
  const d = h.data
  d.zone.status = 'pending'
  d.dns[1].content = 'changed.example.org'
  d.apps[0].destinations[0].uri += '/only'
  const tcp = d.configurations
    .flatMap((c) => c.config.ingress)
    .find((i) => i.service.startsWith('tcp:'))
  if (!tcp?.hostname) throw new Error('Missing Fleet fixture')
  tcp.service = 'https://localhost:443'
  d.configurations[0].config.ingress.push({
    ...tcp,
    hostname: 'extra.example.org',
    service: 'http://localhost:8080',
  })
  await h.check()
  expect(h.notices()).toContainEqual(
    expect.objectContaining({ key: 'cloudflare-drift:dns', body: d.dns[1].name }),
  )
  expect(h.notices()).toContainEqual(expect.objectContaining({ key: 'cloudflare-drift:zone' }))
  for (const name of [tcp.hostname, d.apps[0].domain, 'extra.example.org'])
    expect(h.notices()).toContainEqual(
      expect.objectContaining({
        key: 'cloudflare-drift:public',
        body: expect.stringContaining(String(name)),
      }),
    )
})

it('keeps certificate and domain warnings in Status until the critical thresholds', async () => {
  const h = harness()
  h.data.tlsDays = 21
  h.data.rdap.events[0].eventDate = after(60)
  await h.check()
  expect(h.notices()).toEqual([])
  expect(h.rows()[1].state).toBe('warn')
  expect(h.rows()[1].meaning).toContain('expires')
  h.data.tlsDays = 22
  h.data.rdap.events[0].eventDate = after(61)
  await h.check()
  expect(h.rows()[1].state).toBe('ok')
})

it('keeps failed resolutions pending and never claims a failed post was delivered', async () => {
  const h = harness()
  h.data.dnssec.status = 'disabled'
  await h.check()
  h.data.dnssec.status = 'active'
  h.postFailure = '/api/notices/resolve'
  expect((await h.check()).code).toBe(1)
  expect(JSON.parse(h.file('state.json')).active).toEqual(['dnssec'])
  h.postFailure = ''
  await h.check()
  expect(JSON.parse(h.file('state.json')).active).toEqual([])
})

it('verifies offline, with no effects, and rejects tampering, incomplete data and unsafe rehashed input', async () => {
  const h = harness()
  await h.check()
  const latest = h.file('latest.json')
  const state = h.file('state.json')
  const snapshot = join(h.directory, 'other.json')
  h.run.mockClear()
  h.certificate.mockClear()
  h.posts.length = 0
  const verify = async (expected: number) => {
    const result = await h.invoke('verify-rollback', '--snapshot', snapshot, '--json')
    expect(result.code).toBe(expected)
    expect(JSON.parse(result.output).verified).toBe(expected === 0)
  }
  writeFileSync(snapshot, latest, { mode: 0o600 })
  await verify(0)
  writeFileSync(snapshot, latest.replace(privateText, 'tampered'))
  await verify(1)
  writeFileSync(snapshot, privateText)
  await verify(1)
  for (const change of ['version', 'missing', 'config', 'field', 'value', 'tls', 'empty']) {
    const body = JSON.parse(latest)
    Reflect.deleteProperty(body, 'sha256')
    if (change === 'version') body.version++
    if (change === 'missing') Reflect.deleteProperty(body.data, 'groups')
    if (change === 'config') body.data.configurations.pop()
    if (change === 'field') body.data.apps[0].client_secret = stripped
    if (change === 'value') body.data.tunnels[0].name = `Bearer ${stripped}`
    if (change === 'tls') body.data.tls.pop()
    if (change === 'empty') body.data.zone = {}
    body.sha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    writeFileSync(snapshot, JSON.stringify(body))
    await verify(1)
  }
  expect(h.run).not.toHaveBeenCalled()
  expect(h.certificate).not.toHaveBeenCalled()
  expect(h.posts).toEqual([])
  expect(h.file('latest.json')).toBe(latest)
  expect(h.file('state.json')).toBe(state)
  expect(h.text()).not.toContain(privateText)
  expect(h.text()).not.toContain(stripped)
})

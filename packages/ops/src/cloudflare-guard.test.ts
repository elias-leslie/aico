import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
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
import type { ConnectionOptions, TLSSocket } from 'node:tls'
import { jobEnv, majorOf, parseRow } from '@aico/status'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { backups } from './backups'
import { cloudflareGuard, isGlobalIp } from './cloudflare-guard'

const { baseline, tls } = settings
const splitHost = 'aico.summitflow.dev'
const loopback = { address: '127.0.0.1', family: 4 }
const publicV4 = { address: '1.1.1.1', family: 4 }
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
const fleet = baseline.fleetRoute
const fleetPolicy = baseline.apps.find((a) => a.id === fleet.appId)?.policies[0]
const testToken = fakeId(55)
beforeAll(() => {
  const entry = baseline.policies.find((p) => p.id === fleetPolicy)
  if (!entry) throw new Error('Missing Fleet policy')
  const original = entry.memberHashes
  entry.memberHashes = [
    createHash('sha256')
      .update('service_token:' + testToken)
      .digest('hex'),
  ]
  return () => {
    entry.memberHashes = original
  }
})
function policy(id: string) {
  const decision = baseline.policies.find((p) => p.id === id)?.decision ?? 'allow'
  return {
    id,
    name: 'Family',
    decision,
    include: (id === fleetPolicy ? [{ service_token: { token_id: testToken } }] : []) as Rule[],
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
          .flatMap((hostname) => {
            const originRequest = {
              ...(hostname === pve.hostname ? pve.origin : { noTLSVerify: true }),
              client_secret: stripped,
            }
            if (hostname === fleet.hostname)
              return fleet.ingress.map((route) => ({ hostname, ...route, originRequest }))
            if (hostname === baseline.phoneRoute.hostname)
              return [{ ...baseline.phoneRoute, originRequest }]
            const service =
              hostname === pve.hostname
                ? 'https://localhost:8006'
                : settings.fleetTcp.includes(hostname)
                  ? 'tcp://localhost:123'
                  : 'http://localhost:80'
            return [{ hostname, service, originRequest }]
          }),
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
  const lookup = vi.fn(async (_host: string) => [
    publicV4,
    { address: '2606:4700::1111', family: 6 },
  ])
  const connect = vi.fn(({ servername }: ConnectionOptions) => {
    if (h.fail === servername) throw new Error(stripped)
    const socket = new EventEmitter() as TLSSocket
    Object.assign(socket, {
      authorized: true,
      setTimeout() {},
      destroy() {},
      getPeerCertificate: () => ({
        valid_from: after(-30),
        valid_to: after(data.tlsDays),
        fingerprint256: 'AA:BB',
      }),
    })
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })
  const doh = vi.fn((_url: URL, _request?: RequestInit) => Response.json({ Status: 0 }))
  const http: typeof fetch = async (url, request) => {
    if (String(url) === settings.rdapUrl)
      return Response.json(data.rdap, { status: h.fail === 'rdap' ? 503 : 200 })
    const parsed = new URL(String(url))
    const { origin, pathname } = parsed
    if (origin + pathname === tls.dohUrl) return doh(parsed, request)
    if (origin !== env.AICO_WEB_URL || request?.method !== 'POST')
      throw new Error('Unexpected HTTP request')
    posts.push({ path: pathname, body: JSON.parse(String(request.body)) })
    return Response.json({}, { status: h.postFailure === pathname ? 500 : 200 })
  }
  const invoke = async (...args: string[]) => {
    const code = await cloudflareGuard(args, env, {
      directory,
      run,
      lookup,
      connect,
      http,
      now: () => new Date(h.now),
    })
    return { code, output: String(log.mock.calls.at(-1)?.[0] ?? '') }
  }
  const check = (...args: string[]) => invoke('run', '--scheduled', '--json', ...args)
  return Object.assign(h, { invoke, check, run, lookup, connect, doh })
}

it('routes the CLI and refuses an invalid flag before reading or writing', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await backups(['cloudflare', '--help'])).toBe(0)
  expect(log.mock.calls[0][0]).toContain('cloudflare verify-rollback')
  await expect(backups(['cloudflare', 'run', '--dryrun'])).rejects.toMatchObject({ code: 2 })
})

it('allows only global edge addresses, including mapped IPv4 in dotted and hex notation', () => {
  const global = [
    '1.1.1.1',
    '100.63.255.255',
    '100.128.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '198.17.255.255',
    '198.20.0.0',
    '223.255.255.255',
    '2606:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '0:0:0:0:0:FFFF:808:808',
  ]
  const other = [
    'localhost',
    '127.1',
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.0',
    '100.127.255.255',
    '127.255.255.255',
    '169.254.1.1',
    '172.16.0.0',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.0',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.0',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:10.0.0.1',
    '::FFFF:7f00:1',
    '::ffff:c0a8:1',
    '64:ff9b::7f00:1',
    '100::1',
    '2001:2::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '3ffe::1',
    '3fff:fff::1',
    '4000::1',
    'fc00::1',
    'fdff::1',
    'fe80::1%lo',
    'febf::1',
    'ff02::1',
  ]
  for (const address of global) expect(isGlobalIp(address), address).toBe(true)
  for (const address of other) expect(isGlobalIp(address), address).toBe(false)
})

it('connects to the first public address with the original SNI and skips DoH for global DNS', async () => {
  const h = harness()
  expect((await h.check('--dry-run')).code).toBe(0)
  expect(h.lookup).toHaveBeenCalledWith(tls.hosts[0], { all: true })
  expect(h.doh).not.toHaveBeenCalled()
  expect(h.connect).toHaveBeenCalledWith({
    host: '1.1.1.1',
    port: tls.port,
    servername: tls.hosts[0],
    rejectUnauthorized: false,
  })
})

it('resolves split DNS over HTTPS and pins the first global A answer with the original SNI', async () => {
  const h = harness()
  h.lookup.mockImplementation(async (host) => (host === splitHost ? [loopback] : [publicV4]))
  h.doh.mockImplementation(() =>
    Response.json({
      Status: 0,
      Answer: [
        { type: 5, data: '8.8.8.8' },
        { type: 1, data: '10.0.0.1' },
        { type: 1, data: '104.21.1.2' },
        { type: 1, data: '104.21.1.3' },
      ],
    }),
  )
  expect(JSON.parse((await h.check('--dry-run')).output).complete).toBe(true)
  expect(h.doh).toHaveBeenCalledTimes(1)
  const [url, request] = h.doh.mock.calls[0]
  expect(url.href).toBe(`https://cloudflare-dns.com/dns-query?name=${splitHost}&type=A`)
  expect(request).toMatchObject({
    headers: { accept: 'application/dns-json' },
    signal: expect.any(AbortSignal),
  })
  expect(h.connect).toHaveBeenCalledWith({
    host: '104.21.1.2',
    port: tls.port,
    servername: splitHost,
    rejectUnauthorized: false,
  })
})

it('discards mixed local answers and falls back to AAAA when no global A answer exists', async () => {
  const h = harness()
  h.lookup.mockImplementation(async (host) =>
    host === splitHost ? [publicV4, loopback] : [publicV4],
  )
  h.doh.mockImplementation((url) => {
    const record =
      url.searchParams.get('type') === 'A'
        ? { type: 1, data: '192.168.0.1' }
        : { type: 28, data: '2606:4700::1111' }
    return Response.json({ Status: 0, Answer: [record] })
  })
  expect(JSON.parse((await h.check('--dry-run')).output).complete).toBe(true)
  expect(h.doh.mock.calls.map(([url]) => url.searchParams.get('type'))).toEqual(['A', 'AAAA'])
  expect(h.connect).toHaveBeenCalledWith(
    expect.objectContaining({ host: '2606:4700::1111', servername: splitHost }),
  )
})

it.each(['non-global answers', 'empty answers', 'DNS failure', 'HTTP failure'])(
  'skips TLS and preserves the last good snapshot on DoH %s',
  async (reason) => {
    const h = harness()
    await h.check()
    const latest = h.file('latest.json')
    const cached = JSON.parse(h.file('state.json')).scopes.tls
    h.now += 3600_000
    h.connect.mockClear()
    h.lookup.mockResolvedValue([loopback])
    h.doh.mockImplementation(() => {
      if (reason === 'empty answers') return Response.json({ Status: 0 })
      const Answer =
        reason === 'non-global answers'
          ? [
              { type: 1, data: '10.0.0.1' },
              { type: 1, data: '127.0.0.1' },
              { type: 1, data: '100.64.0.1' },
              { type: 1, data: '169.254.1.1' },
              { type: 28, data: '::1' },
              { type: 28, data: 'fd00::1' },
              { type: 28, data: 'fe80::1' },
              { type: 28, data: '::ffff:192.168.0.1' },
            ]
          : [{ type: 1, data: '1.1.1.1' }]
      return Response.json(
        { Status: reason === 'DNS failure' ? 3 : 0, Answer },
        { status: reason === 'HTTP failure' ? 503 : 200 },
      )
    })
    expect(JSON.parse((await h.check()).output)).toMatchObject({
      complete: false,
      findings: null,
      unavailable: ['tls'],
    })
    expect(h.doh).toHaveBeenCalled()
    expect(h.connect).not.toHaveBeenCalled()
    expect(h.file('latest.json')).toBe(latest)
    expect(JSON.parse(h.file('state.json')).scopes.tls).toEqual(cached)
    expect(h.notices()).toEqual([])
  },
)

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
  expect(h.connect.mock.calls.map(([options]) => options.servername)).toEqual(tls.hosts)
  expect(h.run.mock.calls.filter(([a]) => a[4]?.endsWith('/configurations'))).toHaveLength(
    baseline.tunnels.length,
  )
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
  expect(info.lastGood).toMatchObject({
    dns: Object.keys(baseline.proxiedCnames).length + 6,
    apps: 15,
    tunnels: baseline.tunnels.length,
  })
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

it('keeps the no-mail baseline quiet and TXT values private', async () => {
  const h = harness()
  await h.check()
  const latest = JSON.parse(h.file('latest.json'))
  expect(latest.data.dns).toHaveLength(Object.keys(baseline.proxiedCnames).length + 4)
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

const launcher = 'summitflow.cloudflareaccess.com'
it('keeps the shared site and machine transport without a personal guest browser app', () => {
  const browser = 'collab-nate-mbp.summitflow.dev'
  const fleet = 'fleet-nate-mbp.summitflow.dev'
  const hunt = 'fleet-hunt-mac.summitflow.dev'
  expect(settings.fleetTcp).toContain(hunt)
  expect(baseline.tunnels).toContain(baseline.proxiedCnames[hunt].split('.')[0])
  expect(settings.tls.hosts).not.toContain(browser)
  expect(baseline.apps.flatMap((a) => a.domains)).not.toContain(browser)
  expect(Object.keys(baseline.proxiedCnames)).not.toContain(browser)
  expect(settings.fleetTcp).toContain(fleet)
  expect(baseline.proxiedCnames[fleet]).toMatch(/\.cfargotunnel\.com$/)
  expect(settings.tls.hosts).toContain('aico.summitflow.dev')
})

it('reads the previous TLS inventory from cache and history after retiring a hostname', async () => {
  const h = harness()
  const retired = 'collab-nate-mbp.summitflow.dev'
  const index = tls.hosts.indexOf('dadbot.summitflow.dev')
  tls.hosts.splice(index, 0, retired)
  try {
    await h.check()
  } finally {
    tls.hosts.splice(index, 1)
  }
  expect(JSON.parse((await h.invoke('status', '--json')).output).lastGood).toBeTruthy()
  h.connect.mockClear()
  expect(JSON.parse((await h.check()).output).complete).toBe(true)
  expect(h.connect.mock.calls.map(([options]) => options.servername)).toEqual(tls.hosts)
  const path = join(h.directory, 'history', `${day}.json`)
  expect((await h.invoke('verify-rollback', '--snapshot', path, '--json')).code).toBe(0)
})

it('accepts the Access apps and policy links with the owner-only launcher and PVE', async () => {
  const h = harness()
  expect(h.data.apps).toHaveLength(15)
  expect(h.data.apps.flatMap((a) => a.policies)).toHaveLength(19)
  const owner = [{ id: '684f0454-c12f-46b4-89fa-719162ac034f' }]
  expect(h.data.apps.find((a) => a.type === 'app_launcher')).toMatchObject({
    id: '30faf930-4a04-4520-bde5-98094c45ca38',
    domain: launcher,
    policies: owner,
  })
  expect(h.data.apps.find((a) => a.domain === pve.hostname)?.policies).toMatchObject(owner)
  expect(JSON.parse((await h.check()).output).findings).toEqual([])
  expect(h.notices()).toEqual([])
})

it('backs up only the allowed MFA fields and shows the app change in rollback without drift', async () => {
  const h = harness()
  await h.check()
  const app = h.data.apps.find((a) => a.type === 'app_launcher')
  if (!app) throw new Error('Missing launcher')
  const mfa = {
    mfa_disabled: false,
    allowed_authenticators: ['security_key'],
    session_duration: '12h',
  }
  Object.assign(app, { mfa_config: { ...mfa, client_secret: stripped } })
  expect(JSON.parse((await h.check()).output).findings).toEqual([])
  const latest = JSON.parse(h.file('latest.json'))
  expect(latest.data.apps.find((a: { id: string }) => a.id === app.id).mfa_config).toEqual(mfa)
  expect(h.notices()).toEqual([])
  const path = join(h.directory, 'history', `${day}.json`)
  const result = await h.invoke('verify-rollback', '--snapshot', path, '--json')
  expect(JSON.parse(result.output).changes).toEqual([
    { action: 'update', resource: `apps ${app.name}` },
  ])
})

it('flags an unknown Access app ID even when the name and policies match an approved app', async () => {
  const h = harness()
  const approved = h.data.apps[0]
  h.data.apps.push({ ...approved, id: fakeId(99) })
  expect(JSON.parse((await h.check()).output).findings).toEqual([
    { category: 'app', detail: approved.name, critical: true },
  ])
  expect(h.notices()).toEqual([
    expect.objectContaining({ key: 'cloudflare-drift:app', severity: 'critical' }),
  ])
})

it('flags an existing service app extended to a path on an already protected host', async () => {
  const h = harness()
  const app = h.data.apps.find((a) => a.domain === baseline.phoneRoute.hostname)
  if (!app) throw new Error('Missing phone app')
  app.destinations.push({ type: 'public', uri: splitHost + '/api' })
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    { category: 'app-scope', detail: app.name, critical: true },
  ])
})

it.each([launcher, pve.hostname])('flags an extra policy linked to %s', async (domain) => {
  const h = harness()
  const app = h.data.apps.find((a) => a.domain === domain)
  if (!app) throw new Error('Missing owner-only app')
  app.policies.push(policy('c33817a9-046a-4062-8e7d-a5d6551b9185'))
  expect(JSON.parse((await h.check()).output).findings).toEqual([
    { category: 'policy-link', detail: domain, critical: true },
  ])
})

it('allows tightening but flags reattaching the detached service policy to any of the seven apps', async () => {
  const h = harness()
  const shared = 'e828d8b2-d468-48a5-9153-1d738b3a07b6'
  expect(h.data.policies).toHaveLength(27)
  expect(h.data.policies.some((p) => p.id === shared)).toBe(true)
  expect(h.data.apps.flatMap((a) => a.policies).some((p) => p.id === shared)).toBe(false)
  const apps = h.data.apps.filter(
    (a) =>
      !a.domain.includes('/') &&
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

it.each(['order', 'subpaths', 'origin', 'app', 'policy', 'token'])(
  'detects shared Fleet drift in %s while the browser app still works',
  async (change) => {
    const h = harness()
    const app = h.data.apps.find((a) => a.id === fleet.appId)
    const routes = h.data.configurations
      .flatMap((c) => c.config.ingress)
      .filter((r) => r.hostname === fleet.hostname)
    if (!app || routes.length !== 3) throw new Error('Missing Fleet fixture')
    if (change === 'order')
      Object.assign(routes[0], { path: undefined, service: routes[2].service })
    if (change === 'subpaths') routes[1].service = routes[2].service
    if (change === 'origin') routes[0].service = 'tcp://localhost:9999'
    if (change === 'app') h.data.apps.splice(h.data.apps.indexOf(app), 1)
    if (change === 'policy') app.policies[0].decision = 'allow'
    if (change === 'token') app.policies[0].include = [{ service_token: { token_id: fakeId(56) } }]
    const expected =
      change === 'token'
        ? ['token']
        : change === 'policy'
          ? ['decision', 'fleet-route']
          : ['fleet-route']
    expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual(
      expected.map((category) => expect.objectContaining({ category, critical: true })),
    )
  },
)

it('checks the signed phone paths and warns quietly if the old inbox-only tunnel rule returns', async () => {
  const h = harness()
  const rule = h.data.configurations
    .flatMap((c) => c.config.ingress)
    .find((i) => i.hostname === baseline.phoneRoute.hostname)
  if (!rule?.hostname || !rule.path) throw new Error('Missing phone route fixture')
  const accepts = new RegExp(rule.path)
  for (const action of ['status', 'enroll', 'challenge', 'answer', 'revoke'])
    expect(accepts.test('/api/app/approvals/' + action)).toBe(true)
  for (const path of ['items', 'items/abc/act', 'act/monitoring', 'stream', 'ack'])
    expect(accepts.test('/api/app/' + path)).toBe(true)
  for (const path of [
    '/api/app/approvals/status/more',
    '/api/app/approvals/other',
    '/api/grants',
    '/',
  ])
    expect(accepts.test(path)).toBe(false)
  rule.path = '^/api/app/(register|health|items|update|apk|stream|token|ack|act)(/|$)'
  await h.check()
  expect(h.rows()[1]).toMatchObject({
    state: 'warn',
    meaning: expect.stringContaining('phone route'),
  })
  expect(h.notices()).toEqual([])
  rule.path = baseline.phoneRoute.path
  await h.check()
  expect(h.rows()[1].state).toBe('ok')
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

it('detects Access policy decision drift against baseline while allowing restrictive deny', async () => {
  const h = harness()
  const allowPolicy = h.data.policies.find((p) => p.decision === 'allow')
  const nonIdentityPolicy = h.data.policies.find(
    (p) => p.decision === 'non_identity' && p.id !== fleetPolicy,
  )
  if (!allowPolicy || !nonIdentityPolicy) throw new Error('Missing baseline policies')

  // Restricting an allow or non_identity policy to deny is not broadening.
  allowPolicy.decision = 'deny'
  nonIdentityPolicy.decision = 'deny'
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([])

  // Flipping allow -> non_identity drops human identity checks and raises a critical alert.
  allowPolicy.decision = 'non_identity'
  nonIdentityPolicy.decision = 'non_identity'
  await h.check()
  expect(h.notices()).toEqual([
    expect.objectContaining({
      key: 'cloudflare-drift:decision',
      interrupt: 'security',
      severity: 'critical',
      body: expect.stringContaining('allow to non_identity'),
    }),
  ])
  expect(JSON.parse(h.file('state.json')).active).toEqual(['decision'])

  // Restoring resolves the decision alert cleanly.
  allowPolicy.decision = 'allow'
  h.posts.length = 0
  await h.check()
  expect(h.notices()).toEqual([])
  expect(JSON.parse(h.file('state.json')).active).toEqual([])

  // Flipping non_identity -> allow triggers critical decision drift.
  nonIdentityPolicy.decision = 'allow'
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    {
      category: 'decision',
      critical: true,
      detail: expect.stringContaining('non_identity to allow'),
    },
  ])

  // Unknown decision values trigger critical decision drift on baseline and standalone policies.
  nonIdentityPolicy.decision = 'service_auth'
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    {
      category: 'decision',
      critical: true,
      detail: expect.stringContaining('unknown decision service_auth'),
    },
  ])
  nonIdentityPolicy.decision = 'non_identity'
  h.data.policies.push({ ...policy(fakeId(61)), decision: 'custom_mode' })
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    {
      category: 'decision',
      critical: true,
      detail: expect.stringContaining('unknown decision custom_mode'),
    },
  ])

  // Bypass keeps its dedicated bypass category without duplicate decision findings.
  h.data.policies.pop()
  allowPolicy.decision = 'bypass'
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    { category: 'bypass', critical: true, detail: allowPolicy.name },
  ])
})

it('detects broadening include selectors on policies and groups while preserving restricting require/exclude', async () => {
  const h = harness()
  const allowPolicy = h.data.policies.find((p) => p.decision === 'allow')
  const nonIdentityPolicy = h.data.policies.find(
    (p) => p.decision === 'non_identity' && p.id !== fleetPolicy,
  )
  if (!allowPolicy || !nonIdentityPolicy) throw new Error('Missing baseline policies')

  const restrictingSelectors: Rule[] = [
    { auth_method: { auth_method: 'hwk' } },
    { certificate: {} },
    { common_name: { common_name: 'device.example.invalid' } },
    { login_method: { id: fakeId(62) } },
    { ip_list: { id: fakeId(63) } },
    { group: { id: fakeId(64) } },
    { ip: { ip: '192.0.2.1/32' } },
    { ip: { ip: '2001:db8::1/128' } },
    { ip: { ip: '192.0.2.1' } },
    { ip: { ip: '2001:db8::1' } },
    { ip: { ip: '::ffff:192.0.2.1/128' } },
  ]
  allowPolicy.require = [...restrictingSelectors]
  allowPolicy.exclude = [...restrictingSelectors]
  allowPolicy.include = [
    { ip: { ip: '192.0.2.1/32' } },
    { ip: { ip: '2001:db8::1/128' } },
    { ip: { ip: '192.0.2.1' } },
    { ip: { ip: '2001:db8::1' } },
    { ip: { ip: '::ffff:192.0.2.1/128' } },
  ]
  nonIdentityPolicy.require = [...restrictingSelectors]
  nonIdentityPolicy.exclude = [...restrictingSelectors]
  h.data.groups = [
    {
      ...policy(fakeId(65)),
      require: [...restrictingSelectors],
      exclude: [...restrictingSelectors],
    },
  ]
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([])

  // Deny policies with include selectors are restrictive denylists, not broadening grants.
  allowPolicy.decision = 'deny'
  allowPolicy.include = [{ ip_list: { id: fakeId(63) } }, { login_method: { id: fakeId(62) } }]
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([])

  // Broadening include selectors on allow policies AND groups trigger critical broad drift.
  allowPolicy.decision = 'allow'
  allowPolicy.include = []
  allowPolicy.require = []
  allowPolicy.exclude = []
  nonIdentityPolicy.require = []
  nonIdentityPolicy.exclude = []
  const broadeningInclude: Rule[] = [
    { login_method: { id: fakeId(62) } },
    { auth_method: { auth_method: 'hwk' } },
    { ip_list: { id: fakeId(63) } },
    { certificate: {} },
    { common_name: { common_name: 'secret-client-cn.example.invalid' } },
    { group: { id: fakeId(64) } },
  ]
  for (const r of broadeningInclude) {
    allowPolicy.include = [r]
    h.data.groups = []
    const policyResult = await h.check('--dry-run')
    expect(JSON.parse(policyResult.output).findings).toEqual([
      { category: 'broad', critical: true, detail: expect.any(String) },
    ])
    expect(policyResult.output).not.toContain('secret-client-cn.example.invalid')

    allowPolicy.include = []
    h.data.groups = [{ ...policy(fakeId(65)), include: [r] }]
    const groupResult = await h.check('--dry-run')
    expect(JSON.parse(groupResult.output).findings).toEqual([
      { category: 'broad', critical: true, detail: expect.any(String) },
    ])
    expect(groupResult.output).not.toContain('secret-client-cn.example.invalid')
  }
})

it('flags non-service-token includes on non_identity policies and malformed or broad IP CIDRs', async () => {
  const h = harness()
  const appWithServicePolicy = h.data.apps.find((a) =>
    a.policies.some((p) => p.decision === 'non_identity' && p.id !== fleetPolicy),
  )
  const nonIdentityPolicy = appWithServicePolicy?.policies.find(
    (p) => p.decision === 'non_identity' && p.id !== fleetPolicy,
  )
  const allowPolicy = h.data.policies.find((p) => p.decision === 'allow')
  if (!nonIdentityPolicy || !allowPolicy) throw new Error('Missing baseline policies')

  // Any non-service_token selector in a non_identity policy's include bypasses service token auth.
  const nonTokenIncludes: Rule[] = [
    { ip: { ip: '192.0.2.1/32' } },
    { ip: { ip: '2001:db8::1/128' } },
    { ip: { ip: '192.0.2.1' } },
    { ip_list: { id: fakeId(66) } },
    { login_method: { id: fakeId(67) } },
    { auth_method: { auth_method: 'hwk' } },
    { certificate: {} },
    { common_name: { common_name: 'client.example.invalid' } },
    { group: { id: fakeId(68) } },
  ]
  for (const r of nonTokenIncludes) {
    nonIdentityPolicy.include = [r]
    expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
      { category: 'broad', critical: true, detail: expect.any(String) },
    ])
  }
  nonIdentityPolicy.include = [{ email: { email: 'unexpected@example.org' } }]
  expect(JSON.parse((await h.check('--dry-run')).output).findings).toEqual([
    { category: 'broad', critical: true, detail: expect.any(String) },
    { category: 'email', critical: true, detail: nonIdentityPolicy.name },
  ])
  nonIdentityPolicy.include = []

  // Malformed CIDRs, invalid IPs, and broad prefixes (including IPv4-mapped IPv6) fail closed as broad.
  const badIps = [
    '192.0.2.1/bad',
    '192.0.2.1/33',
    '2001:db8::1/129',
    '192.0.2.1/-1',
    '192.0.2.1/',
    '192.0.2.1/32/0',
    '192.0.2.1/032',
    'not-an-ip',
    'not-an-ip/32',
    'fe80::1%lo/128',
    '192.0.2.0/24',
    '2001:db8::/64',
    '::ffff:192.0.2.0/120',
    '::ffff:0:0/96',
  ]
  for (const [i, ip] of badIps.entries()) {
    allowPolicy.include = i % 3 === 0 ? [{ ip: { ip } }] : []
    allowPolicy.require = i % 3 === 1 ? [{ ip: { ip } }] : []
    allowPolicy.exclude = i % 3 === 2 ? [{ ip: { ip } }] : []
    const { output } = await h.check('--dry-run')
    expect(JSON.parse(output).findings, ip).toEqual([
      { category: 'broad', critical: true, detail: expect.any(String) },
    ])
    expect(output).not.toContain(ip)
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
  h.lookup.mockClear()
  h.connect.mockClear()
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
  expect(h.lookup).not.toHaveBeenCalled()
  expect(h.connect).not.toHaveBeenCalled()
  expect(h.posts).toEqual([])
  expect(h.file('latest.json')).toBe(latest)
  expect(h.file('state.json')).toBe(state)
  expect(h.text()).not.toContain(privateText)
  expect(h.text()).not.toContain(stripped)
})

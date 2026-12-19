// Cloudflare is read only here. Aico gets Status on every run and drift notices
// only when all sections are available.
import { createHash } from 'node:crypto'
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { type ConnectionOptions, checkServerIdentity, connect, type TLSSocket } from 'node:tls'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock, writeFileDurable } from '@aico/shared/durable-file'
import { isGlobalIp } from '@aico/shared/network-address'
import { maskKnownSecrets, maskSecrets } from '@aico/shared/secrets'
import { jobSchedule, LIMITS, postStatusRows, type StatusRow } from '@aico/status'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { config } from './backup-plan'
import { type Execute, execute } from './backup-runtime'
import { Refusal } from './deploy-model'
import { checkSites, readSiteHeaders } from './site-checks'

const { baseline, tls, domain, readTimeoutMs } = settings
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const digest = (value: unknown) => hash(JSON.stringify(value))
const host = (name: string) => name.toLowerCase().replace(/\.$/, '')
const hidden = '[redacted]'

// These projections are also the on-disk schema. Re-projecting a saved snapshot
// must leave it unchanged, even if someone has recomputed its checksum.
function requireData(condition: unknown): asserts condition {
  if (!condition) throw new Error('Incomplete or unsafe Cloudflare data.')
}
function object(value: unknown): Record<string, unknown> {
  requireData(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function string(value: unknown) {
  requireData(typeof value === 'string')
  return value
}
function safe(value: unknown) {
  const s = string(value)
  return maskSecrets(s) !== s || /(?:bearer\s+|:\/\/[^/\s]+@|[?&][^=]+=)/i.test(s) ? hidden : s
}
function required(value: unknown) {
  const s = safe(value)
  requireData(s.trim() && s !== hidden)
  return s
}
function id(value: unknown) {
  const s = string(value)
  requireData(/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(s))
  return s
}
function flag(value: unknown) {
  requireData(typeof value === 'boolean')
  return value
}
function number(value: unknown) {
  requireData(typeof value === 'number' && Number.isFinite(value))
  return value
}
function date(value: unknown) {
  return new Date(required(value)).toISOString()
}
type Read<T> = (value: unknown) => T
function optional<T>(read: Read<T>) {
  return (value: unknown) => (value == null ? undefined : read(value))
}
function list<T>(read: Read<T>) {
  return (value: unknown) => {
    requireData(Array.isArray(value))
    return value.map(read)
  }
}
function fields<T extends Record<string, Read<unknown>>>(schema: T) {
  return (value: unknown) => {
    const input = object(value)
    const result: Record<string, unknown> = {}
    for (const [key, read] of Object.entries(schema)) {
      const item = read(input[key])
      if (item !== undefined) result[key] = item
    }
    return result as { [K in keyof T]: ReturnType<T[K]> }
  }
}
function matching<T>(read: Read<T>, accepts: (item: T) => boolean): Read<T> {
  return (value) => {
    const item = read(value)
    requireData(accepts(item))
    return item
  }
}
function inventory<T extends { id: string }>(read: Read<T>) {
  return (value: unknown) => {
    const items = list(read)(value)
    requireData(new Set(items.map((x) => x.id)).size === items.length)
    return items.sort((a, b) => a.id.localeCompare(b.id))
  }
}

// TXT includes public verification and DKIM data. Preserve public key material,
// but redact credentials even when pasted into a normally safe field.
function dnsContent(value: unknown) {
  const s = string(value)
  return maskKnownSecrets(s) !== s ||
    /(?:bearer\s+|(?:secret|token|password|api[-_ ]?key)["']?\s*[:=]|:\/\/[^/\s]+@)/i.test(s)
    ? hidden
    : s
}
const record = fields({
  id,
  name: required,
  type: required,
  content: dnsContent,
  ttl: number,
  proxied: optional(flag),
  priority: optional(number),
  data: optional(
    fields({
      flags: optional(number),
      tag: optional(safe),
      value: optional(dnsContent),
      priority: optional(number),
      weight: optional(number),
      port: optional(number),
      target: optional(safe),
      service: optional(safe),
      proto: optional(safe),
      name: optional(safe),
    }),
  ),
})
function dns(value: unknown) {
  const records = inventory(record)(value)
  for (const r of records) {
    r.type = r.type.toUpperCase()
    if (r.type === 'TXT') {
      // Verification records and DKIM public keys can look like random API keys.
      const known = baseline.unproxiedTxt.some(
        (txt) => txt.name === r.name && txt.sha256 === hash(r.content),
      )
      if (!known && !/^"?v=DKIM1\s*;/i.test(r.content)) r.content = safe(r.content)
      delete r.data
    }
    if (settings.webTypes.includes(r.type))
      requireData(r.proxied !== undefined && r.content && r.content !== hidden)
  }
  return records
}

const rule = fields({
  email: optional(fields({ email: required })),
  service_token: optional(fields({ token_id: id })),
  group: optional(fields({ id })),
  email_domain: optional(fields({ domain: optional(safe) })),
  ip: optional(fields({ ip: required })),
  geo: optional(fields({ country_code: optional(safe) })),
  everyone: optional(fields({})),
  any_valid_service_token: optional(fields({})),
  ip_list: optional(fields({ id })),
  login_method: optional(fields({ id })),
  auth_method: optional(fields({ auth_method: required })),
  certificate: optional(fields({})),
  common_name: optional(fields({ common_name: required })),
})
const rules = list(matching(rule, (item) => Object.keys(item).length === 1))
const access = { id, name: safe, include: rules, exclude: rules, require: rules }
const policy = fields({
  ...access,
  decision: required,
  precedence: optional(number),
  reusable: optional(flag),
  session_duration: optional(safe),
})
const app = fields({
  id,
  type: required,
  name: safe,
  domain: optional(required),
  self_hosted_domains: optional(list(required)),
  destinations: optional(list(fields({ type: required, uri: required }))),
  policies: list(policy),
  session_duration: optional(safe),
  mfa_config: optional(
    fields({
      mfa_disabled: optional(flag),
      allowed_authenticators: optional(list(required)),
      session_duration: optional(safe),
    }),
  ),
  allowed_idps: optional(list(id)),
  auto_redirect_to_identity: optional(flag),
  allow_authenticate_via_warp: optional(flag),
  options_preflight_bypass: optional(flag),
  enable_binding_cookie: optional(flag),
  http_only_cookie_attribute: optional(flag),
  same_site_cookie_attribute: optional(safe),
  app_launcher_visible: optional(flag),
})
const origin = fields({
  noTLSVerify: optional(flag),
  originServerName: optional(safe),
  caPool: optional(safe),
  httpHostHeader: optional(safe),
  http2Origin: optional(flag),
  disableChunkedEncoding: optional(flag),
})
const configuration = fields({
  tunnel_id: id,
  version: number,
  config: fields({
    'warp-routing': optional(fields({ enabled: optional(flag) })),
    originRequest: optional(origin),
    ingress: list(
      fields({
        hostname: optional(required),
        path: optional(safe),
        service: safe,
        originRequest: optional(origin),
      }),
    ),
  }),
})
const zone = { id, name: required, status: required }
const matchesZone = (z: { id: string; name: string }) =>
  z.id === baseline.zone.id && z.name === baseline.zone.name
const sections = {
  grant: matching(
    fields({ account: id, scopes: list(required), expires: date }),
    (g) => g.account === baseline.account && g.scopes.length > 0,
  ),
  zones: matching(inventory(fields(zone)), (zones) => zones.some(matchesZone)),
  zone: matching(
    fields({ ...zone, paused: flag, type: required, name_servers: list(required) }),
    matchesZone,
  ),
  dnssec: fields({
    status: required,
    algorithm: optional(safe),
    key_tag: optional(number),
    digest_type: optional(safe),
    flags: optional(number),
  }),
  dns,
  apps: inventory(
    matching(
      app,
      (a) =>
        a.type !== 'self_hosted' ||
        Boolean(a.domain || a.self_hosted_domains?.length || a.destinations?.length),
    ),
  ),
  policies: inventory(policy),
  groups: inventory(fields({ ...access, is_default: optional(flag) })),
  tunnels: inventory(
    fields({
      id,
      name: safe,
      tun_type: required,
      remote_config: optional(flag),
      config_src: optional(safe),
    }),
  ),
  configurations: list(
    matching(
      configuration,
      (c) => c.config.ingress.length > 0 && c.config.ingress.every((i) => !!i.service),
    ),
  ),
  tls: matching(
    list(fields({ host: required, validFrom: date, validTo: date, fingerprint: required })),
    (certificates) => {
      // Historical snapshots cover the exact list monitored at capture time.
      // Only collect() probes live hosts, always using the current list.
      const hosts = certificates.map((c) => c.host)
      return (
        isDeepStrictEqual(hosts, tls.hosts) || tls.previousHostListDigests.includes(digest(hosts))
      )
    },
  ),
  rdap: matching(
    fields({ name: required, status: list(required), expires: date }),
    (record) => record.name === baseline.zone.name,
  ),
}
const project = fields(sections)
type Data = ReturnType<typeof project>
type Section = keyof Data
const names = Object.keys(sections) as Section[]

function complete(input: unknown) {
  const data = project(input)
  requireData(
    isDeepStrictEqual(
      data.tunnels.map((t) => t.id),
      data.configurations.map((c) => c.tunnel_id),
    ),
  )
  return data
}

export { isGlobalIp }

async function edgeIp(host: string, io: IO) {
  const local = await io.lookup(host, { all: true })
  requireData(local.length)
  if (local.every(({ address }) => isGlobalIp(address))) return local[0].address

  // A split view can include both public and local answers. Discard the whole set.
  for (const [query, recordType, family] of [
    ['A', 1, 4],
    ['AAAA', 28, 6],
  ] as const) {
    const url = new URL(tls.dohUrl)
    requireData(url.protocol === 'https:')
    url.searchParams.set('name', host)
    url.searchParams.set('type', query)
    const response = await io.http(url, {
      headers: { accept: 'application/dns-json' },
      redirect: 'error',
      signal: AbortSignal.timeout(readTimeoutMs),
    })
    requireData(response.ok)
    const body = object(await response.json())
    requireData(body.Status === 0)
    for (const { type, data } of list(object)(body.Answer ?? [])) {
      if (type !== recordType || typeof data !== 'string') continue
      if (isIP(data) === family && isGlobalIp(data)) return data
    }
  }
  throw new Error('No global edge address.')
}

async function certificate(host: string, io: IO): Promise<Data['tls'][number]> {
  const targetIp = await edgeIp(host, io)
  return new Promise((resolve, reject) => {
    // Inspect only the edge certificate. Send no application traffic. An expired
    // leaf can still be inspected, but never trust an unrelated certificate.
    const socket = io.connect({
      host: targetIp,
      port: tls.port,
      servername: host,
      rejectUnauthorized: false,
    })
    socket.setTimeout(readTimeoutMs, () => socket.destroy(new Error('TLS timeout')))
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('TLS closed')))
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate()
        requireData(
          socket.authorized ||
            (String(socket.authorizationError) === 'CERT_HAS_EXPIRED' &&
              Date.parse(peer.valid_to) <= Date.now() &&
              !checkServerIdentity(host, peer)),
        )
        resolve({
          host,
          validFrom: peer.valid_from,
          validTo: peer.valid_to,
          fingerprint: peer.fingerprint256,
        })
      } catch (error) {
        reject(error)
      } finally {
        socket.destroy()
      }
    })
  })
}
async function registry(http: typeof fetch) {
  const response = await http(settings.rdapUrl, { signal: AbortSignal.timeout(readTimeoutMs) })
  requireData(response.ok)
  const data = object(await response.json())
  const expiration = list(object)(data.events).find((e) => e.eventAction === 'expiration')
  return {
    name: host(required(data.ldhName)),
    status: list(required)(data.status).sort(),
    expires: expiration?.eventDate,
  }
}

interface IO {
  directory: string
  run: Execute
  lookup: (host: string, options: { all: true }) => Promise<LookupAddress[]>
  connect: (options: ConnectionOptions) => TLSSocket
  head: typeof readSiteHeaders
  http: typeof fetch
  now: () => Date
}

function grant(output: string) {
  const scopes = /^scopes:\s*(.+)$/m.exec(output)?.[1]?.trim().split(/\s+/)
  requireData(scopes)
  requireData(scopes.every((s) => /^[a-z-]+[.:][a-z]+$|^offline_access$/.test(s)))
  return {
    account: /^account:\s*(\S+)$/m.exec(output)?.[1],
    scopes: scopes.sort(),
    expires: /^access token expires:\s*(\S+)$/m.exec(output)?.[1],
  }
}
function envelope(text: string) {
  const body = object(JSON.parse(text))
  requireData(body.success === true && Array.isArray(body.errors) && !body.errors.length)
  return body
}
async function collect(io: IO) {
  const st = async (...args: string[]) => {
    const result = await io.run(['st', 'cloudflare', ...args], { timeout: readTimeoutMs })
    requireData(result.code === 0)
    return result.out
  }
  const api = async (path: string) => {
    const body = envelope(await st('api', 'GET', path))
    if (Array.isArray(body.result)) {
      // A page, including a short or empty page, is only a complete inventory
      // when the server's totals match. Never infer removals from truncation.
      const info = object(body.result_info)
      requireData(
        info.page === 1 &&
          info.count === body.result.length &&
          info.total_count === body.result.length &&
          (info.total_pages == null || number(info.total_pages) <= 1),
      )
    }
    return body.result
  }
  const zone = `/zones/${baseline.zone.id}`
  const account = `/accounts/${baseline.account}`
  const data: Partial<Data> = {}
  const unavailable: Section[] = []
  const read = async <K extends Section>(key: K, fetchValue: () => Promise<unknown>) => {
    try {
      data[key] = sections[key](await fetchValue()) as Data[K]
    } catch {
      // Neither st stderr nor malformed response text belongs in a log or a notice.
      unavailable.push(key)
    }
  }
  const external = Promise.all([
    read('tls', () => Promise.all(tls.hosts.map((host) => certificate(host, io)))),
    read('rdap', () => registry(io.http)),
  ])
  await read('grant', async () => grant(await st('status')))
  await read('zones', async () => envelope(await st('zones')).zones)
  await read('zone', () => api(zone))
  await read('dnssec', () => api(`${zone}/dnssec`))
  await read('dns', () => api(`${zone}/dns_records?per_page=500`))
  await read('apps', () => api(`${account}/access/apps?per_page=100`))
  await read('policies', () => api(`${account}/access/policies?per_page=100`))
  await read('groups', () => api(`${account}/access/groups?per_page=100`))
  await read('tunnels', () => api(`${account}/cfd_tunnel?is_deleted=false`))
  await read('configurations', async () => {
    requireData(data.tunnels)
    const configs = []
    for (const tunnel of data.tunnels) {
      const item = object(await api(`${account}/cfd_tunnel/${tunnel.id}/configurations`))
      requireData(item.tunnel_id === tunnel.id)
      configs.push(item)
    }
    return configs
  })
  await external
  return { data, unavailable: unavailable.sort() }
}

const titles = {
  public: 'A web host lacks Cloudflare Access',
  dns: 'Unexpected DNS routing record',
  unproxied: 'A DNS record bypasses the Cloudflare proxy',
  bypass: 'A policy bypasses Cloudflare Access',
  decision: 'A Cloudflare Access policy decision changed',
  empty: 'A Cloudflare Access app has no policies',
  app: 'An unapproved Cloudflare Access app was found',
  'app-scope': 'A Cloudflare Access app covers an unapproved destination',
  'policy-link': 'An Access app has an unapproved policy',
  'origin-tls': 'Tunnel origin certificate verification changed',
  'phone-route': 'The Aico phone route changed',
  'fleet-route': 'The Aico machine connection changed',
  broad: 'A Cloudflare Access rule is broad',
  email: 'Cloudflare Access lists an unapproved email',
  token: 'Cloudflare Access lists an unapproved service token',
  zone: 'Cloudflare protection is paused or inactive',
  dnssec: 'Cloudflare DNSSEC is inactive',
  tls: 'An edge certificate is near or past expiry',
  domain: 'The domain is near or past expiry',
  lock: 'The domain transfer lock is missing',
}
type Category = keyof typeof titles
interface Finding {
  category: Category
  detail: string
  critical: boolean
}
const knownDecisions = new Set(['allow', 'deny', 'non_identity', 'bypass'])
const broadIncludeRules = new Set(['login_method', 'auth_method', 'ip_list', 'certificate'])
const ipv4MappedV6 = new BlockList()
ipv4MappedV6.addSubnet('::ffff:0:0', 96, 'ipv6')

function classifyIpRule(raw: string): 'broad' | 'invalid' | null {
  const parts = raw.split('/')
  if (parts.length > 2) return 'invalid'
  const [address, prefixText] = parts
  if (address.includes('%')) return 'invalid'
  const family = isIP(address)
  if (family !== 4 && family !== 6) return 'invalid'
  if (prefixText === undefined) return null
  if (!/^(?:0|[1-9]\d*)$/.test(prefixText)) return 'invalid'
  const prefix = Number(prefixText)
  const maxPrefix = family === 4 ? 32 : 128
  if (!Number.isSafeInteger(prefix) || prefix > maxPrefix) return 'invalid'
  const limit =
    family === 4
      ? settings.broadPrefixMax.ipv4
      : ipv4MappedV6.check(address, 'ipv6')
        ? 96 + settings.broadPrefixMax.ipv4
        : settings.broadPrefixMax.ipv6
  return prefix <= limit ? 'broad' : null
}

function drift(data: Data, now: number) {
  const findings: Finding[] = []
  const add = (category: Category, detail: string, critical = true) => {
    if (!findings.some((f) => f.category === category && f.detail === detail))
      findings.push({ category, detail, critical })
  }
  const covered = new Set<string>()
  const fleet = baseline.fleetRoute
  let fleetProtected = false
  for (const a of data.apps) {
    if (!a.policies.length) add('empty', a.name)
    const approved = baseline.apps.find((app) => app.id === a.id)
    if (!approved) add('app', a.name)
    else if (a.policies.some((p) => !approved.policies.includes(p.id))) add('policy-link', a.name)
    if (a.type !== 'self_hosted') continue
    const destinations =
      a.destinations ??
      (a.self_hosted_domains ?? (a.domain ? [a.domain] : [])).map((uri) => ({
        type: 'public',
        uri,
      }))
    if (a.id === fleet.appId) {
      const [p] = a.policies
      fleetProtected =
        destinations.length === 1 &&
        !a.options_preflight_bypass &&
        a.policies.length === 1 &&
        p.decision === 'non_identity' &&
        p.include.length === 1 &&
        !!p.include[0].service_token &&
        !p.exclude.length &&
        !p.require.length
    }
    for (const { type, uri } of destinations) {
      // An existing app can override another app on a more specific path.
      if (approved && (type !== 'public' || !approved.domains.includes(uri)))
        add('app-scope', a.name)
      if (type !== 'public') continue
      // A rule limited to a path does not cover the rest of the hostname.
      covered.add(host(uri.replace(/^https?:\/\//i, '').replace(/\/$/, '')))
    }
  }
  const checkHost = (name: string) => {
    if (!covered.has(name) && !settings.publicPages.includes(name)) add('public', name)
  }
  const expected: Record<string, string> = baseline.proxiedCnames
  for (const r of data.dns) {
    if (!settings.webTypes.includes(r.type)) continue
    const name = host(r.name)
    if (r.type !== 'CNAME' || expected[name] !== host(r.content)) add('dns', name)
    if (!r.proxied) add('unproxied', name)
    if (!settings.fleetTcp.includes(name)) checkHost(name)
  }
  for (const c of data.configurations)
    for (const i of c.config.ingress)
      if (i.hostname && !/^tcp:\/\//i.test(i.service)) checkHost(host(i.hostname))

  const ingressFor = (hostname: string) =>
    data.configurations
      .find((c) => expected[hostname]?.startsWith(c.tunnel_id + '.'))
      ?.config.ingress.filter(
        (i) =>
          !i.hostname ||
          host(i.hostname) === hostname ||
          host(i.hostname) === '*.' + baseline.zone.name,
      ) ?? []

  // Cloudflared uses the first match. Keep the machine endpoint and subpath
  // denial ahead of the browser fallback on the shared hostname.
  const routes = ingressFor(fleet.hostname)
  if (
    !fleetProtected ||
    fleet.ingress.some(({ path, service }, index) => {
      const rule = routes[index]
      return rule?.hostname !== fleet.hostname || rule.path !== path || rule.service !== service
    })
  )
    add('fleet-route', fleet.hostname)

  // Check the actual rule, not just the hostname. An older rule allowed the inbox
  // but sent all approval operations to the tunnel's 404 fallback.
  const phone = baseline.phoneRoute
  const [route] = ingressFor(phone.hostname)
  if (route?.path !== phone.path || route.service !== phone.service)
    add('phone-route', 'Check the app and approval paths for ' + phone.hostname, false)

  for (const expected of baseline.originTls) {
    const config = data.configurations.find((c) => c.tunnel_id === expected.tunnelId)?.config
    const routes = config?.ingress.filter(
      (i) => i.hostname && host(i.hostname) === expected.hostname,
    )
    if (!routes?.length) {
      add('origin-tls', `${expected.hostname} is missing from its tunnel`)
      continue
    }
    for (const route of routes) {
      const origin = route.originRequest
      const skipVerify = origin?.noTLSVerify ?? config?.originRequest?.noTLSVerify ?? false
      if (
        !/^https:\/\//i.test(route.service) ||
        skipVerify !== expected.noTLSVerify ||
        origin?.caPool !== expected.caPool ||
        origin.originServerName !== expected.originServerName
      )
        add('origin-tls', expected.hostname)
    }
  }

  const approvedGroups: readonly (string | { id: string })[] = baseline.groups
  const isApprovedGroup = (groupId: string) =>
    approvedGroups.some((g) => (typeof g === 'string' ? g : g.id) === groupId)

  const examine = (p: Data['groups'][number] | Data['policies'][number]) => {
    const base = 'decision' in p ? baseline.policies.find((b) => b.id === p.id) : undefined
    const decision = 'decision' in p ? p.decision.trim().toLowerCase() : undefined
    if (decision === 'bypass') add('bypass', p.name)
    else if (decision !== undefined) {
      if (!knownDecisions.has(decision))
        add('decision', `${p.name} uses unknown decision ${decision}`)
      else if (base && decision !== base.decision.toLowerCase() && decision !== 'deny')
        add(
          'decision',
          `${p.name} changed decision from ${base.decision.toLowerCase()} to ${decision}`,
        )
    }
    const approved = base?.memberHashes ?? []
    const checkRule = (
      rule: Data['policies'][number]['include'][number],
      listKind: 'include' | 'exclude' | 'require',
    ) => {
      const kind = Object.keys(rule)[0]
      if (settings.broadRules.includes(kind)) {
        add('broad', `${p.name} uses ${kind}`)
      } else if (rule.ip) {
        const ipStatus = classifyIpRule(rule.ip.ip)
        if (ipStatus === 'broad') add('broad', `${p.name} uses a broad IP range`)
        else if (ipStatus === 'invalid') add('broad', `${p.name} uses an invalid IP range`)
        else if (listKind === 'include' && decision === 'non_identity')
          add('broad', `${p.name} includes ip in a non_identity policy`)
      } else if (listKind === 'include' && decision !== 'deny') {
        if (decision === 'non_identity' && kind !== 'service_token')
          add('broad', `${p.name} includes ${kind} in a non_identity policy`)
        else if (broadIncludeRules.has(kind)) add('broad', `${p.name} uses ${kind}`)
        else if (
          rule.common_name &&
          !approved.includes(
            hash(`common_name:${rule.common_name.common_name.trim().toLowerCase()}`),
          )
        )
          add('broad', `${p.name} uses common_name`)
        else if (rule.group && !isApprovedGroup(rule.group.id)) add('broad', `${p.name} uses group`)
      }
      const value = rule.email?.email ?? rule.service_token?.token_id
      if (value && !approved.includes(hash(`${kind}:${value.trim().toLowerCase()}`)))
        add(rule.email ? 'email' : 'token', p.name)
    }
    for (const rule of p.include) checkRule(rule, 'include')
    for (const rule of p.exclude) checkRule(rule, 'exclude')
    for (const rule of p.require) checkRule(rule, 'require')
  }
  for (const p of [...data.policies, ...data.groups, ...data.apps.flatMap((a) => a.policies)])
    examine(p)
  if (data.zone.paused || data.zone.status !== baseline.zone.status) add('zone', data.zone.name)
  if (data.dnssec.status !== 'active') add('dnssec', data.zone.name)
  const expiry = (category: 'domain' | 'tls', name: string, expires: string) => {
    const days = (Date.parse(expires) - now) / 86_400_000
    const limits = settings[category]
    if (days <= limits.warnDays)
      add(
        category,
        `${name} ${days <= 0 ? 'expired' : 'expires'} ${expires.slice(0, 10)}`,
        days <= limits.criticalDays,
      )
  }
  for (const c of data.tls) expiry('tls', c.host, c.validTo)
  expiry('domain', data.rdap.name, data.rdap.expires)
  if (!data.rdap.status.some((s) => s.toLowerCase() === domain.lock)) add('lock', data.rdap.name)
  return findings.sort(
    (a, b) => Number(b.critical) - Number(a.critical) || a.category.localeCompare(b.category),
  )
}

function snapshot(data: Data, capturedAt: string) {
  const body = { version: 1, capturedAt, data }
  return { ...body, sha256: digest(body) }
}
type Snapshot = ReturnType<typeof snapshot>
function load(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // JSON.parse diagnostics can quote private content.
    throw new Error('Cannot read the Cloudflare backup file.')
  }
}
function verified(path: string) {
  const raw = object(load(path))
  const copy = snapshot(complete(raw.data), date(raw.capturedAt))
  requireData(isDeepStrictEqual(raw, copy))
  return copy
}
function save(path: string, value: unknown) {
  writeFileDurable(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}
function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const parent = dirname(path)
  if (basename(parent) === 'cloudflare') chmodSync(parent, 0o700)
  chmodSync(path, 0o700)
}
function configurationHash(data: Data) {
  // Renewing the CLI's OAuth grant isn't a configuration change.
  return digest({ ...data, grant: { ...data.grant, expires: undefined } })
}
function store(directory: string, copy: Snapshot) {
  const history = join(directory, 'history')
  privateDirectory(history)
  const day = copy.capturedAt.slice(0, 10)
  const daily = join(history, `${day}.json`)
  if (!existsSync(daily)) save(daily, copy)
  else {
    const sha = configurationHash(copy.data)
    if (configurationHash(verified(daily).data) !== sha) {
      const changed = join(history, `${day}-${sha.slice(0, 8)}.json`)
      if (!existsSync(changed)) save(changed, copy)
      else requireData(configurationHash(verified(changed).data) === sha)
    }
  }
  save(join(directory, 'latest.json'), copy)
}

interface State {
  scopes: Partial<Record<Section, { at: string; data: unknown }>>
  active: Category[]
  unavailable: Section[]
}
function stateFrom(path: string): State {
  const scopes: State['scopes'] = {}
  if (!existsSync(path)) return { scopes, active: [], unavailable: [] }
  const state = object(load(path))
  const previous = object(state.scopes)
  for (const name of names) {
    if (!Object.hasOwn(previous, name)) continue
    const item = object(previous[name])
    scopes[name] = { at: date(item.at), data: sections[name](item.data) }
  }
  const active = list(required)(state.active)
  requireData(active.every((k) => Object.hasOwn(titles, k)))
  const missing = list(required)(state.unavailable)
  const unavailable = names.filter((name) => missing.includes(name))
  return { scopes, active: active as Category[], unavailable }
}

// Match records by identity for comparison, and give the owner only labels and
// operations. Values, especially TXT and policy members, never leave the files.
function resources(data: Data) {
  const entries = new Map<string, { label: string; value: unknown }>()
  for (const section of names) {
    if (section === 'grant' || section === 'zones' || section === 'rdap' || section === 'tls')
      continue
    const items = data[section]
    if (!Array.isArray(items)) {
      entries.set(section, { label: section, value: items })
      continue
    }
    for (const item of items) {
      const key = 'id' in item ? item.id : item.tunnel_id
      const label =
        'content' in item
          ? `${item.type} ${item.name}`
          : `${section} ${'name' in item ? item.name : key}`
      entries.set(`${section}/${key}`, { label, value: item })
    }
  }
  return entries
}
function rollback(target: Snapshot, current: Snapshot) {
  const before = resources(current.data),
    after = resources(target.data)
  const changes = []
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key),
      b = after.get(key)
    if (isDeepStrictEqual(a, b)) continue
    changes.push({
      action: !a ? 'create' : !b ? 'remove' : 'update',
      resource: b?.label ?? a?.label,
    })
  }
  return { verified: true, target: target.capturedAt, current: current.capturedAt, changes }
}

function summary(directory: string, state: State) {
  const path = join(directory, 'latest.json')
  const last = existsSync(path) ? verified(path) : null
  return {
    checks: settings.checks,
    lastGood: last && {
      capturedAt: last.capturedAt,
      sha256: last.sha256,
      dns: last.data.dns.length,
      apps: last.data.apps.length,
      tunnels: last.data.tunnels.length,
    },
    unavailable: state.unavailable,
    activeAlerts: state.active,
    scopes: Object.fromEntries(Object.entries(state.scopes).map(([k, v]) => [k, v.at])),
  }
}

function describe(findings: Finding[]) {
  return findings.map((f) => `${titles[f.category]}. ${f.detail}.`).join(' ')
}
async function publish(
  io: IO,
  env: NodeJS.ProcessEnv,
  at: string,
  state: State,
  findings: Finding[],
) {
  const cfg = config(env)
  const machine = cfg.workstation
  const base = env.AICO_WEB_URL || cfg.webUrl
  const timeoutMs = cfg.statusPublish.timeoutMs
  const partial = state.unavailable.length > 0
  const coreUnavailable = state.unavailable.some((name) => !settings.externalScopes.includes(name))
  const common = {
    machine,
    project: settings.project,
    last_run: at,
    ...jobSchedule(settings.job, env, Date.parse(at)),
  }
  const rows: StatusRow[] = [
    {
      ...common,
      id: `${machine}/cloudflare-backup`,
      what: 'Cloudflare configuration backup',
      kind: 'backup',
      state: coreUnavailable ? 'failed' : partial ? 'warn' : 'ok',
      meaning: partial
        ? `Backup incomplete. Could not read ${state.unavailable.join(', ')}. No snapshot was replaced.`
        : 'Saved a complete private copy of the Cloudflare settings.',
    },
    {
      ...common,
      id: `${machine}/cloudflare-drift`,
      what: 'Cloudflare security',
      kind: 'check',
      state: findings.some((f) => f.critical)
        ? 'failed'
        : partial || findings.length
          ? 'warn'
          : 'ok',
      meaning: partial
        ? 'Some settings were unavailable. Existing alerts remain open.'
        : describe(findings).slice(0, LIMITS.meaning.max) || 'No dangerous changes found.',
    },
  ]
  const status = postStatusRows(base, rows, { timeoutMs, fetch: io.http }).then(
    (r) => r.ok,
    () => false,
  )
  const active = new Set(state.active)
  const critical = findings.filter((f) => f.critical)
  let delivered = true
  if (!partial) {
    for (const category of new Set([...active, ...critical.map((f) => f.category)])) {
      const issues = critical.filter((f) => f.category === category)
      const notice = { source: settings.project, key: `cloudflare-drift:${category}` }
      const body = issues.length
        ? {
            ...notice,
            v: 1,
            kind: 'alert',
            severity: 'critical',
            interrupt: 'security',
            cooldown: settings.cooldownSeconds,
            title: titles[category],
            body: issues
              .map((f) => f.detail)
              .join(', ')
              .slice(0, LIMITS.meaning.max),
          }
        : { ...notice, text: 'The latest Cloudflare check found this issue cleared.' }
      const url = new URL(issues.length ? '/api/notices' : '/api/notices/resolve', base)
      const ok = await io
        .http(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        .then(
          (r) => r.ok,
          () => false,
        )
      if (!ok) delivered = false
      else if (issues.length) active.add(category)
      else active.delete(category)
    }
  }
  state.active = [...active].sort()
  return (await status) && delivered
}

async function run(
  io: IO,
  env: NodeJS.ProcessEnv,
  dryRun: boolean,
  json: boolean,
  scheduled: boolean,
) {
  const path = join(io.directory, 'state.json')
  const state = stateFrom(path)
  const { data, unavailable } = await collect(io)
  const now = io.now()
  const at = now.toISOString()
  const copy = unavailable.length ? null : snapshot(complete(data), at)
  const findings = copy ? drift(copy.data, now.getTime()) : []
  let delivered = true
  if (!dryRun) {
    if (copy) store(io.directory, copy)
    for (const name of names) {
      if (data[name] === undefined) continue
      const cached =
        name === 'dns'
          ? data.dns?.map((r) => (r.type === 'TXT' ? { ...r, content: '', data: undefined } : r))
          : data[name]
      state.scopes[name] = { at, data: cached }
    }
    state.unavailable = unavailable
    delivered = await publish(io, env, at, state, findings)
    save(path, state)
  }
  const message = copy
    ? dryRun
      ? 'Cloudflare read complete. Dry run only.'
      : 'Cloudflare backup saved.'
    : `Cloudflare read incomplete. Unavailable sections include ${unavailable.join(', ')}.`
  if (json)
    console.log(
      JSON.stringify({
        dryRun,
        complete: !!copy,
        unavailable,
        findings: copy ? findings : null,
        ...(dryRun ? {} : { delivered }),
      }),
    )
  else if (!scheduled || !copy || findings.length || !delivered)
    console.log(
      [message, describe(findings), delivered ? '' : 'Could not send all results to Aico.']
        .filter(Boolean)
        .join(' '),
    )
  // Status owns sustained backup failures. Avoid a second job notice for a partial read.
  return delivered && (copy || scheduled) ? 0 : 1
}

export async function cloudflareGuard(
  args: string[],
  env = process.env,
  overrides: Partial<IO> = {},
): Promise<number> {
  const [verb, ...options] = args
  const take = (option: string) => {
    const i = options.indexOf(option)
    if (i < 0) return false
    options.splice(i, 1)
    return true
  }
  const json = take('--json')
  const dry = verb === 'run' && take('--dry-run')
  const scheduled = (verb === 'run' || verb === 'sites') && take('--scheduled')
  let source: string | undefined
  if (
    verb === 'verify-rollback' &&
    options[0] === '--snapshot' &&
    options[1] &&
    !options[1].startsWith('-')
  )
    source = options.splice(0, 2)[1]
  if (options.length || !['run', 'sites', 'status', 'verify-rollback'].includes(verb))
    throw new Refusal(
      'Use aico backups cloudflare run, sites, status or verify-rollback. See aico backups cloudflare --help.',
      2,
    )
  const io: IO = {
    directory: settings.directory,
    run: execute,
    lookup,
    connect,
    head: readSiteHeaders,
    http: fetch,
    now: () => new Date(),
    ...overrides,
  }
  if (verb === 'sites')
    return checkSites(env, scheduled, json, {
      now: io.now,
      http: io.http,
      probe: async (name) => io.head(name, await edgeIp(name, io)),
    })
  const { directory } = io
  const path = join(directory, 'state.json')
  if (verb === 'status') {
    const info = summary(directory, stateFrom(path))
    console.log(
      json
        ? JSON.stringify(info)
        : [
            info.lastGood
              ? `Last complete Cloudflare backup at ${info.lastGood.capturedAt} (${info.lastGood.dns} DNS records, ${info.lastGood.apps} apps, ${info.lastGood.tunnels} tunnels).`
              : 'No complete Cloudflare backup yet.',
            ...info.unavailable.map((k) => `Unavailable — ${k}`),
            ...info.activeAlerts.map((k) => `Open alert — ${titles[k]}`),
            ...info.checks.active.map((k) => `Active — ${k}`),
            ...Object.entries(info.checks.inactive).map(([k, v]) => `Inactive — ${k} (${v})`),
          ].join('\n'),
    )
    return 0
  }
  if (verb === 'verify-rollback') {
    try {
      const current = verified(join(directory, 'latest.json'))
      const plan = rollback(source ? verified(source) : current, current)
      console.log(
        json
          ? JSON.stringify(plan)
          : [
              `Verified the snapshot from ${plan.target}. ${plan.changes.length} changes compared with the latest backup. Nothing applied.`,
              ...plan.changes.map((c) => `${c.action} ${c.resource}`),
            ].join('\n'),
      )
      return 0
    } catch {
      const error =
        'Could not verify the snapshot and latest backup. Check file integrity and completeness.'
      console.log(json ? JSON.stringify({ verified: false, error }) : error)
      return 1
    }
  }
  if (dry) return run(io, env, true, json, scheduled)
  privateDirectory(directory)
  return withFileLock(path, async () => {
    chmodSync(`${path}.lock`, 0o600)
    return run(io, env, false, json, scheduled)
  })
}

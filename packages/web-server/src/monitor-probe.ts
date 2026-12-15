import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { get, type IncomingMessage } from 'node:http'
import { get as getSecure } from 'node:https'
import { BlockList, connect, isIP, type LookupFunction, type Socket } from 'node:net'
import { connect as connectSecure, TLSSocket } from 'node:tls'
import type { MonitorConfig, Observation } from '@aico/shared/monitors'
import { isGlobalIp } from '@aico/shared/network-address'
import { maskKnownSecrets } from '@aico/shared/secrets'

const TIMEOUT_MS = 10_000
const SAMPLE_BYTES = 64 * 1024
const privateAddresses = new BlockList()
privateAddresses.addSubnet('10.0.0.0', 8)
privateAddresses.addSubnet('172.16.0.0', 12)
privateAddresses.addSubnet('192.168.0.0', 16)
privateAddresses.addSubnet('fc00::', 7, 'ipv6')
const reserved = new BlockList()
// Cloud platform service addresses outside IPv4 link-local space.
reserved.addAddress('168.63.129.16')
reserved.addSubnet('fd00:ec2::', 32, 'ipv6')

function allowed(address: string, local: boolean): boolean {
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4'
  if (address.includes('%') || reserved.check(address, family)) return false
  return local ? privateAddresses.check(address, family) : isGlobalIp(address)
}

function unbracket(host: string): string {
  return host.startsWith('[') ? host.slice(1, -1) : host
}

function networkMessage(local: boolean) {
  return local
    ? 'Use a private network address or turn off Private network.'
    : 'Use a public address or turn on Private network for a LAN service.'
}

/** Parse once into a canonical target for both the home worker and the paired phone. */
export function normalizeTarget(config: MonitorConfig): MonitorConfig {
  const raw = config.target.trim()
  const web = config.kind === 'web'
  if (!raw || /[\s\\?#]/.test(raw) || maskKnownSecrets(raw) !== raw)
    throw new Error('Enter an address without spaces, credentials, query strings or fragments.')
  if (!web && (raw.includes('/') || (!isIP(raw) && raw.includes(':') && !raw.endsWith(']'))))
    throw new Error('Enter just the hostname or IP address. Set the service port separately.')
  const address = isIP(raw) === 6 ? `[${raw}]` : raw
  const target = /^https?:\/\//i.test(address) ? address : `https://${address}`
  const authority = target.split('/')[2]
  const url = URL.parse(target)
  if (
    !url ||
    !authority ||
    /@|:$/.test(authority) ||
    url.username ||
    url.password ||
    url.port === '0'
  )
    throw new Error('Enter a valid hostname, IP address or website URL without credentials.')
  url.hostname = url.hostname.replace(/\.$/, '')
  const host = unbracket(url.hostname)
  if (isIP(host)) {
    if (!allowed(host, config.private)) throw new Error(networkMessage(config.private))
  } else if (
    host.length > 253 ||
    !host.includes('.') ||
    host.endsWith('.localhost') ||
    host.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  ) {
    throw new Error('Enter a fully qualified hostname or IP address.')
  }
  const port = web ? null : config.port
  if (!web && (port === null || !Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error('Enter a service port between 1 and 65535.')
  return {
    ...config,
    target: web ? url.href : host,
    port,
    contains: web ? config.contains : '',
    certDays: config.kind === 'tcp' || url.protocol === 'http:' ? 0 : config.certDays,
    phoneMin: config.private || url.protocol === 'http:' ? 0 : config.phoneMin,
  }
}

async function resolveHost(host: string, local: boolean, signal: AbortSignal) {
  if (isIP(host)) return { host } // Already checked by normalizeTarget.
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    lookup(host, { all: true })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
  // Reject mixed public/private answers before connecting. Node can race the
  // resolved families, but its socket must never perform a second DNS lookup.
  if (!addresses.length || addresses.some(({ address }) => !allowed(address, local))) return null
  const first = addresses[0]
  if (addresses.length === 1) return { host: first.address }
  const pinned: LookupFunction = (_name, options, done) => {
    queueMicrotask(() => {
      if (options.all) done(null, addresses)
      else done(null, first.address, first.family)
    })
  }
  return { host, lookup: pinned, autoSelectFamily: true }
}

function expiry(socket: Socket) {
  if (!(socket instanceof TLSSocket)) return null
  const expires = Date.parse(socket.getPeerCertificate()?.valid_to)
  return Number.isFinite(expires) ? Math.floor((expires - Date.now()) / 86_400_000) : null
}

type Result = Pick<Observation, 'state' | 'detail'>

async function evaluate(response: IncomingMessage, contains: string): Promise<Result> {
  const code = response.statusCode ?? 0
  if (code === 407 || code === 511 || response.headers['cf-mitigated'] === 'challenge')
    return { state: 'unknown', detail: 'A sign-in or verification page interrupted the check.' }
  if (code >= 300 && code < 400)
    return { state: 'failed', detail: `HTTP ${code} redirect. Use the final URL.` }
  if (code < 200 || code >= 300) return { state: 'failed', detail: `HTTP ${code}` }
  if (contains) {
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
      return { state: 'unknown', detail: 'The response was compressed. Text could not be checked.' }
    const sample: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      const part = chunk.subarray(0, SAMPLE_BYTES - size)
      sample.push(part)
      size += part.length
      if (size >= SAMPLE_BYTES) break
    }
    if (!Buffer.concat(sample).toString('utf8').includes(contains))
      return { state: 'failed', detail: 'Expected text was missing from the first 64 KiB.' }
  }
  return { state: 'ok', detail: `HTTP ${code}` }
}

function failure(error: unknown, timedOut: boolean, resolved: boolean): Result {
  if (timedOut || (error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT')
    return resolved
      ? { state: 'failed', detail: 'The service did not respond in time.' }
      : { state: 'unknown', detail: 'The name lookup timed out.' }
  const code = (error as NodeJS.ErrnoException)?.code ?? ''
  if (code === 'ECONNREFUSED')
    return { state: 'failed', detail: 'The service refused the connection.' }
  if (code === 'ENOTFOUND') return { state: 'failed', detail: 'The hostname could not be found.' }
  if (code === 'CERT_HAS_EXPIRED')
    return { state: 'failed', detail: 'The TLS certificate expired.' }
  if (/CERT|^ERR_(?:TLS|SSL)_|^UNABLE_TO_VERIFY/.test(code))
    return { state: 'failed', detail: 'A verified TLS connection could not be established.' }
  return { state: 'unknown', detail: 'Could not confirm a response from this network.' }
}

/** One unauthenticated request or connection. Never follow redirects or store the response. */
export async function probeMonitor(config: MonitorConfig): Promise<Observation> {
  const at = Math.floor(Date.now() / 1000)
  const started = performance.now()
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let resolved = false
  let ms: number | null = null
  let days: number | null = null
  let result: Result
  try {
    const check = normalizeTarget(config)
    const url = check.kind === 'web' ? new URL(check.target) : null
    const name = url ? unbracket(url.hostname) : check.target
    const connection = await resolveHost(name, check.private, signal)
    if (!connection) {
      result = { state: 'unknown', detail: networkMessage(check.private) }
    } else {
      resolved = true
      const servername = isIP(name) ? undefined : name
      if (url) {
        const request = url.protocol === 'https:' ? getSecure : get
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
          const { host: hostname, ...family } = connection
          const options = {
            ...family,
            hostname,
            port: url.port || undefined,
            servername,
            rejectUnauthorized: true,
            signal,
            agent: false as const,
            path: url.pathname,
            headers: { host: url.host, 'accept-encoding': 'identity' },
          }
          // A connection closed without response headers (for example, an
          // unexpected protocol switch) must not leave the check pending.
          request(options, resolve).once('error', reject).once('close', reject)
        })
        try {
          ms = Math.round(performance.now() - started)
          days = expiry(response.socket)
          result = await evaluate(response, check.contains)
        } finally {
          response.destroy()
        }
      } else {
        const tls = check.kind === 'tls'
        const options = { ...connection, port: Number(check.port), servername }
        const socket = tls
          ? connectSecure({ ...options, rejectUnauthorized: true })
          : connect(options)
        try {
          await once(socket, tls ? 'secureConnect' : 'connect', { signal })
          ms = Math.round(performance.now() - started)
          days = expiry(socket)
          result = { state: 'ok', detail: tls ? 'TLS verified.' : 'Connection accepted.' }
        } finally {
          socket.destroy()
        }
      }
    }
  } catch (error) {
    result = failure(error, signal.aborted, resolved)
  }
  if (result.state === 'ok') {
    const warnings: string[] = []
    if (config.certDays && days !== null && days <= config.certDays)
      warnings.push(
        days === 0
          ? 'TLS certificate expires today.'
          : `TLS certificate expires in ${days} ${days === 1 ? 'day' : 'days'}.`,
      )
    if (config.slowMs && ms !== null && ms > config.slowMs)
      warnings.push(`Response took ${ms} ms, over the ${config.slowMs} ms limit.`)
    if (warnings.length) result = { state: 'warn', detail: warnings.join(' ') }
  }
  return { ...result, at, ms, days }
}

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { promisify } from 'node:util'
import { type FleetSettings, fleetFile } from '@aico/fleet/settings'
import { LAUNCH_SITE } from '@aico/notify'
import type { Monitor, MonitorList } from '@aico/shared/monitors'
import type { StatusAsset } from '@aico/shared/status-assets'
import type { TetherClient } from '@aico/tether-client'

const run = promisify(execFile)
type Peer = Pick<FleetSettings['peers'][number], 'name' | 'endpoint'>
type Host = Awaited<ReturnType<TetherClient['hostRoster']>>['items'][number]

/** Only direct IPv4 sockets. A loopback tunnel would measure the local proxy. */
export function directPeers(peers: readonly Peer[]) {
  return peers.flatMap(({ name, endpoint: { address, port } }) =>
    isIPv4(address) && !address.startsWith('127.') && Number.isInteger(port)
      ? [{ name, dest: address + ':' + port }]
      : [],
  )
}

export function roundTrips(peers: ReturnType<typeof directPeers>, sockets: string) {
  const times = new Map<string, number>()
  const samples = new Map<string, number[]>()
  const lines = sockets.trim().split('\n')
  for (let i = 0; i < lines.length - 1; i++) {
    const dest = lines[i]?.trim().split(/\s+/).at(-1)
    const timing = lines[i + 1]?.match(/\brtt:([\d.]+)\//)
    if (dest && timing && Number.isFinite(Number(timing[1]))) {
      const values = samples.get(dest) ?? []
      values.push(Number(timing[1]))
      samples.set(dest, values)
    }
  }
  for (const { name, dest } of peers) {
    const values = samples.get(dest)
    if (values?.length === 1 && peers.filter((p) => p.dest === dest).length === 1)
      times.set(name, values[0]!)
  }
  return times
}

async function linkTimes(hosts: readonly Pick<Host, 'name' | 'state'>[]) {
  try {
    const settings = JSON.parse(await readFile(fleetFile(process.env), 'utf8')) as FleetSettings
    const peers = directPeers(settings.peers).filter((p) =>
      hosts.some((host) => host.state === 'connected' && host.name === p.name),
    )
    if (peers.length) {
      const filter = peers.map((p) => 'dst ' + p.dest).join(' or ')
      const { stdout } = await run('ss', ['-tniH', 'state', 'established', filter])
      return roundTrips(peers, stdout)
    }
  } catch {
    // Non-Linux hosts and standalone hubs can still report connectivity.
  }
  return new Map<string, number>()
}

const linkStates = {
  connected: ['ok', 'Fleet link is up.'],
  powered_off: ['off', 'Powered off. The last backup evidence still applies.'],
  connecting: ['pending', 'Connecting to Fleet.'],
  offline: ['failed', 'Fleet link is down.'],
  identity_changed: ['warn', 'Fleet identity changed.'],
} as const

export async function fleetAssets(
  tether: Pick<TetherClient, 'hostRoster'>,
  project?: string,
  allowedHosts?: readonly string[],
  timings = linkTimes,
): Promise<StatusAsset[]> {
  if (allowedHosts?.length === 0) return []
  const roster = await tether.hostRoster().catch(() => null)
  const hosts = allowedHosts
    ? allowedHosts.map(
        (name) => roster?.items.find((host) => host.name === name) ?? { name, state: null },
      )
    : (roster?.items ?? [])
  if (!roster && !allowedHosts)
    return [
      {
        id: 'fleet',
        label: 'Fleet links',
        kind: 'link',
        state: 'unknown',
        detail: 'The hub could not read the Fleet roster.',
        source: 'Fleet',
      },
    ]
  const times = await timings(hosts.filter((host): host is Host => host.state !== null))
  return hosts.map((host, index) => {
    const [state, detail] = host.state
      ? linkStates[host.state]
      : (['unknown', 'No link report yet.'] as const)
    const rttMs = times.get(host.name)
    return {
      id: 'fleet:' + (allowedHosts ? 'own-' + (index + 1) : host.name),
      label: allowedHosts ? (hosts.length > 1 ? 'Your VM ' + (index + 1) : 'Your VM') : host.name,
      kind: 'link',
      source: 'Fleet',
      group: 'Fleet',
      project,
      state,
      detail,
      network: { type: 'fleet', ...(rttMs !== undefined && state === 'ok' && { rttMs }) },
      ...('listedAt' in host &&
        host.listedAt && { reportedAt: new Date(host.listedAt).toISOString() }),
    }
  })
}

// The launch check is published under a fixed identity. A matching project tag,
// hostname, custom monitor or inventory entry never publishes anything.
export function endpoints(list: MonitorList, project?: string, shared = false): StatusAsset[] {
  const result: StatusAsset[] = []
  for (const monitor of [...(list.builtins ?? []), ...list.monitors]) {
    const launch = monitor.id === LAUNCH_SITE.id && monitor.builtin?.source === 'launch'
    if (monitor.builtin?.source === 'group' || (shared && !launch)) continue
    const owner = launch ? LAUNCH_SITE.source : monitor.project || undefined
    if (project && project !== owner) continue
    const asset = endpoint(monitor, owner, launch)
    if (launch) result.unshift(asset)
    else result.push(asset)
  }
  if (
    project === LAUNCH_SITE.source ||
    result.some((asset) => asset.project === LAUNCH_SITE.source)
  ) {
    for (const [id, label] of [
      ['review', 'Review website'],
      ['previews', 'Private previews'],
    ] as const) {
      result.push({
        id: LAUNCH_SITE.source + '/' + id,
        label,
        group: 'SeeYouSunday',
        project: LAUNCH_SITE.source,
        kind: 'endpoint',
        state: 'unknown',
        network: { type: 'unmonitored' },
        source: 'Project endpoints',
        detail:
          'No availability check attached. A backup or deployment does not confirm site health.',
      })
    }
  }
  return result
}

function endpoint(m: Monitor, project: string | undefined, launch: boolean): StatusAsset {
  const type = m.builtin?.source === 'access' ? 'access' : m.kind === 'web' ? 'public' : m.kind
  const state = !m.enabled || m.builtin?.paused ? 'off' : (m.latest?.state ?? 'unknown')
  const checked = m.latest?.at
  const responseMs = m.latest?.ms
  const detail =
    type === 'access'
      ? 'This check reaches the sign-in page only.'
      : launch
        ? LAUNCH_SITE.detail
        : type === 'public'
          ? 'HTTP response check.'
          : type.toUpperCase() + ' connection check.'
  return {
    id: m.id,
    label: launch ? LAUNCH_SITE.title : m.title,
    project,
    kind: 'endpoint',
    group: launch ? 'SeeYouSunday' : 'Monitoring',
    source: 'Monitoring',
    state,
    detail,
    expected: 'Every ' + (m.builtin?.intervalMin ?? m.homeMin) + ' min',
    ...(checked && { reportedAt: new Date(checked * 1000).toISOString() }),
    network: { type, ...(state !== 'off' && responseMs != null && { responseMs }) },
  }
}

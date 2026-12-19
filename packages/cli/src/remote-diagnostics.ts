import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

const tether = 'tether@default.service'
const forwarder = (host: string) => `cloudflared-fleet-${host}.service`

// Journals contain unrelated traffic and potentially sensitive error details.
// Only emit recognized event types, error categories and measurements.
function evidence(host: string, unit: string, message: string) {
  if (unit === forwarder(host))
    return message.includes('websocket: bad handshake')
      ? { event: 'tunnel_handshake_failed' }
      : null
  if (unit !== tether) return null
  if (/^\[tether\] .* instance=default listening on /.test(message))
    return { event: 'local_tether_started' }
  if (
    message.startsWith('[fleet] Listener failed:') ||
    message.startsWith('[fleet] Local fleet socket failed:')
  )
    return { event: 'local_listener_failed' }
  const gap =
    /^\[fleet\] clock-gap kind=(clock_jump|loop_delay) wallMs=(-?\d+) monoMs=(\d+) tickMs=(\d+)$/.exec(
      message,
    )
  if (gap) return { event: `local_${gap[1]}`, wallMs: +gap[2], monoMs: +gap[3], tickMs: +gap[4] }
  const link = `[fleet] ${host}: `
  const hub = `[tether:hub] ${host}: `
  const transport = message.startsWith(link)
  if (!transport && !message.startsWith(hub)) return null
  const text = message.slice(transport ? link.length : hub.length)
  const code =
    /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|ENOENT)\b/.exec(
      text,
    )?.[1]
  const reason =
    code ??
    (text.includes('timed out')
      ? 'timeout'
      : text.includes('the link closed')
        ? 'closed'
        : undefined)
  if (transport) {
    if (text === 'connected' || text === 'disconnected') return { event: `transport_${text}` }
    if (text === 'Fleet connection is silent') return { event: 'transport_silent' }
    if (text.startsWith('dial failed: '))
      return {
        event: 'dial_failed',
        reason: code ?? (text === 'dial failed: silent' ? 'silent' : 'handshake'),
      }
    return code ? { event: 'transport_error', reason: code } : null
  }
  if (text === 'connected') return { event: 'sessions_synced' }
  if (text.startsWith('sync failed: ')) return { event: 'sync_failed', reason }
  const state = /^(offline|connecting|powered_off|identity_changed)(?: |;|$)/.exec(text)
  if (state) {
    const duration = /; liveMs=(\d+)$/.exec(text)
    return { event: state[1], reason, liveMs: duration ? +duration[1] : undefined }
  }
  const failed = /^session list failed (\d+) times /.exec(text)
  if (failed) {
    const age = /; ageMs=(\d+)$/.exec(text)
    return {
      event: 'sessions_cached',
      failures: +failed[1],
      reason,
      ageMs: age ? +age[1] : undefined,
    }
  }
  const fresh = /^session list recovered; staleMs=(\d+)$/.exec(text)
  return fresh ? { event: 'sessions_recovered', staleMs: +fresh[1] } : null
}

type Entry = NonNullable<ReturnType<typeof evidence>> & {
  at: string
  lastAt?: string
  count?: number
}

export async function timeline(host: string, lines: AsyncIterable<string>) {
  const events: Entry[] = []
  let previous: string | undefined
  for await (const line of lines) {
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof row?.MESSAGE !== 'string' || typeof row._SYSTEMD_USER_UNIT !== 'string') continue
    const detail = evidence(host, row._SYSTEMD_USER_UNIT, row.MESSAGE)
    if (
      !detail ||
      typeof row.__REALTIME_TIMESTAMP !== 'string' ||
      !/^\d+$/.test(row.__REALTIME_TIMESTAMP)
    )
      continue
    const date = new Date(Number(row.__REALTIME_TIMESTAMP) / 1000)
    if (!Number.isFinite(date.getTime())) continue
    const at = date.toISOString()
    const key = JSON.stringify(detail)
    const last = events.at(-1)
    if (last && previous === key) {
      last.lastAt = at
      last.count = (last.count ?? 1) + 1
    } else {
      events.push({ at, ...detail })
      previous = key
    }
  }
  return events
}

export async function linkHistory(host: string, since: string) {
  const journal = spawn(
    'journalctl',
    [
      '--user',
      '--no-pager',
      '--output=json',
      '--output-fields=MESSAGE,_SYSTEMD_USER_UNIT',
      `--unit=${tether}`,
      `--unit=${forwarder(host)}`,
      `--since=${since}`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const exited = once(journal, 'close').then(
    ([code]) => code,
    () => -1,
  )
  const events = await timeline(host, createInterface({ input: journal.stdout }))
  if ((await exited) !== 0)
    throw new Error('Could not read the local journal. Check --since and journal access.')
  return events
}

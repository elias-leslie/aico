import { expect, it } from 'vitest'
import { timeline } from './remote-diagnostics'

async function* journal(...entries: (string | [string, string])[]) {
  let second = 0
  for (const entry of entries) {
    const [unit, message] = typeof entry === 'string' ? ['tether@default.service', entry] : entry
    yield JSON.stringify({
      _SYSTEMD_USER_UNIT: unit,
      MESSAGE: message,
      __REALTIME_TIMESTAMP: String(second++ * 1000000),
    })
  }
}

it('distinguishes transport, sync, stale lists and recovery across versions', async () => {
  const events = await timeline(
    'vm',
    journal(
      '[fleet] vm: connected',
      '[tether:hub] vm: connected',
      '[tether:hub] vm: session list failed 3 times (timed out after 1500 ms); using its last list for 30s',
      '[tether:hub] vm: session list failed 3 times (timed out after 1500 ms); using its last list for 30s',
      '[tether:hub] vm: session list failed 3 times (sessions answered 500); using its last list for 30s; ageMs=900',
      '[tether:hub] vm: session list recovered; staleMs=50000',
      '[fleet] vm: Fleet connection is silent',
      '[fleet] vm: disconnected',
      '[tether:hub] vm: offline (the link closed); liveMs=98000',
      '[tether:hub] vm: powered_off',
    ),
  )
  expect(events.map((e) => e.event)).toEqual([
    'transport_connected',
    'sessions_synced',
    'sessions_cached',
    'sessions_cached',
    'sessions_recovered',
    'transport_silent',
    'transport_disconnected',
    'offline',
    'powered_off',
  ])
  expect(events[2]).toMatchObject({
    at: '1970-01-01T00:00:02.000Z',
    count: 2,
    lastAt: '1970-01-01T00:00:03.000Z',
    reason: 'timeout',
  })
  expect(events[3]).toMatchObject({ ageMs: 900 })
  expect(events[4]).toMatchObject({ staleMs: 50000 })
  expect(events[7]).toMatchObject({ liveMs: 98000, reason: 'closed' })
})

it('keeps local clock evidence separate and never echoes journal text or other machines', async () => {
  const events = await timeline(
    'vm',
    journal(
      ['other.service', '[fleet] vm: connected'],
      '[fleet] vm-other: disconnected',
      '[fleet] vm: tool login delivery failed',
      '[fleet] vm: dial failed: ECONNREFUSED',
      '[tether:hub] vm: sync failed: write EPIPE secret',
      '[fleet] clock-gap kind=clock_jump wallMs=-9000 monoMs=5000 tickMs=5000',
      '[fleet] clock-gap kind=loop_delay wallMs=11000 monoMs=11000 tickMs=5000',
      ['cloudflared-fleet-other.service', 'websocket: bad handshake'],
      ['cloudflared-fleet-vm.service', 'websocket: bad handshake url=secret'],
      '[tether:hub] vm: identity_changed (secret)',
      '[fleet] Listener failed: secret',
      '[tether] 1.0 instance=default listening on /secret',
    ),
  )
  expect(events.map((e) => e.event)).toEqual([
    'dial_failed',
    'sync_failed',
    'local_clock_jump',
    'local_loop_delay',
    'tunnel_handshake_failed',
    'identity_changed',
    'local_listener_failed',
    'local_tether_started',
  ])
  expect(events[0]).toMatchObject({ reason: 'ECONNREFUSED' })
  expect(events[1]).toMatchObject({ reason: 'EPIPE' })
  expect(events[2]).toMatchObject({ wallMs: -9000 })
  expect(JSON.stringify(events)).not.toContain('secret')
})

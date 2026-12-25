import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { outboxDir, type StatusRow } from '@aico/status'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultWatchDeps,
  deployWatchCommand,
  isHostStopping,
  queueDeployWatch,
  resolveWatchTargets,
  runDeployWatch,
  type WatchDeps,
  type WatchProjectRecord,
  watchUnitName,
} from './deploy-watch'

function harness(options: {
  record?: WatchProjectRecord | null
  identity?: {
    runtime?: {
      backend_port?: number
      frontend_port?: number
      health_endpoint?: string
      base_url?: string
    }
  } | null
  probes?: number[]
  stoppingAt?: number
}) {
  let clock = Date.parse('2026-12-11T12:00:00Z')
  let probeIdx = 0
  let stopCalls = 0
  const rows: StatusRow[] = []
  const logs: string[] = []
  const probedUrls: string[] = []
  const ran: { file: string; args: string[] }[] = []

  const deps: WatchDeps = {
    run: (file, args) => {
      ran.push({ file, args })
      return { code: 0, out: '', err: '' }
    },
    env: {},
    now: () => clock,
    out: (line) => logs.push(line),
    projectRecord: () =>
      options.record !== undefined
        ? options.record
        : {
            id: 'myapp',
            root_path: '/srv/workspaces/projects/myapp',
            base_url: 'http://127.0.0.1:4100',
            health_endpoint: '/api/health',
            backend_port: 4100,
          },
    readIdentity: () => options.identity ?? null,
    probe: async (url) => {
      probedUrls.push(url)
      const status = options.probes?.[probeIdx] ?? 200
      probeIdx += 1
      return status
    },
    stopping: async () => {
      stopCalls += 1
      return options.stoppingAt !== undefined && stopCalls >= options.stoppingAt
    },
    sleep: async (ms) => {
      clock += ms
    },
    report: async (row) => {
      rows.push(row)
    },
    self: '/lib/aico/ops/aico-ops.mjs',
  }

  return { deps, rows, logs, probedUrls, ran }
}

describe('resolveWatchTargets', () => {
  it('prefers loopback base_url + health_endpoint and adds distinct frontend port', () => {
    const targets = resolveWatchTargets(
      {
        id: 'app',
        base_url: 'http://127.0.0.1:8080',
        health_endpoint: '/healthz',
        backend_port: 8080,
        frontend_port: 3000,
      },
      null,
    )
    expect(targets.map((t) => [t.label, t.url])).toEqual([
      ['health', 'http://127.0.0.1:8080/healthz'],
      ['page', 'http://127.0.0.1:3000/'],
    ])
  })

  it('uses backend_port on loopback rather than a public base_url behind Access', () => {
    const targets = resolveWatchTargets(
      {
        id: 'app',
        base_url: 'https://app.summitflow.dev',
        health_endpoint: 'ready',
        backend_port: 3002,
      },
      null,
    )
    expect(targets.map((t) => t.url)).toEqual(['http://127.0.0.1:3002/ready'])
  })

  it('falls back to identity runtime when registry omits ports', () => {
    const targets = resolveWatchTargets(
      { id: 'app' },
      { runtime: { backend_port: 5000, health_endpoint: '/status' } },
    )
    expect(targets.map((t) => t.url)).toEqual(['http://127.0.0.1:5000/status'])
  })
})

describe('runDeployWatch', () => {
  it('probes over a bounded window and writes ok deploy:<project> rows with no next_run', async () => {
    const h = harness({ probes: [200, 200, 200] })
    const result = await runDeployWatch(
      'myapp',
      {
        sha: 'abcdef1234567890',
        config: { checks: 3, intervalSeconds: 10, failThreshold: 2 },
        machine: 'ws',
      },
      h.deps,
    )
    expect(result.outcome).toBe('ok')
    expect(result.passed).toBe(3)
    expect(h.probedUrls).toEqual([
      'http://127.0.0.1:4100/api/health',
      'http://127.0.0.1:4100/api/health',
      'http://127.0.0.1:4100/api/health',
    ])
    expect(h.rows.at(-1)).toMatchObject({
      id: 'deploy:myapp',
      kind: 'service',
      project: 'myapp',
      machine: 'ws',
      state: 'ok',
      actions: [{ kind: 'log', ref: 'aico logs myapp' }],
    })
    expect(h.rows.at(-1)).not.toHaveProperty('next_run')
  })

  it('writes failed deploy:<project> row once failures reach failThreshold', async () => {
    const h = harness({ probes: [200, 502, 0, 200] })
    const result = await runDeployWatch(
      'myapp',
      {
        sha: 'abcdef1234567890',
        config: { checks: 4, intervalSeconds: 5, failThreshold: 2 },
        machine: 'ws',
      },
      h.deps,
    )
    expect(result.outcome).toBe('failed')
    expect(result.checksRun).toBe(3)
    expect(result.failed).toBe(2)
    expect(h.rows.at(-1)).toMatchObject({
      id: 'deploy:myapp',
      state: 'failed',
      actions: [{ kind: 'log', ref: 'aico logs myapp' }],
    })
    expect(h.rows.at(-1)?.meaning).toContain('Health check failed · 2 of 3 rounds failed')
  })

  it('respects "off is just off": host shutdown mid-watch records off/cut, never failed or late', async () => {
    // Host enters stopping right after probe returns 0 (service shutting down ahead of watch).
    const h = harness({ probes: [200, 0], stoppingAt: 4 })
    const result = await runDeployWatch(
      'myapp',
      {
        sha: 'abcdef1234567890',
        config: { checks: 4, intervalSeconds: 10, failThreshold: 1 },
        machine: 'ws',
      },
      h.deps,
    )
    expect(result.outcome).toBe('cut')
    expect(result.meaning).toBe('Check stopped during shutdown')
    expect(h.rows.some((row) => row.state === 'failed')).toBe(false)
    expect(h.rows.at(-1)).toMatchObject({
      id: 'deploy:myapp',
      state: 'off',
    })
    expect(h.rows.at(-1)).not.toHaveProperty('next_run')
  })

  it('respects AbortSignal (SIGTERM) mid-watch by recording off, never failed', async () => {
    const controller = new AbortController()
    const h = harness({ probes: [200] })
    h.deps.sleep = async () => {
      controller.abort()
    }
    const result = await runDeployWatch(
      'myapp',
      {
        sha: 'abcdef1234567890',
        config: { checks: 4, intervalSeconds: 30, failThreshold: 1 },
        signal: controller.signal,
        machine: 'ws',
      },
      h.deps,
    )
    expect(result.outcome).toBe('cut')
    expect(h.rows.at(-1)?.state).toBe('off')
  })

  it('counts a recovered round once and retains revision, probe and timestamp evidence', async () => {
    const h = harness({ probes: [502, 200, 200, 200] })
    const result = await runDeployWatch(
      'myapp',
      { sha: 'abcdef1234567890', config: { checks: 4, failThreshold: 2 } },
      h.deps,
    )
    expect(h.rows.map((row) => row.state)).toEqual(['warn', 'ok', 'ok', 'ok'])
    expect(h.rows[0]?.meaning).toContain('round 1 of 4 · 0 passed')
    expect(h.rows[2]?.meaning).toContain('Checking release · round 3 of 4 · 2 passed')
    expect(result).toMatchObject({
      outcome: 'ok',
      passed: 3,
      failed: 1,
      meaning: 'Deployed · 3 of 4 rounds passed',
    })
    expect(h.logs[0]).toContain(h.rows[0]?.last_run)
    expect(h.logs[0]).toContain('abcdef1234567890 · http://127.0.0.1:4100/api/health answered 502')
  })

  it('keeps a failed deploy report while the hub is unavailable and replaces it on recovery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aico-watch-'))
    const report = defaultWatchDeps({ AICO_DATA_DIR: root }).report
    const post = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', post)
    try {
      const h = harness({ probes: [503, 200] })
      h.deps.report = report
      await runDeployWatch('myapp', { config: { checks: 1 } }, h.deps)
      const dir = outboxDir(root)
      const [name] = readdirSync(dir)
      if (!name) throw new Error('Missing queued release Status')
      expect(JSON.parse(readFileSync(join(dir, name), 'utf8'))).toMatchObject({
        id: 'deploy:myapp',
        state: 'failed',
      })
      await runDeployWatch('myapp', { config: { checks: 1 } }, h.deps)
      expect(readdirSync(dir)).toEqual([])
      expect(post).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails on a failed final round below threshold', async () => {
    const h = harness({ probes: [200, 503] })
    const result = await runDeployWatch(
      'myapp',
      { config: { checks: 2, failThreshold: 2 } },
      h.deps,
    )
    expect(result).toMatchObject({
      outcome: 'failed',
      meaning: 'Health check failed · 1 of 2 rounds failed',
    })
  })

  it('marks the check off when a project has no HTTP health endpoint configured', async () => {
    const h = harness({ record: { id: 'libonly' }, identity: null })
    const result = await runDeployWatch('libonly', { sha: '1234567890', machine: 'ws' }, h.deps)
    expect(result.outcome).toBe('skipped')
    expect(h.rows).toHaveLength(1)
    expect(h.rows[0]?.state).toBe('off')
    expect(result.meaning).toBe('Deployed · no health check configured')
  })
})

describe('queueDeployWatch and CLI', () => {
  it('stops prior watch unit and launches a transient systemd unit via systemd-run', () => {
    const calls: { file: string; args: string[] }[] = []
    const ok = queueDeployWatch(
      'myapp',
      'abc1234567',
      { HOME: '/home/k' },
      '/opt/ops.mjs',
      (file, args) => {
        calls.push({ file, args })
        return { code: 0, out: '', err: '' }
      },
    )
    expect(ok).toBe(true)
    expect(calls[0]).toEqual({
      file: 'systemctl',
      args: ['--user', 'stop', `${watchUnitName('myapp')}.service`],
    })
    expect(calls[2]?.file).toBe('systemd-run')
    expect(calls[2]?.args).toContain('--no-ask-password')
    expect(calls[2]?.args).toContain(watchUnitName('myapp'))
    expect(calls[2]?.args.slice(-5)).toEqual(
      ['/opt/ops.mjs', 'deploy', 'watch', 'myapp', '--sha', 'abc1234567'].slice(-5),
    )
  })

  it('records failed row via --failed CLI flag and detects systemd stopping state', async () => {
    const h = harness({})
    const code = await deployWatchCommand(
      ['myapp', '--failed', '--sha', 'deadbeef00', '--meaning', 'Restart health failed'],
      h.deps,
    )
    expect(code).toBe(0)
    expect(h.rows[0]).toMatchObject({
      id: 'deploy:myapp',
      state: 'failed',
      meaning: 'Restart health failed',
    })

    expect(isHostStopping(() => ({ code: 1, out: 'stopping\n', err: '' }), {})).toBe(true)
    expect(isHostStopping(() => ({ code: 0, out: 'running\n', err: '' }), {})).toBe(false)
  })
})

// Live Codex app-server rate-limit probe: JSON-RPC parsing, stdio handshake,
// bounded timeouts, binary discovery, and clean fallback to session JSONL logs.
// Never spawns the real `codex` binary.

import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type CodexAppServerProcess,
  type CodexSpawnFn,
  collectCodexLive,
  findCodexBinary,
  parseCodexRateLimits,
  probeCodexRateLimits,
} from './codex'
import { collect } from './collect'
import { openUsage } from './db'
import { loadFacts } from './facts'
import { spendRow } from './spend'

const NOW = Date.parse('2026-12-11T19:40:00.000Z')
const HOUR = 3_600_000

let dir: string
let home: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-codex-probe-'))
  home = join(dir, 'home')
  mkdirSync(home)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

class FakeAppServer extends EventEmitter implements CodexAppServerProcess {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  received: Record<string, unknown>[] = []

  constructor(
    private readonly onMessage?: (msg: Record<string, unknown>, proc: FakeAppServer) => void,
  ) {
    super()
    let buf = ''
    this.stdin.on('data', (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      for (;;) {
        const nl = buf.indexOf('\n')
        if (nl < 0) break
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        this.received.push(msg)
        this.onMessage?.(msg, this)
      }
    })
  }

  send(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(): boolean {
    this.killed = true
    return true
  }
}

const PRO_RATE_LIMITS_RESULT = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    primary: {
      usedPercent: 0,
      windowDurationMins: 10080,
      resetsAt: 1797622364,
    },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType: 'pro',
  },
}

const PRO_ACCOUNT_RESULT = {
  account: {
    type: 'chatgpt',
    planType: 'pro',
  },
  requiresOpenaiAuth: true,
}

describe('parseCodexRateLimits', () => {
  it('parses live $200 Pro app-server payload (weekly 10080m, secondary null)', () => {
    const parsed = parseCodexRateLimits(
      { rateLimits: PRO_RATE_LIMITS_RESULT, account: PRO_ACCOUNT_RESULT },
      NOW,
    )
    expect(parsed.planType).toBe('pro')
    expect(parsed.events).toEqual([
      {
        provider: 'codex',
        window_minutes: 10080,
        observedAt: NOW,
        used_percent: 0,
        resetsAt: 1797622364 * 1000,
        source: 'codex_app_server',
        plan_type: 'pro',
      },
    ])
  })

  it('falls back to account/read planType and rateLimitsByLimitId.codex when needed', () => {
    const parsed = parseCodexRateLimits(
      {
        rateLimits: {
          rateLimitsByLimitId: {
            codex: {
              primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1797600000 },
              secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1797622364 },
              planType: null,
            },
          },
        },
        account: { account: { planType: 'plus' } },
      },
      NOW,
    )
    expect(parsed.planType).toBe('plus')
    expect(parsed.events).toHaveLength(2)
    expect(parsed.events.map((e) => [e.window_minutes, e.used_percent, e.plan_type])).toEqual([
      [300, 18, 'plus'],
      [10080, 42, 'plus'],
    ])
  })

  it('returns empty events safely for missing or malformed payloads', () => {
    expect(parseCodexRateLimits(null, NOW)).toEqual({ events: [], planType: null })
    expect(parseCodexRateLimits({ rateLimits: { rateLimits: { primary: null } } }, NOW)).toEqual({
      events: [],
      planType: null,
    })
  })
})

describe('probeCodexRateLimits (mocked app-server JSON-RPC)', () => {
  it('reads quota and visible model choices together, retaining only routing fields', async () => {
    const fake = new FakeAppServer((msg, proc) => {
      if (msg.method === 'initialize') {
        proc.send({ jsonrpc: '2.0', id: 1, result: { userAgent: 'codex-cli' } })
      } else if (msg.method === 'account/rateLimits/read') {
        // Deliver id 3 before id 2, split across two chunks to test line buffering.
        const line = `${JSON.stringify({ jsonrpc: '2.0', id: 3, result: PRO_RATE_LIMITS_RESULT })}\n`
        proc.stdout.write(line.slice(0, 40))
        proc.stdout.write(line.slice(40))
      } else if (msg.method === 'account/read') {
        proc.send({ jsonrpc: '2.0', method: 'account/updated', params: {} }) // server notification ignored
        proc.send({ jsonrpc: '2.0', id: 2, result: PRO_ACCOUNT_RESULT })
      } else if (msg.method === 'model/list') {
        const model = {
          model: 'gpt-6.3-astra',
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'xhigh', description: 'Extra high' }],
        }
        proc.send({
          id: msg.id,
          result:
            msg.id === 4
              ? { data: [{ ...model, hidden: true, model: 'hidden' }], nextCursor: 'more' }
              : { data: [model], nextCursor: null },
        })
      }
    })
    let seenArgs: readonly string[] = []
    const spawnFn: CodexSpawnFn = (_cmd, args) => {
      seenArgs = args
      return fake
    }

    const payload = await probeCodexRateLimits({
      bin: '/fake/codex',
      home,
      env: {},
      timeoutMs: 1000,
      spawnFn,
    })

    expect(seenArgs).toEqual(['app-server', '--stdio'])
    expect(payload).toEqual({
      rateLimits: PRO_RATE_LIMITS_RESULT,
      account: PRO_ACCOUNT_RESULT,
      models: [{ model: 'gpt-6.3-astra', isDefault: true, efforts: ['xhigh'] }],
    })
    expect(fake.killed).toBe(true)
    expect(fake.received.map((m) => m.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'account/rateLimits/read',
      'model/list',
      'model/list',
    ])
    expect(fake.received.at(-1)?.params).toEqual({ cursor: 'more' })
  })

  it('keeps usable quota if the model list is unavailable', async () => {
    const fake = new FakeAppServer((msg, proc) => {
      if (msg.method === 'model/list') proc.send({ id: msg.id, error: { code: -32601 } })
      else if (msg.id) proc.send({ id: msg.id, result: msg.id === 3 ? PRO_RATE_LIMITS_RESULT : {} })
    })
    expect(
      await probeCodexRateLimits({ bin: '/fake/codex', home, env: {}, spawnFn: () => fake }),
    ).toEqual({ rateLimits: PRO_RATE_LIMITS_RESULT, account: {} })
  })

  it('enforces bounded timeout, kills stalled child, and returns null when offline/hanging', async () => {
    const fake = new FakeAppServer() // never responds
    const spawnFn: CodexSpawnFn = () => fake

    const payload = await probeCodexRateLimits({
      bin: '/fake/codex',
      home,
      env: {},
      timeoutMs: 30,
      spawnFn,
    })

    expect(payload).toBeNull()
    expect(fake.killed).toBe(true)
  })

  it('returns null cleanly on spawn errors, JSON-RPC errors, or early exit', async () => {
    const errorSpawn: CodexSpawnFn = () => {
      const proc = new FakeAppServer()
      queueMicrotask(() => proc.emit('error', new Error('ENOENT')))
      return proc
    }
    expect(
      await probeCodexRateLimits({
        bin: '/fake/codex',
        home,
        env: {},
        timeoutMs: 200,
        spawnFn: errorSpawn,
      }),
    ).toBeNull()

    const rpcErrorSpawn: CodexSpawnFn = () =>
      new FakeAppServer((msg, proc) => {
        if (msg.method === 'initialize') proc.send({ id: 1, result: {} })
        else if (msg.method === 'account/read')
          proc.send({ id: 2, error: { code: -32000, message: 'offline' } })
        else if (msg.method === 'account/rateLimits/read')
          proc.send({ id: 3, error: { code: -32000, message: 'offline' } })
      })
    expect(
      await probeCodexRateLimits({
        bin: '/fake/codex',
        home,
        env: {},
        timeoutMs: 200,
        spawnFn: rpcErrorSpawn,
      }),
    ).toBeNull()
  })
})

describe('findCodexBinary', () => {
  const makeExe = (path: string) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '#!/bin/sh\nexit 0\n')
    chmodSync(path, 0o755)
    return path
  }

  it('prefers AICO_CODEX_BIN, then PATH, then ~/.codex/bin/codex, then ~/.local/bin/codex', () => {
    expect(findCodexBinary({}, home)).toBeNull()

    const localBin = makeExe(join(home, '.local', 'bin', 'codex'))
    expect(findCodexBinary({}, home)).toBe(localBin)

    const codexBin = makeExe(join(home, '.codex', 'bin', 'codex'))
    expect(findCodexBinary({}, home)).toBe(codexBin)

    const pathBin = makeExe(join(dir, 'path-bin', 'codex'))
    expect(findCodexBinary({ PATH: join(dir, 'path-bin') }, home)).toBe(pathBin)

    const overrideBin = makeExe(join(dir, 'override', 'my-codex'))
    expect(
      findCodexBinary({ AICO_CODEX_BIN: overrideBin, PATH: join(dir, 'path-bin') }, home),
    ).toBe(overrideBin)
    expect(findCodexBinary({ AICO_CODEX_BIN: join(dir, 'missing') }, home)).toBeNull()
  })
})

describe('collect() integration: live Pro probe + session-log fallback', () => {
  function writeStaleCodexLogs() {
    const folder = join(home, 'codex', '2026', '12', '11')
    mkdirSync(folder, { recursive: true })
    const file = join(folder, 'rollout-1.jsonl')
    const staleAt = Date.parse('2026-12-11T14:04:00.000Z')
    writeFileSync(
      file,
      `${[
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 's1', cwd: '/srv/workspaces/projects/aico' },
        }),
        JSON.stringify({
          type: 'turn_context',
          payload: { model: 'gpt-6.1-sol', service_tier: 'standard' },
        }),
        JSON.stringify({
          timestamp: new Date(staleAt).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { total_tokens: 1000 },
              last_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 200 },
            },
            rate_limits: {
              plan_type: 'free',
              primary: {
                window_minutes: 43200,
                used_percent: 1,
                resets_at: Date.parse('2027-01-08T21:09:00.000Z') / 1000,
              },
              secondary: null,
              credits: { balance: '0', unlimited: false },
            },
          },
        }),
      ].join('\n')}\n`,
    )
    utimesSync(file, staleAt / 1000, staleAt / 1000)
  }

  it('picks up live $200 Pro 10080m quota immediately on collect() without waiting for a session turn', async () => {
    writeStaleCodexLogs()
    const db = openUsage(':memory:')
    const plans = {
      plans: [
        {
          provider: 'codex',
          plan: 'free',
          monthly_usd: 0,
          price_verified: true,
          effective_from: '2026-12-09T21:09:23.000Z',
          effective_to: '2026-12-11T19:32:45.000Z',
          evidence: null,
        },
        {
          provider: 'codex',
          plan: 'pro',
          monthly_usd: 200,
          price_verified: true,
          effective_from: '2026-12-11T19:32:45.000Z',
          effective_to: null,
          evidence: null,
        },
      ],
      lots: [],
    }

    const done = await collect(db, {
      dataDir: dir,
      home,
      env: { XDG_STATE_HOME: join(home, 'state'), AICO_CODEX_SESSIONS: join(home, 'codex') },
      fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
      now: NOW,
      plans,
      probeCodex: async () => ({
        rateLimits: PRO_RATE_LIMITS_RESULT,
        account: PRO_ACCOUNT_RESULT,
        models: [{ model: 'gpt-6.3-astra', isDefault: true, efforts: ['xhigh'] }],
      }),
    })

    expect(done.failed).toEqual([])
    const nowIso = new Date(NOW).toISOString()
    const facts = loadFacts(db, plans, nowIso)
    expect(facts.codex_models).toEqual([
      { model: 'gpt-6.3-astra', isDefault: true, efforts: ['xhigh'] },
    ])
    expect(loadFacts(db, plans, new Date(NOW + HOUR).toISOString()).codex_models).toBeUndefined()
    expect(facts.readings).toEqual([
      {
        provider: 'codex',
        window_minutes: 10080,
        observed_at: nowIso,
        used_percent: 0,
        resets_at: new Date(1797622364 * 1000).toISOString(),
        source: 'codex_app_server',
      },
    ])

    const row = spendRow(
      { id: 'codex', name: 'Codex' },
      { facts, plans, machine: 'm', now: nowIso, collectedAt: done.at, problems: done.problems },
    )
    expect(row.state).toBe('ok')
    expect(row.meaning).toBe('Available now. Windows: weekly 100% left. Plan: pro.')
  })

  it('falls back cleanly to ~/.codex/sessions JSONL readings when the live probe is unavailable or fails', async () => {
    writeStaleCodexLogs()
    const db = openUsage(':memory:')
    const plans = { plans: [], lots: [] }

    // Unavailable (returns null)
    const doneNull = await collect(db, {
      dataDir: dir,
      home,
      env: { XDG_STATE_HOME: join(home, 'state'), AICO_CODEX_SESSIONS: join(home, 'codex') },
      fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
      now: NOW,
      plans,
      probeCodex: async () => null,
    })
    expect(doneNull.failed).toEqual([])
    expect(doneNull.problems.codex).toBeUndefined()

    const facts = loadFacts(db, plans, new Date(NOW).toISOString())
    expect(facts.readings).toEqual([
      expect.objectContaining({
        provider: 'codex',
        window_minutes: 43200,
        used_percent: 1,
        source: 'codex_session_log',
      }),
    ])

    // Throwing probe also degrades cleanly without failing codex collection.
    const liveResult = await collectCodexLive(db, {
      home,
      env: {},
      now: NOW + HOUR,
      minIntervalS: 900,
      probeCodex: async () => {
        throw new Error('network unreachable')
      },
    })
    expect(liveResult).toEqual({ status: 'fallback', readings: 0, planType: null })
  })
})

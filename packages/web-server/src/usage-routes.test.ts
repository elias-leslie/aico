import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openUsage, putState, type UsageReport, usageDbPath } from '@aico/usage'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Router } from './http'
import { registerUsageRoutes } from './usage-routes'
import type { RequestUser } from './users'

// Local noon on Dec 11, 2026 (inside the Dec 9, 2026 – Jan 9, 2027 Pi Google AI Ultra pilot).
const NOW = new Date(2026, 11, 11, 12, 0, 0)
const day = (back: number) => {
  const d = new Date(2026, 11, 11 - back)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
let dir: string
let server: Server
let base: string
let currentUser: RequestUser | undefined

async function start(seed: (db: ReturnType<typeof openUsage>) => void) {
  const db = openUsage(usageDbPath(dir))
  seed(db)
  db.close()
  const router = new Router()
  registerUsageRoutes(router, {
    dataDir: dir,
    now: () => NOW,
    projects: () => [{ id: 'aico', name: 'Aico' }],
  })
  server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || '/', 'http://localhost'), currentUser)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No address')
  base = `http://127.0.0.1:${address.port}`
}

const daily = (
  db: ReturnType<typeof openUsage>,
  at: string,
  provider: string,
  over: {
    tokens?: number
    credits?: number
    requests?: number
    model?: string
    project?: string
    sessions?: number
  },
) =>
  db
    .prepare(
      `INSERT INTO daily (day, provider, model, project, requests, input_tokens, output_tokens, credits_drawn, sessions)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      at,
      provider,
      over.model ?? 'm',
      over.project ?? 'p',
      over.requests ?? 1,
      over.tokens ?? 0,
      over.credits ?? 0,
      over.sessions ?? 0,
    )

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aico-usage-api-'))
  currentUser = undefined
})
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  rmSync(dir, { recursive: true, force: true })
})

it('says usage was not collected yet instead of an empty report', async () => {
  await start(() => {})
  const res = await fetch(`${base}/api/usage`)
  expect(res.status).toBe(503)
  expect(((await res.json()) as { detail: string }).detail).toBe(
    'Aico has not collected usage yet.',
  )
})

it('reports windows, pools, bonus allowance, spend per day per provider, and what is not recorded', async () => {
  await start((db) => {
    putState(db, 'collected', { at: NOW.toISOString(), problems: {}, failed: [] })
    db.prepare(
      `INSERT INTO readings (provider, window_minutes, observed_at, used_percent, resets_at, source)
       VALUES ('opencode-go', 10080, ?, 100, ?, 'test'),
              ('opencode-go', 300, ?, 0, ?, 'test'),
              ('antigravity', 300, ?, 2, ?, 'agy_usage'),
              ('antigravity', 10080, ?, 1, ?, 'agy_usage'),
              ('antigravity-3p', 300, ?, 0, NULL, 'agy_usage'),
              ('antigravity-3p', 10080, ?, 0, NULL, 'agy_usage')`,
    ).run(
      NOW.toISOString(),
      new Date(NOW.getTime() + 2 * 86400_000).toISOString(),
      NOW.toISOString(),
      new Date(NOW.getTime() + 3600_000).toISOString(),
      NOW.toISOString(),
      new Date(NOW.getTime() + 4 * 3600_000).toISOString(),
      NOW.toISOString(),
      new Date(NOW.getTime() + 6 * 86400_000).toISOString(),
      NOW.toISOString(),
      NOW.toISOString(),
    )
    daily(db, day(3), 'claude', { tokens: 500, requests: 4 })
    daily(db, day(0), 'claude', { tokens: 900, requests: 6 })
    daily(db, day(1), 'codex', { tokens: 100, credits: 40.04 })
    daily(db, day(20), 'codex', { tokens: 100, credits: 5 })
    daily(db, day(0), 'antigravity', {
      tokens: 20_000,
      requests: 8,
      model: 'gemini-4-neon-xhigh',
      project: 'aico',
      sessions: 2,
    })
    daily(db, day(0), 'antigravity-3p', {
      tokens: 5_000,
      requests: 2,
      model: 'claude-opus-5-5',
      project: 'aico',
      sessions: 1,
    })
    daily(db, day(0), 'google-ai-ultra', {
      tokens: 12_000,
      requests: 4,
      model: 'gemini-4-hydrogen',
      project: 'aico',
      sessions: 1,
    })
  })
  const report = (await (await fetch(`${base}/api/usage`)).json()) as UsageReport
  expect(report.providers.map((p) => p.id)).toEqual([
    'claude',
    'codex',
    'antigravity',
    'google-ai-ultra',
    'opencode-go',
  ])
  const [claude, codex, agy, piUltra, go] = report.providers

  // Claude: tokens, 14 days up to today, quiet days are zero (recorded since its first row).
  expect(claude?.spend.unit).toBe('tokens')
  expect(claude?.spend.days).toHaveLength(14)
  expect(claude?.spend.days.filter((d) => d.recorded)).toHaveLength(4)
  expect(claude?.spend.days.find((d) => d.day === day(4))?.recorded).toBe(false)
  expect(claude?.spend.days.map((d) => d.tokens).slice(-1)).toEqual([900])
  expect(claude?.spend.days.find((d) => d.day === day(3))?.requests).toBe(4)
  expect(claude?.spend.days.find((d) => d.day === day(2))?.tokens).toBe(0)

  // Codex: credits, and only the days in range (the row from 20 days ago is outside it).
  expect(codex?.spend.unit).toBe('credits')
  expect(codex?.spend.recorded_since).toBe(day(20))
  expect(codex?.spend.days).toHaveLength(14)
  expect(codex?.spend.days.find((d) => d.day === day(1))?.credits).toBe(40)

  // Antigravity: both Gemini and Claude/GPT pools preserved separately; spend aggregates both pools.
  expect(agy?.status).toBe('ok')
  expect(
    agy?.pools?.map((pool) => [pool.id, pool.name, pool.windows.map((w) => w.left_percent)]),
  ).toEqual([
    ['antigravity', 'Gemini Models', [98, 99]],
    ['antigravity-3p', 'Claude and GPT models', [100, 100]],
  ])
  expect(agy?.spend.unit).toBe('tokens')
  expect(agy?.by_project.total).toBe(25_000)
  expect(agy?.by_project.items[0]?.name).toBe('Aico')

  // Google AI Ultra (Pi): separate 3rd-party bonus pool with no fake % windows.
  expect(piUltra?.status).toBe('ok')
  expect(piUltra?.windows).toEqual([])
  expect(piUltra?.allowance).toMatchObject({
    kind: 'third_party_bonus',
    separate_from: ['antigravity'],
    active: true,
  })
  expect(piUltra?.activity).toMatchObject({
    requests: 4,
    tokens: 12_000,
    sessions: 1,
  })
  expect(piUltra?.by_project.total).toBe(12_000)

  // OpenCode Go: no daily rows, so no days (the page says it is not recorded, not zero).
  expect(go?.spend).toEqual({ unit: null, recorded_since: null, days: [] })
  expect(go?.status).toBe('used_up')
  expect(go?.answer).toMatch(/^Used up until .* \(weekly\)$/)
  expect(go?.windows.map((w) => [w.label, w.state])).toEqual([
    ['5h', 'ok'],
    ['weekly', 'used_up'],
  ])
})

it('refuses collaborators on multi-user hubs with 403 owner_required', async () => {
  await start((db) => {
    putState(db, 'collected', { at: NOW.toISOString(), problems: {}, failed: [] })
  })
  currentUser = {
    email: 'partner@example.com',
    name: 'Partner',
    role: 'collaborator',
    mode: 'cloudflare-access',
    multiUser: true,
    permissions: {
      projects: ['aico'],
      hosts: ['collab-vm'],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: false,
    },
  }
  const res = await fetch(`${base}/api/usage`)
  expect(res.status).toBe(403)
  expect(await res.json()).toMatchObject({ error: 'owner_required' })
  for (const method of ['GET', 'PATCH']) {
    expect((await fetch(base + '/api/usage/automation', { method })).status).toBe(403)
  }
})

it('controls remain usable before the first collection and only change submitted fields', async () => {
  await start(() => {})
  const path = base + '/api/usage/automation'
  const change = (patch: unknown) =>
    fetch(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
  expect(await (await fetch(path)).json()).toMatchObject({
    rows: [],
    settings: { repairs: true, billing: true },
  })
  expect((await change({ billing: false, billingDailyLimit: -1 })).status).toBe(400)
  expect(await (await change({ repairs: false })).json()).toMatchObject({
    settings: { billing: true, repairs: false },
  })
  expect((await change({ billingDailyLimit: 5 })).status).toBe(200)
  expect(await (await fetch(path)).json()).toMatchObject({
    billingUsed: 0,
    settings: { repairs: false, billingDailyLimit: 5, providerChecks: true },
  })
})

import { siteChecks } from '@aico/shared/site-checks'
import { jobEnv, machineId, parseRow } from '@aico/status'
import { afterEach, expect, it, vi } from 'vitest'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { cloudflareGuard } from './cloudflare-guard'
import { monitoredSites } from './monitored-sites'
import type { readSiteHeaders } from './site-checks'

const now = new Date('2026-12-15T12:00:00Z')
const login = {
  status: 302,
  location: 'https://summitflow.cloudflareaccess.com/cdn-cgi/access/login/example?token=private',
}
const healthy: typeof readSiteHeaders = async (name) =>
  settings.publicPages.includes(name) ? { status: 200 } : login

afterEach(() => {
  vi.restoreAllMocks()
})

async function check(
  probe = healthy,
  { scheduled = true, home = true, publish = true, legacy = false } = {},
) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const head = vi.fn(probe)
  const run = vi.fn()
  const http = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url).startsWith(settings.tls.dohUrl))
      return Response.json({ Status: 0, Answer: [{ type: 1, data: '1.1.1.1' }] })
    expect(init?.method).toBe('POST')
    if (legacy && String(init?.body).includes('"response_ms"'))
      return Response.json({ detail: 'a row has no field response_ms' }, { status: 422 })
    return new Response(null, { status: publish ? 200 : 503 })
  })
  const code = await cloudflareGuard(
    ['sites', '--json', ...(scheduled ? ['--scheduled'] : [])],
    {
      AICO_WEB_URL: 'http://localhost:3002',
      ...(home && scheduled ? jobEnv(siteChecks.job, now.getTime(), 5, 'job-run') : {}),
    },
    {
      now: () => now,
      lookup: async (name) => [
        { address: name.startsWith('aico.') ? '127.0.0.1' : '8.8.8.8', family: 4 },
      ],
      head,
      run,
      http,
    },
  )
  const output = String(log.mock.calls.at(-1)?.[0] ?? '[]')
  const rows = (JSON.parse(output) as unknown[]).map(parseRow)
  const get = (label: string) => rows.find((row) => row.id === `${machineId()}/site-${label}`)
  const posts = http.mock.calls.filter(([, init]) => init?.method === 'POST')
  expect(run).not.toHaveBeenCalled()
  return { code, rows, get, output, posts, head, error }
}

it('reports only the configured pages and sign-in checks in one scheduled Status update', async () => {
  const { code, rows, output, get, posts, head } = await check()
  expect(code).toBe(0)
  expect(posts).toHaveLength(1)
  expect(String(posts[0][0])).toBe('http://localhost:3002/api/status/rows')
  expect(posts[0][1]?.body).toBe(output)
  expect(output).not.toContain('private')
  expect(head).toHaveBeenCalledWith('aico.summitflow.dev', '1.1.1.1')
  expect(head).toHaveBeenCalledTimes(siteChecks.accessLabels.length + settings.publicPages.length)
  expect(rows).toHaveLength(head.mock.calls.length + 1)
  expect(monitoredSites).toContainEqual({
    id: 'site:aico',
    target: 'aico.summitflow.dev',
    title: 'aico.summitflow.dev',
    public: false,
  })
  expect(monitoredSites.filter((site) => site.public).map((site) => site.target)).toEqual(
    settings.publicPages,
  )
  for (const site of monitoredSites) {
    const row = get(site.id.slice('site:'.length))
    expect(row?.what).toBe(site.title)
    expect(row?.response_ms).toBeGreaterThanOrEqual(0)
  }
  expect(get('summitflow')).not.toHaveProperty('response_ms')
  for (const label of siteChecks.accessLabels) {
    const name = `${label}.${settings.baseline.zone.name}`
    expect(settings.baseline.apps.some((app) => app.domains.includes(name))).toBe(true)
    expect(get(label)).toMatchObject({
      what: name,
      state: 'ok',
      meaning: expect.stringContaining('App health was not checked'),
      last_run: now.toISOString(),
      next_run: '2026-12-15T12:05:00.000Z',
      run_by: 'jobs/summitflow-sites',
      run_id: 'job-run',
    })
  }
  expect(get('summitflow')?.state).toBe('ok')
  expect(get(settings.publicPages[0].split('.')[0])).toMatchObject({
    what: 'SummitFlow Backups',
    meaning: expect.stringContaining('public homepage'),
  })
})

it('keeps public page failures, unexpected sign-in responses and connection failures separate', async () => {
  const { get, rows, code, output } = await check(async (name, address) => {
    if (settings.publicPages.includes(name)) return login
    if (name.startsWith('jobs.')) return { status: 200 }
    if (name.startsWith('port.')) throw Error('private details')
    if (name.startsWith('aico.'))
      return { status: 302, location: 'https://summitflow.cloudflareaccess.com.invalid/private' }
    if (name.startsWith('app.')) return { status: 403 }
    return healthy(name, address)
  })
  expect(code).toBe(0)
  expect(output).not.toContain('private')
  expect(rows.filter((row) => row.state === 'warn')).toHaveLength(5)
  expect(get('summitflow')?.state).toBe('ok')
  expect(get('jobs')?.meaning).toContain('HTTP 200')
  expect(get('port')?.meaning).toContain('Could not connect')
  expect(get('port')).not.toHaveProperty('response_ms')
  expect(get('app')?.response_ms).toBeGreaterThanOrEqual(0)
  expect(get('aico')?.state).toBe('warn')
  expect(get('app')).toMatchObject({ state: 'warn', meaning: expect.stringContaining('HTTP 403') })
  expect(get(settings.publicPages[0].split('.')[0])?.state).toBe('warn')
})

it('publishes measured milliseconds separately from client-facing text and falls back on an older receiver', async () => {
  let instant = 250
  vi.spyOn(performance, 'now').mockImplementation(() => instant)
  const { head, posts, rows, code, get } = await check(
    async (name, address) => {
      instant = 399
      return healthy(name, address)
    },
    { legacy: true },
  )
  expect(code).toBe(0)
  expect(head).toHaveBeenCalledTimes(monitoredSites.length)
  expect(get('aico')?.response_ms).toBe(149)
  expect(get('aico')?.meaning).toBe('Cloudflare requested sign-in. App health was not checked.')
  expect(posts).toHaveLength(2)
  expect(JSON.parse(String(posts[1][1]?.body))).toEqual(
    rows.map(({ response_ms: _ms, ...row }) => row),
  )
})

it('reports one shared warning when no site can be reached and respects standby scheduling', async () => {
  const { rows, get, code } = await check(
    async () => {
      throw Error('offline')
    },
    { home: false },
  )
  expect(code).toBe(0)
  expect(rows.filter((r) => r.state !== 'off')).toEqual([get('summitflow')])
  expect(get('summitflow')?.state).toBe('warn')
  expect(rows.every((row) => !row.next_run && !row.run_by)).toBe(true)
  expect(rows.every((row) => row.response_ms === undefined)).toBe(true)
})

it('keeps the public page result when only the shared sign-in fails', async () => {
  const { rows, get } = await check(async (name) => ({
    status: settings.publicPages.includes(name) ? 200 : 503,
  }))
  expect(rows.filter((r) => r.state === 'warn')).toEqual([get('summitflow')])
  expect(get('summitflow')?.meaning).toContain('sign-in checks failed')
  expect(get('jobs')).toMatchObject({ state: 'off', meaning: expect.stringContaining('HTTP 503') })
  expect(get(settings.publicPages[0].split('.')[0])?.state).toBe('ok')
})

it('does not publish a manual check and fails the scheduled job if Status is unavailable', async () => {
  const manual = await check(healthy, { scheduled: false })
  expect(manual.posts).toHaveLength(0)
  expect(manual.code).toBe(0)
  const failed = await check(healthy, { publish: false })
  expect(failed.code).toBe(1)
  expect(failed.posts).toHaveLength(1)
  expect(failed.error).toHaveBeenCalledWith(expect.stringContaining('Could not publish'))
})

// route() against `st models route --role R [--project P] [--model M] --json` answers (policy v5)
// captured 2026-11-03 (named role[@project][~model]), and formatOptions against `st models route` text for the same
// answer (rendered by st-cli's own formatter, New York time).

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { openContext, putSetting } from './db'
import { formatLaunch, formatOptions } from './format'
import { type LaunchPolicy, loadPolicy } from './launch'
import { Catalog } from './models'
import {
  type Credit,
  type Facts,
  type Reading,
  type Refusal,
  type RoutePayload,
  route,
  UnknownLaunchKey,
  type Usage,
} from './route'

process.env.TZ = 'America/New_York'

const micros = (iso: string) => {
  const match = /\.(\d+)/.exec(iso)
  const fraction = match ? Number((match[1] as string).padEnd(6, '0').slice(0, 6)) : 0
  return Date.parse(iso.replace(/\.\d+/, '')) * 1000 + fraction
}

/**
 * Usage facts from an Agent Hub launch-defaults answer (`st models route --json`):
 * how the fixtures (captured from Agent Hub) become facts. Window states are kept by
 * giving passed readings a past reset; refusals keep each model's newest one and count.
 */
export function factsFromAgentHub(payload: { rows?: unknown }): Facts {
  const readings = new Map<string, Reading>()
  const credits: Record<string, Credit> = {}
  const refusals = new Map<string, Refusal>()
  const rows = Array.isArray(payload.rows) ? (payload.rows as Record<string, unknown>[]) : []
  const addRefusal = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    const refusal = value as Refusal
    refusals.set(`${refusal.requested_model}\n${refusal.at}`, { ...refusal })
  }
  for (const row of rows) {
    const usage = row.usage as Usage | undefined
    if (usage?.provider) {
      for (const window of usage.windows) {
        const passed = window.state === 'unknown' || window.state === 'not_reported'
        readings.set(`${usage.provider}\n${window.window_minutes}`, {
          provider: usage.provider,
          window_minutes: window.window_minutes,
          observed_at: window.observed_at,
          used_percent: window.used_percent ?? 0,
          resets_at: passed ? window.observed_at : window.resets_at,
          source: window.source,
        })
      }
      if (usage.credits)
        credits[usage.provider] = {
          balance: usage.credits.balance,
          pace_per_day_7d: usage.credits.pace_per_day_7d,
          earliest_expiry: usage.credits.earliest_expiry,
        }
    }
    addRefusal(row.last_refusal)
    for (const alt of (row.alternates as Record<string, unknown>[] | undefined) ?? [])
      addRefusal(alt.last_refusal)
  }
  return {
    readings: [...readings.values()],
    credits,
    refusals: [...refusals.values()].sort((a, b) => micros(b.at) - micros(a.at)),
  }
}

const DIR = join(import.meta.dirname, 'fixtures')
const policy = JSON.parse(readFileSync(join(DIR, 'policy.json'), 'utf8')) as LaunchPolicy
const catalog = new Catalog()
const cases = readdirSync(join(DIR, 'route'))
  .filter((name) => name.endsWith('.json'))
  .map((name) => name.slice(0, -5))

describe('route', () => {
  it('follows the visible Codex default only for opted-in roles and compatible curated models', () => {
    const scoped = structuredClone(policy)
    const job = scoped.jobs.find((item) => item.name === 'operations')!
    job.tools.codex = {
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
      follow_provider_default: true,
      why: 'Operations',
      projects: { fixed: { model: 'gpt-6.1-sol', effort: 'high', why: 'Project choice' } },
    }
    const facts: Facts = {
      readings: [],
      credits: {},
      refusals: [],
      codex_models: [
        { model: 'gpt-6.2-sol', isDefault: true, efforts: ['xhigh'] },
        { model: 'gpt-6.3-astra', isDefault: false, efforts: ['xhigh'] },
      ],
    }
    const pick = (role = 'operations', project?: string) =>
      route(scoped, catalog, { role, tool: 'codex', project }, facts).rows[0]
    expect(pick()).toMatchObject({ model: 'gpt-6.2-sol', effort: 'xhigh', launchable: true })
    expect(pick('operations', 'fixed')).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' })
    expect(pick('implementation')?.model).toBe('gpt-6.1-sol')
    facts.codex_models![0]!.efforts = ['medium']
    expect(pick()?.model).toBe('gpt-6.3-astra')
    facts.codex_models = [{ model: 'unknown-preview', isDefault: true, efforts: ['xhigh'] }]
    expect(pick()).toMatchObject({ model: 'gpt-6.3-astra', launchable: false })
    delete facts.codex_models
    expect(pick()).toMatchObject({ model: 'gpt-6.3-astra', launchable: true })
  })

  it('charges Antigravity models to the pool that serves them', () => {
    const now = '2026-12-11T19:40:00.000Z'
    const facts: Facts = {
      readings: ['antigravity', 'antigravity-3p'].map((provider, i) => ({
        provider,
        window_minutes: 300,
        observed_at: now,
        used_percent: i * 100,
        resets_at: null,
        source: 'agy',
      })),
      credits: {},
      refusals: [],
    }
    const usage = (model: string) =>
      route(policy, catalog, { role: 'operations', tool: 'agy', model }, facts, now).rows[0]?.usage
    expect(usage('gemini-4-neon')).toMatchObject({ provider: 'antigravity', status: 'ok' })
    expect(usage('claude-sonnet-5-5')).toMatchObject({
      provider: 'antigravity-3p',
      status: 'used_up',
    })
  })

  it('shows the selected Pi model and its own pool when OpenCode Go has no plan', () => {
    const scoped = { ...policy, usageProviders: [...policy.usageProviders, 'google-ai-ultra'] }
    const model = 'google-ai-ultra/gemini-4-neon'
    const facts: Facts = {
      readings: [],
      credits: {},
      refusals: [],
      plan_ended: { 'opencode-go': '2026-12-12T10:00:00Z' },
    }
    const request = { role: 'review', tool: 'pi' }
    const explicit = route(scoped, catalog, { ...request, model }, facts)
    expect(explicit.rows[0]).toMatchObject({
      model,
      usage: { provider: 'google-ai-ultra', status: 'unknown' },
      allowed: true,
      use: true,
      alternates: [],
    })
    expect(formatLaunch(explicit)).toContain(model)
    expect(formatLaunch(explicit)).not.toContain('opencode-go')
    expect(route(scoped, catalog, request, facts).rows[0]).toMatchObject({
      use: false,
      usage: { provider: 'opencode-go', status: 'no_plan' },
    })
  })

  it('repairs only an inherited default with a listed and approved alternate', () => {
    const scoped = structuredClone(policy)
    const tool = scoped.tools.find((row) => row.name === 'codex')!
    tool.defaultRow = {
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      why: 'General',
      alternates: [{ model: 'gpt-6.1-terra', effort: 'xhigh', when: 'Alternate' }],
      projects: { fixed: { model: 'gpt-6.2-sol', effort: 'high', why: 'Project pin' } },
    }
    const checked = new Catalog(undefined, { listed: { codex: ['codex/gpt-6.1-terra'] } })
    const request = { role: 'implementation', tool: 'codex' }
    expect(route(scoped, checked, request).rows[0]).toMatchObject({
      model: 'gpt-6.1-terra',
      alternates: [],
    })
    for (const extra of [{ model: 'gpt-6.2-sol' }, { project: 'fixed' }]) {
      expect(route(scoped, checked, { ...request, ...extra }).rows[0]).toMatchObject({
        model: 'gpt-6.2-sol',
        note: expect.stringContaining('does not list'),
      })
    }
    expect(route(scoped, catalog, request).rows[0]?.model).toBe('gpt-6.2-sol')
    // A more recent complete account list takes precedence over cached picker data.
    expect(
      route(scoped, checked, request, {
        readings: [],
        refusals: [],
        credits: {},
        codex_models: [{ model: 'gpt-6.2-sol', isDefault: true, efforts: ['xhigh'] }],
      }).rows[0]?.model,
    ).toBe('gpt-6.2-sol')
    scoped.jobs.find((row) => row.name === 'implementation')!.tools.codex = tool.defaultRow
    expect(route(scoped, checked, request).rows[0]?.model).toBe('gpt-6.2-sol')
  })

  it.each(cases)('%s matches Agent Hub field for field', (name) => {
    const expected = JSON.parse(
      readFileSync(join(DIR, 'route', `${name}.json`), 'utf8'),
    ) as RoutePayload
    const [where, model] = name.split('~') as [string, string | undefined]
    const [role, project] = where.split('@') as [string, string | undefined]
    const payload = route(
      policy,
      catalog,
      { role, ...(project && { project }), ...(model && { model }) },
      factsFromAgentHub(expected),
      expected.facts_as_of,
    )
    expect(payload).toEqual(expected)
    const text = readFileSync(join(DIR, 'route', `${name}.txt`), 'utf8').trimEnd()
    expect(formatOptions(payload, role, project)).toBe(text)
  })

  it('refuses a denied provider and says why', () => {
    const payload = route(policy, catalog, {
      role: 'verification',
      project: 'neri-hunters',
      tool: 'claude-code',
    })
    expect(payload.rows).toHaveLength(1)
    expect(payload.rows[0]?.allowed).toBe(false)
    expect(formatLaunch(payload)).toContain('DENIED:')
    const checked = route(policy, catalog, { role: 'recon', tool: 'claude-code', model: 'opus' })
    expect(checked.rows[0]?.allowed).toBe(false)
  })

  it.each(['hunting', 'recon'])(
    'refuses a model it does not know on %s, whatever the tool',
    (role) => {
      const payload = route(policy, catalog, { role, model: 'mystery-model-9' })
      expect(payload.rows.map((row) => row.allowed)).toEqual(payload.rows.map(() => false))
      for (const row of payload.rows.filter((row) => row.tool !== 'claude-code'))
        expect(row.deny_reason).toMatch(/^Unknown model 'mystery-model-9'/)
      // No deny row covers implementation, so there is nothing to refuse.
      const free = route(policy, catalog, { role: 'implementation', model: 'mystery-model-9' })
      expect(free.rows.every((row) => row.allowed)).toBe(true)
    },
  )

  it('answers --tool agy with the antigravity row', () => {
    const payload = route(policy, catalog, { role: 'implementation', tool: 'agy' })
    expect(payload.rows[0]?.tool).toBe('antigravity')
    expect(payload).toEqual(route(policy, catalog, { role: 'implementation', tool: 'antigravity' }))
  })

  it('allows Antigravity coordinators under the stored launch policy', () => {
    const db = openContext(':memory:')
    try {
      putSetting(db, 'launch', { version: 5, about: '', usage_providers: [], work_roles: [] })
      const stored = loadPolicy(db)!
      const current = {
        ...policy,
        providers: { ...policy.providers, ...stored.providers },
        deny: stored.deny,
      }
      for (const [role, allowed] of [
        ['coordinator', true],
        ['hunting', false],
        ['recon', false],
      ] as const) {
        expect(route(current, catalog, { role, tool: 'agy' }).rows[0]?.allowed).toBe(allowed)
      }
    } finally {
      db.close()
    }
  })

  it('refuses a tool by its own deny row, under either name', () => {
    const limited = {
      ...policy,
      providers: {
        ...policy.providers,
        antigravity: {
          name: 'antigravity',
          label: 'Antigravity',
          tools: ['antigravity'],
          catalogProviders: [],
          nameTokens: [],
          why: '',
        },
      },
      deny: [
        ...policy.deny,
        { provider: 'antigravity', reason: 'not here', source: 'test', jobs: ['coordinator'] },
      ],
    }
    const coordinator = route(limited, catalog, { role: 'coordinator', tool: 'agy' }).rows[0]
    expect(coordinator).toMatchObject({ allowed: false, deny_reason: 'not here' })
    const builder = route(limited, catalog, { role: 'implementation', tool: 'agy' }).rows[0]
    expect(builder).toMatchObject({ allowed: true, deny_reason: null })
  })

  it('names the choices for an unknown role or tool, and says when facts are missing', () => {
    expect(() => route(policy, catalog, { role: 'nope' })).toThrow(UnknownLaunchKey)
    expect(() => route(policy, catalog, { tool: 'nope' })).toThrow(/claude-code/)
    const bare = route(policy, catalog, { role: 'implementation' })
    expect(bare.facts_as_of).toBeUndefined()
    expect(formatOptions(bare, 'implementation')).toContain('usage facts unavailable')
    bare.facts_error = 'Agent Hub usage facts did not answer within 20s'
    expect(formatOptions(bare, 'implementation')).toContain(
      '  usage facts unavailable (Agent Hub usage facts did not answer within 20s); allowed and denied are still right',
    )
  })

  it('says when the facts were collected, and reads stale or failed providers as unknown', () => {
    const now = '2026-11-04T12:00:00.000Z'
    const reading = {
      provider: 'codex',
      window_minutes: 10080,
      observed_at: '2026-10-30T12:00:00.000Z',
      used_percent: 10,
      resets_at: '2026-11-06T12:00:00.000Z',
      source: 'codex',
    }
    const roomy: Facts = {
      readings: [reading, { ...reading, provider: 'claude' }],
      credits: { codex: { balance: 900, pace_per_day_7d: 10, earliest_expiry: null } },
      refusals: [],
      collected_at: '2026-10-30T12:00:00.000Z',
    }
    const codex = (facts: Facts) => {
      const payload = route(policy, catalog, { role: 'implementation', tool: 'codex' }, facts, now)
      return { payload, usage: payload.rows[0]?.usage }
    }
    // As of the real collection time, not now.
    expect(codex(roomy).payload.facts_as_of).toBe('2026-10-30T12:00:00.000Z')
    expect(codex(roomy).usage?.status).toBe('ok')
    // Collected five days ago: unknown, with no windows and no credit room.
    const stale = codex({ ...roomy, unreadable: { codex: 'last collected 7200 minutes ago' } })
    expect(stale.usage).toMatchObject({ status: 'unknown', windows: [], credits: null })
    expect(formatOptions(stale.payload, 'implementation')).toContain('last collected 7200')
    expect(formatOptions(stale.payload, 'implementation')).not.toContain('has room')
    // A plan that ended says so plainly, and the old windows say nothing any more.
    const ended = codex({
      ...roomy,
      credits: {},
      plan_ended: { codex: '2026-10-30T11:00:00.000Z' },
    })
    expect(ended.usage).toMatchObject({ status: 'no_plan', windows: [] })
    const options = formatOptions(ended.payload, 'implementation')
    expect(options).toContain('  no plan')
    expect(options).toContain('no plan since Oct 30')
    expect(options).not.toContain('has room')
    expect(options).not.toContain('% left')
    expect(ended.payload.rows[0]?.allowed).toBe(true)
    // It isn't offered: no default, and no model or fallback beside it.
    expect(ended.payload.rows[0]?.use).toBe(false)
    expect(options).toMatch(/^codex {2}no plan since Oct 30/m)
    // An explicit model is judged by its own subscription: a Pi model elsewhere isn't OpenCode's.
    const pi = (model: string) =>
      route(
        policy,
        catalog,
        { role: 'implementation', tool: 'pi', model },
        { ...roomy, plan_ended: { 'opencode-go': '2026-10-30T11:00:00.000Z' } },
        now,
      ).rows[0]?.usage?.status
    expect(pi('opencode-go/glm-5.3')).toBe('no_plan')
    expect(pi('go-glm')).toBe('no_plan')
    expect(pi('zai/some-model')).toBe('untracked')
    // A failed collection of one provider leaves the others alone.
    const failed = { ...roomy, unreadable: { claude: 'its last collection failed' } }
    expect(codex(failed).usage?.status).toBe('ok')
  })

  it('names the used-up window that resets last when two are out', () => {
    const now = '2026-11-06T12:00:00.000Z'
    const reading = (window_minutes: number, resets_at: string) => ({
      provider: 'opencode-go',
      window_minutes,
      observed_at: now,
      used_percent: 100,
      resets_at,
      source: 'opencode_go_usage',
    })
    const facts: Facts = {
      readings: [
        reading(300, '2026-11-06T14:00:00.000Z'),
        reading(10080, '2026-11-08T19:00:00.000Z'),
      ],
      credits: {},
      refusals: [],
      collected_at: now,
    }
    const payload = route(policy, catalog, { role: 'testing', tool: 'pi' }, facts, now)
    expect(formatOptions(payload, 'testing')).toContain('weekly used up  |')
  })

  it('names the window that is used up, shows local times with a zone, and no reset for an untouched window', () => {
    const now = '2026-11-06T12:00:00.000Z'
    const reading = (window_minutes: number, used_percent: number, resets_at: string) => ({
      provider: 'opencode-go',
      window_minutes,
      observed_at: now,
      used_percent,
      resets_at,
      source: 'opencode_go_usage',
    })
    const facts: Facts = {
      readings: [
        reading(300, 0, '2026-11-06T17:00:00.000Z'),
        reading(10080, 100, '2026-11-08T19:00:00.000Z'),
      ],
      credits: {},
      refusals: [],
      collected_at: now,
    }
    const payload = route(policy, catalog, { role: 'testing', tool: 'pi' }, facts, now)
    const text = formatOptions(payload, 'testing')
    expect(text).toContain('pi  opencode-go/deepseek-v4.1-flash xhigh  weekly used up  |')
    expect(text).toContain('5h 100% left, read <1m ago;')
    expect(text).not.toContain('5h 100% left, resets')
    expect(text).toContain('weekly used up until Nov 8, 2:00 PM EST (')
    expect(text).toContain('facts as of Nov 6, 7:00 AM EST;')
    expect(text).toContain('then st aico create')
    vi.stubEnv('AICO_CLI_NAME', 'aico')
    expect(formatOptions(payload, 'testing')).toContain('then aico create')
    vi.unstubAllEnvs()
  })
})

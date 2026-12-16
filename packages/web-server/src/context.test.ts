import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bindContextSession,
  COST,
  type CostDelivery,
  contextDbPath,
  deliver,
  openContext,
  recentDeliveries,
  recordDelivery,
  type UseEvent,
} from '@aico/context'
import { parseRow } from '@aico/status'
import { TetherError } from '@aico/tether-client'
import { expect, it } from 'vitest'
import {
  type ContextDeps,
  checkContext,
  nightlyRow,
  observeContext,
  registerContextRoutes,
} from './context'
import { Router } from './http'
import type { RequestUser } from './users'

const now = new Date('2026-11-04T12:00:00Z')
const at = now.getTime() + 1000
function seed() {
  const db = openContext(':memory:')
  for (let n = 0; n < COST.minObservedSessions; n++)
    recordDelivery(
      db,
      deliver(db, {
        tool: 'codex',
        session: `native-${n}`,
        role: 'builder',
        sources: [
          { id: 'file:/project/guide.md', title: 'Guide', type: 'file', text: 'Read the guide.' },
        ],
      }),
      'hook:codex',
      now,
    )
  return db
}
function deps(
  events: UseEvent[] = [{ role: 'assistant', kind: 'text', text: 'Finished.', at }],
  outcome: string | null = 'completed',
) {
  const rows: unknown[] = []
  const notices: Record<string, unknown>[] = []
  const tether = {
    getSession: async () => {
      throw new TetherError(404, 'unknown', {})
    },
    history: async () => ({ items: [] }),
    historySession: async () => ({ project: null, outcome }),
    historyEvents: async () => ({ items: events, newer: null, older: null, size: 100 }),
  } as unknown as ContextDeps['tether']
  return {
    rows,
    notices,
    options: {
      dataDir: '',
      machine: 'test',
      publicHost: 'aico.example',
      tether,
      status: { upsert: (items: unknown[]) => rows.push(...items), read: () => ({ rows: [] }) },
      notifier: {
        receive: (notice: Record<string, unknown>) => {
          notices.push(notice)
        },
      },
      now: () => now,
    } as unknown as ContextDeps,
  }
}
it('writes one nightly row and one tray-only info notice when items qualify', async () => {
  const db = seed()
  const d = deps()
  d.options.status.read = () =>
    ({ rows: [{ id: 'jobs/context-unused', next_run: '2026-11-05T09:10:00Z' }] }) as never
  try {
    const result = await checkContext(db, d.options)
    // Unused items are housekeeping candidates: an ok row and an info notice, never a problem.
    expect(result.state).toBe('ok')
    expect(d.rows).toHaveLength(1)
    expect(parseRow(d.rows[0])).toMatchObject({
      id: 'jobs/context-unused',
      kind: 'job',
      state: 'ok',
      next_run: '2026-11-05T09:10:00.000Z',
    })
    expect(d.notices).toHaveLength(1)
    expect(d.notices[0]).toMatchObject({
      push: 'tray',
      kind: 'info',
      severity: 'info',
      key: 'context-unused',
    })
    expect(d.notices[0]!.body).toContain('Guide')
    expect(d.notices[0]).not.toHaveProperty('if_ignored')
  } finally {
    db.close()
  }
})
it('leaves clipped, missing and unfinished transcripts unknown; no unused notice', async () => {
  for (const options of [
    deps([{ role: 'assistant', kind: 'text', text: 'Clipped…', at }]),
    deps(undefined, null),
  ]) {
    const db = seed()
    try {
      await checkContext(db, options.options)
      expect(options.notices).toEqual([])
      expect(
        recentDeliveries(db, now).every((d) => !d.observed && d.items[0]!.use === 'unknown'),
      ).toBe(true)
    } finally {
      db.close()
    }
  }
})
it('marks actual loads as used and never fetches excluded projects', async () => {
  const db = seed()
  const d = deps([
    { role: 'assistant', kind: 'tool_call', text: '/project/guide.md', at, tool: 'read' },
  ])
  try {
    await observeContext(db, d.options.tether, now)
    expect(recentDeliveries(db, now).every((d) => d.items[0]!.use === 'used')).toBe(true)
    db.prepare('UPDATE deliveries SET project = ?').run(COST.excludedProjects[0]!)
    d.options.tether.historyEvents = async () => {
      throw new Error('must not read excluded sessions')
    }
    expect(await observeContext(db, d.options.tether, now)).toBe(0)
  } finally {
    db.close()
  }
})
it('reports missing coverage and an empty inventory honestly', () => {
  expect(nightlyRow([], 0, 'test', now).meaning).toContain('unknown')
  expect(
    nightlyRow([{ observed: false, items: [] } as unknown as CostDelivery], 1, 'test', now).meaning,
  ).toContain('0/1 deliveries fully observed')
})
it('keeps a new delivery unknown when the conversation only answered before it', async () => {
  const db = seed()
  const d = deps([
    { role: 'assistant', kind: 'text', text: 'Older answer.', at: now.getTime() - 1000 },
  ])
  try {
    await checkContext(db, d.options)
    expect(
      recentDeliveries(db, now).every((d) => !d.observed && d.items[0]!.use === 'unknown'),
    ).toBe(true)
    expect(d.notices).toEqual([])
  } finally {
    db.close()
  }
})
it('resolves Tether internal session ids through their public widget ids', async () => {
  const db = openContext(':memory:')
  const d = deps()
  try {
    recordDelivery(
      db,
      deliver(db, {
        tool: 'codex',
        session: 'aico-widget-1234abcd',
        sources: [{ id: 'file:/project/guide.md', title: 'Guide', type: 'file', text: 'Guide.' }],
      }),
      'launch',
      now,
    )
    let called = ''
    d.options.tether.getSession = async (id) => {
      called = id
      return { projectId: null, resumeId: 'native-proof' } as never
    }
    await observeContext(db, d.options.tether, now)
    expect(called).toBe('1234abcd')
    expect(recentDeliveries(db, now)[0]!.observed).toBe(true)
  } finally {
    db.close()
  }
})
function launched(db: ReturnType<typeof openContext>, session = 'aico-widget-1234abcd') {
  recordDelivery(
    db,
    deliver(db, {
      tool: 'codex',
      session,
      sources: [{ id: 'file:/project/guide.md', title: 'Guide', type: 'file', text: 'Guide.' }],
    }),
    'launch',
    now,
  )
}
const source = (db: ReturnType<typeof openContext>) =>
  (db.prepare('SELECT source FROM context_observations').get() as { source: string } | undefined)
    ?.source
it('never saves a guessed history id when Tether no longer knows the session', async () => {
  const db = openContext(':memory:')
  const d = deps()
  const asked: string[] = []
  d.options.tether.historySession = async (id) => {
    asked.push(id)
    return { project: null, outcome: 'completed' } as never
  }
  try {
    launched(db)
    // A guess an older pass saved, in both shapes it took.
    for (const guess of ['codex:1234abcd', 'codex:aico-widget-1234abcd']) {
      db.prepare(
        'INSERT OR REPLACE INTO context_observations (delivery_id, observed_at, complete, source) SELECT id, at, 0, ? FROM deliveries',
      ).run(guess)
      expect(await observeContext(db, d.options.tether, now)).toBe(1)
      expect(asked).toEqual([])
      expect(source(db)).toBe('')
      expect(recentDeliveries(db, now)[0]!.observed).toBe(false)
    }
  } finally {
    db.close()
  }
})
it('reads a launch delivery through the native id its startup hook bound', async () => {
  const db = openContext(':memory:')
  const d = deps()
  let asked = ''
  d.options.tether.historySession = async (id) => {
    asked = id
    return { project: null, outcome: 'completed' } as never
  }
  try {
    launched(db)
    bindContextSession(db, 'codex', 'aico-widget-1234abcd', 'native-uuid')
    expect(await observeContext(db, d.options.tether, now)).toBe(0)
    expect(asked).toBe('codex:native-uuid')
    expect(source(db)).toBe('codex:native-uuid')
    expect(recentDeliveries(db, now)[0]!.observed).toBe(true)
  } finally {
    db.close()
  }
})
it('counts clipped tool calls and interrupted sessions as complete records', async () => {
  const db = seed()
  const d = deps(
    [
      { role: 'assistant', kind: 'tool_call', text: `bash ${'x'.repeat(600)}…`, at, tool: 'bash' },
      { role: 'assistant', kind: 'text', text: 'Stopped here.', at },
    ],
    'aborted',
  )
  try {
    await checkContext(db, d.options)
    expect(recentDeliveries(db, now).every((r) => r.observed)).toBe(true)
    expect(d.notices).toHaveLength(1)
  } finally {
    db.close()
  }
})
it('judges absence from observed sessions; one unobserved session does not hide it', async () => {
  const db = seed()
  const d = deps()
  try {
    launched(db, 'aico-widget-ended000')
    const result = await checkContext(db, d.options)
    expect(recentDeliveries(db, now).filter((r) => r.observed)).toHaveLength(
      COST.minObservedSessions,
    )
    expect(result.state).toBe('ok')
    expect(d.notices[0]!.body).toContain('Guide')
    expect(result.message).toContain('1 sessions unavailable')
  } finally {
    db.close()
  }
})
it('stays green with partial coverage when nothing qualifies', () => {
  const used = {
    observed: true,
    items: [{ use: 'used' }],
    tool: 'codex',
    role: null,
    project: null,
    at: now.toISOString(),
    id: 1,
  } as unknown as CostDelivery
  const unseen = { ...used, id: 2, observed: false } as CostDelivery
  expect(nightlyRow([used, unseen], 1, 'test', now).state).toBe('ok')
  expect(nightlyRow([unseen], 1, 'test', now).state).toBe('warn')
})
it('finds an ended launch session through the conversations Tether bound to it', async () => {
  const db = openContext(':memory:')
  const d = deps()
  const asked: string[] = []
  const conversation = (id: string, startedAt: number, endedAt: number | null) => ({
    id,
    tool: 'codex',
    startedAt,
    endedAt,
    contextTokens: 41_000,
  })
  d.options.tether.history = async (options) => {
    asked.push(`list ${options?.session}`)
    return {
      items: [
        // Ended before this launch: an earlier launch's conversation.
        conversation('codex:before', now.getTime() - 9000, now.getTime() - 5000),
        conversation('codex:later', now.getTime() + 5000, null),
        conversation('codex:launched', now.getTime() + 500, now.getTime() + 4000),
      ],
    } as never
  }
  d.options.tether.historySession = async (id) => {
    asked.push(id)
    return { project: null, outcome: 'aborted', contextTokens: 41_000 } as never
  }
  try {
    launched(db)
    expect(await observeContext(db, d.options.tether, now)).toBe(0)
    expect(asked).toEqual(['list 1234abcd', 'codex:launched'])
    expect(source(db)).toBe('codex:launched')
    expect(recentDeliveries(db, now)[0]).toMatchObject({ observed: true, contextTokens: 41_000 })
    // A Tether older than api 30 ignores `session`: its list is never taken as this session's.
    db.prepare('DELETE FROM context_observations').run()
    d.options.tether.history = async () =>
      ({
        items: [{ id: 'codex:someone-else', tool: 'codex', startedAt: 0, endedAt: null }],
      }) as never
    expect(await observeContext(db, d.options.tether, now)).toBe(1)
    expect(recentDeliveries(db, now)[0]).toMatchObject({ observed: false, contextTokens: null })
  } finally {
    db.close()
  }
})

it('batches saved observation lookups in observeContext into a single SQL query', async () => {
  const db = openContext(':memory:')
  const d = deps()
  try {
    for (let i = 0; i < 15; i++) {
      launched(db, `aico-widget-batch${String(i).padStart(3, '0')}`)
      bindContextSession(db, 'codex', `aico-widget-batch${String(i).padStart(3, '0')}`, `nat-${i}`)
    }
    let obsSelects = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      if (/SELECT[\s\S]*FROM\s+context_observations/i.test(sql)) obsSelects++
      return origPrepare(sql)
    }) as typeof db.prepare

    await observeContext(db, d.options.tether, now)
    // One bulk query in recentDeliveries + one bulk query in observeContext (never N per delivery).
    expect(obsSelects).toBeLessThanOrEqual(2)
  } finally {
    db.close()
  }
})

it('scopes GET /api/context by genuine auth metadata, blocks private owner prompts, and preserves owner delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-web-context-scope-'))
  const db = openContext(contextDbPath(dir))
  const d = deps()
  try {
    db.prepare('INSERT INTO project_permissions (project_id) VALUES (?), (?)').run(
      'seeyousunday',
      'aico',
    )
    db.prepare(
      'INSERT INTO roles (name, label, context, position, updated_at) VALUES (?, ?, ?, 0, ?)',
    ).run('builder', 'Builder', 'default', now.toISOString())

    const addPrompt = (
      id: number,
      slug: string,
      content: string,
      isGlobal: boolean,
      contextPolicy: Record<string, unknown>,
    ) =>
      db
        .prepare(
          `INSERT INTO prompts (
             id, slug, name, description, content, kind, is_global, boot_eligible, context_policy, version, updated_at
           ) VALUES (?, ?, ?, '', ?, 'standard', ?, 1, ?, 1, ?)`,
        )
        .run(
          id,
          slug,
          slug,
          content,
          isGlobal ? 1 : 0,
          JSON.stringify(contextPolicy),
          now.toISOString(),
        )

    addPrompt(1, 'shared-guide', 'Shared team guide.', true, {
      scope: 'global',
      visibility: 'shared',
    })
    addPrompt(2, 'owner-secret', 'Owner private notes.', true, {
      scope: 'global',
      visibility: 'private',
    })
    addPrompt(3, 'owner-email-only', 'Owner email notes.', true, {
      scope: 'global',
      owner_email: 'owner@example.com',
    })
    addPrompt(4, 'app-private', 'Applicability private.', true, {
      scope: 'global',
      applicability: { visibility: 'owner-only' },
    })
    addPrompt(5, 'sys-policy', 'SeeYouSunday rules.', false, {
      scope: 'project',
      targets: ['seeyousunday', 'other-secret'],
    })
    addPrompt(6, 'aico-policy', 'Aico owner rules.', false, {
      scope: 'project',
      targets: ['aico'],
    })
    addPrompt(7, 'excluded-policy', 'Excluded private project.', false, {
      scope: 'project',
      targets: [COST.excludedProjects[0] ?? 'job-search'],
    })
    db.prepare(
      'INSERT INTO role_prompts (role, prompt_id, position) VALUES (?, 1, 0), (?, 2, 1)',
    ).run('builder', 'builder')

    db.prepare(
      `INSERT INTO memories (id, scope, scope_id, tier, summary, content, tags, triggers, applicability, created_at, updated_at)
       VALUES (?, 'global', '', 'mandate', ?, ?, ?, '[]', ?, ?, ?)`,
    ).run(
      'mem-shared-1',
      'Shared memory',
      'Shared guardrail for everyone.',
      '["shared"]',
      '{"visibility":"shared"}',
      now.toISOString(),
      now.toISOString(),
    )
    db.prepare(
      `INSERT INTO memories (id, scope, scope_id, tier, summary, content, tags, triggers, applicability, created_at, updated_at)
       VALUES (?, 'global', '', 'mandate', ?, ?, ?, '[]', ?, ?, ?)`,
    ).run(
      'mem-private-1',
      'Owner private memory',
      'Personal banking notes.',
      '["private"]',
      '{"visibility":"private"}',
      now.toISOString(),
      now.toISOString(),
    )

    const record = (project: string | null, session: string) =>
      recordDelivery(
        db,
        deliver(db, { tool: 'codex', project, session, role: 'builder' }),
        'launch',
        now,
      )
    record('seeyousunday', '1111aaaa') // collaborator's own session
    record('seeyousunday', '2222bbbb') // hub owner's hidden session
    record('aico', '3333cccc') // disallowed project
    record(null, '4444dddd') // unscoped ad-hoc owner session
    db.close()

    const owners = new Map<string, { email: string; name: string }>([
      ['1111aaaa', { email: 'nate@example.com', name: 'Nate' }],
      ['2222bbbb', { email: 'owner@example.com', name: 'Owner' }],
      ['3333cccc', { email: 'owner@example.com', name: 'Owner' }],
    ])

    const router = new Router()
    registerContextRoutes(router, {
      ...d.options,
      dataDir: dir,
      sessionOwner: (id) => owners.get(id) ?? null,
    })

    let activeUser: RequestUser | undefined
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      void router.handle(req, res, url, activeUser)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const req = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }

    try {
      // 1. Collaborator with projects=['seeyousunday'] and yourSessions='hidden'.
      activeUser = {
        email: 'nate@example.com',
        name: 'Nate',
        role: 'collaborator',
        mode: 'cloudflare-access',
        multiUser: true,
        permissions: {
          projects: ['seeyousunday'],
          interactiveTerminals: true,
          managePreviews: false,
          linkPeerHub: false,
          yourSessions: 'hidden',
        },
      }
      const collab = await req('GET', '/api/context')
      expect(collab.status).toBe(200)
      const collabPrompts = collab.body.prompts as {
        id: number
        slug: string
        contextPolicy?: { targets?: string[] }
      }[]
      expect(collabPrompts.map((p) => p.slug).sort()).toEqual(['shared-guide', 'sys-policy'])
      expect(collabPrompts.find((p) => p.slug === 'sys-policy')?.contextPolicy?.targets).toEqual([
        'seeyousunday',
      ])
      const collabRoles = collab.body.roles as { name: string; prompts: number[] }[]
      expect(collabRoles.find((r) => r.name === 'builder')?.prompts).toEqual([1])
      const collabDeliveries = collab.body.deliveries as {
        session: string
        project: string
        items: { id: string }[]
      }[]
      expect(collabDeliveries).toHaveLength(1)
      expect(collabDeliveries[0]).toMatchObject({ session: '1111aaaa', project: 'seeyousunday' })
      expect(collabDeliveries[0]!.items.map((i) => i.id)).toContain('prompt:shared-guide')
      expect(collabDeliveries[0]!.items.map((i) => i.id)).toContain('memory:mem-shared-1')
      expect(collabDeliveries[0]!.items.map((i) => i.id)).not.toContain('prompt:owner-secret')
      expect(collabDeliveries[0]!.items.map((i) => i.id)).not.toContain('memory:mem-private-1')

      // 1b. Even when collaborator has yourSessions='watch' on an allowed project, private owner prompts/memories are scrubbed from owner delivery items.
      activeUser = {
        ...activeUser,
        permissions: {
          ...activeUser.permissions,
          yourSessions: 'watch',
        },
      }
      const collabRead = await req('GET', '/api/context')
      expect(collabRead.status).toBe(200)
      const collabReadDeliveries = collabRead.body.deliveries as {
        session: string
        items: { id: string }[]
      }[]
      expect(collabReadDeliveries.map((d) => d.session).sort()).toEqual(['1111aaaa', '2222bbbb'])
      const ownerSessionForCollab = collabReadDeliveries.find((d) => d.session === '2222bbbb')!
      expect(ownerSessionForCollab.items.map((i) => i.id)).toContain('prompt:shared-guide')
      expect(ownerSessionForCollab.items.map((i) => i.id)).toContain('memory:mem-shared-1')
      expect(ownerSessionForCollab.items.map((i) => i.id)).not.toContain('prompt:owner-secret')
      expect(ownerSessionForCollab.items.map((i) => i.id)).not.toContain('prompt:owner-email-only')
      expect(ownerSessionForCollab.items.map((i) => i.id)).not.toContain('prompt:app-private')
      expect(ownerSessionForCollab.items.map((i) => i.id)).not.toContain('memory:mem-private-1')

      // Collaborator mutations remain strictly forbidden.
      expect((await req('PUT', '/api/context/prompts/shared-guide', { name: 'Hack' })).status).toBe(
        403,
      )
      expect((await req('PUT', '/api/context/roles/builder', { label: 'Hack' })).status).toBe(403)
      expect((await req('POST', '/api/context/check')).status).toBe(403)

      // 2. Owner sees all prompts, all role links, and all non-excluded deliveries unchanged.
      activeUser = {
        email: 'owner@example.com',
        name: 'Owner',
        role: 'owner',
        mode: 'local',
        multiUser: true,
        permissions: {
          projects: 'all',
          interactiveTerminals: true,
          managePreviews: true,
          linkPeerHub: true,
        },
      }
      const owner = await req('GET', '/api/context')
      expect(owner.status).toBe(200)
      const ownerPrompts = owner.body.prompts as { slug: string }[]
      expect(ownerPrompts.map((p) => p.slug)).toEqual(
        expect.arrayContaining([
          'shared-guide',
          'owner-secret',
          'owner-email-only',
          'app-private',
          'sys-policy',
          'aico-policy',
        ]),
      )
      const ownerRoles = owner.body.roles as { name: string; prompts: number[] }[]
      expect(ownerRoles.find((r) => r.name === 'builder')?.prompts).toEqual([1, 2])
      const ownerDeliveries = owner.body.deliveries as {
        session: string
        items: { id: string }[]
      }[]
      expect(ownerDeliveries.map((item) => item.session).sort()).toEqual([
        '1111aaaa',
        '2222bbbb',
        '3333cccc',
        '4444dddd',
      ])
      const ownerOwnDelivery = ownerDeliveries.find((d) => d.session === '2222bbbb')!
      expect(ownerOwnDelivery.items.map((i) => i.id)).toEqual(
        expect.arrayContaining([
          'prompt:shared-guide',
          'prompt:owner-secret',
          'memory:mem-shared-1',
          'memory:mem-private-1',
        ]),
      )
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

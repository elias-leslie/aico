import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  bindContextSession,
  budgetHint,
  COST,
  estimatedTokens,
  observeDelivery,
  recentDeliveries,
  recordContextFill,
  tokenBudget,
  unusedItems,
} from './cost'
import { type Database, openContext, putSetting } from './db'
import { DELIVERY, deliver, recordDelivery } from './deliver'
import { contextCatalog, editPrompt, editRole } from './editor'
import { loadPolicy } from './launch'
import { getPrompt, putPrompt } from './prompts'

const now = new Date('2026-11-04T12:00:00Z')
const databases: Database[] = []
function seeded() {
  const db = openContext(':memory:')
  databases.push(db)
  db.prepare('INSERT INTO project_permissions (project_id) VALUES (?)').run('sample')
  db.prepare(
    'INSERT INTO roles (name, label, context, position, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('builder', 'Builder', 'default', 0, now.toISOString())
  putPrompt(
    db,
    {
      id: 1,
      slug: 'guide',
      name: 'Project guide',
      description: '',
      content: 'Use the project checks.',
      kind: 'standard',
      isGlobal: true,
      bootEligible: true,
      contextPolicy: { scope: 'global' },
      updatedAt: now.toISOString(),
    },
    'test',
  )
  db.prepare(`INSERT INTO memories (id, scope, tier, summary, content, created_at, updated_at)
    VALUES ('abc12345-full', 'global', 'guardrail', 'Keep useful work', 'Keep useful work.', ?, ?)`).run(
    now.toISOString(),
    now.toISOString(),
  )
  return db
}
function add(db: Database, session: string, text = 'Read this skill.') {
  const d = deliver(db, {
    tool: 'codex',
    role: 'builder',
    project: 'sample',
    session,
    sources: [
      { id: 'skill:/skills/review/SKILL.md', title: 'Review skill', type: 'skill', text },
      {
        id: 'file:/sample/AGENTS.md',
        title: 'Project instructions',
        type: 'file',
        text: 'Project rules.',
      },
      { id: 'rule:guard', title: 'Publication guard', type: 'rule', text: 'Keep local.' },
    ],
  })
  recordDelivery(db, d, 'test', now)
  return recentDeliveries(db, now)[0]!
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('context inventory and use', () => {
  it.each([false, true])(
    'upgrades inherited defaults and preserves the operations pin (%s)',
    (pinned) => {
      const dir = mkdtempSync(join(tmpdir(), 'aico-operations-'))
      const path = join(dir, 'context.db')
      try {
        const db = openContext(path)
        putSetting(db, 'launch', {
          version: 5,
          about: '',
          usage_providers: ['opencode-go', ...(pinned ? ['google-ai-ultra'] : [])],
          work_roles: [],
        })
        db.prepare(
          'INSERT INTO launch_tools (name, label, default_row, position) VALUES (?, ?, ?, 0)',
        ).run(
          'codex',
          'Codex',
          JSON.stringify({
            model: 'gpt-6.1-sol',
            effort: 'xhigh',
            daybreak: false,
            alternates: [{ model: 'gpt-6.1-terra' }],
            projects: { fixed: { model: 'gpt-6.1-sol' } },
          }),
        )
        db.prepare(
          'INSERT INTO launch_tools (name, label, default_row, position) VALUES (?, ?, ?, 1)',
        ).run(
          'pi',
          'Pi',
          JSON.stringify({
            model: 'opencode-go/deepseek-v4.1-flash',
            alternates: [{ model: pinned ? 'fixed' : 'opencode-go/glm-5.3', effort: 'high' }],
          }),
        )
        const tools = {
          'claude-code': { model: 'sonnet' },
          ...(pinned && { codex: { model: 'fixed' } }),
        }
        db.prepare(
          'INSERT INTO roles (name, label, tools, context, position, updated_at) VALUES (?, ?, ?, ?, 0, ?)',
        ).run('operations', 'Operations', JSON.stringify(tools), 'full', now.toISOString())
        db.exec('PRAGMA user_version = 13')
        db.close()
        const upgraded = openContext(path)
        try {
          const policy = loadPolicy(upgraded)!
          expect(policy.jobs[0]?.tools).toMatchObject({
            'claude-code': { model: 'sonnet' },
            codex: pinned
              ? { model: 'fixed' }
              : { model: 'gpt-6.3-astra', effort: 'xhigh', follow_provider_default: true },
          })
          expect(policy.tools[0]?.defaultRow).toMatchObject({
            model: 'gpt-6.2-sol',
            effort: 'xhigh',
            daybreak: false,
            alternates: [{ model: 'gpt-6.1-terra' }],
            projects: { fixed: { model: 'gpt-6.1-sol' } },
          })
          expect(policy.tools[1]?.defaultRow?.alternates).toEqual([
            { model: pinned ? 'fixed' : 'opencode-go/glm-5.4', effort: 'high' },
          ])
          expect(policy.usageProviders).toEqual(['opencode-go', 'google-ai-ultra'])
        } finally {
          upgraded.close()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('upgrades a version-3 inventory opened before the role-context review fix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aico-context-v3-'))
    const path = join(dir, 'context.db')
    try {
      const old = openContext(path)
      old
        .prepare('INSERT INTO launch_tools (name, label, position) VALUES (?, ?, ?)')
        .run('antigravity', 'Antigravity', 1)
      old.exec('DROP TABLE role_context_overrides; PRAGMA user_version = 3')
      old.close()
      const upgraded = openContext(path)
      try {
        expect(upgraded.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 15 })
        expect(
          upgraded
            .prepare("SELECT warn_tokens FROM context_budgets WHERE harness = 'agy' AND role = '*'")
            .get(),
        ).toMatchObject({ warn_tokens: 32000 })
        expect(
          upgraded.prepare('SELECT count(*) AS n FROM role_context_overrides').get(),
        ).toMatchObject({ n: 0 })
        expect(
          upgraded.prepare("SELECT jobs FROM launch_deny WHERE provider = 'antigravity'").get(),
        ).toMatchObject({ jobs: '["hunting","recon"]' })
        expect(
          upgraded
            .prepare(
              "SELECT json_extract(default_row, '$.model') AS model FROM launch_tools WHERE name = 'antigravity'",
            )
            .get(),
        ).toMatchObject({ model: 'gemini-4-neon-medium' })
      } finally {
        upgraded.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('edits named-role context without turning it into a launch job', () => {
    const db = seeded()
    putSetting(db, 'launch', { version: 5, about: '', usage_providers: [], work_roles: [] })
    db.prepare('UPDATE roles SET context = NULL WHERE name = ?').run('builder')
    const before = loadPolicy(db)!.jobs.length
    db.prepare("UPDATE roles SET work_roles = ? WHERE name = 'builder'").run('["implementation"]')
    const role = contextCatalog(db).roles[0]!
    expect(role.workRoles).toEqual(['implementation'])
    editRole(db, role.name, { ...role, description: 'New description' }, '2026-11-04T12:01:00Z')
    expect(loadPolicy(db)!.jobs).toHaveLength(before)
    const next = contextCatalog(db).roles[0]!
    editRole(db, next.name, { ...next, context: 'blank-slate' }, '2026-11-04T12:02:00Z')
    expect(loadPolicy(db)!.jobs).toHaveLength(before)
    expect(deliver(db, { tool: 'codex', role: role.name }).text).toBe('')
  })
  it('alerts only for the version in the latest delivery', () => {
    const db = seeded()
    for (let n = 0; n < COST.minObservedSessions; n++)
      observeDelivery(db, add(db, `old-${n}`), [], true, `codex:${n}`, now)
    expect(unusedItems(recentDeliveries(db, now)).length).toBeGreaterThan(0)
    const latest = add(db, 'new', 'Revised skill text.')
    observeDelivery(
      db,
      latest,
      [
        {
          role: 'assistant',
          kind: 'tool_call',
          tool: 'read',
          text: '/skills/review/SKILL.md',
          at: now.getTime(),
        },
      ],
      true,
      'codex:new',
      now,
    )
    expect(unusedItems(recentDeliveries(db, now)).some((i) => i.id.startsWith('skill:'))).toBe(
      false,
    )
  })
  it('keeps every loaded kind, estimated sizes and its agent/project, without bodies', () => {
    const db = seeded()
    const d = add(db, 'one')
    expect(new Set(d.items.map((i) => i.type))).toEqual(
      new Set(['prompt', 'memory', 'skill', 'file', 'rule']),
    )
    expect(d).toMatchObject({
      tool: 'codex',
      role: 'builder',
      project: 'sample',
      tokens: estimatedTokens(d.bytes),
    })
    expect(d.items.every((i) => i.tokens === estimatedTokens(i.bytes) && i.use === 'unknown')).toBe(
      true,
    )
    expect(JSON.stringify(db.prepare('SELECT * FROM delivery_items').all())).not.toContain(
      'Read this skill.',
    )
  })
  it('needs complete observations in distinct sessions; user/system echoes do not count', () => {
    const db = seeded()
    for (let n = 0; n < COST.minObservedSessions; n++) {
      const d = add(db, `session-${n}`)
      observeDelivery(
        db,
        d,
        [{ role: 'user', kind: 'text', text: '[G:abc12345] prompt:guide', at: now.getTime() }],
        true,
        `codex:${n}`,
        now,
      )
    }
    let d = recentDeliveries(db, now)[0]!
    expect(d.items.filter((i) => i.use === 'unused').map((i) => i.type)).toEqual(['skill', 'file'])
    expect(d.items.find((i) => i.type === 'memory')?.use).toBe('unknown')
    observeDelivery(
      db,
      d,
      [
        { role: 'assistant', kind: 'text', text: 'Applied [G:abc12345].', at: now.getTime() },
        {
          role: 'assistant',
          kind: 'tool_call',
          tool: 'read',
          text: '/skills/review/SKILL.md',
          at: now.getTime(),
        },
      ],
      true,
      'codex:last',
      now,
    )
    d = recentDeliveries(db, now)[0]!
    expect(d.items.find((i) => i.type === 'memory')?.use).toBe('used')
    expect(d.items.find((i) => i.type === 'skill')?.use).toBe('used')
    expect(d.items.find((i) => i.type === 'prompt')?.use).toBe('unknown')
  })
  it('keeps repeated hooks, incomplete evidence and new content from qualifying', () => {
    const db = seeded()
    for (let n = 0; n < COST.minObservedSessions; n++)
      observeDelivery(db, add(db, 'same'), [], true, 'codex:same', now)
    expect(recentDeliveries(db, now)[0]!.items.every((i) => i.use === 'unknown')).toBe(true)
    for (let n = 0; n < COST.minObservedSessions; n++)
      observeDelivery(db, add(db, `other-${n}`), [], true, 'codex:other', now)
    const changed = add(db, 'changed', 'Edit this skill.') // Same byte length as the prior text.
    expect(changed.items.find((i) => i.type === 'skill')?.use).toBe('unknown')
    observeDelivery(db, changed, [], false, 'codex:changed', now)
    const latest = recentDeliveries(db, now)[0]!
    // New content needs its own observed sessions; unchanged content keeps the verdict of
    // its observed sessions despite this unobserved one.
    expect(latest.items.find((i) => i.type === 'skill')?.use).toBe('unknown')
    expect(latest.items.find((i) => i.type === 'file')?.use).toBe('unused')
  })
  it('only suggests files and skills, even when prompts and mandatory memories go uncited', () => {
    const db = seeded()
    db.prepare(`UPDATE memories SET tier = 'mandate'`).run()
    for (let n = 0; n < COST.minObservedSessions; n++)
      observeDelivery(db, add(db, `rule-${n}`), [], true, `codex:rule-${n}`, now)
    const items = recentDeliveries(db, now)[0]!.items
    expect(items.find((i) => i.type === 'rule')?.use).toBe('unknown')
    expect(items.find((i) => i.type === 'memory')?.use).toBe('unknown')
    expect(unusedItems(recentDeliveries(db, now)).map((i) => i.id)).toEqual([
      'skill:/skills/review/SKILL.md',
      'file:/sample/AGENTS.md',
    ])
  })
  it('separates roles/projects and excludes configured private projects', () => {
    const db = seeded()
    add(db, 'one')
    db.prepare('UPDATE deliveries SET project = ?').run(COST.excludedProjects[0]!)
    expect(recentDeliveries(db, now)).toEqual([])
  })
  it('keeps cut items out of use candidates and preserves required instructions', () => {
    const db = seeded()
    const d = deliver(
      db,
      {
        tool: 'codex',
        project: 'sample',
        sources: [
          {
            id: 'file:required',
            title: 'Required',
            type: 'file',
            text: 'x'.repeat(500),
            required: true,
          },
          { id: 'file:optional', title: 'Optional', type: 'file', text: 'y'.repeat(500) },
        ],
      },
      { ...DELIVERY, tools: { ...DELIVERY.tools, codex: { budgetBytes: 100 } } },
    )
    expect(d.sections.flatMap((s) => s.items.map((i) => i.id))).toContain('file:required')
    expect(d.cut.flatMap((s) => s.items.map((i) => i.id))).toContain('file:optional')
    expect(d.over).toBe(true)
    recordDelivery(db, d, 'test', now)
    expect(recentDeliveries(db, now)[0]!.items.find((i) => i.id === 'file:optional')).toMatchObject(
      { cut: true, use: 'unknown' },
    )
  })
  it('keeps budget thresholds in telemetry without injecting budgetHint into agent prompts', () => {
    const db = seeded()
    const put = db.prepare(
      'INSERT INTO context_budgets (harness, role, warn_tokens, updated_at) VALUES (?, ?, ?, ?)',
    )
    put.run('*', '*', 10000, now.toISOString())
    put.run('codex', '*', 1000, now.toISOString())
    put.run('*', 'builder', 25, now.toISOString())
    expect(tokenBudget(db, 'codex', 'builder')).toBe(25)
    expect(tokenBudget(db, 'agy', null)).toBe(32000)
    expect(tokenBudget(db, 'antigravity', null)).toBe(32000)
    const d = deliver(db, {
      tool: 'codex',
      role: 'builder',
      project: 'sample',
      sources: [
        {
          id: 'file:large',
          title: 'Large instructions',
          type: 'file',
          text: 'x'.repeat(400),
          required: true,
        },
      ],
    })
    expect(d.sections.filter((s) => s.id === 'context-budget')).toHaveLength(0)
    expect(d.text).not.toContain('Context is about')
    expect(d.bytes).toBe(Buffer.byteLength(d.text))
    expect(budgetHint(db, d)).toContain('Large instructions (~100)')
    expect(budgetHint(db, { ...d, bytes: 1 })).toBeNull()
    recordDelivery(db, d, 'test', now)
    expect(recentDeliveries(db, now)[0]?.budget).toBe(25)
  })
  it('saves prompt and role edits, rejects stale writes, and loads linked prompts', () => {
    const db = seeded()
    const p = getPrompt(db, 'guide')!
    editPrompt(
      db,
      p.slug,
      { ...p, name: 'Local', content: 'Local text', contextPolicy: { scope: '' } },
      '2026-11-04T12:01:00Z',
    )
    expect(() => editPrompt(db, p.slug, { ...p }, now.toISOString())).toThrow('changed')
    const r = contextCatalog(db).roles[0]!
    editRole(db, r.name, { ...r, prompts: [p.id] }, '2026-11-04T12:01:00Z')
    expect(deliver(db, { tool: 'codex', role: 'builder' }).text).toContain('Local text')
    expect(() => editRole(db, r.name, { ...r, prompts: [999] }, now.toISOString())).toThrow()
  })

  it('preserves completed observations when re-bound to the same native session id', () => {
    const db = seeded()
    const d = add(db, 'reentry-1')
    observeDelivery(db, d, [], true, 'codex:native-1', now)
    recordContextFill(db, d.id, 4200)
    // Re-binding the exact same native id (e.g. compact/re-entry) must not wipe complete=1.
    bindContextSession(db, 'codex', 'reentry-1', 'native-1')
    expect(recentDeliveries(db, now)[0]).toMatchObject({
      observed: true,
      contextTokens: 4200,
    })
    // Re-binding to a genuinely new native id resets observation so the new thread is observed.
    bindContextSession(db, 'codex', 'reentry-1', 'native-2')
    expect(recentDeliveries(db, now)[0]?.observed).toBe(false)
  })

  it('recognizes agy and codex load tools in observeDelivery and exposes drop telemetry', () => {
    const db = seeded()
    const d = deliver(
      db,
      {
        tool: 'agy',
        role: 'builder',
        project: 'sample',
        session: 'agy-1',
        sources: [
          {
            id: 'skill:/skills/review/SKILL.md',
            title: 'Review skill',
            type: 'skill',
            text: 'Skill body.',
            required: true,
          },
          {
            id: 'file:/sample/AGENTS.md',
            title: 'Agents doc',
            type: 'file',
            text: 'Agents rules.',
            required: true,
          },
          { id: 'file:cut-optional', title: 'Cut block', type: 'file', text: 'z'.repeat(600) },
        ],
      },
      { ...DELIVERY, tools: { ...DELIVERY.tools, agy: { budgetBytes: 400 } } },
    )
    recordDelivery(db, d, 'launch', now)
    const listed = recentDeliveries(db, now)[0]
    expect(listed).toBeDefined()
    if (!listed) throw new Error('expected delivery')
    expect(listed.budgetBytes).toBe(400)
    expect(listed.cutCount).toBeGreaterThanOrEqual(1)
    expect(listed.cutBytes).toBeGreaterThanOrEqual(600)

    observeDelivery(
      db,
      listed,
      [
        {
          role: 'assistant',
          kind: 'tool_call',
          tool: 'view_file',
          text: '/skills/review/SKILL.md',
          at: now.getTime(),
        },
        {
          role: 'assistant',
          kind: 'tool_call',
          tool: 'run_command',
          text: 'cat /sample/AGENTS.md',
          at: now.getTime(),
        },
      ],
      true,
      'agy:conv-1',
      now,
    )
    const after = recentDeliveries(db, now)[0]
    expect(after?.items.find((i) => i.type === 'skill')?.use).toBe('used')
    expect(after?.items.find((i) => i.id === 'file:/sample/AGENTS.md')?.use).toBe('used')
  })

  it('supports fail-closed allowedProjects scoping and runs O(1) SQL queries in recentDeliveries', () => {
    const db = seeded()
    db.prepare('INSERT INTO project_permissions (project_id) VALUES (?)').run('beta')
    for (let i = 0; i < 20; i++) add(db, `s-${i}`)
    const beta = deliver(db, { tool: 'codex', role: 'builder', project: 'beta', session: 'b-1' })
    const unscoped = deliver(db, { tool: 'codex', role: 'builder', project: null, session: 'u-1' })
    recordDelivery(db, beta, 'launch', now)
    recordDelivery(db, unscoped, 'launch', now)

    expect(recentDeliveries(db, now, { allowedProjects: ['beta'] }).map((d) => d.project)).toEqual([
      'beta',
    ])
    expect(recentDeliveries(db, now, { allowedProjects: [] })).toEqual([])

    let queries = 0
    const origPrepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql)
      const origAll = stmt.all
      const origGet = stmt.get
      const origRun = stmt.run
      stmt.all = ((...args: unknown[]) => {
        queries++
        return Reflect.apply(origAll, stmt, args)
      }) as typeof stmt.all
      stmt.get = ((...args: unknown[]) => {
        queries++
        return Reflect.apply(origGet, stmt, args)
      }) as typeof stmt.get
      stmt.run = ((...args: unknown[]) => {
        queries++
        return Reflect.apply(origRun, stmt, args)
      }) as typeof stmt.run
      return stmt
    }) as typeof db.prepare

    const all = recentDeliveries(db, now)
    expect(all).toHaveLength(22)
    expect(queries).toBeLessThanOrEqual(5)
  })

  it('adds local-only deliveries (tool, session) index without bumping user_version', () => {
    const db = openContext(':memory:')
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 })
    const idx = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'deliveries_tool_session'",
      )
      .get()
    expect(idx).toEqual({ name: 'deliveries_tool_session' })
    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT id FROM deliveries WHERE tool = ? AND session IN (?, ?) ORDER BY id DESC LIMIT 1',
      )
      .all('codex', 's1', 's2') as { detail: string }[]
    expect(plan.map((p) => p.detail).join('\n')).toContain('deliveries_tool_session')
    db.close()
  })
})

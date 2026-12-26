import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { type ContextCliIo, runContextCli } from './cli'
import { openContext } from './db'
import { DELIVERY, deliver, recordDelivery } from './deliver'
import { addMemory, getMemories } from './memory'
import { getPrompt, putPrompt } from './prompts'

it('serves prompt JSON and saved revisions for root instruction snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-prompt-cli-'))
  try {
    const db = openContext(join(dir, 'context.db'))
    const prompt = {
      id: 1,
      slug: 'fixture',
      name: 'Fixture',
      description: 'Test',
      content: 'first text',
      kind: 'standard',
      isGlobal: false,
      bootEligible: false,
      contextPolicy: null,
      updatedAt: '2026-11-05T00:00:00Z',
    }
    putPrompt(db, prompt, 'first')
    putPrompt(db, { ...prompt, content: 'second text' }, 'edit')
    db.close()
    const lines: string[] = [],
      io: ContextCliIo = {
        dbPath: join(dir, 'context.db'),
        now: () => new Date(),
        out: (s) => lines.push(s),
        err: (s) => lines.push(s),
      }
    expect(await runContextCli('prompt', ['get', 'fixture', '--json'], io)).toBe(0)
    expect(JSON.parse(lines.pop() || '{}')).toMatchObject({
      slug: 'fixture',
      content: 'second text',
    })
    expect(
      await runContextCli('prompt', ['revisions', 'fixture', '--limit', '100', '--json'], io),
    ).toBe(0)
    const revisions = JSON.parse(lines.pop() || '{}').revisions
    expect(revisions.map((r: { id: string; content: string }) => [r.id, r.content])).toEqual([
      ['0002', 'second text'],
      ['0001', 'first text'],
    ])
    expect(revisions[0].content_hash).toMatch(/^[0-9a-f]{64}$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('offers short lists without changing prompt JSON, filters or memory cursors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-list-cli-'))
  try {
    const dbPath = join(dir, 'context.db')
    const db = openContext(dbPath)
    const updatedAt = '2026-11-05T00:00:00Z'
    putPrompt(
      db,
      {
        id: 1,
        slug: 'guide',
        name: 'Long name',
        description: '',
        content: 'Body',
        kind: 'standard',
        isGlobal: true,
        bootEligible: true,
        contextPolicy: null,
        updatedAt,
      },
      'seed',
    )
    addMemory(db, { content: 'A second memory.' }, updatedAt)
    const memory = addMemory(
      db,
      { summary: 'Line one\nline two', content: 'Full details.', tier: 'guardrail' },
      updatedAt,
    )
    db.close()
    const lines: string[] = []
    const io = { dbPath, now: () => new Date(), out: (s: string) => lines.push(s), err: vi.fn() }
    async function list(command: string, ...flags: string[]) {
      expect(await runContextCli(command, ['list', ...flags], io)).toBe(0)
      return lines.pop()
    }
    expect(await list('prompt', '--brief', '--global')).toBe('PROMPTS[1]\nguide\n')
    expect(await list('prompt', '--brief', '--no-global')).toBe('PROMPTS[0]\n')
    expect(await list('prompt', '--brief', '--json')).toBe(await list('prompt', '--json'))
    expect(await list('prompt')).toContain('Long name')
    expect(await list('memory', '--brief', '-l', '1')).toBe(
      `EPISODES[1]:cursor=1\n${memory.id.slice(0, 8)} [guardrail] Line one line two\n`,
    )
    expect(await list('memory', '--brief', '--cursor', '1')).toContain('A second memory.')
    expect(await list('memory')).toContain('Full details.')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('shows recent local deliveries for the current memory text, excluding old, cut and superseded rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-delivery-count-'))
  try {
    const dbPath = join(dir, 'context.db')
    const db = openContext(dbPath)
    const at = new Date('2026-12-19T00:00:00Z')
    const earlier = new Date(at.getTime() - (DELIVERY.keepDays - 1) * 86_400_000)
    const now = () => new Date('2026-12-21T00:00:00Z')
    const first = addMemory(db, { content: 'First.', tier: 'guardrail' }, at.toISOString())
    const other = addMemory(db, { content: 'Second.', tier: 'mandate' }, at.toISOString())
    const delivery = deliver(db, { tool: 'codex' })
    recordDelivery(db, delivery, 'launch', earlier)
    recordDelivery(db, delivery, 'launch', at)
    recordDelivery(db, { ...delivery, cut: delivery.sections, sections: [] }, 'launch', at)
    db.prepare("UPDATE memories SET content = 'Updated.', loaded_count = 8 WHERE id = ?").run(
      other.id,
    )
    db.close()
    const lines: string[] = []
    const io = { dbPath, now, out: (s: string) => lines.push(s), err: vi.fn() }
    expect(await runContextCli('memory', ['get', first.id, other.id], io)).toBe(0)
    expect(lines[0]).toContain(`[guardrail] local-deliveries-${DELIVERY.keepDays}d=1`)
    expect(lines[0]).toContain(`[mandate] local-deliveries-${DELIVERY.keepDays}d=0`)
    expect(lines[0]).toContain('legacy loaded=8')
    expect(await runContextCli('memory', ['get', first.id], io)).toBe(0)
    expect(lines[1]).toContain(`local-deliveries-${DELIVERY.keepDays}d=1`)
    expect(lines[1]).not.toContain('loaded=0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('updates a prompt and a memory as new revisions, and measures prompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-update-cli-'))
  try {
    const path = join(dir, 'context.db')
    const db = openContext(path)
    putPrompt(
      db,
      {
        id: 1,
        slug: 'fixture',
        name: 'Fixture',
        description: 'Test',
        content: 'old',
        kind: 'standard',
        isGlobal: true,
        bootEligible: true,
        contextPolicy: null,
        updatedAt: '2026-11-05T00:00:00Z',
      },
      'first',
    )
    const memory = addMemory(db, { content: 'Use the old service.' }, '2026-11-05T00:00:00Z')
    db.close()
    const out: string[] = []
    const io: ContextCliIo = {
      dbPath: path,
      now: () => new Date('2026-11-06T00:00:00Z'),
      out: (s) => out.push(s),
      err: (s) => out.push(s),
    }
    const file = join(dir, 'new.md')
    writeFileSync(file, 'new text')
    expect(await runContextCli('prompt', ['update', 'fixture', '--content-file', file], io)).toBe(0)
    expect(await runContextCli('prompt', ['update', 'nope', '--content-file', file], io)).toBe(1)
    expect(await runContextCli('prompt', ['measure', '--json'], io)).toBe(0)
    expect(JSON.parse(out.pop() || '{}').prompts).toEqual([
      { slug: 'fixture', bytes: 8, lines: 1, tokens: expect.any(Number) },
    ])
    expect(
      await runContextCli(
        'memory',
        ['update', memory.id.slice(0, 8), 'Use Aico.', '--reason', 'retired'],
        io,
      ),
    ).toBe(0)
    const check = openContext(path)
    expect(getPrompt(check, 'fixture')).toMatchObject({ content: 'new text', version: 2 })
    expect(getMemories(check, [memory.id]).found[0]).toMatchObject({
      content: 'Use Aico.',
      version: 2,
      updatedAt: '2026-11-06T00:00:00.000Z',
    })
    expect(
      check
        .prepare('SELECT reason FROM memory_revisions WHERE memory_id = ? ORDER BY version')
        .all(memory.id),
    ).toEqual([{ reason: 'created' }, { reason: 'retired' }])
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['memory', 'prompt', 'models', 'context'])(
  'aico %s --help shows that command only and touches no store',
  async (command) => {
    const lines: string[] = []
    const io: ContextCliIo = {
      dbPath: '/nonexistent/context.db',
      now: () => new Date(),
      out: (s) => lines.push(s),
      err: (s) => lines.push(s),
    }
    for (const name of ['aico', 'st'])
      for (const flag of ['--help', '-h']) {
        vi.stubEnv('AICO_CLI_NAME', name)
        expect(await runContextCli(command, [flag], io)).toBe(0)
        vi.unstubAllEnvs()
        const text = lines.pop() ?? ''
        expect(text).toMatch(new RegExp(`^Usage: ${name} ${command} `))
        expect(text).not.toContain(`${name === 'st' ? 'aico' : 'st'} ${command} `)
        for (const other of ['memory', 'prompt', 'models', 'context'].filter((c) => c !== command))
          expect(text).not.toContain(`${name} ${other} `)
      }
  },
)

it('runs prompt measure --audit in both text and json modes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aico-audit-cli-'))
  try {
    const path = join(dir, 'context.db')
    const db = openContext(path)
    putPrompt(
      db,
      {
        id: 1,
        slug: 'global-one',
        name: 'Global One',
        description: '',
        content: 'You MUST double-check your work and heed STYLE_WARN.',
        kind: 'standard',
        isGlobal: true,
        bootEligible: true,
        contextPolicy: null,
        updatedAt: '2026-12-11T00:00:00Z',
      },
      'seed',
    )
    putPrompt(
      db,
      {
        id: 2,
        slug: 'global-two',
        name: 'Global Two',
        description: '',
        content: 'You MUST double-check your work and heed STYLE_WARN.',
        kind: 'standard',
        isGlobal: false,
        bootEligible: false,
        contextPolicy: null,
        updatedAt: '2026-12-11T00:00:00Z',
      },
      'seed',
    )
    db.close()

    const out: string[] = []
    const io: ContextCliIo = {
      dbPath: path,
      now: () => new Date('2026-12-11T00:00:00Z'),
      out: (s) => out.push(s),
      err: (s) => out.push(s),
    }

    expect(await runContextCli('prompt', ['measure', '--audit', '--json'], io)).toBe(0)
    const jsonOut = JSON.parse(out.pop() || '{}')
    expect(jsonOut.prompts).toHaveLength(1)
    expect(jsonOut.audit.promptsChecked).toBe(2)
    const kinds = new Set(jsonOut.audit.findings.map((f: { kind: string }) => f.kind))
    expect(kinds).toEqual(
      new Set(['booster', 'verification-ritual', 'stale-ref', 'duplicate-body']),
    )

    expect(await runContextCli('prompt', ['measure', '--audit'], io)).toBe(0)
    const textOut = out.pop() || ''
    expect(textOut).toContain('global-one ')
    expect(textOut).toContain('Audit: ')
    expect(textOut).toContain('[booster]')
    expect(textOut).toContain('[stale-ref]')
    expect(textOut).toContain('[duplicate-body]')
    io.delivery = {
      env: {},
      activity: async () => [],
      registered: (id) => id === 'aico',
      toolUsage: async (project) =>
        project === 'aico' ? 'x'.repeat(10_000) : { error: 'offline' },
    }
    expect(await runContextCli('prompt', ['measure', '--audit', '--json'], io)).toBe(0)
    const { audit } = JSON.parse(out.pop() || '{}')
    expect(audit.budgets).toContainEqual(
      expect.objectContaining({
        project: 'aico',
        role: 'coordinator',
        budgetKind: 'hook',
        cutSections: ['tool-usage'],
      }),
    )
    expect(audit.findings).toContainEqual(
      expect.objectContaining({
        kind: 'manifest-unavailable',
        target: 'tool-usage:global',
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

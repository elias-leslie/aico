import { describe, expect, it } from 'vitest'
import { auditContext, formatAuditReport } from './audit'
import { type Database, openContext } from './db'
import { DELIVERY, type DeliveryConfig } from './deliver'
import { addMemory } from './memory'
import { type Prompt, putPrompt } from './prompts'

const NOW = '2026-12-11T00:00:00Z'

function makePrompt(
  id: number,
  slug: string,
  content: string,
  extra: Partial<Omit<Prompt, 'version'>> = {},
): Omit<Prompt, 'version'> {
  return {
    id,
    slug,
    name: slug,
    description: '',
    content,
    kind: 'standard',
    isGlobal: false,
    bootEligible: false,
    contextPolicy: null,
    updatedAt: NOW,
    ...extra,
  }
}

function seedClean(db: Database): void {
  putPrompt(
    db,
    makePrompt(1, 'clean-guide', 'Prefer direct checks over wrappers. Keep diffs focused.', {
      isGlobal: true,
      kind: 'global_guardrail',
      contextPolicy: { scope: 'global', activation: 'always' },
    }),
    'seed',
  )
  addMemory(
    db,
    {
      scope: 'global',
      tier: 'guardrail',
      content: 'Off hosts render calmly as Off, never Failed or Late.',
    },
    NOW,
  )
}

describe('auditContext', () => {
  it('reports zero findings on clean prompts, memories, and within-budget NEVER_CUT sections', () => {
    const db = openContext(':memory:')
    try {
      seedClean(db)
      const report = auditContext(db)
      expect(report.promptsChecked).toBe(1)
      expect(report.memoriesChecked).toBe(1)
      expect(report.findings).toEqual([])
      expect(report.budgets).toHaveLength(1)
      expect(report.budgets[0]).toMatchObject({
        tool: 'claude-code',
        budgetKind: 'hook',
        budgetBytes: DELIVERY.tools['claude-code'].hookBudgetBytes,
        overBytes: 0,
      })
      expect(formatAuditReport(report)).toContain('Audit: ok (0 findings')
    } finally {
      db.close()
    }
  })

  it('flags uppercase boosters in prose while ignoring code spans, lowercase words, alerts, and archived memories', () => {
    const db = openContext(':memory:')
    try {
      putPrompt(
        db,
        makePrompt(
          1,
          'loud-prompt',
          [
            'You MUST follow this CRITICAL rule and treat it as IMPORTANT. You MUST not skip it.',
            'Code example: `MUST` and `CRITICAL_ERROR` and lowercase must/important.',
            '```ts\nconst LEVEL = "CRITICAL"\n```',
            '> [!IMPORTANT] GitHub alert marker is ignored.',
          ].join('\n'),
        ),
        'seed',
      )
      putPrompt(
        db,
        makePrompt(2, 'code-only', 'Run `CRITICAL` check; `IMPORTANT` flag; lowercase must.'),
        'seed',
      )
      const activeMem = addMemory(
        db,
        { scope: 'global', tier: 'reference', content: 'Agents MUST never skip tests.' },
        NOW,
      )
      addMemory(
        db,
        { scope: 'global', tier: 'archive', content: 'Archived CRITICAL MUST IMPORTANT note.' },
        NOW,
      )

      const report = auditContext(db)
      const boosters = report.findings.filter((f) => f.kind === 'booster')
      expect(boosters).toHaveLength(2)
      expect(boosters[0]).toMatchObject({
        target: 'prompt:loud-prompt',
        severity: 'warn',
        matches: ['CRITICAL', 'IMPORTANT', 'MUST'],
      })
      expect(boosters[0]?.detail).toContain('CRITICAL (1), IMPORTANT (1), MUST (2)')
      expect(boosters[1]).toMatchObject({
        target: `memory:${activeMem.id.slice(0, 8)}`,
        matches: ['MUST'],
      })
    } finally {
      db.close()
    }
  })

  it('flags verification-ritual boilerplate and stale command/config references', () => {
    const db = openContext(':memory:')
    try {
      putPrompt(
        db,
        makePrompt(
          1,
          'ritual-and-stale',
          [
            'Always double-check your work before answering and think step-by-step.',
            'Heed `STYLE_WARN`, `trial-due.sh`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, and orch_coder.toml.',
          ].join('\n'),
        ),
        'seed',
      )
      const mem = addMemory(
        db,
        {
          scope: 'global',
          tier: 'reference',
          content: 'Be extra careful and re-verify everything; watch STYLE_WARN.',
        },
        NOW,
      )

      const report = auditContext(db)
      const rituals = report.findings.filter((f) => f.kind === 'verification-ritual')
      const stale = report.findings.filter((f) => f.kind === 'stale-ref')
      expect(rituals).toHaveLength(2)
      expect(rituals.find((f) => f.target === 'prompt:ritual-and-stale')?.matches).toEqual([
        'always double-check your work',
        'think step-by-step',
      ])
      expect(rituals.find((f) => f.target === `memory:${mem.id.slice(0, 8)}`)?.matches).toEqual([
        'be extra careful',
        're-verify everything',
      ])
      expect(stale.find((f) => f.target === 'prompt:ritual-and-stale')?.matches).toEqual([
        'STYLE_WARN',
        'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        'trial-due.sh',
        'orch_*.toml',
      ])
      expect(stale.find((f) => f.target === `memory:${mem.id.slice(0, 8)}`)?.matches).toEqual([
        'STYLE_WARN',
      ])
    } finally {
      db.close()
    }
  })

  it('detects duplicate prompt bodies across exact and whitespace-normalized copies', () => {
    const db = openContext(':memory:')
    try {
      putPrompt(
        db,
        makePrompt(1, 'jobs-cover-system-prompt', 'Write a concise cover letter.\n\nUse facts.'),
        'seed',
      )
      putPrompt(
        db,
        makePrompt(
          2,
          'jobs-cover-codex-system-prompt',
          '  Write a concise  cover letter.\r\n\r\n\r\nUse facts. ',
        ),
        'seed',
      )
      putPrompt(db, makePrompt(3, 'distinct-prompt', 'Completely different content.'), 'seed')

      const report = auditContext(db)
      const dupes = report.findings.filter((f) => f.kind === 'duplicate-body')
      expect(dupes).toHaveLength(1)
      expect(dupes[0]).toMatchObject({
        target: 'prompt:jobs-cover-codex-system-prompt',
        matches: ['jobs-cover-codex-system-prompt', 'jobs-cover-system-prompt'],
      })

      // Filtering to one of the duplicate slugs still reports the duplicate group.
      const filtered = auditContext(db, { slugs: ['jobs-cover-system-prompt'] })
      expect(filtered.promptsChecked).toBe(1)
      expect(filtered.memoriesChecked).toBe(0)
      expect(filtered.findings.filter((f) => f.kind === 'duplicate-body')).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('reports compact ST guidance separately from dropped tool blocks', () => {
    const db = openContext(':memory:')
    try {
      const settings = {
        ...DELIVERY,
        tools: {
          ...DELIVERY.tools,
          'claude-code': { budgetBytes: 2000, hookBudgetBytes: 250 },
        },
      }
      const manifests = new Map([['', 'st check — ' + 'Managed checks. '.repeat(40)]])
      const report = auditContext(db, { settings, manifests })
      expect(report.findings).toEqual([])
      const hook = report.budgets[0]
      expect(hook?.cutSections).toEqual([])
      expect(hook?.abridgedToolUsageBytes).toBeGreaterThan(0)
      expect(formatAuditReport(report)).toContain('abridged tool guide')
    } finally {
      db.close()
    }
  })

  it('checks project and role rules together with the startup manifest for each budget', () => {
    const db = openContext(':memory:')
    try {
      addMemory(
        db,
        { scope: 'project', scopeId: 'demo', tier: 'guardrail', content: 'p'.repeat(300) },
        NOW,
      )
      addMemory(
        db,
        { scope: 'agent', scopeId: 'builder', tier: 'mandate', content: 'a'.repeat(300) },
        NOW,
      )
      const settings = {
        ...DELIVERY,
        auditScenarios: [
          { project: 'demo', role: 'builder' },
          { project: 'unknown', role: 'builder' },
        ],
        tools: {
          ...DELIVERY.tools,
          'claude-code': { budgetBytes: 1000, hookBudgetBytes: 600 },
        },
      }
      db.prepare('INSERT INTO project_permissions (project_id) VALUES (?)').run('demo')
      const report = auditContext(db, {
        settings,
        manifests: new Map([['demo', 'm'.repeat(400)]]),
      })
      expect(report.budgets).toHaveLength(3)
      expect(report.budgets[0]?.cutSections).toEqual([])
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          kind: 'never-cut-overflow',
          target: 'budget:claude-code:hook:demo:builder',
          matches: ['memories:guardrail', 'memories:mandate'],
        }),
      )
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          kind: 'budget-cut',
          target: 'budget:claude-code:launch:demo:builder',
          matches: ['tool-usage'],
        }),
      )
      expect(formatAuditReport(report)).toContain('claude-code/hook/demo/builder')
    } finally {
      db.close()
    }
  })

  it('detects NEVER_CUT overflow across every harness with hookBudgetBytes', () => {
    const db = openContext(':memory:')
    try {
      const bigBody = 'Keep safety boundaries intact. '.repeat(200)
      putPrompt(
        db,
        makePrompt(1, 'safety-directive', bigBody, {
          isGlobal: true,
          kind: 'global_guardrail',
          contextPolicy: { scope: 'global', activation: 'always' },
        }),
        'seed',
      )
      addMemory(
        db,
        {
          scope: 'global',
          tier: 'guardrail',
          content: 'Do not push directly. '.repeat(250),
        },
        NOW,
      )
      const customSettings: DeliveryConfig = {
        ...DELIVERY,
        tools: {
          ...DELIVERY.tools,
          'claude-code': { budgetBytes: 32768, hookBudgetBytes: 9500 },
          codex: { budgetBytes: 8000 },
        },
      }
      const report = auditContext(db, { settings: customSettings })
      const overflows = report.findings.filter((f) => f.kind === 'never-cut-overflow')
      expect(overflows.map((f) => f.target)).toEqual([
        'budget:claude-code:hook',
        'budget:codex:launch',
      ])
      expect(overflows[0]?.severity).toBe('error')
      expect(overflows[0]?.detail).toContain('hookBudgetBytes 9500B')
      expect(overflows[0]?.matches).toEqual(['prompt:safety-directive', 'memories:guardrail'])
      expect(formatAuditReport(report)).toContain('[never-cut-overflow]')
    } finally {
      db.close()
    }
  })

  it('flags budget-cut drops, malformed policy JSON, and reasoning-scaffold boilerplate', () => {
    const db = openContext(':memory:')
    try {
      putPrompt(
        db,
        makePrompt(
          1,
          'scaffolded',
          [
            'Think out loud in a <scratchpad> block and before every tool call, explain why.',
            'Context is about 12,000 tokens (budget 8,000).',
            'Code example ignored: `<thinking>`',
          ].join('\n'),
          { isGlobal: true, contextPolicy: { scope: 'global', activation: 'always' } },
        ),
        'seed',
      )
      putPrompt(
        db,
        makePrompt(2, 'big-optional', 'Optional global guidance. '.repeat(120), {
          isGlobal: true,
          kind: 'standard',
          contextPolicy: { scope: 'global', activation: 'always' },
        }),
        'seed',
      )
      db.prepare(
        `INSERT INTO prompts (slug, name, content, kind, is_global, context_policy, updated_at)
         VALUES ('bad-policy', 'Bad Policy', 'Clean text.', 'standard', 1, '{not-json', ?)`,
      ).run(NOW)

      const customSettings: DeliveryConfig = {
        ...DELIVERY,
        tools: {
          ...DELIVERY.tools,
          'claude-code': { budgetBytes: 32768, hookBudgetBytes: 1200 },
        },
      }
      const report = auditContext(db, { settings: customSettings })
      const scaffolds = report.findings.filter((f) => f.kind === 'reasoning-scaffold')
      expect(scaffolds).toHaveLength(1)
      expect(scaffolds[0]?.matches).toEqual(
        expect.arrayContaining([
          '<scratchpad>',
          'before every tool call, explain',
          'context is about 12,000 tokens',
          'think out loud',
        ]),
      )
      expect(scaffolds[0]?.matches).not.toContain('<thinking>')

      const malformed = report.findings.filter((f) => f.kind === 'malformed-policy')
      expect(malformed).toHaveLength(1)
      expect(malformed[0]?.target).toBe('prompt:bad-policy')

      const cuts = report.findings.filter((f) => f.kind === 'budget-cut')
      expect(cuts.some((f) => f.target === 'budget:claude-code:hook')).toBe(true)
      const hookBudget = report.budgets.find(
        (b) => b.tool === 'claude-code' && b.budgetKind === 'hook',
      )
      expect(hookBudget?.cutSections).toContain('prompt:big-optional')
      expect(hookBudget?.cutBytes).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })
})

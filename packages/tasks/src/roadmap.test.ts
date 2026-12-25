import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openTasksDb } from './db'
import { ProjectError, parsePreviewHostnameTemplate, parseRuntime, Registry } from './projects'
import {
  applyRoadmapEdit,
  bootstrapRoadmap,
  formatRoadmapItem,
  parseRoadmap,
  RoadmapEditError,
  readRoadmap,
  validateRoadmap,
} from './roadmap'

const SAMPLE = `# Aico
Aico is the owner's workspace. It runs on the workstation.

## Now
- Remove the task system (plan: docs/plans/projects-page/plan.md)
- Fix the Drive backup (blocked: waiting on the new token)
- Both (blocked: the token) (plan: docs/x.md)
## Next
- Projects page
## Later
- Phone widgets
`

describe('parseRoadmap', () => {
  it('reads the name, overview and the three sections', () => {
    const r = parseRoadmap(SAMPLE)
    expect(r.name).toBe('Aico')
    expect(r.overview).toBe("Aico is the owner's workspace. It runs on the workstation.")
    expect(r.now).toEqual([
      { text: 'Remove the task system', plan: 'docs/plans/projects-page/plan.md' },
      { text: 'Fix the Drive backup', blocked: 'waiting on the new token' },
      { text: 'Both', blocked: 'the token', plan: 'docs/x.md' },
    ])
    expect(r.next).toEqual([{ text: 'Projects page' }])
    expect(r.later).toEqual([{ text: 'Phone widgets' }])
    expect(r.problems).toEqual([])
  })

  it('passes odd lines through raw and names them', () => {
    const r = parseRoadmap(
      '# P\nWhat it is.\n## Now\nplain words, no bullet\n- ok\n## Done\n- old thing\n## Next\n',
    )
    expect(r.now).toEqual([{ text: 'plain words, no bullet', raw: true }, { text: 'ok' }])
    expect(r.other).toEqual(['## Done', '- old thing'])
    expect(r.problems.map((p) => [p.line, p.why])).toEqual([
      [4, 'not a "- " item'],
      [6, 'only Now, Next and Later sections'],
    ])
  })

  it('joins an indented continuation to its item and keeps suffixes', () => {
    const r = parseRoadmap('# P\n## Now\n- Long item\n  that wraps (plan: a.md)\n')
    expect(r.now).toEqual([{ text: 'Long item that wraps', plan: 'a.md' }])
  })

  it('takes text before the title as a problem, and empty input as empty', () => {
    expect(parseRoadmap('stray\n# P\n').problems).toHaveLength(1)
    const empty = parseRoadmap('')
    expect(empty).toMatchObject({ name: null, overview: null, now: [], next: [], later: [] })
  })
})

describe('readRoadmap', () => {
  it('is null when the file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roadmap-'))
    expect(readRoadmap(dir)).toBeNull()
    writeFileSync(join(dir, 'ROADMAP.md'), SAMPLE)
    expect(readRoadmap(dir)?.name).toBe('Aico')
  })
})

describe('project runtime', () => {
  it('checks places and stores them with the project', () => {
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'ominull', root: '/srv/ominull' })
    expect(registry.get('ominull')?.runtime).toEqual([])
    registry.setRuntime('ominull', [
      {
        kind: 'ct',
        id: 150,
        label: 'CT 150',
        power: true,
        intent: 'always',
        machine: 'ominull-hub',
      },
    ])
    expect(registry.get('ominull')?.runtime).toEqual([
      {
        key: expect.any(String),
        kind: 'ct',
        id: 150,
        label: 'CT 150',
        power: true,
        intent: 'always',
        machine: 'ominull-hub',
      },
    ])
    registry.setRuntime('ominull', [])
    expect(registry.get('ominull')?.runtime).toEqual([])
  })

  it('refuses a bad place', () => {
    expect(() => parseRuntime({})).toThrow(ProjectError)
    expect(() => parseRuntime([{ kind: 'vm', label: 'x', power: true, intent: 'always' }])).toThrow(
      /Proxmox id/,
    )
    expect(() =>
      parseRuntime([{ kind: 'host', label: 'x', power: true, intent: 'always' }]),
    ).toThrow(/power hosts/)
    expect(() => parseRuntime([{ kind: 'ct', id: 150, label: 'x', power: true }])).toThrow(/intent/)
    expect(() =>
      parseRuntime([{ kind: 'ct', id: 150, label: 'x', power: true, intent: 'always', junk: 1 }]),
    ).toThrow(/unknown field/)
  })

  it('stores mergeMode, previewHostnameTemplate and supports retire/reactivate', () => {
    const registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'sys', root: '/srv/sys', name: 'See You Sunday' })
    expect(registry.get('sys')).toMatchObject({
      merge_mode: 'changes',
      preview_hostname_template: null,
      retired_at: null,
    })

    registry.setMergeMode('sys', 'pr')
    registry.setPreviewHostnameTemplate('sys', '{{slug}}.seeyousunday.dev')
    expect(registry.get('sys')).toMatchObject({
      merge_mode: 'pr',
      preview_hostname_template: '{{slug}}.seeyousunday.dev',
    })

    registry.setPreviewHostnameTemplate('sys', '   ')
    expect(registry.get('sys')?.preview_hostname_template).toBeNull()

    expect(() => parsePreviewHostnameTemplate('https://bad.dev')).toThrow(ProjectError)
    expect(() => parsePreviewHostnameTemplate('{{unknown}}.dev')).toThrow(ProjectError)
    expect(() => parsePreviewHostnameTemplate('bad host.dev')).toThrow(ProjectError)
    expect(() => registry.rename('sys', 'Line 1\nLine 2')).toThrow(ProjectError)

    registry.retire('sys', 'Done for now', 'owner@example.com')
    expect(registry.get('sys')?.retired_at).not.toBeNull()
    expect(registry.retiredIds().has('sys')).toBe(true)
    expect(registry.get('sys')?.retired_reason).toBe('Done for now')

    registry.reactivate('sys', 'owner@example.com', 'Back in action')
    expect(registry.get('sys')?.retired_at).toBeNull()
    expect(registry.retiredIds().has('sys')).toBe(false)
    expect(registry.get('sys')?.retired_reason).toBeNull()
    expect(registry.events('sys').map((e) => e.action)).toEqual([
      'registered',
      'retired',
      'reactivated',
    ])
    expect(() => registry.reactivate('sys')).toThrow(/not retired/)
  })
})

describe('roadmap editing and validation', () => {
  const BASE = `# Demo
Demo tracks client deliverables.

## Now
- First item (plan: docs/plan.md)
- Wrapped item
  with continuation (blocked: waiting on key)

## Next
- Second item

## Later
`
  const hasPlan = (p: string) => p === 'docs/plan.md'

  it('adds, moves, edits and deletes items while preserving untouched lines', () => {
    const added = applyRoadmapEdit(BASE, {
      op: 'add',
      lane: 'later',
      text: 'Polish invoices',
      blocked: 'needs client rate',
    })
    expect(added.changed).toBe(true)
    expect(validateRoadmap(added.content, hasPlan)).toEqual([])
    expect(parseRoadmap(added.content).later).toEqual([
      { text: 'Polish invoices', blocked: 'needs client rate' },
    ])

    // Moving a wrapped item keeps its continuation lines and suffixes intact.
    const moved = applyRoadmapEdit(added.content, {
      op: 'move',
      from: 'now',
      index: 1,
      to: 'next',
      expectedText: 'Wrapped item with continuation',
    })
    expect(moved.changed).toBe(true)
    expect(validateRoadmap(moved.content, hasPlan)).toEqual([])
    expect(parseRoadmap(moved.content).now).toEqual([{ text: 'First item', plan: 'docs/plan.md' }])
    expect(parseRoadmap(moved.content).next).toEqual([
      { text: 'Second item' },
      { text: 'Wrapped item with continuation', blocked: 'waiting on key' },
    ])

    // Editing clears blocked while keeping text.
    const cleared = applyRoadmapEdit(moved.content, {
      op: 'edit',
      lane: 'next',
      index: 1,
      blocked: null,
    })
    expect(cleared.changed).toBe(true)
    expect(parseRoadmap(cleared.content).next[1]).toEqual({
      text: 'Wrapped item with continuation',
    })

    // Deleting removes the item cleanly.
    const deleted = applyRoadmapEdit(cleared.content, {
      op: 'delete',
      lane: 'now',
      index: 0,
      expectedText: 'First item',
    })
    expect(deleted.changed).toBe(true)
    expect(parseRoadmap(deleted.content).now).toEqual([])
    expect(validateRoadmap(deleted.content, hasPlan)).toEqual([])
  })

  it('creates missing section headings in canonical order and supports bootstrapRoadmap', () => {
    const minimal = '# Minimal\nOverview line.\n\n## Now\n- Item A\n'
    const added = applyRoadmapEdit(minimal, { op: 'add', lane: 'later', text: 'Future thing' })
    expect(validateRoadmap(added.content, () => false)).toEqual([])
    expect(parseRoadmap(added.content).later).toEqual([{ text: 'Future thing' }])

    const boot = bootstrapRoadmap('Fresh', 'Tracks fresh work.')
    expect(validateRoadmap(boot, () => false)).toEqual([])
    expect(formatRoadmapItem({ text: 'Ship', plan: 'docs/p.md', blocked: 'owner' })).toBe(
      '- Ship (plan: docs/p.md) (blocked: owner)',
    )
  })

  it('rejects stale expectedText, out-of-range indices, malformed suffixes and missing plans', () => {
    expect(() =>
      applyRoadmapEdit(BASE, {
        op: 'delete',
        lane: 'now',
        index: 0,
        expectedText: 'Different text',
      }),
    ).toThrow(RoadmapEditError)
    expect(() => applyRoadmapEdit(BASE, { op: 'delete', lane: 'later', index: 0 })).toThrow(
      RoadmapEditError,
    )
    expect(() =>
      applyRoadmapEdit(BASE, { op: 'add', lane: 'now', text: 'Bad', blocked: 'has (parens)' }),
    ).toThrow(RoadmapEditError)

    const withMissingPlan = applyRoadmapEdit(BASE, {
      op: 'add',
      lane: 'now',
      text: 'Linked',
      plan: 'docs/missing.md',
    })
    expect(validateRoadmap(withMissingPlan.content, hasPlan)[0]?.message).toContain(
      'does not exist in the repo',
    )
    expect(validateRoadmap('# No overview\n\n## Now\n- Item\n', hasPlan)[0]?.message).toContain(
      'missing the overview',
    )
  })
})

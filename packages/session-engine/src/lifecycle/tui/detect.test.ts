import { describe, expect, it } from 'vitest'
import { detectTuiFromProcessTree, parseProcessTable } from './detect'
import { ADAPTERS } from './registry'
import type { TuiSpec } from './spec'

const spec = (slug: string, processName: string, order: number): TuiSpec => ({
  slug,
  displayName: slug,
  icon: '',
  accent: '',
  order,
  enabled: true,
  command: [slug],
  processName,
})

describe('process table parsing', () => {
  it('parses ps pid/ppid/comm output', () => {
    expect(parseProcessTable('  10     1 bash\n  11    10 codex\n')).toEqual([
      { pid: 10, ppid: 1, comm: 'bash' },
      { pid: 11, ppid: 10, comm: 'codex' },
    ])
  })

  it('only inspects the processes under the pane root', () => {
    const rows = parseProcessTable(`
      10 1 bash
      11 10 node
      12 11 codex
      13 12 gitnexus
      20 1 claude
    `)
    const tools = [spec('claude-code', 'claude', 0), spec('codex', 'codex', 1)]
    expect(detectTuiFromProcessTree(tools, rows, 10)?.slug).toBe('codex')
  })
})

describe('TUI detection', () => {
  const tools = ADAPTERS.map(({ seed }, index) => spec(seed.slug, seed.processName, index))

  it('keeps Antigravity as the main agent when it runs a Codex review', () => {
    const rows = parseProcessTable(`
      10 1 bash
      11 10 agy
      12 11 bash
      13 12 codex
    `)
    expect(detectTuiFromProcessTree(tools, rows, 10)?.slug).toBe('agy')
  })

  it.each(tools)('keeps $slug as the main agent across all registered reviewers', (main) => {
    for (const reviewer of tools) {
      const rows = parseProcessTable(
        `10 1 bash\n11 10 ${main.processName}\n12 11 bash\n13 12 ${reviewer.processName}`,
      )
      expect(detectTuiFromProcessTree(tools, rows, 10)?.slug, reviewer.slug).toBe(main.slug)
    }
  })

  it('leaves the recorded tool alone when independent agents share the shell', () => {
    const rows = parseProcessTable('10 1 bash\n11 10 codex\n12 10 agy')
    const tools = [spec('codex', 'codex', 1), spec('agy', 'agy', 2)]
    expect(detectTuiFromProcessTree(tools, rows, 10)).toBeUndefined()
  })

  it('ignores specs without a process name', () => {
    const rows = parseProcessTable('10 1 bash')
    expect(detectTuiFromProcessTree([spec('shell', '', 99)], rows, 10)).toBeUndefined()
  })
})

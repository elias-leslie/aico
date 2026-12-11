// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parseUnifiedDiff } from './changes-diff'

describe('parseUnifiedDiff', () => {
  it('groups multi-file patches with accurate line numbers, renames, additions, deletions, and binary files', () => {
    const raw = [
      'commit abc1234',
      'Author: Nate Freeman <nate@example.com>',
      '',
      '    Tighten checkout hero',
      '',
      'diff --git a/src/hero.tsx b/src/hero.tsx',
      'index 1111111..2222222 100644',
      '--- a/src/hero.tsx',
      '+++ b/src/hero.tsx',
      '@@ -10,4 +10,5 @@ export function Hero() {',
      '   return (',
      '-    <h1>Old title</h1>',
      "+    <h1>Dinner at Mara's</h1>",
      '+    <button>RSVP</button>',
      '   )',
      '\\ No newline at end of file',
      'diff --git a/src/old-name.ts b/src/new-name.ts',
      'similarity index 92%',
      'rename from src/old-name.ts',
      'rename to src/new-name.ts',
      '--- a/src/old-name.ts',
      '+++ b/src/new-name.ts',
      '@@ -1,2 +1,2 @@',
      '-export const old = 1',
      '+export const next = 1',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
    ].join('\n')

    const files = parseUnifiedDiff(raw)
    expect(files).toHaveLength(3)

    expect(files[0]).toMatchObject({
      path: 'src/hero.tsx',
      status: 'modified',
      insertions: 2,
      deletions: 1,
      binary: false,
    })
    expect(files[0]?.hunks[0]?.lines).toEqual([
      { kind: 'context', oldLine: 10, newLine: 10, text: '  return (' },
      {
        kind: 'del',
        oldLine: 11,
        newLine: null,
        text: '    <h1>Old title</h1>',
      },
      {
        kind: 'add',
        oldLine: null,
        newLine: 11,
        text: "    <h1>Dinner at Mara's</h1>",
      },
      {
        kind: 'add',
        oldLine: null,
        newLine: 12,
        text: '    <button>RSVP</button>',
      },
      { kind: 'context', oldLine: 12, newLine: 13, text: '  )' },
      {
        kind: 'meta',
        oldLine: null,
        newLine: null,
        text: '\\ No newline at end of file',
      },
    ])

    expect(files[1]).toMatchObject({
      path: 'src/new-name.ts',
      oldPath: 'src/old-name.ts',
      status: 'renamed',
      insertions: 1,
      deletions: 1,
    })

    expect(files[2]).toMatchObject({
      path: 'assets/logo.png',
      status: 'added',
      binary: true,
    })
  })

  it('parses trailing untracked files emitted for WIP diffs', () => {
    const raw = [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1,2 @@',
      ' # App',
      '+More docs',
      '',
      '# Untracked files:',
      '+ src/new-component.tsx',
      '+ src/styles.module.css',
    ].join('\n')

    const files = parseUnifiedDiff(raw)
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ['README.md', 'modified'],
      ['src/new-component.tsx', 'untracked'],
      ['src/styles.module.css', 'untracked'],
    ])
  })

  it('falls back cleanly for headerless diff snippets and empty input', () => {
    expect(parseUnifiedDiff('')).toEqual([])
    expect(parseUnifiedDiff('   \n')).toEqual([])

    const snippet = parseUnifiedDiff(
      '+Added church map clusters\n-Old marker\n',
    )
    expect(snippet).toHaveLength(1)
    expect(snippet[0]).toMatchObject({
      insertions: 1,
      deletions: 1,
    })
    expect(snippet[0]?.hunks[0]?.lines).toEqual([
      {
        kind: 'add',
        oldLine: null,
        newLine: 1,
        text: 'Added church map clusters',
      },
      { kind: 'del', oldLine: 1, newLine: null, text: 'Old marker' },
    ])
  })
})

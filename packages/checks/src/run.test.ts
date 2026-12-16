import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { blobIds } from './git'
import { loadConfig, plan } from './plan'
import {
  failureLines,
  pruneDetails,
  pruneReceipts,
  receiptStore,
  resultLine,
  runSteps,
} from './run'

describe('a failed check says what failed', () => {
  it('names the failed tests before errors that passing tests logged', () => {
    const output = [
      '[notify] could not read the choice: Error: disk',
      '[status] alert hook failed: Error: notify is down',
      ' × keeps the old data age 4ms',
    ].join('\n')
    expect(failureLines(output, 'none')[0]).toBe('× keeps the old data age 4ms')
  })

  it('lists the failing lines past the hint, cleaned and without the command', () => {
    const output = [
      '$ biome check --no-errors-on-unmatched src/a.ts',
      'src/a.ts:3:1 lint/style/useConst FIXABLE ━━━━━━',
      '   some context',
      'src/a.ts format ━━━',
      'Found 2 errors.',
    ].join('\n')
    expect(failureLines(output, 'Found 2 errors.')).toEqual([
      'src/a.ts:3:1 lint/style/useConst FIXABLE',
      'src/a.ts format',
      'Biome and ruff can fix your own files: st check --fix',
    ])
  })

  it('takes both lines of a test failure, and caps a long list with how many more', () => {
    const failing = Array.from({ length: 12 }, (_, n) => `FAIL src/t.test.ts > case ${n}`)
    const lines = failureLines(
      `\u001b[31m${failing[0]}\u001b[0m\n${failing.slice(1).join('\n')}`,
      '',
    )
    expect(lines.slice(0, 2)).toEqual([
      'FAIL src/t.test.ts > case 0',
      'FAIL src/t.test.ts > case 1',
    ])
    expect(lines).toHaveLength(9)
    expect(lines.at(-1)).toBe('4 more in the details')
  })

  it("falls back to the output's end when nothing looks like a failure", () => {
    const output = Array.from({ length: 20 }, (_, n) => `line ${n}`).join('\n')
    expect(failureLines(output, '')).toEqual(Array.from({ length: 8 }, (_, n) => `line ${n + 12}`))
  })

  it('prints them under the result line, and a pass stays one line', () => {
    const base = { id: 'x', ms: 1000, required: true, hint: 'first' }
    expect(resultLine({ ...base, state: 'fail', failures: ['a', 'b'] })).toBe(
      'CHECK:FAIL:x|1.0s|hint:first\n  a\n  b',
    )
    expect(resultLine({ ...base, state: 'pass' })).toBe('CHECK:OK:x|1.0s|hint:first')
  })
})

it('old details files go, recent ones and anything else stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'details-'))
  try {
    for (const name of ['old-1-details.txt', 'new-2-details.txt', 'keep.json'])
      writeFileSync(join(dir, name), '')
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    utimesSync(join(dir, 'old-1-details.txt'), eightDaysAgo, eightDaysAgo)
    utimesSync(join(dir, 'keep.json'), eightDaysAgo, eightDaysAgo)
    pruneDetails(dir)
    expect(readdirSync(dir).sort()).toEqual(['keep.json', 'new-2-details.txt'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('blobIds', () => {
  it('hashes regular files and file symlinks in order while handling missing files, directories and dangling symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blob-ids-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir })
      writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
      writeFileSync(join(dir, 'b.ts'), 'export const b = 2\n')
      symlinkSync('a.ts', join(dir, 'link-ok.ts'))
      symlinkSync('nowhere-1.ts', join(dir, 'link-dangling.ts'))
      mkdirSync(join(dir, 'subdir'))

      const files = ['missing.ts', 'a.ts', 'link-ok.ts', 'link-dangling.ts', 'subdir', 'b.ts']
      const first = blobIds(dir, files)
      expect([...first.keys()]).toEqual(files)
      expect(first.get('missing.ts')).toBe('-')
      expect(first.get('subdir')).toBe('-')
      expect(first.get('a.ts')).toMatch(/^[0-9a-f]{40}$/)
      expect(first.get('link-ok.ts')).toBe(first.get('a.ts'))
      expect(first.get('b.ts')).toMatch(/^[0-9a-f]{40}$/)
      expect(first.get('b.ts')).not.toBe(first.get('a.ts'))
      expect(first.get('link-dangling.ts')).toBe('symlink:nowhere-1.ts')

      // Retargeting a dangling symlink changes its id; deleting it returns "-".
      unlinkSync(join(dir, 'link-dangling.ts'))
      symlinkSync('nowhere-2.ts', join(dir, 'link-dangling.ts'))
      expect(blobIds(dir, ['link-dangling.ts']).get('link-dangling.ts')).toBe(
        'symlink:nowhere-2.ts',
      )
      unlinkSync(join(dir, 'link-dangling.ts'))
      expect(blobIds(dir, ['link-dangling.ts']).get('link-dangling.ts')).toBe('-')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('handles ENOTDIR intermediate-file paths and cyclic symlink loops without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blob-ids-edge-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir })
      writeFileSync(join(dir, 'regular'), 'not a directory\n')
      symlinkSync('loop.ts', join(dir, 'loop.ts'))

      const files = ['regular/child.ts', 'loop.ts', 'regular']
      const result = blobIds(dir, files)
      expect([...result.keys()]).toEqual(files)
      expect(result.get('regular/child.ts')).toBe('-')
      expect(result.get('loop.ts')).toBe('symlink:loop.ts')
      expect(result.get('regular')).toMatch(/^[0-9a-f]{40}$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('receipt pruning and single pre-stage sourceKey', () => {
  it('prunes >14d quick receipts, old stage markers and stale tmp files while preserving publish, accept and nightly receipts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'receipts-'))
    try {
      const receipts = join(dir, 'receipts')
      const stages = join(dir, 'stages')
      mkdirSync(receipts, { recursive: true })
      mkdirSync(stages, { recursive: true })
      const keep = [
        'publish-abc123.json',
        'nightly-last.json',
        'accept-deadbeef.json',
        'accept-fixtures-v1-deadbeef.json',
        'commit-session-abc123.json',
        'quick-recent.json',
      ]
      const drop = ['quick-old.json', 'quick-crashed.json.999.tmp']
      for (const name of [...keep, ...drop]) writeFileSync(join(receipts, name), '{}')
      writeFileSync(join(stages, 'go-hook-old.json'), '{}')
      writeFileSync(join(stages, 'go-hook-recent.json'), '{}')
      writeFileSync(join(stages, 'go-hook-crashed.json.999.tmp'), '{}')

      const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 3600 * 1000)
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000)
      for (const name of [
        'publish-abc123.json',
        'nightly-last.json',
        'accept-deadbeef.json',
        'accept-fixtures-v1-deadbeef.json',
        'commit-session-abc123.json',
        'quick-old.json',
      ])
        utimesSync(join(receipts, name), twentyDaysAgo, twentyDaysAgo)
      utimesSync(join(receipts, 'quick-crashed.json.999.tmp'), twoDaysAgo, twoDaysAgo)
      utimesSync(join(stages, 'go-hook-old.json'), twentyDaysAgo, twentyDaysAgo)
      utimesSync(join(stages, 'go-hook-crashed.json.999.tmp'), twoDaysAgo, twoDaysAgo)

      pruneReceipts(dir)
      expect(readdirSync(receipts).sort()).toEqual([...keep].sort())
      expect(readdirSync(stages).sort()).toEqual(['go-hook-recent.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes receipts atomically with PID-scoped temp files and reuses inputs-bound stage markers cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stage-reuse-'))
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1\n')
      writeFileSync(
        join(dir, '.st-check.toml'),
        `[native]\nlegacy_tools = []\n[native.tools]\nnode = ${JSON.stringify(process.execPath)}\n\n[[native.stages]]\nid = "native-check"\nkind = "check"\ncoverage = "full"\ninputs = ["src"]\nargv = ["node", "-e", "0"]\n`,
      )
      writeFileSync(join(dir, '.gitignore'), '.dev-tools/\n')
      execFileSync('git', ['add', '-A'], { cwd: dir })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })

      const store = receiptStore(dir)
      store.put('publish-test', { ok: true })
      expect(store.get<{ ok: boolean }>('publish-test')).toEqual({ ok: true })
      expect(
        readdirSync(join(dir, '.git', 'aico-checks', 'receipts')).filter((f) => f.endsWith('.tmp')),
      ).toEqual([])

      const cfg = loadConfig(dir)
      if ('unsupported' in cfg) throw new Error(cfg.unsupported)
      const planned = plan(cfg, 'full', null, () => [])
      const first = await runSteps(cfg, 'full', planned)
      expect(first[0]?.state).toBe('pass')
      expect(first[0]?.reused).toBeUndefined()
      const second = await runSteps(cfg, 'full', planned)
      expect(second[0]?.state).toBe('pass')
      expect(second[0]?.reused).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

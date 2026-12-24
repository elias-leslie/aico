import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ReviewBusy, ReviewCheckFailed, ReviewTipChanged } from './deploy-source'
import { git } from './git'
import { ownerCandidate } from './review-owner'

function fixture(otherPath = 'remote') {
  const root = mkdtempSync(join(tmpdir(), 'review-owner-'))
  const transport = mkdtempSync(join(tmpdir(), 'review-transport-'))
  onTestFinished(() => {
    for (const dir of [root, transport]) rmSync(dir, { recursive: true, force: true })
  })
  const commit = (dir: string, path: string, content: string) => {
    writeFileSync(join(dir, path), content)
    git(dir, ['add', '--', path])
    git(dir, ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-qm', content])
    return git(dir, ['rev-parse', 'HEAD']).trim()
  }
  for (const dir of [root, transport]) {
    git(dir, ['init', '-q', '--template=', '-b', 'preview/review'])
    git(dir, ['config', 'user.name', 'Test'])
    git(dir, ['config', 'user.email', 'test@example.org'])
  }
  const base = commit(root, 'base', 'base')
  const owner = commit(root, 'local', 'owner')
  writeFileSync(join(transport, '.git/objects/info/alternates'), join(root, '.git/objects') + '\n')
  git(transport, ['reset', '--hard', base])
  const upstream = commit(transport, otherPath, 'other')
  const repo = {
    git: (args: string[], input?: string | Buffer) => git(transport, args, input),
    ownerPack: (previous: string) =>
      execFileSync('git', ['pack-objects', '--stdout', '--revs'], {
        cwd: transport,
        input: upstream + '\n^' + previous + '\n',
      }),
    push: vi.fn(),
  }
  const check = vi.fn(async (_path: string, _revision: string) => {})
  const candidate = (tip = upstream) => ownerCandidate(root, 'example/app', repo, tip, owner, check)
  const unchanged = () => {
    expect(git(root, ['rev-parse', 'HEAD']).trim()).toBe(owner)
    expect(git(root, ['status', '--porcelain'])).toBe('')
    expect(repo.push).not.toHaveBeenCalled()
  }
  return { root, base, owner, upstream, candidate, check, unchanged, repo }
}

it('keeps a checked fast-forward intact', async () => {
  const { base, candidate, owner, check, unchanged } = fixture()
  expect(await candidate(base)).toBe(owner)
  expect(check).not.toHaveBeenCalled()
  unchanged()
})

it('checks the exact combined owner commit without switching the working copy', async () => {
  const { root, upstream, candidate, owner, check, unchanged } = fixture()
  const revision = await candidate()
  expect(check).toHaveBeenCalledWith(root, revision)
  expect(git(root, ['show', '-s', '--format=%P', revision]).trim()).toBe(upstream + ' ' + owner)
  expect(git(root, ['show', revision + ':local'])).toBe('owner')
  expect(git(root, ['show', revision + ':remote'])).toBe('other')
  unchanged()
})

it('rejects overlapping paths before acceptance', async () => {
  const { candidate, check, unchanged } = fixture('local')
  await expect(candidate()).rejects.toThrow(ReviewTipChanged)
  expect(check).not.toHaveBeenCalled()
  unchanged()
})

it('does not submit a combined commit that failed acceptance', async () => {
  const { candidate, check, unchanged } = fixture()
  check.mockRejectedValueOnce(new ReviewCheckFailed('Failed.'))
  await expect(candidate()).rejects.toThrow(ReviewCheckFailed)
  unchanged()
})

it.each([true, false])(
  'distinguishes an owner acceptance hold (%s) with object replacements disabled',
  async (held) => {
    const { root, owner, upstream, repo } = fixture()
    const home = mkdtempSync(join(tmpdir(), 'review-check-'))
    onTestFinished(() => {
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })
    mkdirSync(join(home, '.local/bin'), { recursive: true })
    writeFileSync(
      join(home, '.local/bin/st'),
      `#!/bin/sh
if [ "$1" = check ]; then
  test "$GIT_NO_REPLACE_OBJECTS" = 1 && touch "$HOME/checked"
  exit 1
fi
test "$*" = 'lease --guard acceptance' && test "$HELD" = no
`,
      { mode: 0o700 },
    )
    vi.stubEnv('HOME', home)
    vi.stubEnv('HELD', held ? 'yes' : 'no')
    await expect(ownerCandidate(root, 'example/app', repo, upstream, owner)).rejects.toThrow(
      held ? ReviewBusy : ReviewCheckFailed,
    )
    expect(existsSync(join(home, 'checked'))).toBe(true)
  },
)

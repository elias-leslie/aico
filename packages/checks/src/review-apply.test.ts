import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { git } from './git'
import { applyReviewSync, fastForwardReview } from './review-apply'

// Exercise real Git, including the detached worktree and final ff-only merge.
// The fake guest CLI never touches an installed instance or network.
const cli = String.raw`#!/bin/bash
set -eu
[[ $ST_PROJECT_ID == fixture && -n $ST_SESSION_ID ]]
echo "$ST_SESSION_ID $1 $2" >> "$HOME/calls"
case "$1 $2" in
  'aico sessions')
    if test -f "$HOME/working"; then echo '{"items":[{"state":"working"}]}'; else echo '{"items":[]}'; fi ;;
  'lease --guard') test ! -f "$HOME/blocked" ;;
  'lease --foreign')
    if test -f "$HOME/foreign"; then echo '{"page":["lease:agent"]}'; else echo '{}'; fi ;;
  'lease --hold')
    touch "$HOME/held"
    echo 'Holding fixture; release this hold: st lease --release 0abc1234' ;;
  'lease --release')
    [[ $3 == 0abc1234 ]]
    rm "$HOME/held" ;;
  'commit -m')
    [[ $4 == --paths && $(git branch --show-current) == '' ]]
    subject=$3
    shift 4
    git --literal-pathspecs commit --only -qm "$subject" -- "$@" ;;
  'check --acceptance')
    [[ $GIT_AUTHOR_NAME == Reviewer && $GIT_COMMITTER_NAME == Reviewer ]]
    [[ $GIT_AUTHOR_EMAIL == reviewer@example.test && $GIT_COMMITTER_EMAIL == reviewer@example.test ]]
    [[ $3 == --sha && $(git rev-parse HEAD) != "$4" && ! -e "$HOME/held" ]]
    git rev-parse "$4^{tree}" > "$HOME/tested"
    test ! -f "$HOME/fail" ;;
  *) exit 2 ;;
esac
`

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aico-review-apply-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Reviewer',
    GIT_AUTHOR_EMAIL: 'reviewer@example.test',
    GIT_COMMITTER_NAME: 'Reviewer',
    GIT_COMMITTER_EMAIL: 'reviewer@example.test',
  }
  const bin = join(home, '.local/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'st'), cli, { mode: 0o700 })
  const checkout = join(home, 'guest checkout')
  mkdirSync(checkout)
  const repo = (...args: string[]) => git(checkout, args, undefined, env).trim()
  const put = (file: string, body: string | Buffer) => writeFileSync(join(checkout, file), body)
  const mark = (file: string) => writeFileSync(join(home, file), '')
  repo('init', '-q', '-b', 'preview/review', '--template=')
  put('page', 'original')
  put('gone', 'obsolete')
  repo('add', '.')
  repo('commit', '-qm', 'original')
  const revision = repo('rev-parse', 'HEAD')
  repo('switch', '-qc', 'source')
  put('page', 'changed')
  put('new.bin', Buffer.from([0, 1, 255]))
  rmSync(join(checkout, 'gone'))
  repo('add', '-A')
  repo('commit', '-qm', 'upstream')
  const upstream = repo('rev-parse', 'HEAD')
  const patch = git(
    checkout,
    ['diff', '--binary', '--full-index', '--no-renames', revision, upstream],
    undefined,
    env,
  )
  const expected = ['page', 'new.bin'].map((path) => ({
    path,
    mode: '100644',
    hash: repo('rev-parse', `HEAD:${path}`),
  }))
  repo('switch', '-q', 'preview/review')
  const run = async ([file, ...args]: string[], input?: string) =>
    execFileSync(file, args, {
      input: input ?? '',
      env,
      cwd: home,
      encoding: 'utf8',
      stdio: 'pipe',
    })
  const recheck = vi.fn(async () => {})
  const shared = {
    project: 'fixture',
    checkout,
    revision,
    upstream,
    paths: ['page', 'new.bin', 'gone'],
    run,
    recheck,
  }
  const restricted = { ...shared, patch, expected }
  const clean = () => {
    expect(existsSync(join(home, 'held'))).toBe(false)
    expect(repo('worktree', 'list', '--porcelain').split('worktree ')).toHaveLength(2)
  }
  return { repo, shared, restricted, clean, home, recheck, mark, put }
}

it('fast-forwards the full Review copy across an empty commit', async () => {
  const { shared, repo, clean } = fixture()
  repo('switch', '-qc', 'empty')
  repo('commit', '--allow-empty', '-qm', 'No tree changes')
  const upstream = repo('rev-parse', 'HEAD')
  repo('switch', '-q', 'preview/review')
  repo('update-ref', 'refs/remotes/origin/preview/review', shared.revision)
  expect(await fastForwardReview({ ...shared, upstream, paths: [] })).toBe('updated')
  expect(repo('rev-parse', 'refs/remotes/origin/preview/review')).toBe(upstream)
  expect(repo('rev-parse', 'HEAD')).toBe(upstream)
  clean()
})

it('advances a tracking ref left behind by a separate hub publication and preserves a newer fetch', async () => {
  const { shared, repo, clean } = fixture()
  const ref = 'refs/remotes/origin/preview/review'
  repo('update-ref', ref, shared.revision)
  repo('commit', '--allow-empty', '-qm', 'published via hub')
  const middle = repo('rev-parse', 'HEAD')
  repo('commit', '--allow-empty', '-qm', 'next')
  const tip = repo('rev-parse', 'HEAD')
  repo('commit', '--allow-empty', '-qm', 'newer')
  const newest = repo('rev-parse', 'HEAD')
  repo('reset', '--hard', middle)
  expect(await fastForwardReview({ ...shared, revision: middle, upstream: tip, paths: [] })).toBe(
    'updated',
  )
  expect(repo('rev-parse', ref)).toBe(tip)
  repo('update-ref', ref, newest)
  repo('reset', '--hard', middle)
  expect(await fastForwardReview({ ...shared, revision: middle, upstream: tip, paths: [] })).toBe(
    'updated',
  )
  expect(repo('rev-parse', ref)).toBe(newest)
  clean()
})

it('never transfers full source to a busy checkout', async () => {
  const { shared, mark, clean } = fixture()
  mark('working')
  const receive = vi.fn()
  expect(await fastForwardReview({ ...shared, receive })).toBe('busy')
  expect(receive).not.toHaveBeenCalled()
  clean()
})

it('checks and installs an exact filtered commit without pushing', async () => {
  const { repo, restricted, home, clean, recheck } = fixture()
  repo('config', 'user.name', 'Personal Name')
  repo('config', 'user.email', 'personal@example.test')
  const before = repo('config', '--local', '--list')
  expect(await applyReviewSync(restricted)).toBe('updated')
  expect(repo('config', '--local', '--list')).toBe(before)
  expect(recheck).toHaveBeenCalledTimes(2)
  expect(repo('log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe(
    'Aico <aico@localhost> / Aico <aico@localhost>',
  )
  expect(repo('log', '-1', '--format=%s')).toBe(
    `Sync shared Review website and tests from ${restricted.upstream}`,
  )
  expect(repo('rev-parse', 'HEAD^')).toBe(restricted.revision)
  const tree = repo('rev-parse', 'HEAD^{tree}')
  expect(tree).toBe(repo('rev-parse', 'source^{tree}'))
  expect(readFileSync(join(home, 'tested'), 'utf8').trim()).toBe(tree)
  expect(repo('status', '--porcelain')).toBe('')
  const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
  expect(new Set(calls.map((call) => call.split(' ')[0])).size).toBe(1)
  expect(calls.at(-1)).toContain('lease --release')
  clean()
})

it('fast-forwards a full checkout without making a second commit', async () => {
  const { shared, repo, clean } = fixture()
  expect(await fastForwardReview(shared)).toBe('updated')
  expect(repo('rev-parse', 'HEAD')).toBe(shared.upstream)
  clean()
})

it.each(['working', 'blocked', 'foreign', 'dirty', 'branch', 'ignored'])(
  'preserves guest state before sync (%s)',
  async (kind) => {
    const { restricted, repo, clean, mark, put, home } = fixture()
    if (kind === 'dirty') put('page', 'mine')
    else if (kind === 'ignored') {
      mkdirSync(join(restricted.checkout, '.git/info'), { recursive: true })
      put('.git/info/exclude', 'new.bin\n')
      put('new.bin', 'mine')
    } else if (kind === 'branch') repo('switch', '-qc', 'preview/mine')
    else mark(kind)
    expect(await applyReviewSync(restricted)).toBe(kind === 'branch' ? 'diverged' : 'busy')
    expect(repo('rev-parse', 'HEAD')).toBe(restricted.revision)
    expect(existsSync(join(home, 'tested'))).toBe(false)
    clean()
  },
)

it.each(['dirty', 'foreign', 'commit', 'working'])(
  'rechecks a late %s change and preserves it',
  async (kind) => {
    const { restricted, repo, clean, mark, put, recheck } = fixture()
    recheck.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      if (kind === 'dirty') put('page', 'changed by agent')
      else if (kind === 'commit') repo('commit', '-qm', 'local', '--allow-empty')
      else mark(kind)
    })
    expect(await applyReviewSync(restricted)).toBe(kind === 'commit' ? 'diverged' : 'busy')
    expect(repo('log', '-1', '--format=%s')).toBe(kind === 'commit' ? 'local' : 'original')
    if (kind === 'dirty')
      expect(readFileSync(join(restricted.checkout, 'page'), 'utf8')).toBe('changed by agent')
    clean()
  },
)

it.each(['hash', 'mode', 'paths', 'acceptance', 'authorization'])(
  'fails closed on invalid %s',
  async (kind) => {
    const { restricted, repo, clean, mark, recheck } = fixture()
    if (kind === 'acceptance') mark('fail')
    else if (kind === 'authorization')
      recheck.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'))
    else if (kind === 'paths') restricted.paths.pop()
    else restricted.expected[0][kind as 'hash' | 'mode'] = 'invalid'
    await expect(applyReviewSync(restricted)).rejects.toThrow()
    expect(repo('rev-parse', 'HEAD')).toBe(restricted.revision)
    clean()
  },
)

it('exempts only the verified first editor, never another working session, from the idle check', async () => {
  const { shared, repo, clean } = fixture()
  const preparingSession = '01234567'
  const run: typeof shared.run = async (args, input) =>
    args.some((arg) => arg.includes('aico sessions'))
      ? JSON.stringify({ items: [{ widgetId: preparingSession, state: 'working' }] })
      : shared.run(args, input)
  expect(await fastForwardReview({ ...shared, run, preparingSession: 'deadbeef' })).toBe('busy')
  expect(repo('rev-parse', 'HEAD')).toBe(shared.revision)
  expect(await fastForwardReview({ ...shared, run, preparingSession })).toBe('updated')
  expect(repo('rev-parse', 'HEAD')).toBe(shared.upstream)
  clean()
})

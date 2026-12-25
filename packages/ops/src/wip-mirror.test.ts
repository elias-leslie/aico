import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { outboxDir, postOrKeep } from '@aico/status'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import wipConfig from '../data/wip-mirror.json' with { type: 'json' }
import { run } from './sh'
import {
  fleetPeers,
  mirror,
  type Peer,
  restoreWip,
  runMirror,
  settleRows,
  summary,
  type WipConfig,
  type WipDeps,
  wip,
} from './wip-mirror'

let dir: string
let peerHome: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wip-test-'))
  peerHome = join(dir, 'peer-home')
  mkdirSync(peerHome)
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()

function repo(
  name: string,
  files: Record<string, string> = { 'a.txt': 'one\n' },
  date?: string,
): string {
  const root = join(dir, 'work', name)
  mkdirSync(root, { recursive: true })
  git(root, 'init', '-q', '-b', 'main')
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text)
  git(root, 'add', '-A')
  execFileSync('git', ['commit', '-q', '-m', 'first'], {
    cwd: root,
    env: { ...env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  })
  return root
}

/** A peer that is a folder on this computer: scripts run with its HOME, git talks to a path. */
function fakePeer(name = 'gem', free = 10_000_000): Peer {
  return {
    name,
    exec: async (script) => {
      const body = script.startsWith('mkdir') ? fakeDisk(script, free) : script
      const out = spawnSync('sh', ['-c', `cd "${peerHome}" && ${body}`], {
        encoding: 'utf8',
        env: { ...env, HOME: peerHome },
      })
      return { code: out.status ?? 1, out: `${out.stdout}${out.stderr}` }
    },
    remote: (rel) => ({ url: join(peerHome, rel), env: {} }),
  }
}
/** The disk question answers with a chosen free size; everything else runs as written. */
function fakeDisk(script: string, free: number): string {
  const dirPart = /mkdir -p ('[^']*')\/('[^']*')/.exec(script)
  const m = dirPart?.[1] ?? "'x'"
  const machine = dirPart?.[2] ?? "'x'"
  return `mkdir -p ${m}/${machine} && echo "fs 1 1 ${free} 1% /" && du -sk ${m} && ls -1 ${m}/${machine}`
}

function deps(
  projects: { id: string; root: string }[],
  extra: Partial<WipDeps> = {},
  cfg: Partial<WipConfig> = {},
  peers: Peer[] = [fakePeer()],
): WipDeps {
  return {
    cfg: { ...wipConfig, ...cfg },
    git: run,
    machine: 'home',
    peers: async () => ({ peers, off: null }),
    projects: () => projects,
    localBootId: () => null,
    state: join(dir, 'state.json'),
    now: () => new Date(),
    ...extra,
  }
}
const mirrorRepo = (id: string) => join(peerHome, wipConfig.mirrorDir, 'home', `${id}.git`)
const refs = (id: string) =>
  git(mirrorRepo(id), 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)

const statusEnv = () => ({ AICO_WEB_URL: 'http://status.test', AICO_DATA_DIR: dir })
const mirrorRow = (key: string) => `home/wip-mirror/${key}`
const brokenPush: WipDeps['git'] = (cmd, args, opts) =>
  args.includes('push')
    ? { code: 128, out: '', err: 'remote rejected the push' }
    : run(cmd, args, opts)

function fakeStatus(ids: string[], onPost?: (firstId: string) => Promise<void>) {
  const rows = new Map(ids.map((id) => [id, 'failed']))
  const request = vi.fn(async (url: URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const posted = JSON.parse(String(init.body)) as { id: string; state: string }[]
      await onPost?.(posted[0]?.id ?? '')
      for (const { id, state } of posted) rows.set(id, state)
    } else if (init?.method === 'DELETE') {
      rows.delete(url.searchParams.get('id') ?? '')
    } else {
      return Response.json({ rows: [...rows.keys()].map((id) => ({ id })) })
    }
    return Response.json({})
  })
  vi.stubGlobal('fetch', request)
  return { request, rows }
}

describe('wip run Status reconciliation', () => {
  it.each([200, 400])(
    'keeps a newer copy failure queued when an older delivery returns %i',
    async (status) => {
      const d = deps([{ id: 'app', root: repo('app') }], { git: brokenPush })
      const { request } = fakeStatus([])
      request.mockRejectedValueOnce(new Error('Status unavailable'))
      await runMirror(d, statusEnv())
      request.mockResolvedValueOnce(Response.json({})).mockImplementationOnce(async () => {
        request.mockRejectedValueOnce(new Error('Status unavailable'))
        await runMirror(d, statusEnv())
        return Response.json({}, { status })
      })
      await postOrKeep(
        statusEnv().AICO_WEB_URL,
        [{ id: 'sync', what: 'Sync', machine: 'home', kind: 'job', state: 'ok', meaning: 'Done' }],
        { dir: outboxDir(dir) },
      )
      expect(readdirSync(outboxDir(dir))).toHaveLength(1)
    },
  )

  it('supersedes only the recovered project’s queued failure before delivery', async () => {
    const d = deps([
      { id: 'app', root: repo('app') },
      { id: 'other', root: repo('other') },
    ])
    const { request } = fakeStatus([])
    request.mockRejectedValueOnce(new Error('Status unavailable'))
    await runMirror({ ...d, git: brokenPush }, statusEnv())
    const pending = () =>
      readdirSync(outboxDir(dir))
        .map((file) => JSON.parse(readFileSync(join(outboxDir(dir), file), 'utf8')).id)
        .sort()
    expect(pending()).toEqual([mirrorRow('app'), mirrorRow('other')])
    await runMirror({ ...d, only: ['app'] }, statusEnv())
    expect(pending()).toEqual([mirrorRow('other')])
  })

  it('skips a queued failure cleared while the previous row is being sent', async () => {
    const d = deps([
      { id: 'app', root: repo('app') },
      { id: 'other', root: repo('other') },
    ])
    let recovered = ''
    const { request, rows } = fakeStatus([], async (id) => {
      if (recovered || id === 'sync') return
      recovered = id === mirrorRow('app') ? 'other' : 'app'
      await runMirror({ ...d, only: [recovered] }, statusEnv())
    })
    request.mockRejectedValueOnce(new Error('Status unavailable'))
    await runMirror({ ...d, git: brokenPush }, statusEnv())
    await postOrKeep(
      statusEnv().AICO_WEB_URL,
      [{ id: 'sync', what: 'Sync', machine: 'home', kind: 'job', state: 'ok', meaning: 'Done' }],
      { dir: outboxDir(dir) },
    )
    expect(recovered).not.toBe('')
    expect(rows.has(mirrorRow(recovered))).toBe(false)
  })

  it('clears an untracked failure after copying and again if it arrives after recovery', async () => {
    const d = deps([{ id: 'app', root: repo('app') }])
    const app = mirrorRow('app')
    const { rows } = fakeStatus([app])

    expect((await runMirror(d, statusEnv())).mirrored).toEqual(['app'])
    expect(rows.has(app)).toBe(false)
    expect(JSON.parse(readFileSync(d.state, 'utf8')).rows).toEqual([])

    rows.set(app, 'failed')
    expect((await runMirror(d, statusEnv())).unchanged).toBe(1)
    expect(rows.has(app)).toBe(false)
  })

  it('uses one Status read and limits a targeted run to the related rows on this machine', async () => {
    const d = deps(
      [
        { id: 'app', root: repo('app') },
        { id: 'other', root: repo('other') },
      ],
      { only: ['app'] },
    )
    writeFileSync(d.state, JSON.stringify({ repos: {}, rows: ['other-standby'] }))
    const unrelated = [
      mirrorRow('other'),
      mirrorRow('other-standby'),
      'peer/wip-mirror/app',
      'home/worktree/app',
    ]
    const { request, rows } = fakeStatus([mirrorRow('app'), ...unrelated])

    await runMirror(d, statusEnv())

    expect([...rows.keys()]).toEqual(unrelated)
    const reads = request.mock.calls.filter(([url]) => url.pathname === '/api/status')
    expect(reads).toHaveLength(1)
    expect(Object.fromEntries(reads[0]?.[0].searchParams ?? [])).toEqual({
      kind: 'repo',
      machine: 'home',
    })
  })

  it('keeps a prior project row during a peer outage and a current push failure', async () => {
    const projects = [{ id: 'app', root: repo('app') }]
    const app = mirrorRow('app')
    const { rows, request } = fakeStatus([app])
    const off: Peer = { ...fakePeer(), exec: async () => ({ code: 255, out: '' }) }

    await runMirror(deps(projects, {}, {}, [off]), statusEnv())
    expect(rows.get(app)).toBe('failed')
    expect(rows.get(mirrorRow('peer-gem'))).toBe('off')

    const failed = await runMirror(deps(projects, { git: brokenPush }), statusEnv())
    expect(failed.problems).toEqual([expect.objectContaining({ key: 'app', state: 'failed' })])
    expect(rows.get(app)).toBe('failed')
    expect(rows.has(mirrorRow('peer-gem'))).toBe(false)
    const removed = request.mock.calls
      .filter(([, init]) => init?.method === 'DELETE')
      .map(([url]) => url.searchParams.get('id'))
    expect(removed).not.toContain(app)
  })

  it('keeps a tracked failure quiet through an outage until the copy really succeeds', async () => {
    const d = deps([{ id: 'app', root: repo('app') }])
    const { rows } = fakeStatus([])
    const app = mirrorRow('app')
    await runMirror({ ...d, git: brokenPush }, statusEnv())
    expect(rows.get(app)).toBe('failed')

    const off: Peer = { ...fakePeer(), exec: async () => ({ code: 255, out: '' }) }
    const down = await runMirror(
      { ...d, peers: async () => ({ peers: [off], off: null }) },
      statusEnv(),
    )
    expect(down.problems.map((p) => p.state)).toEqual(['off'])
    expect(rows.get(app)).toBe('failed')
    await runMirror(d, statusEnv())
    expect(rows.has(app)).toBe(false)
  })

  it.each(['--git-dir', 'status'])(
    'retains unresolved rows when the local Git %s probe fails on an online run',
    async (probe) => {
      const root = repo('app')
      const d = deps([
        { id: 'app', root },
        { id: 'other', root: repo('other') },
      ])
      const app = mirrorRow('app')
      const standby = mirrorRow('app-standby')
      const { rows } = fakeStatus([app, standby, mirrorRow('other')])
      writeFileSync(d.state, JSON.stringify({ repos: {}, rows: ['app'] }))
      const unreadable: WipDeps['git'] = (cmd, args, opts) =>
        args.includes(root) && args.includes(probe)
          ? { code: 128, out: '', err: 'cannot read repository' }
          : run(cmd, args, opts)
      const failed = await runMirror({ ...d, git: unreadable }, statusEnv())
      expect(rows.get(app)).toBe('failed')
      expect(rows.get(standby)).toBe('failed')
      expect(rows.has(mirrorRow('other'))).toBe(false)
      expect(failed.problems).toEqual([expect.objectContaining({ key: 'app', state: 'failed' })])
      await runMirror(d, statusEnv())
      expect(rows.size).toBe(0)
    },
  )

  it('removes stale rows for inactive projects only on a full online run', async () => {
    const old = repo('old', { 'a.txt': 'x\n' }, '2020-01-01T00:00:00Z')
    const projects = [{ id: 'old', root: old }]
    const stale = [mirrorRow('old'), mirrorRow('retired-standby')]
    const unrelated = ['peer/wip-mirror/old', 'home/worktree/old']
    const { rows } = fakeStatus([...stale, ...unrelated])
    const off: Peer = { ...fakePeer(), exec: async () => ({ code: 255, out: '' }) }
    await runMirror(deps(projects, {}, {}, [off]), statusEnv())
    expect(stale.every((key) => rows.has(key))).toBe(true)
    await runMirror(deps(projects), statusEnv())
    expect([...rows.keys()]).toEqual(unrelated)
  })

  it('serializes the scheduled run through Status publication before a targeted run starts', async () => {
    const projects = [{ id: 'app', root: repo('app') }]
    const d = deps(projects)
    let posting!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      posting = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const { rows } = fakeStatus([], async () => {
      posting()
      await blocked
    })
    const first = runMirror({ ...d, git: brokenPush }, statusEnv())
    await started
    const seen: (string | undefined)[] = []
    const second = runMirror(
      {
        ...d,
        only: ['app'],
        peers: () => {
          seen.push(rows.get(mirrorRow('app')))
          return d.peers()
        },
      },
      statusEnv(),
    )
    release()

    await Promise.all([first, second])

    expect(seen).toEqual(['failed'])
    expect(rows.has(mirrorRow('app'))).toBe(false)
    expect(JSON.parse(readFileSync(d.state, 'utf8')).rows).toEqual([])
  })
})

describe('wip mirror', () => {
  it.each([
    'failed activity check',
    'failed branch list',
    'partial list',
    'warning',
    'missing branch',
  ])('leaves mirrored branches intact and reports a failed copy on a %s', async (failure) => {
    const root = repo('app')
    git(root, 'branch', 'side')
    const d = deps([{ id: 'app', root }])
    await mirror(d)
    const before = refs('app')
    const { rows } = fakeStatus([])
    const gitWithError: WipDeps['git'] = (cmd, args, opts) => {
      const result = run(cmd, args, opts)
      if (
        !args.includes('for-each-ref') ||
        args.includes('--count=1') !== (failure === 'failed activity check')
      )
        return result
      return {
        code: failure === 'warning' || failure === 'missing branch' ? 0 : 128,
        out: failure.startsWith('failed') ? '' : `${result.out.split('\n')[0]}\n`,
        err: failure === 'warning' ? 'warning: ignoring broken ref refs/heads/side' : '',
      }
    }
    const report = await runMirror({ ...d, git: gitWithError }, statusEnv())
    expect(refs('app')).toEqual(before)
    expect(report.mirrored).toEqual([])
    expect(report.idle).toBe(0)
    expect(report.verified.has('app')).toBe(false)
    expect(rows.get(mirrorRow('app'))).toBe('failed')
  })

  it('removes a branch only after it is gone locally', async () => {
    const root = repo('app')
    git(root, 'branch', 'side')
    const d = deps([{ id: 'app', root }])
    await mirror(d)
    git(root, 'branch', '-d', 'side')
    expect((await mirror(d)).problems).toEqual([])
    expect(refs('app')).toEqual(['refs/aico/wip/home/heads/main'])
  })

  it('copies an unchanged project again when the peer has lost its mirror', async () => {
    const d = deps([{ id: 'app', root: repo('app') }])
    await mirror(d)
    renameSync(mirrorRepo('app'), join(dir, 'previous.git'))
    const failed = await mirror({ ...d, git: brokenPush })
    expect(failed.mirrored).toEqual([])
    expect(failed.problems.map((p) => p.state)).toEqual(['failed'])
    expect((await mirror(d)).mirrored).toEqual(['app'])
    expect(refs('app')).toEqual(['refs/aico/wip/home/heads/main'])
  })

  it.each([
    '{',
    '{"repos":[],"rows":[]}',
    '{"repos":{"app":{}},"rows":[]}',
    '{"repos":{},"rows":[null]}',
  ])('preserves invalid mirror state %s', async (raw) => {
    const d = deps([{ id: 'app', root: repo('app') }])
    writeFileSync(d.state, raw)
    await expect(mirror(d)).rejects.toThrow(/repo copy state/)
    expect(readFileSync(d.state, 'utf8')).toBe(raw)
    expect(existsSync(mirrorRepo('app'))).toBe(false)
  })

  it('stops on a read error before attempting a copy', async () => {
    const d = deps([{ id: 'app', root: repo('app') }])
    mkdirSync(d.state)
    await expect(mirror(d)).rejects.toThrow(/EISDIR/)
    expect(existsSync(mirrorRepo('app'))).toBe(false)
  })

  it('copies branches and uncommitted work without touching the repo', async () => {
    const root = repo('app')
    writeFileSync(join(root, 'a.txt'), 'one\nedited\n')
    writeFileSync(join(root, 'new.txt'), 'untracked\n')
    writeFileSync(join(root, '.env'), 'SECRET=1\n')
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'nested', 'staged.key'), 'fixture\n')
    git(root, 'add', 'nested/staged.key')
    git(root, 'branch', 'side')
    git(root, 'add', 'a.txt') // a staged change must stay staged
    writeFileSync(join(root, 'a.txt'), 'one\nedited\nmore\n')
    const snapshot = () => ({
      head: git(root, 'rev-parse', 'HEAD'),
      status: git(root, 'status', '--porcelain=v1', '--untracked-files=all'),
      index: readFileSync(join(root, '.git', 'index')).toString('hex'),
      stash: git(root, 'stash', 'list'),
      refs: git(root, 'for-each-ref'),
      files: readFileSync(join(root, 'a.txt'), 'utf8'),
    })
    const before = snapshot()
    const report = await mirror(deps([{ id: 'app', root }]))
    expect(snapshot()).toEqual(before)
    expect(report.problems).toEqual([])
    expect(report.mirrored).toEqual(['app'])
    expect(refs('app')).toEqual([
      'refs/aico/wip/home/heads/main',
      'refs/aico/wip/home/heads/side',
      'refs/aico/wip/home/stash/main',
    ])
    const stash = 'refs/aico/wip/home/stash/main'
    expect(git(mirrorRepo('app'), 'show', `${stash}:a.txt`)).toBe('one\nedited\nmore')
    expect(git(mirrorRepo('app'), 'show', `${stash}:new.txt`)).toBe('untracked')
    expect(git(mirrorRepo('app'), 'ls-tree', '--name-only', stash)).not.toContain('.env')
    expect(git(mirrorRepo('app'), 'ls-tree', '-r', '--name-only', stash)).not.toContain(
      'staged.key',
    )
    expect(git(mirrorRepo('app'), 'rev-parse', `${stash}^`)).toBe(before.head)
  })

  it('skips a repo that has not changed, and drops a stash ref once the work is committed', async () => {
    const root = repo('app')
    writeFileSync(join(root, 'new.txt'), 'x\n')
    const d = deps([{ id: 'app', root }])
    await mirror(d)
    const again = await mirror(d)
    expect(again.mirrored).toEqual([])
    expect(again.unchanged).toBe(1)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'second')
    const last = await mirror(d)
    expect(last.mirrored).toEqual(['app'])
    expect(refs('app')).toEqual(['refs/aico/wip/home/heads/main'])
    expect(git(mirrorRepo('app'), 'rev-parse', 'refs/aico/wip/home/heads/main')).toBe(
      git(root, 'rev-parse', 'HEAD'),
    )
  })

  it("never pushes to the repo's own remotes", async () => {
    const root = repo('app')
    const origin = join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', origin)
    git(root, 'remote', 'add', 'origin', origin)
    writeFileSync(join(root, 'new.txt'), 'x\n')
    await mirror(deps([{ id: 'app', root }]))
    expect(git(origin, 'for-each-ref')).toBe('')
    expect(git(root, 'for-each-ref', 'refs/remotes')).toBe('')
  })

  it('names what it skips and why', async () => {
    const hunters = repo('neri-hunters')
    const huge = repo('huge')
    const messy = repo('messy')
    const old = repo('old', { 'a.txt': 'x\n' }, '2020-01-01T00:00:00Z')
    const pinned = repo('pinned', { 'a.txt': 'x\n' }, '2020-01-01T00:00:00Z')
    writeFileSync(join(messy, 'big.bin'), Buffer.alloc(300 * 1024))
    const notGit = join(dir, 'work', 'plain')
    mkdirSync(notGit, { recursive: true })
    const cfg = {
      maxRepoMb: 0,
      maxDirtyMb: 0,
      pinned: ['pinned'],
      skipPaths: [{ segment: 'neri-hunters', reason: 'case data' }],
    }
    // maxRepoMb 0 trips on every repo; the dirty-size case needs its own run below.
    const first = await mirror(
      deps(
        [
          { id: 'neri-hunters', root: hunters },
          { id: 'huge', root: huge },
          { id: 'old', root: old },
          { id: 'plain', root: notGit },
        ],
        {},
        cfg,
      ),
    )
    expect(first.problems.map((p) => p.reason)).toEqual([
      expect.stringMatching(/^huge: not copied, git data is .* \(limit 0 MB\)/),
    ])
    expect(first.idle).toBe(1)
    expect(existsSync(mirrorRepo('neri-hunters'))).toBe(false)
    const second = await mirror(
      deps(
        [
          { id: 'messy', root: messy },
          { id: 'pinned', root: pinned },
        ],
        {},
        { maxDirtyMb: 0, pinned: ['pinned'] },
      ),
    )
    expect(second.problems).toHaveLength(1)
    expect(second.problems[0]).toMatchObject({ state: 'warn', project: 'messy' })
    expect(second.problems[0]?.reason).toMatch(
      /uncommitted work is .*limit 0 MB.*only branches copied/,
    )
    expect(refs('messy')).toEqual(['refs/aico/wip/home/heads/main'])
    expect(refs('pinned')).toEqual(['refs/aico/wip/home/heads/main'])
    // The skip is still reported on a run where nothing changed.
    const third = await mirror(deps([{ id: 'messy', root: messy }], {}, { maxDirtyMb: 0 }))
    expect(third.problems.map((p) => p.project)).toEqual(['messy'])
  })

  it('refuses to fill a peer disk', async () => {
    const root = repo('app')
    const low = await mirror(deps([{ id: 'app', root }], {}, {}, [fakePeer('gem', 1000)]))
    expect(low.problems[0]?.reason).toMatch(/not copied to gem, it has .* free/)
    expect(existsSync(mirrorRepo('app'))).toBe(false)
    const full = await mirror(deps([{ id: 'app', root }], {}, { maxMirrorMb: 0 }, [fakePeer()]))
    expect(full.problems[0]?.reason).toMatch(/would pass 0 MB/)
  })

  it('a peer that answers with an error, or an unreadable disk, is a real failure', async () => {
    const root = repo('app')
    const broken: Peer = { ...fakePeer('gem'), exec: async () => ({ code: 1, out: 'no space' }) }
    const report = await mirror(deps([{ id: 'app', root }], {}, {}, [broken]))
    expect(report.problems).toEqual([expect.objectContaining({ key: 'peer-gem', state: 'failed' })])
    const garbled: Peer = { ...fakePeer('gem'), exec: async () => ({ code: 0, out: 'huh' }) }
    const again = await mirror(deps([{ id: 'app', root }], {}, {}, [garbled]))
    expect(again.problems).toEqual([expect.objectContaining({ key: 'peer-gem', state: 'failed' })])
  })

  it('a link that drops partway does not quote what the peer had printed so far', async () => {
    const root = repo('app')
    const dropped: Peer = {
      ...fakePeer('gem'),
      exec: async () => ({ code: 255, out: '/dev/sda1 100 50 50 50% /' }),
    }
    const report = await mirror(deps([{ id: 'app', root }], {}, {}, [dropped]))
    expect(report.problems).toEqual([
      expect.objectContaining({ key: 'peer-gem', state: 'off', reason: 'gem did not answer' }),
    ])
  })

  it('a peer that answers has its row taken off even when no run is tracking it', async () => {
    const root = repo('app')
    const seen = deps([{ id: 'app', root }])
    const report = await mirror(seen)
    expect(report.rows).toEqual([])
    const removed: string[] = []
    await settleRows(seen.state, report.rows, async (key) => {
      removed.push(key)
      return true
    })
    expect(removed).toEqual(['peer-gem'])
    expect(JSON.parse(readFileSync(seen.state, 'utf8')).rows).toEqual([])
  })

  it('a peer whose link does not answer is off or restarting: off, not a failure', async () => {
    const root = repo('app')
    const down: Peer = { ...fakePeer('gem'), exec: async () => ({ code: 255, out: '' }) }
    const report = await mirror(deps([{ id: 'app', root }], {}, {}, [down]))
    expect(report.problems).toEqual([expect.objectContaining({ key: 'peer-gem', state: 'off' })])
    expect(summary(report, 'home', 1)).toContain('Skipped: gem did not answer')
  })

  it('a peer that goes off partway through a run is off, and a real failure still fails', async () => {
    const root = repo('app')
    const second = repo('other')
    const peer = fakePeer('gem')
    let up = true
    const dropping: Peer = {
      ...peer,
      exec: async (script) => {
        if (script.includes('init --bare')) up = false
        return up ? peer.exec(script) : { code: 255, out: '' }
      },
    }
    const projects = [
      { id: 'app', root },
      { id: 'other', root: second },
    ]
    const report = await mirror(deps(projects, {}, {}, [dropping]))
    expect(report.problems).toEqual([expect.objectContaining({ key: 'peer-gem', state: 'off' })])
    expect(summary(report, 'home', 1)).not.toMatch(/failed/i)

    // The push itself breaks and the link is gone: off. The link still answers: a real failure.
    const pushBreaks = (linkAlive: boolean) => {
      const failing: WipDeps['git'] = (cmd, args, opts) =>
        args.includes('push')
          ? { code: 128, out: '', err: 'the remote end hung up' }
          : run(cmd, args, opts)
      return mirror(
        deps([{ id: 'app', root }], { git: failing }, {}, [
          {
            ...peer,
            exec: async (script) =>
              script === 'true' && !linkAlive ? { code: 255, out: '' } : peer.exec(script),
          },
        ]),
      )
    }
    expect((await pushBreaks(false)).problems).toEqual([
      expect.objectContaining({ key: 'peer-gem', state: 'off' }),
    ])
    expect((await pushBreaks(true)).problems).toEqual([
      expect.objectContaining({ key: 'app', state: 'failed' }),
    ])
  })

  it('does nothing and says so plainly when there is no peer', async () => {
    const root = repo('app')
    const report = await mirror(
      deps([{ id: 'app', root }], {
        peers: async () => ({ peers: [], off: 'Off: no other full Aico.' }),
      }),
    )
    expect(report).toMatchObject({ off: 'Off: no other full Aico.', problems: [] })
    expect(summary(report, 'home', 0)).toBe('Off: no other full Aico.')
  })

  it('refuses an unknown option instead of copying', async () => {
    await expect(wip(['run', '--dry-run'])).rejects.toThrow(/unknown option --dry-run/)
  })

  it('stays off without a fleet file', async () => {
    const { off, peers } = await fleetPeers(
      { localBootId: () => null },
      { AICO_FLEET_CONFIG: join(dir, 'none.json') },
    )()
    expect(peers).toEqual([])
    expect(off).toMatch(/not part of a fleet/)
  })

  it('only runs the named projects after a commit', async () => {
    const a = repo('a')
    const b = repo('b')
    const report = await mirror(
      deps(
        [
          { id: 'a', root: a },
          { id: 'b', root: b },
        ],
        { only: ['b'] },
      ),
    )
    expect(report.mirrored).toEqual(['b'])
    expect(existsSync(mirrorRepo('a'))).toBe(false)
  })

  it('restores the newest uncommitted work into a new folder', async () => {
    const root = repo('app')
    writeFileSync(join(root, 'a.txt'), 'one\nlost work\n')
    const d = deps([{ id: 'app', root }])
    await mirror(d)
    const target = join(dir, 'back')
    expect(await restoreWip(['app', '--to', target], d)).toBe(0)
    expect(readFileSync(join(target, 'a.txt'), 'utf8')).toBe('one\nlost work\n')
    expect(git(target, 'branch', '--show-current')).toBe('wip-restored')
    await expect(restoreWip(['app', '--to', target], d)).rejects.toThrow(/already exists/)
  })

  describe('standby checkouts', () => {
    const standbyCfg = { standby: { from: ['home'], aico: 'fake-aico' } }
    const checkout = (id: string) => join(peerHome, 'checkouts', id)
    const standbyDeps = (projects: { id: string; root: string; name?: string }[]) =>
      deps(
        projects,
        { standbyRoot: (root) => checkout(root.split('/').at(-1) as string) },
        standbyCfg,
      )
    beforeEach(() => {
      // The peer's aico: `projects show` knows nothing yet, `projects register` works; every call is logged.
      const fake = join(peerHome, 'fake-aico')
      writeFileSync(
        fake,
        '#!/bin/sh\necho "$@" >> "$HOME/aico.log"\n[ "$2" = show ] && exit 1\nexit 0\n',
        { mode: 0o755 },
      )
    })

    it('keeps a working checkout on the peer and lists it in its projects', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root, name: 'App' }])
      const first = await mirror(d)
      expect(first.problems).toEqual([])
      expect(git(checkout('app'), 'branch', '--show-current')).toBe('main')
      expect(git(checkout('app'), 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'))
      expect(readFileSync(join(peerHome, 'aico.log'), 'utf8')).toContain(
        `projects register app --root ${checkout('app')} --name App`,
      )
      writeFileSync(join(root, 'a.txt'), 'two\n')
      git(root, 'commit', '-qam', 'second')
      await mirror(d)
      expect(readFileSync(join(checkout('app'), 'a.txt'), 'utf8')).toBe('two\n')
    })

    it('brings an existing copy up once, even when the mirror is already current', async () => {
      const root = repo('app')
      await mirror(deps([{ id: 'app', root }]))
      const d = standbyDeps([{ id: 'app', root }])
      const state = join(dir, 'state.json')
      d.state = state
      await mirror(d)
      expect(existsSync(join(checkout('app'), 'a.txt'))).toBe(true)
    })

    it('clears a late failure for a standby checkout that is already current', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      const id = mirrorRow('app-standby')
      const { rows } = fakeStatus([id])

      expect((await runMirror(d, statusEnv())).unchanged).toBe(1)

      expect(rows.has(id)).toBe(false)
    })

    it('does not repeat or clear a standby failure when the peer is off', async () => {
      const d = standbyDeps([{ id: 'app', root: repo('app') }])
      const { rows } = fakeStatus([])
      const peer = fakePeer()
      let code = 1
      const failing: Peer = {
        ...peer,
        exec: async (script) =>
          script.includes('standby:') ? { code, out: '' } : peer.exec(script),
      }
      const flaky = { ...d, peers: async () => ({ peers: [failing], off: null }) }
      const id = mirrorRow('app-standby')
      await runMirror(flaky, statusEnv())
      expect(rows.get(id)).toBe('failed')
      code = 255
      const down = await runMirror(flaky, statusEnv())
      expect(down.problems.map((p) => p.state)).toEqual(['off'])
      expect(rows.get(id)).toBe('failed')
      await runMirror(d, statusEnv())
      expect(rows.has(id)).toBe(false)
    })

    it('never overwrites work done on the peer', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      writeFileSync(join(checkout('app'), 'a.txt'), 'standby edit\n')
      writeFileSync(join(root, 'b.txt'), 'b\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'second')
      const report = await mirror(d)
      expect(report.problems.map((p) => [p.key, p.state, p.reason])).toEqual([
        [
          'app-standby',
          'warn',
          `app: ${checkout('app')} on gem left as it is: it has its own changes`,
        ],
      ])
      expect(readFileSync(join(checkout('app'), 'a.txt'), 'utf8')).toBe('standby edit\n')
      expect(existsSync(join(checkout('app'), 'b.txt'))).toBe(false)
    })

    it('clears the warning once the checkout is sorted, with no new commit here', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      writeFileSync(join(checkout('app'), 'a.txt'), 'standby edit\n')
      writeFileSync(join(root, 'b.txt'), 'b\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'second')
      expect((await mirror(d)).problems.map((p) => p.key)).toEqual(['app-standby'])
      expect((await mirror(d)).problems.map((p) => p.key)).toEqual(['app-standby'])
      git(checkout('app'), 'checkout', '-q', '--', 'a.txt')
      expect((await mirror(d)).problems).toEqual([])
      expect(existsSync(join(checkout('app'), 'b.txt'))).toBe(true)
    })

    it('follows a branch switch here when the checkout has nothing of its own', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      git(root, 'checkout', '-q', '-b', 'next')
      writeFileSync(join(root, 'b.txt'), 'b\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'on next')
      const report = await mirror(d)
      expect(report.problems).toEqual([])
      expect(git(checkout('app'), 'branch', '--show-current')).toBe('next')
      expect(readFileSync(join(checkout('app'), 'b.txt'), 'utf8')).toBe('b\n')
    })

    it("follows a commit amended here: it came from here, so it is not the peer's own", async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      writeFileSync(join(root, 'b.txt'), 'b\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'second')
      await mirror(d)
      git(root, 'commit', '-q', '--amend', '-m', 'second, amended')
      const report = await mirror(d)
      expect(report.problems).toEqual([])
      expect(git(checkout('app'), 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'))
    })

    it('keeps commits made on the peer', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      writeFileSync(join(checkout('app'), 'c.txt'), 'standby\n')
      git(checkout('app'), 'add', '-A')
      git(checkout('app'), 'commit', '-qm', 'made on the peer')
      const mine = git(checkout('app'), 'rev-parse', 'HEAD')
      writeFileSync(join(root, 'b.txt'), 'b\n')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'second')
      const report = await mirror(d)
      expect(report.problems[0]?.reason).toMatch(/its main has commits that home's does not/)
      expect(git(checkout('app'), 'rev-parse', 'HEAD')).toBe(mine)
    })

    it('does not touch the peer again while the heads stay the same', async () => {
      const root = repo('app')
      const d = standbyDeps([{ id: 'app', root }])
      await mirror(d)
      writeFileSync(join(peerHome, 'aico.log'), '')
      writeFileSync(join(root, 'a.txt'), 'uncommitted\n')
      await mirror(d)
      expect(readFileSync(join(peerHome, 'aico.log'), 'utf8')).toBe('')
    })

    it('leaves a folder that is not a Git checkout alone', async () => {
      const root = repo('app')
      mkdirSync(checkout('app'), { recursive: true })
      writeFileSync(join(checkout('app'), 'old.txt'), 'old\n')
      const report = await mirror(standbyDeps([{ id: 'app', root }]))
      expect(report.problems[0]?.reason).toMatch(/not a Git checkout/)
      expect(readFileSync(join(checkout('app'), 'old.txt'), 'utf8')).toBe('old\n')
    })

    it('makes no checkouts from a machine that is not a home for them', async () => {
      const root = repo('app')
      await mirror(
        deps([{ id: 'app', root }], {
          standbyRoot: (r) => checkout(r.split('/').at(-1) as string),
        }),
      )
      expect(existsSync(checkout('app'))).toBe(false)
    })
  })
})

describe('cleared Status rows', () => {
  it('keeps a row in the state until it is really off Status', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'wip-rows-')), 'state.json')
    writeFileSync(path, JSON.stringify({ repos: {}, rows: ['stuck', 'gone', 'current'] }))
    const removed: string[] = []
    await settleRows(path, ['current'], async (key) => {
      if (key === 'stuck') throw new Error('Status not answering')
      removed.push(key)
      return true
    })
    expect(removed).toEqual(['gone'])
    expect(JSON.parse(readFileSync(path, 'utf8')).rows).toEqual(['current', 'stuck'])
    await settleRows(path, ['current'], async () => true)
    expect(JSON.parse(readFileSync(path, 'utf8')).rows).toEqual(['current'])
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { prepareReview, reviewSync } from './review-sync'

const f = vi.hoisted(() => ({
  policy: vi.fn(),
  local: vi.fn(),
  lock: vi.fn(),
  reconcile: vi.fn(),
  read: vi.fn(),
  production: vi.fn(),
  destination: vi.fn(),
  provision: vi.fn(),
  branch: vi.fn(),
  tip: vi.fn(),
  plan: vi.fn(),
  work: vi.fn(),
  apply: vi.fn(),
  ff: vi.fn(),
  pack: vi.fn(),
  git: vi.fn(),
}))
vi.mock('@aico/shared/durable-file', async (original) => {
  const { withFileLock } = await original<typeof import('@aico/shared/durable-file')>()
  return {
    withFileLock: (path: string, use: () => Promise<unknown>) => {
      f.lock(path)
      return withFileLock(path, use)
    },
  }
})
vi.mock('./git', () => ({ git: f.local }))
vi.mock('./delivery-policy', () => ({ deliveryPolicy: f.policy }))
vi.mock('./deploy', () => ({
  reviewReader: f.read,
  productionReader: f.production,
  reconcileReviewDelivery: f.reconcile,
}))
vi.mock('./production-sync', () => ({
  productionDestination: f.destination,
  provisionProduction: f.provision,
}))
vi.mock('./review-source', () => ({ planReviewSync: f.plan }))
vi.mock('./review-apply', () => ({ applyReviewSync: f.apply, fastForwardReview: f.ff }))
vi.mock('./team-work', () => ({ teamWork: f.work }))
vi.mock('./deploy-source', () => ({
  DeploymentError: Error,
  matchesReviewSource: (url: string, source: string) => url === `https://github.com/${source}.git`,
  withReviewRepo: async (...args: unknown[]) => {
    f.branch(args.at(-1))
    const run = args[6] as (repo: unknown) => Promise<void>
    return run({ ownerPack: f.pack, git: f.git })
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})
const peer = 'collab-test'
const upstream = 'a'.repeat(40)
const base = 'b'.repeat(40)
function fixture(kind: 'guest' | 'owner' | 'editor' = 'guest') {
  const home = mkdtempSync(join(tmpdir(), 'review-sync-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const env = { AICO_WEB_PORT: '4040', HOME: home }
  const owner = kind === 'owner'
  const actor = owner ? 'owner' : 'editor'
  const dedicated = kind === 'guest'
  const executor = {
    source: 'org/app',
    sourceTokenFile: '/private',
    targets: { review: {} },
    reviewPeers: { [peer]: actor },
    reviewSources: dedicated ? { [peer]: { checkout: '/guest' } } : {},
  }
  f.policy.mockReturnValue({ actor: 'owner', executor })
  const grant = vi.fn(async () =>
    Response.json({ actor, dedicated, ...(owner && { ownerGuest: true }) }),
  )
  vi.stubGlobal('fetch', grant)
  f.read.mockResolvedValue(f.tip)
  f.tip.mockResolvedValue(upstream)
  f.plan.mockResolvedValue({ state: 'ready', paths: ['web/a'], patch: 'public', revision: base })
  f.git.mockReturnValue('web/[slug]/route.ts\0private/secret-path\0')
  f.pack.mockReturnValue(Buffer.from('pack'))
  f.ff.mockImplementation(async ({ receive }) => {
    await receive()
    return 'updated'
  })
  f.apply.mockImplementation(async ({ recheck }) => {
    await recheck()
    return 'updated'
  })
  let claimed = false
  const actions: string[] = []
  f.work.mockImplementation(async (_project, [action], _env, _fetch, emit) => {
    actions.push(action)
    if (action === 'start') claimed = true
    if (action === 'finish') claimed = false
    emit(
      JSON.stringify({
        id: 'claim',
        confirmed: true,
        clear: !claimed,
        overlaps: claimed ? [{ id: 'claim' }] : [],
      }),
    )
    return 0
  })
  const remote = vi.fn(async (_root: string, args: string[], _input?: string | Buffer) => {
    if (args[2] === 'list') return JSON.stringify([{ host: peer, state: 'connected', exec: true }])
    if (args.includes('/usr/bin/python3') || args.includes('--show-toplevel')) return '/editor'
    if (args.includes('--show-current')) return 'preview/review'
    if (args.includes('get-url')) return 'https://github.com/org/app.git'
    if (args.includes('HEAD')) return base
    return ''
  })
  const run = (...args: string[]) =>
    reviewSync('app', '/hub', ['--target', 'review', ...args], env, remote)
  const production = (...args: string[]) =>
    reviewSync('app', '/hub', ['--target', 'production', ...args], env, remote)
  const configure = (
    projection = { checkout: '/production', guestBase: base, sourceBase: upstream } as Record<
      string,
      string
    >,
  ) => {
    f.production.mockResolvedValue(f.tip)
    f.policy.mockReturnValue({
      actor: 'owner',
      executor: {
        ...executor,
        production: {
          branch: 'release/public',
          actors: [actor],
          sources: { [peer]: projection },
          live: false,
        },
      },
    })
  }
  return { run, grant, remote, actions, production, configure, env, executor }
}

it('leaves offline guests alone without fetching the source', async () => {
  const { run, remote } = fixture()
  remote.mockResolvedValueOnce('[]')
  expect((await run()).results).toEqual([{ peer, state: 'offline' }])
  expect(f.read).not.toHaveBeenCalled()
})
it('does not transfer data or claim work on a dry run or diverged guest', async () => {
  const { run, actions } = fixture()
  expect((await run('--dry-run')).results[0].state).toBe('ready')
  f.plan.mockResolvedValue({ state: 'diverged' })
  expect((await run()).results[0].state).toBe('diverged')
  expect(actions).toEqual([])
  expect(f.apply).not.toHaveBeenCalled()
})
it('locks only this peer and restricts it to the approved projection', async () => {
  const { run, actions } = fixture()
  expect((await run()).results).toEqual([{ peer, state: 'updated' }])
  expect(actions).toEqual([])
  expect(f.lock).toHaveBeenCalledWith(expect.stringContaining('/delivery/app/sync-' + peer))
  expect(f.apply).toHaveBeenCalledWith(
    expect.objectContaining({ patch: 'public', checkout: '/guest' }),
  )
  expect(f.pack).not.toHaveBeenCalled()
  expect(f.ff).not.toHaveBeenCalled()
})
it('refuses a mismatched live grant before inspecting the guest', async () => {
  const { run, grant } = fixture()
  grant.mockResolvedValueOnce(Response.json({ actor: 'editor', dedicated: false }))
  expect((await run()).results[0].state).toBe('not-authorized')
  expect(f.plan).not.toHaveBeenCalled()
})
it('checks the hosted identity but keeps a full editor on its own Git transport', async () => {
  const { run, grant, remote, executor } = fixture('editor')
  f.policy.mockReturnValue({
    actor: 'owner',
    executor: {
      ...executor,
      reviewDirectoryPeers: { [peer]: { actor: 'editor', identity: 'dedicated' } },
      reviewMembers: { editor: 'editor@example.org' },
    },
  })
  expect((await run()).results[0].state).toBe('not-authorized')
  grant.mockImplementation(async () => Response.json({ actor: 'editor', dedicated: true }))
  expect((await run()).results[0].state).toBe('updated')
  expect(f.pack).not.toHaveBeenCalled()
  expect(f.plan).not.toHaveBeenCalled()
  expect(remote.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(true)
})
function hostedMirror() {
  const context = fixture('editor')
  const paired = {
    ...context.executor,
    reviewDirectoryPeers: { [peer]: { actor: 'editor', identity: 'dedicated', transport: 'hub' } },
    reviewMembers: { editor: 'editor@example.org' },
  }
  context.grant.mockImplementation(async () => Response.json({ actor: 'editor', dedicated: true }))
  setPolicy(paired)
  function setPolicy(executor: unknown) {
    f.policy.mockReturnValue({ actor: 'owner', executor })
  }
  return { ...context, paired, setPolicy }
}
it('sends checked Review history to an explicitly paired full mirror without a guest login', async () => {
  const { run, remote } = hostedMirror()
  expect((await run('--dry-run')).results[0].state).toBe('ready')
  expect(f.pack).not.toHaveBeenCalled()
  expect((await run()).results[0].state).toBe('updated')
  expect(f.pack).toHaveBeenCalledExactlyOnceWith(base)
  expect(remote.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(false)
  expect(remote.mock.calls.find(([, args]) => args.includes('index-pack'))?.[2]).toEqual(
    Buffer.from('pack'),
  )
})
it('never sends the full history to a projection, an unpaired actor or a revoked mirror', async () => {
  const { run, grant, remote, paired, setPolicy } = hostedMirror()
  setPolicy({ ...paired, reviewSources: { [peer]: { checkout: '/guest' } } })
  expect((await run()).results[0].state).toBe('updated')
  expect(f.apply).toHaveBeenCalledTimes(1)
  setPolicy({ ...paired, reviewMembers: {} })
  await run()
  expect(f.pack).not.toHaveBeenCalled()
  setPolicy(paired)
  grant
    .mockResolvedValueOnce(Response.json({ actor: 'editor', dedicated: true }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  expect((await run()).results[0]).toMatchObject({ state: 'failed', step: 'transfer' })
  expect(remote.mock.calls.some(([, args]) => args.includes('index-pack'))).toBe(false)
})
it('rechecks installed transport and identity after preparing the pack and reading the tip', async () => {
  const { run, remote, paired, setPolicy } = hostedMirror()
  f.tip.mockResolvedValueOnce(upstream).mockImplementationOnce(async () => {
    setPolicy({
      ...paired,
      reviewDirectoryPeers: { [peer]: { actor: 'editor', identity: 'dedicated' } },
    })
    return upstream
  })
  expect((await run()).results[0]).toMatchObject({ state: 'failed', step: 'transfer' })
  expect(remote.mock.calls.some(([, args]) => args.includes('index-pack'))).toBe(false)
})
it('catches up a stale tracking ref after hub publication without rewriting an unrelated one', async () => {
  const { run, remote } = hostedMirror()
  const original = remote.getMockImplementation()!
  remote.mockImplementation(async (root, args) =>
    args.includes('--revs-only') ? upstream + '\n' + base : original(root, args),
  )
  const writes = () => remote.mock.calls.filter(([, args]) => args.includes('update-ref'))
  expect((await run('--dry-run')).results[0].state).toBe('current')
  expect(writes()).toHaveLength(0)
  expect((await run()).results[0].state).toBe('current')
  expect(writes()[0][1].slice(-4)).toEqual([
    '--no-deref',
    'refs/remotes/origin/preview/review',
    upstream,
    base,
  ])
  f.git.mockImplementationOnce(() => {
    throw new Error('unrelated')
  })
  expect((await run()).results[0].state).toBe('current')
  expect(writes()).toHaveLength(1)
  expect(f.pack).not.toHaveBeenCalled()
})

it('fails closed without a public claim if access changes during transfer', async () => {
  const { run, grant, actions } = fixture()
  grant
    .mockResolvedValueOnce(Response.json({ actor: 'editor', dedicated: true }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  expect((await run()).results[0]).toMatchObject({ state: 'failed', step: 'transfer' })
  expect(actions).toEqual([])
})
it.each(['editor', 'owner'] as const)(
  'uses only authorized full source transport for %s',
  async (kind) => {
    const { run, remote } = fixture(kind)
    expect((await run()).results[0].state).toBe('updated')
    const owner = kind === 'owner'
    expect(f.pack).toHaveBeenCalledTimes(owner ? 1 : 0)
    expect(f.work).not.toHaveBeenCalled()
    expect(remote.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(!owner)
    expect(
      remote.mock.calls.some(
        ([, args, input]) => args.includes('index-pack') && Buffer.isBuffer(input),
      ),
    ).toBe(owner)
    expect(f.ff).toHaveBeenCalledOnce()
    expect(f.apply).not.toHaveBeenCalled()
  },
)
it('refuses a different target or unknown guest before reading the fleet', async () => {
  const { run, remote } = fixture()
  await expect(run('--peer', 'collab-other')).rejects.toThrow()
  await expect(run('--target', 'production')).rejects.toThrow()
  expect(remote).not.toHaveBeenCalled()
})

it.each(['guest', 'owner', 'editor'] as const)(
  'only sends a filtered production delta to the %s',
  async (kind) => {
    const { production, configure, grant } = fixture(kind)
    configure()
    expect((await production()).results[0]).toEqual({ peer, state: 'updated' })
    expect(f.branch).toHaveBeenCalledWith('release/public')
    expect(f.lock).toHaveBeenCalledWith(
      expect.stringContaining('/delivery/app/production-sync-' + peer),
    )
    expect(f.read).not.toHaveBeenCalled()
    expect(f.ff).not.toHaveBeenCalled()
    expect(f.pack).not.toHaveBeenCalled()
    expect(f.apply).toHaveBeenCalledWith(
      expect.objectContaining({ checkout: '/production', branch: 'release/public' }),
    )
    expect(f.plan).toHaveBeenCalledWith(expect.objectContaining({ branch: 'release/public' }))
    expect(f.work.mock.calls.find(([, args]) => args[0] === 'start')?.[1]).toContain(
      'release/public',
    )
    expect(grant).toHaveBeenCalledWith(
      expect.stringContaining('/production-sync/authorize'),
      expect.anything(),
    )
  },
)

it('never provisions Review, an unpinned production sync, or an existing projection', async () => {
  const { run, production, configure, remote } = fixture()
  await expect(run('--provision', '--peer', peer)).rejects.toThrow()
  await expect(production('--provision')).rejects.toThrow()
  await expect(production('--peer', peer)).rejects.toThrow()
  expect(remote).not.toHaveBeenCalled()
  configure()
  expect((await production('--provision', '--peer', peer)).results[0].state).toBe('protected')
  configure({ checkout: '/production' })
  expect((await production()).results[0].state).toBe('protected')
  expect(f.provision).not.toHaveBeenCalled()
  expect(f.plan).not.toHaveBeenCalled()
})

it('provisions a single authorized production sibling and returns its new source pins', async () => {
  const { production, configure, grant } = fixture('editor')
  configure({ checkout: '/production' })
  f.destination.mockResolvedValue('ready')
  f.provision.mockImplementation(async ({ recheck }) => {
    await recheck()
    return { guestBase: base, sourceBase: upstream }
  })
  const args = ['--peer', peer, '--provision']
  expect((await production(...args, '--dry-run')).results[0].state).toBe('ready')
  expect(f.work).not.toHaveBeenCalled()
  expect(f.provision).not.toHaveBeenCalled()
  expect((await production(...args)).results[0]).toEqual({
    peer,
    state: 'provisioned',
    guestBase: base,
    sourceBase: upstream,
  })
  grant.mockResolvedValueOnce(new Response(null, { status: 403 }))
  expect((await production(...args)).results[0].state).toBe('not-authorized')
  expect(f.provision).toHaveBeenCalledOnce()
  expect(f.plan).not.toHaveBeenCalled()
})

it.each([true, false])(
  'asks the full guest about an unpublished commit (ahead = %s)',
  async (ahead) => {
    const { run, remote, actions } = fixture('editor')
    f.git.mockImplementation(() => {
      throw new Error('unknown guest object')
    })
    const read = remote.getMockImplementation()!
    remote.mockImplementation(async (root, args, input) => {
      if (args.includes('merge-base') && !ahead) throw new Error('not an ancestor')
      return read(root, args, input)
    })
    expect((await run()).results[0]).toEqual(
      ahead ? { peer, state: 'ahead', revision: base } : { peer, state: 'diverged' },
    )
    expect(actions).toEqual([])
    expect(f.ff).not.toHaveBeenCalled()
    expect(remote.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(false)
  },
)
it('reconciles a pending submission on routine Review sync even when all guests are offline', async () => {
  const { run, production, configure, remote } = fixture('editor')
  remote.mockResolvedValue('[]')
  await run('--dry-run')
  configure()
  await production()
  expect(f.reconcile).not.toHaveBeenCalled()
  await run()
  expect(f.reconcile).toHaveBeenCalledOnce()
})

it('refreshes only the caller’s matching Review checkout without posting a whole-branch claim', async () => {
  const { remote, actions, env } = fixture()
  const recheck = vi.fn()
  const run = (revision: string, selected = peer) =>
    reviewSync('app', '/hub', ['--target', 'review', '--peer', selected], env, remote, {
      revision,
      peer,
      session: 'deadbeef',
      recheck,
    })
  await expect(run(base, 'collab-other')).rejects.toThrow()
  expect((await run('d'.repeat(40))).results).toEqual([{ peer, state: 'busy' }])
  expect(f.apply).not.toHaveBeenCalled()
  expect((await run(base)).results).toEqual([{ peer, state: 'updated' }])
  expect(f.apply).toHaveBeenCalledWith(
    expect.objectContaining({ checkout: '/guest', preparingSession: 'deadbeef' }),
  )
  expect(actions).toEqual([])
  expect(f.lock).toHaveBeenCalledTimes(2)
  expect(f.reconcile).not.toHaveBeenCalled()
  expect(recheck).toHaveBeenCalled()
})

it('preserves local work if the route is revoked during preflight', async () => {
  const { remote, actions, env } = fixture()
  const recheck = vi.fn(() => {
    if (f.lock.mock.calls.length) throw new Error('Revoked.')
  })
  const result = await reviewSync(
    'app',
    '/hub',
    ['--target', 'review', '--peer', peer],
    env,
    remote,
    { revision: base, peer, recheck },
  )
  expect(result.results[0].state).toBe('failed')
  expect(actions).not.toContain('start')
})

it('serializes guest inspection with refresh, so preflight accepts a concurrent scheduled update', async () => {
  const { run, remote, env } = fixture()
  let head = base
  f.plan.mockImplementation(async () =>
    head === upstream
      ? { state: 'current', revision: head }
      : { state: 'ready', paths: ['web/a'], patch: 'public', revision: head },
  )
  f.apply.mockImplementation(async ({ revision }) => {
    if (head !== revision) return 'diverged'
    head = upstream
    return 'updated'
  })
  const prepare = () =>
    reviewSync('app', '/hub', ['--target', 'review', '--peer', peer], env, remote, {
      peer,
      revision: base,
      recheck: vi.fn(),
    })
  const [scheduled, prepared] = await Promise.all([run(), prepare()])
  expect(['current', 'updated']).toContain(scheduled.results[0].state)
  expect(prepared.results[0].state).toBe('updated')
  expect(f.apply).toHaveBeenCalledOnce()
  expect((await prepare()).results[0].state).toBe('updated')
  expect(f.policy.mock.calls.every(([, home]) => home === env.HOME)).toBe(true)
})

it('serializes owner checkout inspection with fast-forward across simultaneous preflights', async () => {
  const { env } = fixture()
  let head = base
  f.local.mockImplementation((_root, args: string[]) => {
    if (args.includes('branch')) return 'preview/review'
    if (args.includes('config')) return 'https://github.com/org/app.git'
    if (args.includes('rev-parse')) return head
    return ''
  })
  f.ff.mockImplementation(async ({ recheck }) => {
    await recheck()
    head = upstream
    return 'updated'
  })
  const prepare = () => prepareReview('app', '/hub', env, (root) => root)
  const results = await Promise.all([prepare(), prepare()])
  expect(results.map((r) => r.state).sort()).toEqual(['current', 'updated'])
  expect(f.ff).toHaveBeenCalledOnce()
  expect(f.policy.mock.calls.every(([, home]) => home === env.HOME)).toBe(true)
})

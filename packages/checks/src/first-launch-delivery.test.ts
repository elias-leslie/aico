import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { firstLaunchDelivery, firstLaunchPreflight } from './first-launch-delivery'

const home = vi.hoisted(() => ({ dir: '/nonexistent' }))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => home.dir,
}))

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'first-launch-executor-'))
  home.dir = temp
  onTestFinished(() => {
    vi.unstubAllGlobals()
    rmSync(temp, { recursive: true })
  })
  const path = join(temp, '.config/aico/delivery.json')
  const root = join(temp, 'repo')
  mkdirSync(root)
  mkdirSync(join(temp, '.config/aico'), { recursive: true })
  const githubTokenFile = join(temp, 'test')
  writeFileSync(githubTokenFile, 'fixture-only', { mode: 0o600 })
  const repository = 'elias-leslie/seeyousunday-delivery'
  const login = 'elias-leslie'
  const projects = {
    other: { key: 'preserved' },
    seeyousunday: {
      actor: 'elias',
      executor: {
        repository,
        login,
        githubTokenFile,
        workflow: 'deploy.yml',
        source: 'Example/source',
        sourceTokenFile: '/nonexistent',
        ref: 'main',
        targets: {},
        production: {
          worker: 'seeyousunday-production',
          hostname: 'seeyousunday.com',
          branch: 'release/public',
          workflow: 'production.yml',
          live: false,
          actors: ['elias', 'hunt', 'nate'],
        },
      },
    },
  }
  function save() {
    writeFileSync(path, JSON.stringify({ projects }), { mode: 0o600 })
  }
  save()
  const policy = () => JSON.parse(readFileSync(path, 'utf8')).projects
  const versions = {
    deliveryRevision: 'a'.repeat(40),
    revision: 'b'.repeat(40),
    siteVersion: randomUUID(),
    directoryVersion: randomUUID(),
  }
  const { deliveryRevision, ...pair } = versions
  const args = [
    '--revision',
    pair.revision,
    '--site-version',
    pair.siteVersion,
    '--directory-version',
    pair.directoryVersion,
    '--delivery-revision',
    deliveryRevision,
  ]
  const id = 123
  const posts: Record<string, string>[] = []
  const response = {
    sha: deliveryRevision,
    action: 'preflight',
    decisionId: 'c'.repeat(64),
    revision: pair.revision,
    attempt: 1,
  }
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/user') return Response.json({ login })
    if (route === '/repos/' + repository)
      return Response.json({
        full_name: repository,
        private: true,
        archived: false,
        default_branch: 'main',
      })
    if (route.endsWith('/git/ref/heads/main'))
      return Response.json({
        ref: 'refs/heads/main',
        object: { type: 'commit', sha: response.sha },
      })
    if (route.endsWith('/first-launch.yml/dispatches')) {
      const data = JSON.parse(String(init.body))
      if (data.ref !== 'main') throw new Error('wrong branch')
      posts.push(data.inputs)
      return Response.json({
        workflow_run_id: id,
        html_url: 'https://github.com/' + repository + '/actions/runs/' + id,
      })
    }
    const { action, decisionId, revision, attempt } = response
    const run = {
      id,
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: deliveryRevision,
      path: '.github/workflows/first-launch.yml',
      run_attempt: attempt,
      actor: { login },
      display_title: 'First launch (' + action + ')',
      status: 'completed',
      conclusion: 'success',
      created_at: new Date().toISOString(),
    }
    if (route.endsWith('/runs/' + id)) return Response.json(run)
    if (route.endsWith('/first-launch.yml/runs')) return Response.json({ workflow_runs: [run] })
    const evidence = {
      ...pair,
      revision,
      action,
      decisionId,
      build: '11',
      run: String(id),
      state: action === 'launch' ? 'launched' : 'verified',
      routes: action === 'launch' ? 2 : 0,
      proxied: action === 'launch',
    }
    const bytes = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        'import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w"); z.writestr(zipfile.ZipInfo("first-launch.json"),sys.stdin.buffer.read()); z.close(); sys.stdout.buffer.write(b.getvalue())',
      ],
      { input: JSON.stringify(evidence) },
    )
    if (route.endsWith('/artifacts'))
      return Response.json({
        artifacts: [
          {
            id: 44,
            name: 'first-launch-evidence',
            expired: false,
            workflow_run: { id },
            digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
          },
        ],
      })
    if (route.endsWith('/artifacts/44/zip')) return new Response(Uint8Array.from(bytes))
    throw new Error('Unexpected request')
  })
  vi.stubGlobal('fetch', fetcher)
  return { root, args, pair, versions, response, posts, policy, save, projects, id }
}

it('dispatches only unsigned, fixed preflight from the CLI and verifies the pinned zip digest and pair', async () => {
  const f = fixture()
  await expect(
    firstLaunchPreflight(f.root, 'seeyousunday', [...f.args, '--proof', 'fake']),
  ).rejects.toThrow()
  await expect(firstLaunchPreflight(f.root, 'other', f.args)).rejects.toThrow()
  expect(f.posts).toHaveLength(0)
  await expect(firstLaunchPreflight(f.root, 'seeyousunday', f.args)).resolves.toEqual({
    state: 'verified',
    run: f.id,
    build: '11',
  })
  expect(f.posts).toEqual([{ action: 'preflight', ...f.pair, proof: '' }])
  expect(f.policy()).toEqual(f.projects)
})

it('rejects a changed executor before proof issue and mismatched or rerun CI evidence', async () => {
  const f = fixture()
  const t = await firstLaunchDelivery(f.root, f.versions)
  const authorize = vi.fn(() => 'fixture')
  f.response.sha = 'd'.repeat(40)
  await expect(t.submit('launch', authorize)).rejects.toThrow()
  expect(authorize).not.toHaveBeenCalled()
  f.response.sha = f.versions.deliveryRevision
  f.response.action = 'launch'
  await expect(t.observe('launch', f.id, 'another')).rejects.toThrow()
  f.response.attempt = 2
  await expect(t.observe('launch', f.id, f.response.decisionId)).rejects.toThrow()
  f.response.attempt = 1
  f.response.revision = 'e'.repeat(40)
  await expect(t.observe('launch', f.id, f.response.decisionId)).rejects.toThrow()
  expect(() => t.enable()).toThrow()
  expect(f.policy()).toEqual(f.projects)
})

it('only enables the three existing maintainers and preserves concurrent owner policy edits', async () => {
  const f = fixture()
  f.response.action = 'launch'
  const t = await firstLaunchDelivery(f.root, f.versions)
  expect(await t.locate('launch', Date.now())).toBe(f.id)
  await t.observe('launch', f.id, f.response.decisionId)
  f.projects.other.key = 'edited'
  f.save()
  expect(() => t.enable()).toThrow()
  expect(f.policy()).toEqual(f.projects)
  const next = await firstLaunchDelivery(f.root, f.versions)
  await next.observe('launch', f.id, f.response.decisionId)
  next.enable()
  f.projects.seeyousunday.executor.production.live = true
  expect(f.policy()).toEqual(f.projects)
})

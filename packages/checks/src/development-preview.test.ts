import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { DispatchExecutor } from './delivery-types'
import { ReviewDenied, ReviewTipChanged, ReviewUnavailable } from './deploy-source'
import { verifyDevelopmentDomain } from './development-domain'
import {
  type PersonalPreviewRequest,
  personalPreviewRequest,
  runPersonalPreview,
} from './development-preview'
import { publishPreviewSource } from './preview-source'
import { type PersonalPlan, teamDelivery } from './review-receipt'

vi.mock('./development-domain', async (original) => ({
  ...(await original<typeof import('./development-domain')>()),
  verifyDevelopmentDomain: vi.fn(async () => {}),
}))
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }))
vi.mock('./preview-source', async (original) => ({
  ...(await original<typeof import('./preview-source')>()),
  publishPreviewSource: vi.fn(),
}))

const op = 'personal-preview'
const project = 'seeyousunday'
const source = 'example/site'
const requested = '1'.repeat(40)
const published = '2'.repeat(40)
const prior = '3'.repeat(40)
const shared = '4'.repeat(40)
const treeSha = '5'.repeat(40)
const task = {
  op,
  project,
  source,
  action: 'preview',
  branch: 'task/adjust-copy',
  revision: requested,
} as const
const inspect = { op, project, source, action: 'history' } as const
const version = '11111111-aaaa-1111-bbbb-111111111111'
const old = '22222222-aaaa-1111-bbbb-111111111111'
const plan: PersonalPlan = {
  file: 'web/preview/service/development/hunt/data.json',
  kind: 'data',
  change: 'stage-links',
  database: 'DB',
  rows: 2,
  digest: 'd'.repeat(64),
}
const change = {
  kind: plan.kind,
  change: plan.change,
  database: plan.database,
  digest: plan.digest,
  rows: 2,
  receipts: 1,
}

function fixture(actor = 'nate') {
  const home = mkdtempSync(join(tmpdir(), 'personal-preview-'))
  const root = join(home, 'checkout')
  const config = join(home, '.config/aico')
  mkdirSync(root)
  mkdirSync(config, { recursive: true })
  vi.stubEnv('AICO_DATA_DIR', join(home, '.local/state/aico'))
  onTestFinished(() => {
    vi.mocked(publishPreviewSource).mockReset()
    vi.mocked(verifyDevelopmentDomain).mockReset()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(home, { recursive: true, force: true })
  })
  const peer = 'collab-' + actor
  const githubTokenFile = join(home, 'fixture')
  writeFileSync(githubTokenFile, 'fixture', { mode: 0o600 })
  const executor: DispatchExecutor = {
    repository: 'example/private',
    source,
    login: 'relay',
    ref: 'main',
    workflow: 'deploy.yml',
    development: { workflow: 'development.yml' },
    githubTokenFile,
    sourceTokenFile: githubTokenFile,
    reviewPeers: { [peer]: actor },
    reviewMembers: actor === 'hunt' ? { hunt: 'editor@example.org' } : {},
    reviewSources:
      actor === 'hunt'
        ? { [peer]: { checkout: '/fixture', guestBase: requested, sourceBase: shared } }
        : {},
    targets: Object.fromEntries(
      ['nate', 'hunt', 'elias', 'review'].map((target) => [
        target,
        {
          branch: 'preview/' + target,
          worker: 'seeyousunday-development-' + target,
          hostname: target + '.seeyousunday.com',
        },
      ]),
    ),
  }
  const save = () =>
    writeFileSync(
      join(config, 'delivery.json'),
      JSON.stringify({ projects: { [project]: { actor: 'elias', executor } } }),
      { mode: 0o600 },
    )
  save()
  const state = {
    actor,
    tip: prior,
    review: shared,
    candidate: published,
    queued: false,
    wrongEvidence: false,
    lost: false,
    pendingChanges: undefined as PersonalPlan[] | undefined,
    evidence: undefined as unknown,
    inspection: {} as Record<string, unknown>,
  }
  const authorize = vi.fn(() => state.actor)
  const push = vi.fn(async () => {
    state.tip = state.candidate
  })
  const recheckGuest = vi.fn(async () => {})
  vi.mocked(publishPreviewSource).mockImplementation(async (opts) => {
    const output = {
      revision: state.candidate,
      baseRevision: opts.upstream,
      guestRevision: opts.revision,
      checkedRevision: requested,
      treeSha,
      pendingChanges: state.pendingChanges,
      recheckGuest,
    }
    if (!opts.dryRun) await opts.submit?.(output, push)
    return output
  })
  const steps: string[] = []
  const inputs: Record<string, string>[] = []
  let hideRequest = false
  const archives: Buffer[] = []
  const run = (input: Record<string, string>, idx: number) => ({
    id: idx + 1,
    run_number: idx + 1,
    head_branch: 'main',
    event: 'workflow_dispatch',
    run_attempt: 1,
    actor: { login: 'relay' },
    path: '.github/workflows/development.yml',
    status: 'completed',
    conclusion: 'success',
    display_title: [
      'aico-v1',
      input.action,
      project,
      actor,
      actor,
      input.worker,
      input.hostname,
      input.revision,
      input.version,
    ]
      .join(' ')
      .trim(),
  })
  const network = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/user') return Response.json({ login: 'relay' })
    if (path === '/repos/' + source || path === '/repos/' + executor.repository)
      return Response.json({
        full_name: path.slice('/repos/'.length),
        private: true,
        archived: false,
        default_branch: 'main',
      })
    if (path.includes('/git/ref/heads/preview/')) {
      const target = path.split('/').at(-1)
      const sha = target === 'review' ? state.review : state.tip
      if (!sha) return new Response(null, { status: 404 })
      return Response.json({ ref: 'refs/heads/preview/' + target, object: { type: 'commit', sha } })
    }
    if (path.endsWith('/development.yml/runs'))
      return Response.json({
        workflow_runs:
          hideRequest && inputs.length === 1
            ? [
                {
                  ...run(inputs[0], 0),
                  display_title:
                    'aico-v1 inspect seeyousunday elias elias seeyousunday-development-elias elias.seeyousunday.com',
                },
              ]
            : inputs.map((input, idx) =>
                state.queued && idx === 0
                  ? { ...run(input, idx), status: 'queued', display_title: 'Private preview' }
                  : run(input, idx),
              ),
      })
    if (path.endsWith('/development.yml/dispatches')) {
      const request = JSON.parse(String(init.body))
      const input = request.inputs
      const id = inputs.push(input)
      const item = {
        version,
        revision: input.action === 'preview' ? input.revision : published,
        build: String(id),
        sha256: 'f'.repeat(64),
        created: '2026-02-01T00:00:00Z',
      }
      const data = {
        ...input,
        run: String(id),
        active: input.action === 'rollback' ? old : version,
        versions: [item, { ...item, version: old, revision: prior }],
        ...(input.action === 'inspect' && state.inspection),
        ...(input.action === 'preview' &&
          state.evidence !== undefined && { changes: state.evidence }),
        ...(state.wrongEvidence && { actor: 'other' }),
      }
      archives.push(
        execFileSync(
          'python3',
          [
            '-I',
            '-c',
            'import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w"); z.writestr("evidence.json",sys.stdin.buffer.read()); z.close(); sys.stdout.buffer.write(b.getvalue())',
          ],
          { input: JSON.stringify(data) },
        ),
      )
      if (state.lost) throw new Error('Lost reply.')
      return Response.json({
        workflow_run_id: id,
        html_url: 'https://github.com/' + executor.repository + '/actions/runs/' + id,
      })
    }
    const id = Number(path.match(/\/(?:runs|artifacts)\/(\d+)/)?.[1])
    if (path.endsWith('/zip')) return new Response(Uint8Array.from(archives[id - 1]))
    if (path.endsWith('/artifacts'))
      return Response.json({
        artifacts: [
          {
            name: 'worker-evidence',
            id,
            expired: false,
            workflow_run: { id },
            digest:
              'sha256:' +
              createHash('sha256')
                .update(archives[id - 1])
                .digest('hex'),
          },
        ],
      })
    if (id) {
      const status = steps.shift()
      if (status === 'missing') return new Response(null, { status: 404 })
      return Response.json({
        ...run(inputs[id - 1], id - 1),
        ...(status && { status, display_title: 'Private preview', conclusion: null }),
      })
    }
    throw new Error('Unexpected transport request.')
  })
  vi.stubGlobal('fetch', network)
  const call = (request: PersonalPreviewRequest = task, local = false) =>
    runPersonalPreview(request, local ? undefined : peer, root, authorize, home)
  return {
    call,
    peer,
    authorize,
    executor,
    save,
    push,
    inputs,
    state,
    network,
    root,
    recheckGuest,
    steps,
    hide: () => {
      hideRequest = true
    },
  }
}

it('accepts only task requests with no destination, identity or extra fields', () => {
  expect(personalPreviewRequest(task)).toEqual(task)
  for (const extra of [
    { actor: 'nate' },
    { target: 'review' },
    { source: 'bad' },
    { version },
    { revision: 'short' },
    { branch: 'main' },
    { branch: 'release/public' },
    { branch: 'preview/review' },
    { branch: 'preview/nate' },
    { action: 'status' },
    { component: 'data' },
  ])
    expect(personalPreviewRequest({ ...task, ...extra })).toBeUndefined()
  expect(personalPreviewRequest({ ...inspect, action: 'rollback', version })).toBeDefined()
  expect(
    personalPreviewRequest({ ...inspect, action: 'rollback', version, revision: requested }),
  ).toBeUndefined()
})

it('requires explicit installed opt-in, the right peer, member and an unpinned target', async () => {
  const { call, executor, save, network } = fixture('hunt')
  await expect(call(task, true)).rejects.toThrow(ReviewDenied)
  executor.development = undefined
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  executor.development = { workflow: 'development.yml' }
  executor.targets.hunt.workflowSha256 = 'f'.repeat(64)
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  delete executor.targets.hunt.workflowSha256
  executor.reviewMembers = {}
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  executor.reviewPeers = {}
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  expect(network).not.toHaveBeenCalled()
})

it('declines legacy and mismatched targets before even a dry run contacts a provider', async () => {
  const { call, executor, network, save } = fixture('nate')
  const installed = executor.targets.nate
  for (const mismatch of [
    { worker: 'seeyousunday-preview-nate' },
    { hostname: 'other.seeyousunday.com' },
  ]) {
    executor.targets.nate = { ...installed, ...mismatch }
    save()
    await expect(call({ ...task, action: 'check' })).rejects.toThrow(ReviewDenied)
    await expect(call(inspect)).rejects.toThrow(ReviewDenied)
  }
  expect(network).not.toHaveBeenCalled()
  expect(verifyDevelopmentDomain).not.toHaveBeenCalled()
  expect(publishPreviewSource).not.toHaveBeenCalled()
})

it('preserves independently authorized full devices even when the same actor has a dedicated guest', async () => {
  const { call, executor, save, authorize } = fixture('nate')
  executor.reviewMembers = { nate: 'registered@example.org' }
  save()
  await expect(call()).resolves.toMatchObject({ state: 'submitted' })
  expect(authorize).toHaveBeenCalledWith({ dedicated: false, ownerGuest: false })
})

it('ignores another actor’s completed inspection and refreshes this Worker after its own inspection', async () => {
  const { call, state, hide, inputs } = fixture()
  state.lost = true
  await expect(call()).rejects.toThrow()
  hide()
  state.lost = false
  await expect(call()).rejects.toThrow()
  expect(inputs).toHaveLength(1)
  expect(await call(inspect)).toMatchObject({ delivery: { status: 'verified' } })
  expect(inputs.map((i) => i.action)).toEqual(['preview', 'inspect'])
})

it('rejects a private workflow shared with Review', async () => {
  const { call, executor, save, network } = fixture()
  executor.workflow = 'development.yml'
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  expect(network).not.toHaveBeenCalled()
})

it.each(['nate', 'hunt', 'elias'])(
  'uses only the installed %s Worker, source and checked private revision',
  async (actor) => {
    const { call, inputs, executor, push, root, state } = fixture(actor)
    if (actor === 'hunt') state.tip = ''
    expect(await call(task, actor === 'elias')).toMatchObject({
      actor,
      target: actor,
      revision: published,
      guestRevision: requested,
      state: 'submitted',
    })
    expect(inputs).toEqual([
      {
        project,
        source,
        actor,
        target: actor,
        ...executor.targets[actor],
        action: 'preview',
        revision: published,
        version: '',
      },
    ])
    expect(push).toHaveBeenCalledOnce()
    expect(publishPreviewSource).toHaveBeenCalledWith(
      expect.objectContaining({
        project,
        actor,
        source,
        branch: task.branch,
        revision: requested,
        upstream: actor === 'hunt' ? '' : prior,
        reviewRevision: shared,
      }),
    )
    expect(await call(task, actor === 'elias')).toMatchObject({
      duplicate: true,
      delivery: { status: 'verified', target: actor },
    })
    expect(inputs).toHaveLength(1)
    expect(teamDelivery(project, root)).toEqual([])
  },
)

it('rechecks the same task when its shared Review base advances', async () => {
  const { call, state, inputs, push } = fixture()
  await call()
  state.review = '6'.repeat(40)
  state.candidate = '7'.repeat(40)
  expect(await call()).toMatchObject({ state: 'submitted', revision: state.candidate })
  expect(push).toHaveBeenCalledTimes(2)
  expect(inputs.map((i) => i.revision)).toEqual([published, state.candidate])
})

it('rehearses the selected task without dispatching, pushing or publishing a Team result', async () => {
  const { call, push, inputs } = fixture()
  expect(await call({ ...task, action: 'check' })).toMatchObject({
    state: 'dry_run',
    deployment: 'unverified',
    revision: published,
    treeSha,
  })
  expect(push).not.toHaveBeenCalled()
  expect(inputs).toEqual([])
  expect(verifyDevelopmentDomain).not.toHaveBeenCalled()
})

it('rechecks the installed destination before pushing a task', async () => {
  const { call, push, inputs } = fixture('hunt')
  vi.mocked(verifyDevelopmentDomain)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new ReviewUnavailable('Domain changed.'))
  await expect(call()).rejects.toThrow('Domain changed.')
  expect(push).not.toHaveBeenCalled()
  expect(inputs).toEqual([])
})

it.each(['status', 'history', 'rollback'])(
  'rejects %s when the domain changes during inspection',
  async (action) => {
    const { call, inputs } = fixture('hunt')
    vi.mocked(verifyDevelopmentDomain)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ReviewUnavailable('Domain changed.'))
    const request =
      action === 'rollback' ? ({ ...inspect, action: 'rollback', version: old } as const) : inspect
    await expect(call(action === 'status' ? { ...inspect, action } : request)).rejects.toThrow(
      'Domain changed.',
    )
    expect(inputs.map((item) => item.action)).toEqual(['inspect'])
  },
)

it('refuses role changes before the source push', async () => {
  const { call, state, push, recheckGuest, inputs } = fixture()
  recheckGuest.mockImplementationOnce(async () => {
    state.actor = 'hunt'
  })
  await expect(call()).rejects.toThrow(ReviewDenied)
  expect(push).not.toHaveBeenCalled()
  expect(inputs).toEqual([])
})

it('shows only the private task plans and preserves confirmed changes across later code-only deliveries', async () => {
  const { call, state, inputs, root } = fixture('hunt')
  state.pendingChanges = [plan]
  expect(await call({ ...task, action: 'check' })).toMatchObject({ pendingChanges: [plan] })
  expect(inputs).toHaveLength(0)
  state.evidence = [{ ...change, sql: 'omit', privateRows: ['omit'] }]
  expect(await call()).toMatchObject({ state: 'submitted' })
  const status = await call({ ...inspect, action: 'status' })
  expect(status).toMatchObject({ delivery: { status: 'verified' } })
  expect(status.changes).toEqual([change])
  expect(JSON.stringify(status)).not.toContain('omit')
  expect(teamDelivery(project, root)).toEqual([])
  expect(inputs.every((input) => input.actor === 'hunt' && input.target === 'hunt')).toBe(true)
  state.pendingChanges = undefined
  state.evidence = undefined
  state.candidate = '7'.repeat(40)
  await call({ ...task, revision: '6'.repeat(40) })
  const history = await call(inspect)
  expect(history).toMatchObject({ delivery: { status: 'verified', revision: state.candidate } })
  expect(history.changes).toEqual([change])
  await call({ ...inspect, action: 'rollback', version: old })
  expect((await call(inspect)).changes).toEqual([change])
})

it.each(
  [
    undefined,
    [],
    [change, change],
    [{ ...change, database: 'NATIONAL' }],
    [{ ...change, change: 'other' }],
    [{ ...change, digest: '1'.repeat(64) }],
    [{ ...change, kind: 'schema', rows: 0 }],
    [{ ...change, rows: -1 }],
    [{ ...change, rows: 1 }],
    [{ ...change, receipts: 0 }],
  ].map((value) => ({ value })),
)('refuses missing or misattributed private DB evidence %#', async ({ value }) => {
  const { call, state } = fixture('hunt')
  state.pendingChanges = [plan]
  state.evidence = value
  await call()
  const result = await call(inspect)
  expect(result).toMatchObject({ delivery: { status: 'unverified' } })
  expect(result).not.toHaveProperty('changes')
})

it('refuses an unrequested change in a code-only private receipt', async () => {
  const { call, state } = fixture('hunt')
  state.evidence = [change]
  await call()
  expect(await call(inspect)).toMatchObject({ delivery: { status: 'unverified' } })
})

it.each(['tip', 'review'] as const)('refuses a changed %s before the source push', async (key) => {
  const { call, state, push, recheckGuest, inputs } = fixture()
  recheckGuest.mockImplementationOnce(async () => {
    state[key] = 'e'.repeat(40)
  })
  await expect(call()).rejects.toThrow(ReviewTipChanged)
  expect(push).not.toHaveBeenCalled()
  expect(inputs).toEqual([])
})

it('rechecks authorization after a push and before dispatch', async () => {
  const { call, executor, save, push, inputs } = fixture()
  push.mockImplementationOnce(async () => {
    executor.development = undefined
    save()
  })
  await expect(call()).rejects.toThrow()
  expect(inputs).toEqual([])
})

it('recovers a lost acknowledgement using the exact actor-bound workflow without dispatching twice', async () => {
  const { call, state, inputs } = fixture()
  state.lost = true
  await expect(call()).rejects.toThrow()
  state.lost = false
  expect(await call()).toMatchObject({ duplicate: true, delivery: { status: 'verified' } })
  expect(inputs).toHaveLength(1)
})

it('verifies history and rolls back to a version inspected on this Worker only', async () => {
  const { call, inputs } = fixture()
  expect(await call(inspect)).toMatchObject({
    state: 'observed',
    active: { version },
    versions: [{ version }, { version: old }],
  })
  await expect(
    call({ ...inspect, action: 'rollback', version: '0'.repeat(8) + old.slice(8) }),
  ).rejects.toThrow()
  expect(await call({ ...inspect, action: 'rollback', version: old })).toMatchObject({
    state: 'submitted',
    revision: prior,
    version: old,
  })
  expect(inputs.map((i) => i.action)).toEqual(['inspect', 'inspect', 'inspect', 'rollback'])
  expect(inputs.at(-1)).toMatchObject({ revision: prior, version: old, target: 'nate' })
})

it('reports only Hunt’s optional database labels in personal status and history', async () => {
  const { call, state } = fixture('hunt')
  const before = await call(inspect)
  expect(before).not.toHaveProperty('activeDatabase')
  expect(before).not.toHaveProperty('databaseTransitionState')
  const pending = { activeDatabase: 'master', databaseTransitionState: 'pending' }
  state.inspection = { ...pending, databaseId: 'private-id', transition: { key: 'private-id' } }
  const status = await call({ ...inspect, action: 'status' })
  expect(status).toMatchObject(pending)
  expect(status).not.toHaveProperty('versions')
  expect(JSON.stringify(status)).not.toContain('private-id')
  state.inspection = { activeDatabase: 'migration', databaseTransitionState: 'destination-active' }
  expect(await call(inspect)).toMatchObject({
    ...state.inspection,
    versions: [{ version }, { version: old }],
  })
  state.inspection = { activeDatabase: 'master' }
  const single = await call(inspect)
  expect(single.activeDatabase).toBe('master')
  expect(single).not.toHaveProperty('databaseTransitionState')
  state.inspection = { databaseTransitionState: 'pending' }
  const onlyState = await call({ ...inspect, action: 'status' })
  expect(onlyState.databaseTransitionState).toBe('pending')
  expect(onlyState).not.toHaveProperty('activeDatabase')
})

it('rejects malformed Hunt labels without echoing them or changing rollback', async () => {
  const { call, state } = fixture('hunt')
  for (const invalid of [
    { activeDatabase: 'private-id' },
    { activeDatabase: null },
    { databaseTransitionState: ['pending'] },
    { activeDatabase: 'migration', databaseTransitionState: 'private-id' },
  ]) {
    state.inspection = invalid
    await expect(call(inspect)).rejects.toThrow(/^Invalid personal database evidence\.$/)
  }
  const rollback = await call({ ...inspect, action: 'rollback', version: old })
  expect(rollback.state).toBe('submitted')
  expect(rollback).not.toHaveProperty('activeDatabase')
  expect(rollback).not.toHaveProperty('databaseTransitionState')
})

it('omits database labels for other personal previews', async () => {
  const { call, state } = fixture('nate')
  state.inspection = { activeDatabase: 'migration', databaseTransitionState: 'pending' }
  const result = await call(inspect)
  expect(result).not.toHaveProperty('activeDatabase')
  expect(result).not.toHaveProperty('databaseTransitionState')
})

it('does not return another actor’s Worker evidence', async () => {
  const { call, state } = fixture()
  state.wrongEvidence = true
  await expect(call(inspect)).rejects.toThrow()
})

it('lets a queued inspection acquire its final title and verifies only the completed run', async () => {
  const { steps, call, inputs } = fixture()
  steps.push('missing', 'queued', 'waiting')
  expect(await call(inspect)).toMatchObject({ state: 'observed' })
  expect(inputs).toHaveLength(1)
})

it('does not use a previous rollback receipt when another version is now active', async () => {
  const { call, inputs } = fixture()
  const rollback = { ...inspect, action: 'rollback', version: old } as const
  await call(rollback)
  await call(rollback)
  expect(inputs.map((item) => item.action)).toEqual(['inspect', 'rollback', 'inspect', 'rollback'])
})

it('will not route a personal action to a production or Review directory Worker', async () => {
  const { executor, call, save, network } = fixture()
  const target = executor.targets.nate
  const production: NonNullable<DispatchExecutor['production']> = {
    branch: 'release/public',
    worker: 'live',
    hostname: 'live.example.com',
    workflow: 'prod.yml',
    actors: [],
    sources: {},
    live: true,
  }
  for (const collision of [
    { worker: target.worker },
    { hostname: target.hostname },
    { workflow: 'development.yml' },
  ]) {
    executor.production = { ...production, ...collision }
    save()
    await expect(call()).rejects.toThrow(ReviewDenied)
  }
  executor.production = production
  target.worker = production.worker + '-directory'
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  target.worker = 'review-directory'
  executor.reviewInspections = { hunt: target.worker }
  save()
  await expect(call()).rejects.toThrow(ReviewDenied)
  expect(network).not.toHaveBeenCalled()
})

it('keeps a checked private snapshot when Review advances just after the push', async () => {
  const { state, push, call } = fixture()
  push.mockImplementationOnce(async () => {
    state.tip = published
    state.review = 'a'.repeat(40)
  })
  await expect(call()).resolves.toMatchObject({ revision: published, state: 'submitted' })
})

it('holds a lost dispatch with unresolved run-name across a later inspection', async () => {
  const { state, call, inputs } = fixture()
  state.lost = true
  await expect(call()).rejects.toThrow()
  state.lost = false
  state.queued = true
  expect(await call(inspect)).toMatchObject({ delivery: { status: 'deploying' } })
  await expect(call()).rejects.toThrow()
  state.queued = false
  expect(await call()).toMatchObject({ duplicate: true, delivery: { status: 'verified' } })
  expect(inputs.map((item) => item.action)).toEqual(['preview', 'inspect'])
})

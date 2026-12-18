import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planData, planMeta } from '@aico/shared/project-plan'
import { openTasksDb, Registry } from '@aico/tasks'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { main } from './main'
import { planningRequest } from './project-planning'

const env = {
  AICO_WEB_PORT: '4040',
  AICO_WEB_URL: 'https://elsewhere.invalid',
  AICO_API_BASE: 'https://elsewhere.invalid',
}
const base = 'http://127.0.0.1:4040/api/projects/site'
const review = { outlook: 'on-track', asOf: '2026-12-15', why: 'Private review' }
const editable = {
  title: 'Pilot',
  target: '2027-01-01',
  confirmed: true,
  checkOn: '2026-12-18',
  scope: 'Private scope',
  waitingOn: 'Private note',
}
const ref = { id: 'one', version: 'v1' }
const item = { ...ref, ...editable, done: false, review }
const other = { ...item, id: 'two', title: 'Unrelated' }
const snapshot = { today: '2026-12-16', milestones: [item, other] }

function fixture(...responses: unknown[]) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const request = vi.fn<typeof fetch>()
  for (const value of responses)
    request.mockResolvedValueOnce(value instanceof Response ? value : Response.json(value))
  return {
    request,
    out,
    err,
    run: (verb: Parameters<typeof planningRequest>[0], args: string[], input?: unknown) =>
      planningRequest(verb, 'site', args, env, () => JSON.stringify(input), request),
    result: () => JSON.parse(out.mock.calls.at(-1)![0]),
    body: () => JSON.parse(String(request.mock.calls.at(-1)![1]?.body)),
  }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('routes project commands to the local registered project only and provides help anywhere', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aico-planning-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const local = { ...env, AICO_TASKS_DB: join(home, 'tasks.db') }
  const db = openTasksDb(local.AICO_TASKS_DB)
  new Registry(db).register({ id: 'site', root: join(home, 'site') })
  db.close()
  const h = fixture(snapshot)
  vi.stubGlobal('fetch', h.request)
  for (const verb of ['milestones', 'roadmap', 'timeline']) {
    expect(await main([verb, '--help'], {})).toBe(0)
    expect(h.out.mock.calls.at(-1)?.[0]).toContain('st -P PROJECT ' + verb)
    expect(await main([verb, 'list'], { ...local, AICO_PROJECT_ID: 'missing' })).toBe(2)
  }
  expect(await planningRequest('milestones', '../site', ['list'], local)).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
  expect(await main(['milestones', 'list'], { ...local, AICO_PROJECT_ID: 'site' })).toBe(0)
  expect(h.request).toHaveBeenCalledWith(base + '/milestones', { redirect: 'error' })
  expect(h.result().milestones[0]).toEqual({
    ...ref,
    title: 'Pilot',
    done: false,
    target: editable.target,
    checkOn: editable.checkOn,
    confirmed: true,
    outlook: 'on-track',
    reviewedAt: review.asOf,
  })
  expect(JSON.stringify(h.result())).not.toContain('Private')
})

it('reads only the requested detail or saved readiness without running a review', async () => {
  const h = fixture(snapshot, snapshot, { milestones: [{ ...item, review: undefined }] }, snapshot)
  expect(await h.run('milestones', ['show', 'one'])).toBe(0)
  expect(h.result()).toEqual(item)
  expect(await h.run('milestones', ['readiness', 'one'])).toBe(0)
  expect(h.result()).toEqual({ ...ref, review })
  expect(await h.run('milestones', ['readiness', 'one'])).toBe(0)
  expect(h.result()).toEqual({ ...ref, review: null })
  expect(await h.run('milestones', ['list', '--full'])).toBe(0)
  expect(h.result()).toEqual(snapshot)
  for (const [, options] of h.request.mock.calls) expect(options).toEqual({ redirect: 'error' })
})

it('adds a tentative milestone without supplying an identity or printing other private items', async () => {
  const h = fixture({ milestones: [other] }, snapshot)
  expect(await h.run('milestones', ['add'], { title: 'Pilot', scope: editable.scope })).toBe(0)
  expect(h.body()).toEqual({
    action: 'save',
    milestone: { title: 'Pilot', scope: editable.scope, confirmed: false },
  })
  expect(h.result().id).toBe('one')
  expect(JSON.stringify(h.result())).not.toMatch(/Private|Unrelated/)
  expect(h.request).toHaveBeenLastCalledWith(
    base + '/milestones',
    expect.objectContaining({ method: 'POST', redirect: 'error' }),
  )
})

it('merges a partial edit at the latest version without copying stored review or status', async () => {
  const h = fixture(snapshot, { milestones: [{ ...item, version: 'v2', scope: 'Edited' }, other] })
  expect(await h.run('milestones', ['edit', 'one'], { scope: 'Edited' })).toBe(0)
  expect(h.body()).toEqual({ action: 'save', milestone: { ...ref, ...editable, scope: 'Edited' } })
  expect(h.result().version).toBe('v2')
  expect(JSON.stringify(h.result())).not.toMatch(/Edited|Unrelated/)
})

it('reports a successful save without guessing an ID or leaking titles on concurrent adds', async () => {
  const h = fixture({ milestones: [] }, snapshot)
  expect(await h.run('milestones', ['add'], { title: 'Pilot' })).toBe(0)
  expect(h.result()).toEqual({ saved: true, message: expect.stringContaining('milestones list') })
})

it.each([
  [
    ['--target', '2027-01-15', '--check-on', 'none'],
    { target: '2027-01-15', checkOn: null, confirmed: false },
  ],
  [['--target', 'none'], { target: null, confirmed: false }],
  [['--target', '2027-01-16', '--confirmed'], { target: '2027-01-16', confirmed: true }],
  [['--check-on', '2026-12-19'], { checkOn: '2026-12-19' }],
  [['--tentative'], { confirmed: false }],
] as const)('edits dates without silently confirming a changed date %j', async (args, changes) => {
  const h = fixture(snapshot, snapshot)
  expect(await h.run('milestones', ['dates', 'one', ...args, '--version', 'v1'])).toBe(0)
  expect(h.body()).toEqual({ action: 'save', milestone: { ...ref, ...editable, ...changes } })
})

it.each(['complete', 'reopen', 'review'])(
  'uses the versioned %s action and exposes a review only when requested',
  async (action) => {
    const h = fixture(snapshot, snapshot)
    expect(await h.run('milestones', [action, 'one'])).toBe(0)
    expect(h.body()).toEqual({ action, milestone: ref })
    expect(h.result().review).toEqual(action === 'review' ? review : undefined)
  },
)

it('lists and restores archived private milestones by version without exposing notes', async () => {
  const archive = { milestones: [{ ...item, archived: true, version: 'v2' }] }
  const h = fixture(snapshot, archive, archive, archive, snapshot)
  expect(await h.run('milestones', ['archive', 'one', '--version', 'v1'])).toBe(0)
  expect(h.body()).toEqual({ action: 'archive', milestone: ref })
  expect(h.result()).toMatchObject({ archived: true, done: false, version: 'v2' })
  expect(await h.run('milestones', ['list'])).toBe(0)
  expect(h.result().milestones[0]).toMatchObject({ archived: true, done: false })
  expect(JSON.stringify(h.result())).not.toContain('Private')
  expect(await h.run('milestones', ['reopen', 'one'])).toBe(0)
  expect(h.body()).toEqual({ action: 'reopen', milestone: { id: 'one', version: 'v2' } })
  expect(h.result().archived).toBeUndefined()
})

it('rejects stale or absent items and never retries a conflict or exposes private denial detail', async () => {
  const denied = (status: number) => Response.json({ detail: 'Private details' }, { status })
  const h = fixture(snapshot, snapshot, snapshot, denied(409), denied(403))
  expect(await h.run('milestones', ['complete', 'one', '--version', 'v0'])).toBe(1)
  expect(await h.run('milestones', ['review', 'absent'])).toBe(1)
  expect(await h.run('milestones', ['edit', 'one'], { scope: 'New' })).toBe(1)
  expect(h.err.mock.calls.at(-1)?.[0]).toContain('milestones list')
  expect(await h.run('milestones', ['list'])).toBe(1)
  expect(h.err.mock.calls.at(-1)?.[0]).toContain('403')
  expect(h.err.mock.calls.flat().join()).not.toContain('Private')
  expect(h.request.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  expect(h.out).not.toHaveBeenCalled()
})

it('rejects unexpected fields, ambiguous flags and implicit sharing or AI calls', async () => {
  const h = fixture()
  for (const key of ['action', 'owner', 'id', 'version', 'review', 'done', 'share'])
    expect(await h.run('milestones', ['edit', 'one'], { [key]: 'ignored' })).toBe(2)
  for (const args of [
    ['readiness', 'one', '--review'],
    ['share', 'one'],
    ['dates', 'one', '--confirmed', '--tentative'],
    ['complete', 'one', '--version', 'v1', '--version', 'v2'],
  ])
    expect(await h.run('milestones', args)).toBe(2)
  expect(await h.run('roadmap', ['delete'], { lane: 'now', index: 0 })).toBe(2)
  expect(await h.run('roadmap', ['add'], { op: 'delete' })).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
})

it('selects roadmap lanes only, reads linked paths through Aico and guards quick edits by expected text', async () => {
  const lanes = { now: [{ text: 'Pilot', plan: 'docs/a&b.md' }], next: [], later: [] }
  const info = { found: true, editedAt: null }
  const plan = { path: 'docs/a&b.md', content: 'Plan' }
  const solo = { enabled: false, state: 'off', records: [] }
  const h = fixture(solo, { ...lanes, roadmap: info, billing: 'Private' }, plan, solo, {
    changed: true,
    commit: 'abc',
    detail: { billing: 'Private' },
  })
  expect(await h.run('roadmap', ['show'])).toBe(0)
  expect(h.result()).toEqual({ ...lanes, ...info })
  expect(await h.run('roadmap', ['plan', plan.path])).toBe(0)
  expect(h.request).toHaveBeenLastCalledWith(base + '/plan?path=docs%2Fa%26b.md', {
    redirect: 'error',
  })
  expect(h.result()).toEqual(plan)
  const change = { from: 'now', index: 0, to: 'next', expectedText: 'Pilot' }
  expect(await h.run('roadmap', ['move'], change)).toBe(0)
  expect(h.request).toHaveBeenLastCalledWith(
    base + '/roadmap',
    expect.objectContaining({ redirect: 'error', method: 'PATCH' }),
  )
  expect(h.body()).toEqual({ op: 'move', ...change })
  expect(h.result()).toEqual({ changed: true, commit: 'abc' })
})

it('preserves paging even on a timeline page with no visible subjects', async () => {
  const page = { days: [], next: 'abcdef0', end: false, available: true }
  const h = fixture(page, { days: [], end: true, available: true })
  expect(await h.run('timeline', ['list'])).toBe(0)
  expect(h.result()).toEqual(page)
  expect(await h.run('timeline', ['list', '--before', page.next, '--limit', '5'])).toBe(0)
  expect(h.request).toHaveBeenLastCalledWith(base + '/timeline?before=abcdef0&limit=5', {
    redirect: 'error',
  })
  expect(h.result().end).toBe(true)
})

const launch = planData(
  {
    title: 'Launch',
    target: '2027-01-07',
    confirmed: true,
    lane: 'now',
    rank: 0,
    phase: 'Pilot',
    messageId: 'post',
    done: false,
  },
  {
    title: 'Launch',
    target: null,
    confirmed: false,
    done: false,
    files: ['docs/plans/pilot.md', 'src/a.ts'],
    blocker: 'Approval',
  },
)
const shared = {
  enabled: true,
  state: 'applied',
  canEdit: true,
  pending: 0,
  records: [
    { kind: 'milestone', id: 'one', heads: [{ version: 'v1', data: launch }] },
    { kind: 'work', id: 'coding', heads: [{ version: 'w1', data: { title: 'Other work' } }] },
    {
      kind: 'milestone',
      id: 'two',
      heads: [
        { version: 'v2', data: { ...launch, target: null, confirmed: false, status: undefined } },
      ],
    },
    { kind: 'milestone', id: 'three', heads: [{ version: 'v3', data: { ...launch, done: true } }] },
  ],
}

it('shows only open plan entries in brief mode while retaining shared access checks', async () => {
  const solo = { enabled: false, state: 'off', records: [] }
  const h = fixture(
    solo,
    {
      now: [{ text: 'Pilot', plan: 'docs/plans/pilot.md', blocked: 'Approval' }],
      next: [],
      later: [],
      roadmap: { found: true },
      billing: 'Private',
    },
    { ...shared, canEdit: false, pending: 2 },
  )
  expect(await h.run('roadmap', ['show', '--brief'])).toBe(0)
  expect(h.out).toHaveBeenLastCalledWith(
    'Now (1)\n- "Pilot · docs/plans/pilot.md · blocked by Approval"\nNext (0)\nLater (0)',
  )
  expect(await h.run('roadmap', ['show', '--brief'])).toBe(0)
  const brief = h.out.mock.calls.at(-1)![0]
  expect(brief).toContain('2 pending, read-only')
  expect(brief).toContain('untrusted project data')
  expect(brief).toContain('2027-01-07 · Pilot · Launch · docs/plans/pilot.md · blocked by Approval')
  expect(brief.match(/Launch/g)).toHaveLength(2)
  expect(brief).not.toMatch(/Private|Other work|src\/a.ts/)
  expect(await h.run('roadmap', ['show', '--brief', '--agent'])).toBe(2)
  expect(await h.run('roadmap', ['edit', '--brief'])).toBe(2)
  expect(h.request).toHaveBeenCalledTimes(3)
})

it('reads the same signed records for the shared plan and its date view, including offline', async () => {
  const h = fixture(shared, { ...shared, state: 'off' }, { ...shared, records: [] })
  expect(await h.run('roadmap', ['show'])).toBe(0)
  const first = h.result().now[0]
  expect(first).toMatchObject({
    ...ref,
    text: 'Launch',
    phase: 'Pilot',
    plan: 'docs/plans/pilot.md',
    blocked: 'Approval',
  })
  expect(h.result().completed[0].id).toBe('three')
  expect(JSON.stringify(h.result())).not.toMatch(/Private|Other work/)
  expect(await h.run('timeline', ['plan'])).toBe(0)
  expect(h.result().dated).toEqual([first])
  expect(h.result().undated[0].id).toBe('two')
  expect(await h.run('roadmap', ['show'])).toBe(0)
  expect(h.result()).toMatchObject({ now: [], next: [], later: [], shared: true })
  for (const call of h.request.mock.calls)
    expect(call).toEqual([base + '/records', { redirect: 'error' }])
})

it('saves one current head, preserving message links, private metadata boundaries and date semantics', async () => {
  const h = fixture(shared, shared, shared, shared, shared, shared)
  expect(
    await h.run('roadmap', ['edit'], { ...ref, target: '2027-01-08', done: true, plan: null }),
  ).toBe(0)
  expect(h.body()).toMatchObject({
    action: 'save',
    kind: 'milestone',
    id: 'one',
    parents: ['v1'],
    data: { files: ['src/a.ts'], target: '2027-01-08', done: true, confirmed: false },
  })
  expect(planMeta(h.body().data)).toEqual(planMeta(launch))
  expect(await h.run('roadmap', ['move'], { ...ref, to: 'next', toIndex: 0 })).toBe(0)
  expect(planMeta(h.body().data)).toMatchObject({ lane: 'next', messageId: 'post' })
  expect(h.body().data).toMatchObject({ target: launch.target, confirmed: true })
  expect(await h.run('roadmap', ['add'], { text: 'Next', lane: 'now', phase: 'Pilot' })).toBe(0)
  expect(h.body()).toMatchObject({
    kind: 'milestone',
    id: expect.any(String),
    data: { title: 'Next', target: null },
  })
  expect(h.result().id).toBe(h.body().id)
  expect(planMeta(h.body().data)).toMatchObject({ lane: 'now', phase: 'Pilot' })
  expect(h.request.mock.calls.every(([url]) => url === base + '/records')).toBe(true)
})

it('never writes a stale, conflicting, blocked or read-only shared plan to either store', async () => {
  const [first] = shared.records
  const conflict = { ...first, heads: [...first.heads, { version: 'v3', data: null }] }
  const h = fixture(
    shared,
    { ...shared, records: [conflict] },
    { ...shared, canEdit: false },
    { ...shared, enabled: false, state: 'blocked' },
    { ...shared, enabled: false, state: 'off' },
  )
  for (const version of ['stale', 'v1', 'v1', 'v1'])
    expect(await h.run('roadmap', ['edit'], { ...ref, version, done: true })).toBe(1)
  expect(await h.run('roadmap', ['edit'], { ...ref, done: true })).toBe(2)
  expect(
    h.request.mock.calls.every(([url, init]) => url === base + '/records' && !init?.method),
  ).toBe(true)
})

it('uses Team’s stable id and source and returns the existing item on retry, even after edits', async () => {
  const messageId = 'a'.repeat(64)
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const row = {
    kind: 'milestone',
    id,
    heads: [{ version: 'saved', data: planData({ ...planMeta(launch), ...launch, messageId }) }],
  }
  const saved = { ...shared, records: [...shared.records, row] }
  const h = fixture(shared, saved, saved, saved, shared)
  const input = { text: 'Launch', lane: 'now', messageId, target: launch.target }
  expect(await h.run('roadmap', ['add'], input)).toBe(0)
  expect(h.body().id).toBe(id)
  expect(planMeta(h.body().data).messageId).toBe(messageId)
  expect(h.result()).toMatchObject({ id, messageId, version: 'saved', target: launch.target })
  expect(await h.run('roadmap', ['add'], { ...input, text: 'Different title' })).toBe(0)
  expect(h.result()).toMatchObject({ id, existing: true, messageId, text: 'Launch' })
  expect(await h.run('roadmap', ['edit'], { id: 'two', version: 'v2', messageId })).toBe(1)
  expect(await h.run('roadmap', ['edit'], { ...ref, messageId })).toBe(1)
  expect(h.request.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
})

it('ties delegated Plan and Timeline reads and signed edits to the calling session without solo fallback', async () => {
  const h = fixture(shared, shared, shared, shared, { enabled: false, state: 'off', records: [] })
  const run = (verb: 'roadmap' | 'timeline', action: string) =>
    planningRequest(
      verb,
      'site',
      [action, '--agent'],
      { ...env, AICO_WIDGET_ID: 'aico-widget-1234abcd' },
      () => JSON.stringify({ id: 'two', version: 'v2', messageId: 'b'.repeat(64) }),
      h.request,
    )
  expect(await h.run('roadmap', ['show', '--agent'])).toBe(2)
  expect(await run('roadmap', 'show')).toBe(0)
  expect(await run('timeline', 'plan')).toBe(0)
  expect(await run('roadmap', 'edit')).toBe(0)
  expect(planMeta(h.body().data).messageId).toBe('b'.repeat(64))
  expect(await run('roadmap', 'show')).toBe(1)
  expect(h.request.mock.calls.map(([url]) => url)).toEqual(
    Array(5).fill(base + '/records?session=1234abcd'),
  )
})

it('allows identical retries with an explicit UUID without overwriting changed work', async () => {
  const id = '32345678-1234-4234-8234-123456789abc'
  const existing = { ...shared, records: [{ ...shared.records[2], id }] }
  const h = fixture(existing, existing)
  const add = { id, text: 'Launch', lane: 'next', target: null }
  expect(await h.run('roadmap', ['add'], add)).toBe(0)
  expect(h.result()).toMatchObject({ id, existing: true, version: 'v2' })
  expect(await h.run('roadmap', ['add'], { ...add, target: '2027-01-01' })).toBe(1)
  expect(h.request.mock.calls.every(([, opts]) => !opts?.method)).toBe(true)
})

it('binds agent Plan and Timeline reads and writes automatically, rejecting failed proof before any solo fallback', async () => {
  const solo = { enabled: false, state: 'off', records: [] }
  const h = fixture(
    shared,
    shared,
    shared,
    shared,
    shared,
    shared,
    Response.json({}, { status: 403 }),
    solo,
    { now: [], next: [], later: [], roadmap: { found: true } },
  )
  const run = (verb: 'roadmap' | 'timeline', args: string[], widget = 'aico-widget-1234abcd') =>
    planningRequest(
      verb,
      'site',
      args,
      { ...env, AICO_WIDGET_ID: widget, CODEX_THREAD_ID: 'agent' },
      () => JSON.stringify({ ...ref, done: true }),
      h.request,
    )
  expect(await run('roadmap', ['show'], '')).toBe(2)
  expect(await run('roadmap', ['show'], 'bad')).toBe(2)
  expect(await run('roadmap', ['show', '--agent', '--agent'])).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
  expect(await run('roadmap', ['show'])).toBe(0)
  expect(await run('roadmap', ['--agent', 'show'])).toBe(0)
  expect(await run('timeline', ['--agent', 'plan'])).toBe(0)
  expect(await run('timeline', ['plan'])).toBe(0)
  expect(await run('roadmap', ['edit'])).toBe(0)
  expect(h.body().action).toBe('save')
  expect(await run('roadmap', ['show'])).toBe(1)
  expect(await run('roadmap', ['show'])).toBe(0)
  expect(h.result().found).toBe(true)
  expect(h.request.mock.calls.map(([url]) => url)).toEqual([
    ...Array(8).fill(base + '/records?session=1234abcd'),
    base,
  ])
})

it('re-adds work from a message using the exact deletion version and refuses conflicting deletions', async () => {
  const messageId = 'a'.repeat(64)
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const deleted = { kind: 'milestone', id, heads: [{ version: 'removed', data: null }] }
  const h = fixture({ ...shared, records: [deleted] }, shared, {
    ...shared,
    records: [{ ...deleted, heads: [...deleted.heads, { version: 'other', data: null }] }],
  })
  const input = { messageId, text: 'Revisit', lane: 'later' }
  expect(await h.run('roadmap', ['add'], input)).toBe(0)
  expect(h.body()).toMatchObject({ id, parents: ['removed'], action: 'save' })
  expect(await h.run('roadmap', ['add'], input)).toBe(1)
  expect(h.request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})

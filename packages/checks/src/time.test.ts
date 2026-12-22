import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTasksDb, Registry } from '@aico/tasks'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { main } from './main'
import { timeRequest } from './time'

const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
const base = 'http://127.0.0.1:4040/api/time/projects/site'
const at = (minute: number) => Date.UTC(2026, 11, 17, 18, minute)
const iso = (minute: number) => new Date(at(minute)).toISOString()
const alex = 'alex@example.com'
const sam = 'sam@example.com'
const entry = (id: string, start: number, end: number, user_email = alex) => ({
  id,
  project_id: 'site',
  user_email,
  started_at: iso(start),
  ended_at: iso(end),
  raw_minutes: end - start,
  source: 'auto',
  source_ref: id,
  note: 'Reviewed the release.',
  status: 'draft',
  billable: false,
  locked: false,
  pending: false,
  flagged: false,
  revision: 'a1',
})
const row = { ...entry('one', 0, 10), pending: true, rate_cents: 100, invoice_id: 'hidden' }
const flagged = {
  ...entry('two', 10, 15),
  flagged: true,
  review: { state: 'review', reason: 'Check', evidence: ['A screenshot'] },
}
const snapshot = {
  project_id: 'site',
  from: iso(0),
  to: iso(60),
  idle_min: 5,
  entries: [row, flagged],
  activity: [],
}

function fixture(...responses: unknown[]) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const request = vi.fn<typeof fetch>()
  for (const response of responses)
    request.mockResolvedValueOnce(response instanceof Response ? response : Response.json(response))
  return {
    out,
    err,
    request,
    run: (args: string[], input = '', project = 'site') =>
      timeRequest(project, args, env, () => input, request),
    result: () => JSON.parse(out.mock.calls.at(-1)![0]),
    body: () => JSON.parse(String(request.mock.calls.at(-1)![1]?.body)),
  }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('routes through the local registered project and masks sensitive text while preserving revision keys', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aico-time-tools-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const local = { ...env, AICO_TASKS_DB: join(home, 'tasks.db') }
  const db = openTasksDb(local.AICO_TASKS_DB)
  new Registry(db).register({ id: 'site', root: join(home, 'site') })
  db.close()
  const revision = 'abc12345'.repeat(8)
  const h = fixture({
    ...snapshot,
    entries: [
      {
        ...row,
        note: 'token: syntheticValue',
        source_ref: 'private_key: syntheticValue',
        revision,
      },
    ],
  })
  vi.stubGlobal('fetch', h.request)
  expect(await main(['time', '--help'], {})).toBe(0)
  expect(h.out.mock.calls[0][0]).toContain('time audit')
  expect(await main(['time', 'list'], { ...local, AICO_PROJECT_ID: 'unknown' })).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
  expect(await main(['time', 'show', 'one'], { ...local, AICO_PROJECT_ID: 'site' })).toBe(0)
  expect(h.request).toHaveBeenCalledWith(base + '/audit?entry=one', { redirect: 'error' })
  expect(h.result().revision).toEqual(revision)
  expect(h.out.mock.calls.at(-1)?.[0]).not.toContain('syntheticValue')
})

it('reads only the project audit and limits private evidence to show', async () => {
  const h = fixture(snapshot, snapshot, snapshot)
  expect(await h.run(['list', '--from', '2026-12-17', '--to', '2026-12-17', '--pending'])).toBe(0)
  expect(h.request).toHaveBeenCalledWith(base + '/audit?from=2026-12-17&to=2026-12-17', {
    redirect: 'error',
  })
  expect(h.result().entries).toMatchObject([{ id: 'one', pending: true, revision: 'a1' }])
  expect(h.out.mock.calls[0][0]).not.toMatch(/invoice_id|rate_cents/)
  expect(await h.run(['list', '--flagged'])).toBe(0)
  expect(h.result().entries).toMatchObject([{ id: 'two', flagged: true }])
  expect(h.out.mock.calls.at(-1)?.[0]).not.toContain('A screenshot')
  expect(await h.run(['show', 'two'])).toBe(0)
  expect(h.request).toHaveBeenLastCalledWith(base + '/audit?entry=two', { redirect: 'error' })
  expect(h.result()).toMatchObject({ id: 'two', review: { evidence: ['A screenshot'] } })
  expect(h.out.mock.calls.at(-1)?.[0]).not.toContain('one')
})

it('shows the actual owner decision separately from draft eligibility and keeps changes as context after clock tracking starts', async () => {
  const resolution = { action: 'omit', recorded_minutes: 15, minutes: 0 }
  const data = {
    ...snapshot,
    clock_from: at(15),
    entries: [
      {
        ...row,
        billable: true,
        pending: false,
        resolution: { ...resolution, reason: 'private explanation' },
      },
    ],
    activity: [14, 15].map((m) => ({
      at: at(m),
      user_email: alex,
      kind: 'git_commit',
      session_id: null,
    })),
  }
  const h = fixture(data, data)
  expect(await h.run(['show', 'one'])).toBe(0)
  expect(h.result().resolution).toEqual(resolution)
  expect(await h.run(['audit', '--events'])).toBe(0)
  expect(h.result().entries[0]).toMatchObject({ billable: true, resolution })
  expect(h.result().activity).toEqual(data.activity)
  expect(h.result().gaps).toMatchObject([{ first: iso(14), events: 1 }])
})

it('keeps an offset-defined local day distinct from a UTC day and includes nonbillable drafts outside review', async () => {
  const draft = { ...entry('draft', 4, 7), source: 'agent', billable: false, pending: false }
  const state = { ...snapshot, entries: [draft] }
  const h = fixture(state, state, state)
  const from = '2026-12-17T00:00:00-05:00'
  const to = '2026-12-17T23:59:59.999-05:00'
  expect(await h.run(['audit', '--from', from, '--to', to])).toBe(0)
  const url = new URL(String(h.request.mock.calls[0][0]))
  expect(url.searchParams.get('from')).toBe(from)
  expect(url.searchParams.get('to')).toBe(to)
  expect(new Date(from).toISOString()).toBe('2026-12-17T05:00:00.000Z')
  expect(new Date(to).toISOString()).toBe('2026-12-18T04:59:59.999Z')
  expect(h.result()).toMatchObject({ pending: [], drafts: ['draft'] })
  expect(await h.run(['list', '--from', '2026-12-17', '--to', '2026-12-17'])).toBe(0)
  expect(h.request).toHaveBeenLastCalledWith(base + '/audit?from=2026-12-17&to=2026-12-17', {
    redirect: 'error',
  })
  expect(h.result().entries).toMatchObject([{ id: 'draft', status: 'draft', billable: false }])
  expect(await h.run(['list', '--from', '2028-02-29T00:00+04:00'])).toBe(0)
  expect(String(h.request.mock.calls[2][0])).toContain('%2B04')
  for (const bad of [
    '2026-02-29T00:00-05:00',
    '2026-12-17T24:00Z',
    '2026-12-17T12:00+33:00',
    '2026-12-17T12:00',
  ]) {
    expect(await h.run(['list', '--from', bad])).toBe(2)
  }
  expect(h.request).toHaveBeenCalledTimes(3)
})

it('finds nested overlaps, separates people, ignores passive visibility and groups uncovered events by the project idle setting', async () => {
  const signal = (minute: number, user_email = alex, kind = 'ws_input') => ({
    at: at(minute),
    user_email,
    kind,
    session_id: 's',
    private: 'omit',
  })
  const data = {
    ...snapshot,
    entries: [
      flagged,
      entry('peer', 0, 9, sam),
      entry('inner', 3, 7),
      row,
      entry('contained', 5, 8),
      { ...entry('total', 17, 29), work_range: { from: '2026-12-16', to: '2026-12-17' } },
      entry('point', 18, 18),
    ],
    activity: [
      signal(19),
      signal(1),
      signal(15),
      signal(17),
      signal(17, sam),
      signal(18),
      signal(21, alex, 'chat_send'),
      signal(27),
      signal(22, alex, 'ws_visible'),
      signal(61),
      signal(7, alex.toUpperCase()),
    ],
  }
  const h = fixture(data, data)
  expect(await h.run(['audit'])).toBe(0)
  expect(h.request).toHaveBeenCalledWith(base + '/audit', { redirect: 'error' })
  expect(h.result()).toMatchObject({
    overlaps: [
      { ids: ['one', 'inner'], from: iso(3), to: iso(7) },
      { ids: ['one', 'contained'], from: iso(5), to: iso(8) },
      { ids: ['inner', 'contained'], from: iso(5), to: iso(7) },
    ],
    gaps: [
      { user_email: alex, first: iso(17), last: iso(17), events: 1 },
      { first: iso(19), last: iso(21), events: 2, kinds: ['ws_input', 'chat_send'] },
      { first: iso(27), events: 1 },
      { user_email: sam, first: iso(17), events: 1 },
    ],
    date_totals: ['total'],
    pending: ['one'],
    flagged: ['two'],
    local_events: 9,
  })
  expect(h.result()).not.toHaveProperty('activity')
  expect(await h.run(['audit', '--events'])).toBe(0)
  expect(h.result().activity[0]).toEqual({
    at: at(19),
    kind: 'ws_input',
    session_id: 's',
    user_email: alex,
  })
})

it('groups clocks and signals by project aliases only when supplied, preserving source addresses', async () => {
  const alias = 'alias@example.com'
  const alternate = 'alternate@example.com'
  const data = {
    ...snapshot,
    entries: [row, entry('other', 7, 12, alias), entry('peer', 6, 8, sam)],
    activity: [
      { at: at(4), user_email: alternate.toUpperCase(), kind: 'chat_send' },
      { at: at(11), user_email: alex, kind: 'ws_input' },
      { at: at(11), user_email: sam, kind: 'ws_input' },
    ],
  }
  const h = fixture({ ...data, aliases: { [alias]: alex, [alternate]: alex } }, data)
  expect(await h.run(['audit', '--events'])).toBe(0)
  expect(h.result()).toMatchObject({
    overlaps: [{ ids: ['one', 'other'], from: iso(7), to: iso(10) }],
    gaps: [{ user_email: sam, first: iso(11), events: 1 }],
    activity: data.activity,
  })
  expect(h.result().entries[1].user_email).toBe(alias)
  expect(h.result()).not.toHaveProperty('aliases')
  expect(await h.run(['audit'])).toBe(0)
  expect(h.result().overlaps).toEqual([])
  expect(h.result().gaps).toHaveLength(3)
})

it('distinguishes an inactive reconnect and a closed period from an invoice lock', async () => {
  const state = {
    ...snapshot,
    entries: [
      { ...row, inactive: true, pending: false },
      { ...flagged, frozen: true, flagged: false },
    ],
  }
  const h = fixture(state, state)
  expect(await h.run(['list'])).toBe(0)
  expect(h.result().entries).toMatchObject([
    { id: 'one', inactive: true, locked: false },
    { id: 'two', frozen: true, locked: false },
  ])
  expect(await h.run(['show', 'two'])).toBe(0)
  expect(h.result()).toMatchObject({ frozen: true, locked: false })
})

it('patches only the ordinary work note using its exact revision and never retries a conflict', async () => {
  const h = fixture(
    { ...row, note: 'Adjusted', revision: 'a2' },
    Response.json({ detail: 'private message' }, { status: 409 }),
  )
  const args = ['note', 'one', '--revision', 'a1']
  expect(await h.run(args, 'Adjusted\n')).toBe(0)
  expect(h.result()).toEqual({ id: 'one', revision: 'a2', note: 'Adjusted' })
  expect(h.request).toHaveBeenLastCalledWith(
    base + '/entries/one/note',
    expect.objectContaining({ method: 'PATCH', redirect: 'error' }),
  )
  expect(h.body()).toEqual({ note: 'Adjusted', revision: 'a1' })
  expect(await h.run(args, 'Again')).toBe(1)
  expect(h.err.mock.calls.at(-1)?.[0]).toContain('time show ID')
  expect(h.err.mock.calls.at(-1)?.[0]).not.toContain('private message')
  expect(h.request).toHaveBeenCalledTimes(2)
})

const log = ['log', '--ref', 'test-a', '--start', '2026-12-17T13:00:00-05:00', '--minutes', '10']
it('prepares a requested period without issuing, sending or returning private statement details', async () => {
  const cycle = { from: '2026-12-12', to: '2027-01-11', first: '2026-11-12' }
  const h = fixture(
    { cycle, is_owner: true },
    { updated: 1 },
    {
      ok: true,
      invoice: { client: 'hidden' },
      workReview: {
        pendingMinutes: 0,
        flaggedMinutes: 15,
        flags: [{ id: 'one', reason: 'private' }],
      },
    },
  )
  expect(await h.run(['prepare', '--send'])).toBe(2)
  expect(await h.run(['prepare', '--previous'])).toBe(0)
  expect(h.request.mock.calls.map(([url]) => url)).toEqual([
    base + '?cycle=-1&refresh=0',
    base + '/suggest-work',
    base + '/invoices/preview',
  ])
  expect(h.body()).toEqual({ range_start: cycle.from, range_end: cycle.to, monthly: true })
  expect(h.result()).toEqual({
    from: cycle.from,
    to: cycle.to,
    pending_minutes: 0,
    flagged_minutes: 15,
    flagged: ['one'],
    summary_pending: false,
    blocked: true,
    waiting_for_sync: false,
  })
})

it('reports outcomes for the current session without accepting an agent clock or a different session', async () => {
  const args = ['outcome', '--title', 'Directory', '--ref', 'search', '--uncertain']
  const summary = 'Improved search for visitors.'
  const h = fixture({ saved: true, duplicate: false })
  const local = { ...env, AICO_WIDGET_ID: 'aico-widget-abcdef12' }
  expect(await h.run(args, summary)).toBe(2)
  for (const flag of ['--minutes', '--session', '--start']) {
    expect(
      await timeRequest('site', [...args, flag, '12345678'], local, () => summary, h.request),
    ).toBe(2)
  }
  expect(h.request).not.toHaveBeenCalled()
  expect(await timeRequest('site', args, local, () => summary, h.request)).toBe(0)
  expect(h.request.mock.calls[0][0]).toBe(base + '/outcomes')
  expect(h.body()).toEqual({
    session: 'abcdef12',
    summary,
    title: 'Directory',
    ref: 'search',
    uncertain: true,
  })
  expect(h.result()).toEqual({ saved: true, duplicate: false })
})

it('submits only a nonbillable agent draft and checks the existing reference against the whole request', async () => {
  const item = { ...row, source: 'agent', source_ref: 'test-a' }
  const h = fixture(item, item, item, { ...item, billable: true })
  for (let i = 0; i < 2; i++) {
    expect(await h.run(log, item.note)).toBe(0)
    expect(h.request).toHaveBeenLastCalledWith(
      base + '/entries',
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    )
    expect(h.body()).toEqual({
      source: 'agent',
      started_at: iso(0),
      raw_minutes: 10,
      source_ref: 'test-a',
      status: 'draft',
      billable: false,
      note: item.note,
    })
    expect(h.result()).toEqual({ id: 'one', ...h.body() })
  }
  expect(await h.run(log, 'Other work.')).toBe(1)
  expect(await h.run(log, item.note)).toBe(1)
  expect(h.out).toHaveBeenCalledTimes(2)
})

it('fails closed on unscoped entries, access denial and unavailable service without exposing raw errors', async () => {
  const h = fixture(
    { ...snapshot, entries: [{ ...row, project_id: 'other' }] },
    Response.json({ detail: 'private message' }, { status: 403 }),
  )
  expect(await h.run(['list'])).toBe(1)
  expect(await h.run(['show', 'one'])).toBe(1)
  h.request.mockRejectedValueOnce(new Error('private message'))
  expect(await h.run(['audit'])).toBe(1)
  expect(h.err.mock.calls.flat().join()).not.toContain('private message')
  expect(h.out).not.toHaveBeenCalled()
})

it('rejects invalid inputs before any request', async () => {
  const h = fixture()
  for (const args of [
    ['list', '--from', '2026-02-30'],
    ['list', '--events'],
    ['audit', '--pending'],
    ['list', '--flagged', '--pending'],
    ['audit', '--from', '2026-01-01T10:00'],
    ['show', '../x'],
    ['note', '..', '--revision', 'one'],
    ['note', 'id'],
    ['note', 'id', '--revision', 'r', '--approve'],
    ['invoice'],
    ['delete', 'one'],
    [...log, '--billable'],
    [...log, '--minutes', '1'],
    [...log.slice(0, -1), '0'],
    [...log.slice(0, -1), '1441'],
    ['log', '--ref', 'manual-range:x', '--start', iso(0), '--minutes', '10'],
  ])
    expect(await h.run(args, 'Fixture note')).toBe(2)
  expect(await h.run(log, '')).toBe(2)
  expect(await h.run(['note', 'id', '--revision', 'r'], ' '.repeat(6))).toBe(2)
  expect(await h.run(['list'], '', '../site')).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
})

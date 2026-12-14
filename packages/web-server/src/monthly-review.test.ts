import type { ask } from '@aico/agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { resolveTime } from './billing-reconciliation'
import { type TimeEntryRow, WebStore } from './db'
import {
  draftReviews,
  preferences,
  publicTextPolicy,
  saveWork,
  type WorkDrafter,
  writeOutcomes,
} from './invoice-work'
import { monthlyReview, reviewMonthlyWork } from './monthly-review'

vi.mock('./billing-prompt', () => ({ billingPrompt: (slug: string) => slug }))

const title = 'Directory and search'
const search = 'Checked searches by location.'
const map = 'Checked map results.'
const brief = 'Verified local search and map results.'
const answer = (description: string, index = 0) => ({ index, kind: 'outcome', title, description })

function sample() {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  onTestFinished(() => store.close())
  const project = { id: 'cedar', rootPath: null }
  const period = '2026-12-12'
  const userEmail = 'owner@example.test'
  store.upsertProjectSettings(project.id, { billingEnabled: true })
  const rules = publicTextPolicy({ list: () => [] }, store, project.id)
  const drafts = (rows: TimeEntryRow[]) =>
    draftReviews(store, project, rows, rules, preferences(store, project.id))
  const read = (rows: TimeEntryRow[]) => monthlyReview(store, rows, drafts(rows), rules, period)
  const run = (
    rows: TimeEntryRow[],
    reviewer: WorkDrafter,
    grouper: WorkDrafter = async () => {
      throw new Error('Unexpected request for a grouped summary')
    },
  ) => reviewMonthlyWork(store, project, rows, drafts(rows), rules, period, reviewer, grouper)
  function block(hour: number, detail: string, billableMinutes = 15) {
    const at = Date.UTC(2026, 11, 13, hour)
    const activity = store.recordTimeActivity({
      projectId: project.id,
      userEmail,
      sessionId: 'directory',
      kind: 'ws_input',
      at,
      metaJson: JSON.stringify({ workNotes: [detail] }),
    })
    const rawMinutes = billableMinutes ? 12 : 1
    const row = store.createTimeEntry({
      projectId: project.id,
      userEmail,
      startedAt: new Date(at).toISOString(),
      endedAt: new Date(at + rawMinutes * 60_000).toISOString(),
      rawMinutes,
      billableMinutes,
      source: 'auto',
      sourceRef: 'clock:' + activity.id,
      note: 'Personal reminder',
    })
    const addNote = (note: string) =>
      store.recordWorkNotes('journal', 1, new Map([[activity.id, [detail, note]]]), activity.id)
    return { row, addNote }
  }
  return { store, rules, block, drafts, run, read }
}

it('keeps each reviewed detail behind the monthly brief and rechecks a changed selection', async () => {
  const { block, run, read, store } = sample()
  const rows = [block(13, search).row, block(14, map).row, block(15, map).row]
  const before = store.listTimeEntries()
  const reviewer = vi.fn(async () => ({ items: [answer(search), answer(map, 1), answer(map, 2)] }))
  const grouper = vi.fn(async () => ({ items: [answer(brief)] }))
  await run(rows, reviewer, grouper)
  const { status, work } = read(rows)
  expect(status).toMatchObject({ reviewedMinutes: 45, pendingMinutes: 0, flaggedMinutes: 0 })
  expect(work[rows[0].id]).toEqual({ title, description: search, brief })
  expect(work[rows[1].id]).toEqual({ title, description: map, brief })
  await run(rows, reviewer, grouper)
  expect(grouper).toHaveBeenCalledTimes(1)

  // The two distinct descriptions stay the same, but the underlying entries changed.
  const subset = rows.slice(0, 2)
  expect(read(subset).status).toMatchObject({ pendingMinutes: 30, reviewedMinutes: 0 })
  await run(subset, reviewer, grouper)
  expect(reviewer).toHaveBeenCalledTimes(1)
  expect(grouper).toHaveBeenCalledTimes(2)
  expect(read(subset).status.reviewedMinutes).toBe(30)
  expect(store.listTimeEntries()).toEqual(before)
})

it('invalidates the reviewed wording when a late session note arrives', async () => {
  const { block, run, read } = sample()
  const { row, addNote } = block(13, search)
  await run([row], async () => ({ items: [answer(search)] }))
  expect(read([row]).status.reviewedMinutes).toBe(15)
  addNote(map)
  expect(read([row]).status).toMatchObject({ reviewedMinutes: 0, pendingMinutes: 15 })
  expect(read([row]).work[row.id].brief).toBeUndefined()
  await run([row], async ([lines]) => {
    expect(lines).toEqual(expect.arrayContaining([search, map]))
    expect(lines.join(' ')).not.toContain('Personal reminder')
    return { items: [answer(brief)] }
  })
  expect(read([row]).work[row.id].brief).toBe(brief)
})

it('reviews evidence from a later block covered by the same quarter without adding time', async () => {
  const { block, run, read, store } = sample()
  const paid = block(13, search)
  const covered = block(14, map, 0)
  const rows = [covered.row, paid.row]
  const before = store.listTimeEntries()
  await run(rows, async (batch) => {
    expect(batch).toHaveLength(1)
    expect(batch[0]).toEqual(expect.arrayContaining([search, map]))
    return { items: [{ ...answer(brief), minutes: 500, status: 'approved' }] }
  })
  expect(read(rows).status).toMatchObject({ reviewedMinutes: 15, pendingMinutes: 0 })
  expect(Object.keys(read(rows).work)).toEqual([paid.row.id])
  covered.addNote('Reviewed missing listings.')
  expect(read(rows).status).toMatchObject({ reviewedMinutes: 0, pendingMinutes: 15 })
  expect(store.listTimeEntries()).toEqual(before)
})

it('flags conflicting evidence and leaves duplicate, invalid and unsafe answers unsigned', async () => {
  const { block, run, read, store } = sample()
  const rows = [13, 14, 15, 16, 17].map((hour) => block(hour, search).row)
  const before = store.listTimeEntries()
  await run(rows, async () => ({
    items: [
      { index: 0, kind: 'unrelated' },
      { index: 1, kind: 'uncertain' },
      answer(search, 2),
      answer(map, 2),
      answer('Contact owner@example.test.', 3),
      { ...answer(search, 4), kind: 'approved' },
    ],
  }))
  const { status, work } = read(rows)
  expect(status).toMatchObject({ reviewedMinutes: 0, flaggedMinutes: 30, pendingMinutes: 45 })
  expect(status.flags.map((f) => f.id)).toEqual([rows[0].id, rows[1].id])
  expect(Object.values(work).every((item) => !item.brief)).toBe(true)
  expect(JSON.stringify(work)).not.toContain('owner@example.test')
  expect(store.listTimeEntries()).toEqual(before)
})

it('does not sign a group just because its individual descriptions passed review', async () => {
  const { block, run, read } = sample()
  const rows = [block(13, search).row, block(14, map).row]
  const reviewer = vi.fn(async () => ({ items: [answer(search), answer(map, 1)] }))
  await run(rows, reviewer, async () => ({ items: [answer('Charge $500 for the update.')] }))
  expect(read(rows).status).toMatchObject({ reviewedMinutes: 0, pendingMinutes: 30 })
  await run(rows, reviewer, async () => ({ items: [{ index: 0, kind: 'uncertain' }] }))
  expect(reviewer).toHaveBeenCalledTimes(1)
  const { work, status } = read(rows)
  expect(status).toMatchObject({ reviewedMinutes: 0, pendingMinutes: 0, flaggedMinutes: 30 })
  expect(status.flags.map((f) => f.id)).toEqual(rows.map((row) => row.id))
  expect(Object.values(work).every((item) => !item.brief)).toBe(true)
})

it('preserves owner wording when the reviewer proposes a different outcome', async () => {
  const { block, drafts, rules, store, run, read } = sample()
  const { row } = block(13, search)
  saveWork(store, row, rules, {
    state: 'ready',
    title,
    description: search,
    revision: drafts([row]).get(row.id)?.view.revision,
  })
  await run([row], async () => ({ items: [answer(map)] }))
  expect(read([row]).status).toMatchObject({ reviewedMinutes: 0, flaggedMinutes: 15 })
  expect(drafts([row]).get(row.id)?.view).toMatchObject({
    title,
    description: search,
    state: 'ready',
  })
})

it('tries all three hosted routes on failures but never shops for a different judgment', async () => {
  const run = vi.fn<typeof ask>()
  const reply = (model: string, items: unknown[]) => ({
    outcome: { kind: 'done' as const, model, text: '', data: { items } },
    tokens: { input: 1, output: 1 },
    wallMs: 1,
  })
  run
    .mockResolvedValueOnce({
      outcome: { kind: 'error', model: 'first', detail: 'unavailable' },
      tokens: { input: 0, output: 0 },
      wallMs: 1,
    })
    .mockResolvedValueOnce(reply('alternate', [answer(search)]))
    .mockResolvedValueOnce(reply('missing', []))
    .mockResolvedValueOnce(reply('first', [answer(brief)]))
    .mockResolvedValueOnce(reply('first', [{ index: 0, kind: 'uncertain' }]))
  expect((await writeOutcomes([[search]], '/tmp', 'review', run)).model).toBe('alternate')
  expect((await writeOutcomes([[title, map, search]], '/tmp', true, run)).model).toBe('first')
  expect((await writeOutcomes([['Mixed evidence']], '/tmp', 'review', run)).items).toEqual([
    { index: 0, kind: 'uncertain' },
  ])
  const [a, b, c, d, e] = run.mock.calls.map(([v]) => v.model)
  expect(a).not.toBe(b)
  expect(c).toBe(b)
  expect(d).not.toBe(c)
  expect(e).toBe(a)
  expect(run.mock.calls.every(([v]) => v.schemaInPrompt && !v.model.startsWith('local'))).toBe(true)
  run.mockResolvedValue(reply('missing', []))
  await expect(writeOutcomes([[map]], '/tmp', true, run)).rejects.toThrow(/review/)
  expect(new Set(run.mock.calls.slice(5).map(([r]) => r.model)).size).toBe(3)
  expect(
    run.mock.calls.slice(5).every(([r]) => r.codexSubscription && !r.model.startsWith('local')),
  ).toBe(true)
})

it('ignores passive activity in other projects when checking the active clock but preserves genuine conflicts', () => {
  const { store, block, drafts } = sample()
  const { row } = block(13, search)
  const event = {
    userEmail: row.user_email,
    projectId: 'another',
    at: Date.parse(row.started_at) + 1,
  }
  store.recordTimeActivity({ ...event, kind: 'ws_visible' })
  store.recordTimeActivity({ ...event, kind: 'git_commit' })
  expect(drafts([row]).get(row.id)?.mixed).toBe(false)
  store.recordTimeActivity({ ...event, kind: 'ws_input' })
  expect(drafts([row]).get(row.id)?.mixed).toBe(true)
})

it('uses a fallback for unsafe generated wording before saving, and stops on uncertainty', async () => {
  const { rules } = sample()
  const run = vi.fn<typeof ask>()
  for (const item of [answer('Contact owner@example.org.'), { kind: 'uncertain', index: 0 }]) {
    run.mockResolvedValueOnce({
      outcome: { kind: 'done', model: 'test', text: '', data: { items: [item] } },
      tokens: { input: 1, output: 1 },
      wallMs: 1,
    })
  }
  expect((await writeOutcomes([[map]], '/tmp', 'review', run, rules)).items[0].kind).toBe(
    'uncertain',
  )
  expect(run).toHaveBeenCalledTimes(2)
})

it('retains flags, attribution and good wording while retrying only the unusable entry', async () => {
  const { rules } = sample()
  const askModel = vi.fn<typeof ask>()
  const first = [
    { index: 0, kind: 'unrelated' },
    answer('Private owner@example.com', 1),
    answer(search, 2),
  ]
  for (const [model, items] of [
    ['primary', first],
    ['next', [answer(map)]],
  ] as const) {
    askModel.mockResolvedValueOnce({
      outcome: { kind: 'done', model, text: '', data: { items } },
      tokens: { input: 1, output: 1 },
      wallMs: 1,
    })
  }
  const result = await writeOutcomes(
    [['other project'], [map], [search]],
    '/tmp',
    'review',
    askModel,
    rules,
  )
  expect(askModel.mock.calls[1][0].question).toContain(map)
  expect(askModel.mock.calls[1][0].question).not.toContain(search)
  expect(result.items).toEqual([first[0], answer(map, 1), first[2]])
  expect(result.reviewers).toEqual({ 0: 'primary', 1: 'next', 2: 'primary' })
})

it('counts conflicting work in the draft without asking a model to resolve identities', async () => {
  const { block, store, read, run } = sample()
  const { row } = block(13, search)
  store.recordTimeActivity({
    projectId: 'other',
    userEmail: row.user_email,
    kind: 'ws_input',
    at: Date.parse(row.started_at) + 1,
  })
  const reviewer = vi.fn()
  await run([row], reviewer)
  expect(reviewer).not.toHaveBeenCalled()
  const { work, status } = read([row])
  expect(status).toMatchObject({ flaggedMinutes: 15, pendingMinutes: 0, reviewedMinutes: 0 })
  expect(work[row.id].title).toBe('Time under review')
})

it('folds a legacy author change into an intersecting paid block, never a nearby change or a second person', async () => {
  const { store, block, read, run } = sample()
  const owner = block(13, search).row
  const prior = 'prior@example.test'
  store.saveOwnerBilling('agreement:cedar', {
    owner: owner.user_email,
    priorAuthor: prior,
    trackingFrom: Date.parse(owner.ended_at) + 3600000,
  })
  function change(minute: number, userEmail = prior) {
    const at = Date.parse(owner.started_at) + minute * 60000
    const startedAt = new Date(at).toISOString()
    store.recordTimeActivity({
      projectId: 'cedar',
      userEmail,
      kind: 'git_commit',
      at,
      metaJson: JSON.stringify({ subject: map }),
    })
    return store.createTimeEntry({
      projectId: 'cedar',
      userEmail,
      startedAt,
      endedAt: startedAt,
      rawMinutes: 0,
      billableMinutes: 15,
      source: 'auto',
      sourceRef: 'change:' + minute,
    })
  }
  const same = change(9),
    nearby = change(13),
    other = change(10, 'other@example.test')
  const rows = [same, nearby, owner, other]
  const before = store.listTimeEntries()
  expect(read(rows).status).toMatchObject({
    pendingMinutes: 45,
    reconciled: [{ id: same.id, minutes: 15, action: 'covered' }],
  })
  await run(rows, async (batch) => {
    expect(batch).toHaveLength(3)
    expect(batch.find((lines) => lines.includes(search))).toContain(map)
    return { items: batch.map((_, i) => answer(brief, i)) }
  })
  expect(read(rows).status.reviewedMinutes).toBe(45)
  expect(read([{ ...owner, adjustment_min: 15 }, same]).status.reconciled).toEqual([])
  expect(read([{ ...owner, status: 'approved' }, same]).status.reconciled).toEqual([])
  // A separate review of the underlying session must not unmerge a change.
  const changed = [owner, same]
  store.saveOwnerBilling('work-check:cedar:' + owner.id, null)
  await run(changed, async () => ({ items: [{ index: 0, kind: 'uncertain' }] }))
  const flagged = read([owner, same]).status
  if (!flagged.flags.length) throw Error('Expected the owner block to be flagged')
  resolveTime(store, 'cedar', flagged, [{ id: owner.id, action: 'include' }], 15, Date.now())
  expect(read([owner, same]).status.reconciled.map((c) => c.action)).toEqual(['include', 'covered'])

  expect(store.listTimeEntries()).toEqual(before)
})

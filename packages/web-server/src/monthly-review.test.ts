import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ask } from '@aico/agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import policy from '../data/invoice-work.json' with { type: 'json' }
import { AutomaticBillingPaused, withAutomaticBilling } from './automatic-ai'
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
  ) => {
    const readWork = () => {
      const live = rows.flatMap(({ id }) => store.getTimeEntry(id) ?? [])
      return { rows: live, reviews: drafts(live) }
    }
    return reviewMonthlyWork(store, project, readWork, rules, period, reviewer, grouper)
  }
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
  return { project, period, store, rules, block, drafts, run, read }
}

it('uses the initial read for the first batch and rereads decisions after review', async () => {
  const { project, period, store, block, drafts, rules } = sample()
  const rows = [block(12, search).row]
  const read = vi.fn(() => ({ rows, reviews: drafts(rows) }))
  const reviewer = vi.fn(async () => {
    expect(read).toHaveBeenCalledTimes(1)
    return { items: [answer(search)] }
  })
  await reviewMonthlyWork(store, project, read, rules, period, reviewer)
  expect(reviewer).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(2)
  read.mockClear()
  await reviewMonthlyWork(store, project, read, rules, period, reviewer)
  expect(read).toHaveBeenCalledTimes(1)
  expect(reviewer).toHaveBeenCalledTimes(1)
})

it('classifies new evidence once and waits for a draft to write the period summary', async () => {
  const { project, period, store, block, drafts, rules } = sample()
  const rows = [block(12, search).row, block(13, map).row]
  const read = () => ({ rows, reviews: drafts(rows) })
  const reviewer = vi.fn(async () => ({ items: [answer(search), answer(map, 1)] }))
  const grouper = vi.fn(async () => ({ items: [answer(brief)] }))
  for (const summary of [false, false, true, true]) {
    await reviewMonthlyWork(store, project, read, rules, period, reviewer, grouper, summary)
    expect(reviewer).toHaveBeenCalledTimes(1)
    expect(grouper).toHaveBeenCalledTimes(summary ? 1 : 0)
  }
})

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

it('keeps several turns represented when a final report fills the evidence limit', () => {
  const { store, block, drafts } = sample()
  const { row } = block(13, 'Compared staffing scenarios for the directory.')
  for (const [index, lines] of [
    ['Reviewed renewal forms.'],
    ['Tested directory search.', 'Added a field.', 'Checked the results.'],
  ].entries()) {
    store.recordTimeActivity({
      projectId: row.project_id,
      userEmail: row.user_email,
      sessionId: 'directory',
      at: Date.parse(row.started_at) + (index + 1) * 60000,
      kind: 'ws_input',
      metaJson: JSON.stringify({ workNotes: lines }),
    })
  }
  expect(drafts([row]).get(row.id)?.view.evidence).toEqual([
    'Compared staffing scenarios for the directory.',
    'Reviewed renewal forms.',
    'Tested directory search.',
  ])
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

it('retries deferred work and batches only changed evidence after an automatic attempt', async () => {
  const { block, run } = sample()
  const dir = mkdtempSync(join(tmpdir(), 'billing-changed-work-'))
  onTestFinished(() => rmSync(dir, { recursive: true }))
  const first = block(13, search)
  const second = block(14, map)
  const rows = [first.row, second.row]
  const reviewer = vi.fn<WorkDrafter>(async () => ({ items: [] }))
  const automatic = () => withAutomaticBilling('cedar', () => run(rows, reviewer), dir)
  reviewer.mockRejectedValueOnce(new AutomaticBillingPaused())
  await expect(automatic()).rejects.toBeInstanceOf(AutomaticBillingPaused)
  await Promise.all([automatic(), automatic()])
  expect(reviewer.mock.calls.map(([batch]) => batch.length)).toEqual([2, 2])
  await automatic()
  expect(reviewer).toHaveBeenCalledTimes(2)
  second.addNote('Reviewed missing listings.')
  await automatic()
  expect(reviewer.mock.calls.at(-1)?.[0]).toEqual([
    expect.arrayContaining([map, 'Reviewed missing listings.']),
  ])
  await run(rows, reviewer)
  expect(reviewer.mock.calls.map(([batch]) => batch.length)).toEqual([2, 2, 1, 2])
})

it.each(['excluded', 'billing disabled'])(
  'rechecks queued monthly evidence after an earlier batch when the change is %s',
  async (change) => {
    const { block, run, store, rules, drafts } = sample()
    const rows = Array.from(
      { length: policy.journal.batchSize },
      (_, i) => block(i + 1, search).row,
    )
    const { row: last } = block(rows.length + 1, map)
    const { row: next } = block(rows.length + 2, brief)
    const reviewer = vi
      .fn<WorkDrafter>(async () => ({ items: [] }))
      .mockImplementationOnce(async () => {
        if (change === 'excluded') {
          const review = drafts([last]).get(last.id)!
          saveWork(store, last, rules, { state: 'excluded', revision: review.view.revision })
        } else store.upsertProjectSettings(last.project_id, { billingEnabled: false })
        return { items: [] }
      })
    await run([...rows, last, next], reviewer)
    expect(reviewer.mock.calls.map(([evidence]) => evidence.length)).toEqual(
      change === 'excluded' ? [rows.length, 1] : [rows.length],
    )
    if (change === 'excluded')
      expect(reviewer.mock.calls[1][0]).toEqual([expect.arrayContaining([brief])])
    expect(store.ownerBilling('attempt:work-check:' + last.project_id + ':' + last.id)).toBeNull()
  },
)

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

it('keeps reviewed overlap, passive restores and the brief on a hub without the local activity log', async () => {
  const { store, block, run, rules, read } = sample()
  const standby = new WebStore(':memory:', { hostName: 'standby' })
  onTestFinished(() => standby.close())
  const project = { id: 'cedar', rootPath: null }
  const owner = block(13, search).row
  const author = 'history@example.test'
  store.saveOwnerBilling('agreement:cedar', {
    owner: owner.user_email,
    priorAuthor: author,
    trackingFrom: Date.parse(owner.ended_at) + 3600000,
  })
  const rows = [owner]
  for (const [kind, userEmail, minute] of [
    ['git_commit', author, 4],
    ['ws_visible', owner.user_email, 75],
  ] as const) {
    const at = Date.parse(owner.started_at) + minute * 60000
    const startedAt = new Date(at).toISOString()
    store.recordTimeActivity({
      projectId: project.id,
      userEmail,
      kind,
      at,
      metaJson: kind === 'git_commit' ? JSON.stringify({ subject: map }) : undefined,
    })
    rows.push(
      store.createTimeEntry({
        projectId: project.id,
        userEmail,
        startedAt,
        endedAt: startedAt,
        rawMinutes: 0,
        billableMinutes: 15,
        source: 'auto',
        sourceRef: 'source:' + minute,
      }),
    )
  }
  draftReviews(store, project, rows, rules, preferences(store, project.id), true)
  await run(rows, async () => ({ items: [answer(brief)] }))
  for (const kind of ['agreement', 'work-check', 'billing-context']) {
    for (const { id, data } of store.listOwnerBilling(kind)) {
      expect(data).not.toContain('Personal reminder')
      standby.saveOwnerBilling(id, JSON.parse(data))
    }
  }
  function mirror(entries: TimeEntryRow[]) {
    const reviews = draftReviews(standby, project, entries, rules, preferences(standby, project.id))
    return monthlyReview(standby, entries, reviews, rules, '2026-12-12')
  }
  expect(read(rows).status).toMatchObject({
    reviewedMinutes: 15,
    reconciled: [{ action: 'covered' }, { action: 'inactive' }],
  })
  expect(mirror(rows)).toEqual(read(rows))
  expect(mirror([{ ...owner, ended_at: owner.started_at }, rows[1]]).status.reconciled).toEqual([])
  expect(mirror([{ ...owner, adjustment_min: 15 }]).status.reviewedMinutes).toBe(0)
})

it('keeps passive restores out of a draft, preserves corroborated work and lets the owner restore and undo', async () => {
  const { store, read, run } = sample()
  const projectId = 'cedar'
  const userEmail = 'owner@example.test'
  function passive(hour: number, detail?: string) {
    const at = Date.UTC(2026, 11, 13, hour)
    store.recordTimeActivity({
      projectId,
      userEmail,
      kind: 'ws_visible',
      sessionId: 'restored',
      at,
      metaJson: detail ? JSON.stringify({ workNotes: [detail] }) : null,
    })
    const time = new Date(at).toISOString()
    return store.createTimeEntry({
      projectId,
      userEmail,
      startedAt: time,
      endedAt: time,
      rawMinutes: 1,
      billableMinutes: 15,
      source: 'auto',
      sourceRef: 'legacy:' + hour,
    })
  }
  const restored = passive(13)
  const supported = passive(14, search)
  const rows = [restored, supported]
  const before = store.listTimeEntries()
  const review = read(rows)
  expect(review.status).toMatchObject({
    flaggedMinutes: 0,
    pendingMinutes: 15,
    reconciled: [{ id: restored.id, action: 'inactive', minutes: 15 }],
  })
  expect(review.work[restored.id]).toBeUndefined()
  for (const changed of [
    { ...restored, note: 'Client planning' },
    { ...restored, adjustment_min: 15 },
    { ...restored, status: 'approved' as const },
    { ...restored, source: 'manual' as const },
  ])
    expect(read([changed]).status.reconciled).toEqual([])
  await run(rows, async (lines) => {
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(search)
    return { items: [answer(search)] }
  })
  expect(read(rows).status.reviewedMinutes).toBe(15)
  resolveTime(
    store,
    projectId,
    read(rows).status,
    [{ id: restored.id, action: 'include' }],
    15,
    Date.now(),
  )
  await run(rows, async (lines) => {
    expect(lines[0]).toContain('Owner-confirmed project work')
    return { items: [answer(search)] }
  })
  expect(read(rows).status.reviewedMinutes).toBe(30)
  resolveTime(
    store,
    projectId,
    read(rows).status,
    [{ id: restored.id, action: 'reopen' }],
    15,
    Date.now(),
  )
  expect(read(rows).status).toMatchObject({
    reviewedMinutes: 15,
    reconciled: [{ id: restored.id, action: 'inactive' }],
  })
  store.recordTimeActivity({
    projectId,
    userEmail,
    at: Date.parse(restored.started_at),
    kind: 'ws_input',
  })
  expect(read(rows).status.reconciled).toEqual([])
  expect(store.listTimeEntries()).toEqual(before)
})

it.each(['attention', 'ws_input'])(
  'keeps a %s clock with no description for a human, even when it rounds up',
  async (kind) => {
    const { store, read, run } = sample()
    const projectId = 'cedar'
    const userEmail = 'owner@example.test'
    const at = Date.parse('2026-12-18T12:06:33.107Z')
    const activity = store.recordTimeActivity({ projectId, userEmail, kind, at, sessionId: 'ours' })
    const row = store.createTimeEntry({
      projectId,
      userEmail,
      source: 'auto',
      sourceRef: 'clock:' + activity.id,
      startedAt: new Date(at).toISOString(),
      endedAt: new Date(at + 300000 - 1).toISOString(),
      rawMinutes: 5,
      billableMinutes: 15,
    })
    const reviewer = vi.fn(async () => ({ items: [answer(search)] }))
    await run([row], reviewer)
    const { status } = read([row])
    expect(status).toMatchObject({ flaggedMinutes: 15, reviewedMinutes: 0, pendingMinutes: 0 })
    expect(status.flags[0].reason).toMatch(/5 min.*15 min/)
    expect(status.flags[0].recommendation).toBeUndefined()
    expect(status.reconciled).toEqual([])
    expect(reviewer).not.toHaveBeenCalled()
    store.recordWorkNotes('journal', 1, new Map([[activity.id, [search]]]), activity.id)
    await run([row], reviewer)
    expect(read([row]).status).toMatchObject({ flaggedMinutes: 0, reviewedMinutes: 15 })
    expect(store.getTimeEntry(row.id)).toEqual(row)
  },
)

it('does not turn a missing, zero or negative estimate into a decision', async () => {
  const { block, read, run } = sample()
  const rows = [13, 14, 15].map((h) => block(h, search).row)
  await run(rows, async () => ({
    items: [undefined, 0, -1].map((recommendedMinutes, index) => ({
      index,
      recommendedMinutes,
      kind: 'uncertain',
      reason: 'Needs context.',
    })),
  }))
  const { status } = read(rows)
  expect(status.flags).toHaveLength(3)
  expect(status.flags.every((f) => !f.recommendation)).toBe(true)
})

it('keeps even a valid model split out of bulk approval and accepts an explicit owner split', async () => {
  const { block, store, run, read } = sample()
  const rows = [13, 14, 15, 16, 17].map((hour) => block(hour, search, 30).row)
  const before = store.listTimeEntries()
  await run(rows, async (lines) => {
    expect(lines[0].join(' ')).toContain('30 minutes')
    return {
      items: [15, 30, 90, 14, 30].map((recommendedMinutes, index) => ({
        ...answer(map, index),
        kind: index === 4 ? 'unrelated' : 'uncertain',
        reason: 'Only the project review is supported.',
        recommendedMinutes,
      })),
    }
  })
  const { status, work } = read(rows)
  expect(status.flaggedMinutes).toBe(150)
  expect(status.flags.map((f) => f.recommendation)).toEqual([
    undefined,
    { action: 'include', minutes: 30 },
    undefined,
    undefined,
    undefined,
  ])
  expect(JSON.stringify(work)).not.toContain('Only the project')
  expect(JSON.stringify(work)).not.toContain(map)
  expect(store.listTimeEntries()).toEqual(before)
  resolveTime(
    store,
    'cedar',
    status,
    status.flags.flatMap(({ id, recommendation }) =>
      recommendation ? [{ id, ...recommendation }] : [],
    ),
    15,
    Date.now(),
  )
  expect(read(rows).status).toMatchObject({ pendingMinutes: 30, flaggedMinutes: 120 })
  resolveTime(
    store,
    'cedar',
    read(rows).status,
    [{ id: rows[0].id, action: 'include', minutes: 15 }],
    15,
    Date.now(),
  )
  expect(read(rows).status).toMatchObject({ pendingMinutes: 45, flaggedMinutes: 90 })
  await run(rows, async (lines) => {
    expect(lines[0].join(' ')).toContain(map)
    expect(lines[0].join(' ')).not.toContain('Only the project')
    return { items: lines.map((_, index) => answer(map, index)) }
  })
  expect(store.listTimeEntries()).toEqual(before)
})

it('signs one owner note once per selection and keeps the remaining group when one entry is undone', async () => {
  const { store, block, read, run } = sample()
  const rows = [13, 14, 15].map((h) => block(h, search).row)
  await run(rows, async (batch) => ({
    items: batch.map((_, index) => ({ index, kind: 'uncertain' })),
  }))
  const reason = 'Research and consulting outside of recorded sessions'
  const actions = rows.map(({ id }) => ({ id, action: 'include', reason }))
  resolveTime(store, 'cedar', read(rows).status, actions.slice(0, 2), 15, Date.now())
  const grouped = read(rows).status.reconciled
  expect(grouped[0].group).toBeTruthy()
  expect(grouped[1].group).toBe(grouped[0].group)
  const reviewer = vi.fn<WorkDrafter>(async (inputs) => {
    expect(inputs).toHaveLength(1)
    expect(inputs[0].join(' ')).toContain(reason)
    expect(inputs[0]).not.toContain(search)
    return { items: [answer('Researched project options and provided advice.')] }
  })
  const later = block(16, map, 0).row
  await run([rows[0], rows[1], later], reviewer)
  expect(read([rows[0], rows[1], later]).status.reviewedMinutes).toBe(30)
  await run(rows, reviewer)
  expect(read(rows).status).toMatchObject({ flaggedMinutes: 15, reviewedMinutes: 30 })
  expect(read(rows).work[rows[0].id]).toEqual(read(rows).work[rows[1].id])
  resolveTime(
    store,
    'cedar',
    read(rows).status,
    [{ id: rows[1].id, action: 'reopen' }],
    15,
    Date.now(),
  )
  expect(read(rows).status).toMatchObject({ flaggedMinutes: 30, reviewedMinutes: 15 })
  resolveTime(store, 'cedar', read(rows).status, [actions[2]], 15, Date.now())
  await run(rows, reviewer)
  expect(reviewer).toHaveBeenCalledTimes(2)
  expect(read(rows).status.reconciled[1].group).toBeUndefined()
})

it('does not conflict with an old automatic reconnect in another project', () => {
  const { block, store, drafts } = sample()
  const { row } = block(13, search)
  const event = { userEmail: row.user_email, projectId: 'other', at: Date.parse(row.started_at) }
  store.recordTimeActivity({ ...event, kind: 'ws_visible' })
  store.createTimeEntry({
    projectId: event.projectId,
    userEmail: event.userEmail,
    startedAt: row.started_at,
    endedAt: row.started_at,
    rawMinutes: 1,
    billableMinutes: 15,
    source: 'auto',
    sourceRef: 'old-connection',
  })
  expect(drafts([row]).get(row.id)?.mixed).toBe(false)
  store.recordTimeActivity({ ...event, kind: 'ws_input' })
  expect(drafts([row]).get(row.id)?.mixed).toBe(true)
})

it('checks actual manual intersections, permits a partial owner decision, and ignores padding and time already excluded', async () => {
  const { store, block, read, run } = sample()
  const { row: clock } = block(13, search)
  const minute = (n: number) => new Date(Date.parse(clock.started_at) + n * 60_000).toISOString()
  const manual = store.createTimeEntry({
    projectId: clock.project_id,
    userEmail: clock.user_email,
    source: 'manual',
    startedAt: minute(11),
    endedAt: minute(31),
    rawMinutes: 20,
    billableMinutes: 30,
    note: 'Discussed launch timing.',
  })
  store.saveOwnerBilling('manual-work:cedar:' + manual.id, 'submission')
  const rows = [manual, clock]
  expect(read(rows).status).toMatchObject({
    flaggedMinutes: 30,
    pendingMinutes: 15,
    flags: [
      {
        id: manual.id,
        reason: expect.stringMatching(/overlaps/),
      },
    ],
  })
  // The auto entry lasted 12 minutes, despite a 15-minute billing increment.
  expect(read(rows).status.flags[0].recommendation).toBeUndefined()
  const span = { ...manual, source_ref: 'manual-range:2026-12-10:2026-12-13:sample' }
  expect(read([clock, span]).status.flags).toEqual([])
  expect(read([manual, { ...span, id: 'other' }]).status.flags).toEqual([])
  expect(
    read([clock, { ...manual, source_ref: 'manual-range:malformed' }]).status.flaggedMinutes,
  ).toBe(30)
  for (const other of [
    { ...clock, ended_at: minute(11) },
    { ...clock, billable_minutes: 0 },
    { ...clock, billable: false },
    { ...clock, project_id: 'elsewhere' },
  ])
    expect(read([manual, other]).status.flags).toEqual([])
  // No manual overlap. The other person has no linked work of their own.
  const other = { ...clock, user_email: 'someone@example.test' }
  expect(read([manual, other]).status.flags.map((f) => f.id)).toEqual([other.id])
  const reviewer = vi.fn<WorkDrafter>(async (inputs) => ({
    items: inputs.map((_, index) => answer(search, index)),
  }))
  await run(rows, reviewer)
  expect(reviewer.mock.calls[0][0]).toHaveLength(1)
  expect(JSON.stringify(reviewer.mock.calls)).not.toContain(manual.note)
  resolveTime(
    store,
    'cedar',
    read(rows).status,
    [{ id: manual.id, action: 'include', minutes: 15 }],
    15,
    Date.now(),
  )
  await run(rows, reviewer)
  expect(reviewer.mock.calls[1][0]).toEqual([
    ['Owner-confirmed project work', 'Owner context: ' + manual.note],
  ])
  expect(read(rows).status).toMatchObject({ reviewedMinutes: 30, flaggedMinutes: 0 })
  resolveTime(
    store,
    'cedar',
    read(rows).status,
    [{ id: manual.id, action: 'reopen' }],
    15,
    Date.now(),
  )
  expect(read(rows).status.flaggedMinutes).toBe(30)
  store.saveOwnerBilling('work-check:cedar:' + clock.id, null)
  await run(rows, async () => ({ items: [{ index: 0, kind: 'uncertain' }] }))
  resolveTime(store, 'cedar', read(rows).status, [{ id: clock.id, action: 'omit' }], 15, Date.now())
  expect(read(rows).status).toMatchObject({ pendingMinutes: 30, flaggedMinutes: 0 })
  expect(store.getTimeEntry(manual.id)).toEqual(manual)
})

it('detects a quick entry during actual work covered by earlier rounding, but not during idle gaps or excluded time', async () => {
  const { store, block, read, run } = sample()
  const earlier = block(12, search).row
  const paid = block(13, search).row
  const covered = block(14, '', 0).row
  const manual = store.createTimeEntry({
    projectId: paid.project_id,
    userEmail: paid.user_email,
    source: 'manual',
    startedAt: covered.started_at,
    endedAt: covered.ended_at,
    rawMinutes: 1,
    billableMinutes: 15,
    note: 'Reviewed launch notes.',
  })
  store.saveOwnerBilling('manual-work:cedar:' + manual.id, 'submission')
  const rows = [earlier, paid, covered, manual]
  expect(read(rows).status).toMatchObject({
    pendingMinutes: 30,
    flaggedMinutes: 15,
    flags: [{ id: manual.id }],
  })
  const gap = {
    ...manual,
    started_at: '2026-12-13T13:30:00.000Z',
    ended_at: '2026-12-13T13:31:00.000Z',
  }
  for (const test of [
    [paid, covered, gap],
    [covered, manual],
    [paid, { ...covered, billable: false }, manual],
    [paid, { ...covered, adjustment_min: -15, billable_minutes: 15 }, manual],
    [paid, { ...covered, user_email: 'other@example.test' }, manual],
  ])
    expect(read(test).status.flags).toEqual([])
  await run([paid], async () => ({ items: [{ index: 0, kind: 'uncertain' }] }))
  resolveTime(
    store,
    'cedar',
    read([paid]).status,
    [{ id: paid.id, action: 'omit' }],
    15,
    Date.now(),
  )
  expect(read(rows).status.flags).toEqual([])
})

it('does not let an owner work note bypass other project activity or flag an inactive session', async () => {
  const { store, read, run } = sample()
  const userEmail = 'owner@example.test'
  const projectId = 'cedar'
  const at = Date.UTC(2026, 11, 13, 13)
  const interval = {
    projectId,
    userEmail,
    startedAt: new Date(at).toISOString(),
    endedAt: new Date(at + 60_000).toISOString(),
    rawMinutes: 1,
    billableMinutes: 15,
  }
  store.recordTimeActivity({ projectId, userEmail, kind: 'ws_visible', at })
  const inactive = store.createTimeEntry({ ...interval, source: 'auto' })
  const manual = store.createTimeEntry({ ...interval, source: 'manual', note: 'Client research.' })
  store.saveOwnerBilling('manual-work:cedar:' + manual.id, 'submission')
  const rows = [inactive, manual]
  expect(read(rows).status).toMatchObject({
    pendingMinutes: 15,
    flaggedMinutes: 0,
    reconciled: [{ action: 'inactive' }],
  })
  store.recordTimeActivity({ projectId: 'other', userEmail, kind: 'ws_input', at })
  const reviewer = vi.fn<WorkDrafter>()
  await run([manual], reviewer)
  expect(reviewer).not.toHaveBeenCalled()
  expect(read([manual]).status.flags).toMatchObject([
    { id: manual.id, reason: expect.stringMatching(/other project/) },
  ])
})

it('flags only the later manual submission, even if its description was already reviewed', async () => {
  const { store, read, run } = sample()
  const log = (minute: number) => {
    const entry = store.createTimeEntry({
      projectId: 'cedar',
      userEmail: 'owner@example.test',
      source: 'manual',
      startedAt: '2026-12-13T14:00:00.000Z',
      endedAt: '2026-12-13T14:20:00.000Z',
      rawMinutes: 20,
      billableMinutes: 30,
      createdAt: new Date(Date.UTC(2026, 11, 14, 12, minute)).toISOString(),
      note: 'Checked pilot progress.',
    })
    store.saveOwnerBilling('manual-work:cedar:' + entry.id, 'submission')
    return entry
  }
  const earlier = log(1),
    later = log(2)
  await run([later], async () => ({ items: [answer(search)] }))
  expect(read([later]).status.reviewedMinutes).toBe(30)
  for (const rows of [
    [later, earlier],
    [earlier, later],
  ]) {
    const { status, work } = read(rows)
    expect(status).toMatchObject({
      flaggedMinutes: 30,
      pendingMinutes: 30,
      flags: [{ id: later.id }],
    })
    expect(work[later.id].brief).toBeUndefined()
  }
})

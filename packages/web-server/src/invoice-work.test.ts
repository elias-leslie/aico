import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Registry } from '@aico/tasks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import policy from '../data/invoice-work.json' with { type: 'json' }
import { type TimeEntryRow, WebStore } from './db'
import {
  checkSessionWork,
  commitMetadata,
  draftReviews,
  pendingEntry,
  pendingWork,
  preferences,
  publicTextPolicy,
  reviewFor,
  savePreferences,
  saveWork,
  suggestBatch,
  summarizeGroups,
  type WorkDrafter,
} from './invoice-work'

const projectId = 'cedar'
const userEmail = 'owner@example.test'
const outcome = {
  kind: 'outcome',
  title: 'Booking calendar',
  description: 'Guests can see available dates.',
}
const stores: WebStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})
function sample() {
  const store = new WebStore(':memory:', { hostName: 'example' })
  stores.push(store)
  store.upsertProjectSettings(projectId, { billingEnabled: true })
  store.upsertProjectSettings('birch', { billingClient: 'Other Lodge' })
  const rules = publicTextPolicy({ list: () => [] }, store, projectId)
  const prefs = preferences(store, projectId)
  function entry(day: number, subject?: string, identity = userEmail) {
    const date = '2026-11-' + String(day).padStart(2, '0') + 'T10:00:00.000Z'
    if (subject)
      store.recordTimeActivity({
        projectId,
        userEmail: identity,
        kind: 'git_commit',
        at: Date.parse(date),
        ref: 'sample' + day,
        metaJson: commitMetadata(subject),
      })
    return store.createTimeEntry({
      projectId,
      userEmail: identity,
      startedAt: date,
      endedAt: date,
      rawMinutes: 1,
      billableMinutes: 15,
      source: 'auto',
      note: 'Private session note',
    })
  }
  const read = (item: TimeEntryRow) =>
    reviewFor(store, item, rules, preferences(store, projectId)).view
  const confirm = (item: TimeEntryRow) =>
    saveWork(store, item, rules, { ...outcome, state: 'ready', revision: read(item).revision })
  return { entry, store, rules, prefs, read, confirm }
}
describe('private invoice work review', () => {
  it('batches a period without mixing aliases, projects or adjacent activity into the evidence', () => {
    const { store, entry, rules, prefs } = sample()
    const alias = 'alias@example.test'
    prefs.aliases[alias] = userEmail
    const rows = Array.from({ length: 12 }, (_, i) => entry(i + 1))
    const project = { id: projectId, rootPath: null }
    const review = (list: TimeEntryRow[]) => draftReviews(store, project, list, rules, prefs)
    const at = (i: number) => Date.parse(rows[i]!.started_at)
    const clock = rows[2]!
    clock.source_ref = 'clock:' + clock.id
    const activity = (i: number, kind: string, offset = 0) =>
      store.recordTimeActivity({
        projectId: 'birch',
        userEmail: alias,
        kind,
        at: at(i) + offset,
        sessionId: 'private',
        metaJson: JSON.stringify({ workNotes: ['Private client detail.'] }),
      })
    activity(0, 'ws_visible')
    activity(1, 'git_commit')
    activity(2, 'git_commit')
    activity(3, 'ws_input', 1)
    activity(4, 'ws_input')
    const local = { projectId, userEmail, kind: 'ws_input', at: at(3) }
    store.recordTimeActivity({ ...local, sessionId: 'here' })
    store.recordTimeActivity({ ...local, sessionId: 'later', at: at(3) + 1 })
    // An alias on the same project can conflict even outside the selected rows.
    entry(6, 'Checkout', alias)
    const prepare = vi.spyOn(store.syncHandle().db, 'prepare')
    review(rows.slice(0, 2))
    const small = prepare.mock.calls.length
    prepare.mockClear()
    const batch = review(rows)
    expect(prepare.mock.calls).toHaveLength(small)
    prepare.mockRestore()
    expect(rows.slice(0, 6).map((row) => batch.get(row.id)?.mixed)).toEqual([
      false,
      true,
      false,
      false,
      true,
      true,
    ])
    expect(batch.get(rows[3]!.id)?.sessions).toEqual(new Set(['here']))
    expect(JSON.stringify([...batch.values()])).not.toContain('Private client detail')
    for (const row of rows) expect(batch.get(row.id)).toEqual(review([row]).get(row.id))
    activity(3, 'ws_input')
    expect(review(rows).get(rows[3]!.id)?.mixed).toBe(true)
  })

  it('reviews a time-scoped session summary without changing minutes or using private notes', async () => {
    const { store, entry, rules, prefs, read } = sample()
    const row = entry(3)
    const at = Date.parse(row.started_at)
    const sessionWork = {
      session: 'a0cba312',
      offset: 10,
      at,
      summary: 'Reviewed the booking calendar with the team.',
    }
    const history = vi.fn(async () => ({ items: [{ offset: 10, at, kind: 'text', role: 'user' }] }))
    await checkSessionWork(sessionWork, history)
    expect(history).toHaveBeenCalledWith('a0cba312', { from: 10, limit: 1 })
    await expect(checkSessionWork({ ...sessionWork, offset: 1 }, history)).rejects.toThrow(
      /does not match/,
    )
    await expect(checkSessionWork({ ...sessionWork, at: at + 1 }, history)).rejects.toThrow(
      /does not match/,
    )
    const attach = (value: unknown) =>
      saveWork(store, row, rules, {
        state: 'review',
        revision: read(row).revision,
        sessionWork: value,
      })
    expect(() => attach(sessionWork)).toThrow(/session during/)
    store.recordTimeActivity({ projectId, userEmail, at, kind: 'attention' })
    expect(() => attach({ ...sessionWork, at: at + 1 })).toThrow(/session during/)
    expect(() => attach({ ...sessionWork, summary: 'Other Lodge calendar' })).toThrow(
      /session during/,
    )
    attach(sessionWork)
    expect(read(row)).toMatchObject({ state: 'review', evidence: [sessionWork.summary] })
    const write = vi.fn(async () => ({ items: [{ index: 0, ...outcome }] }))
    expect(await suggestBatch(store, [row], rules, prefs, '/tmp', write)).toEqual({ updated: 1 })
    expect(write).toHaveBeenCalledWith([[sessionWork.summary]], '/tmp')
    expect(read(row)).toMatchObject({ state: 'suggested', evidence: [sessionWork.summary] })
    expect(store.getTimeEntry(row.id)).toEqual(row)
    expect(read({ ...row, ended_at: '2026-11-03T10:10:00.000Z' }).evidence).not.toContain(
      sessionWork.summary,
    )
  })

  it('fills gaps from the same session, nearby project work and the active roadmap without changing time', () => {
    const { store, rules, prefs, entry, read } = sample()
    const rootPath = mkdtempSync(join(tmpdir(), 'invoice-roadmap-'))
    try {
      writeFileSync(
        join(rootPath, 'ROADMAP.md'),
        '# Cedar\n\n## Now\n\n- Check signup for private partner\n\n## Next\n\n- Video captions and playback\n',
      )
      const block = (minute: number, sessionId: string, note?: string) => {
        const at = Date.parse('2026-11-15T15:00:00Z') + minute * 60_000
        store.recordTimeActivity({
          projectId,
          userEmail,
          at,
          sessionId,
          kind: 'ws_input',
          metaJson: note ? JSON.stringify({ workNotes: [note] }) : null,
        })
        const date = new Date(at).toISOString()
        return store.createTimeEntry({
          projectId,
          userEmail,
          startedAt: date,
          endedAt: date,
          rawMinutes: 1,
          billableMinutes: 15,
          source: 'auto',
        })
      }
      const directory = block(0, 'one', 'Verified directory listings.')
      const media = block(40, 'two', 'Checked welcome video captions.')
      const same = block(50, 'one')
      const nearby = block(55, 'three')
      const alone = entry(16)
      const before = read(same)
      const reviews = draftReviews(
        store,
        { id: projectId, rootPath },
        [alone, nearby, same, directory, media],
        rules,
        prefs,
      )
      expect(reviews.get(same.id)).toMatchObject({
        outcomeKey: null,
        view: { state: 'suggested', title: 'Directory and search', revision: before.revision },
      })
      expect(reviews.get(nearby.id)?.view.title).toBe('Content and media')
      expect(reviews.get(alone.id)?.view).toMatchObject({
        title: 'Signup and forms',
        description: 'Reviewed the signup process and contact forms.',
      })
      expect(read(same)).toEqual(before)
      expect(store.getTimeEntry(same.id)).toEqual(same)
    } finally {
      rmSync(rootPath, { recursive: true, force: true })
    }
  })
  it('keeps tax paperwork and identifiers out of stored suggestion evidence', () => {
    for (const text of ['Signed W-9', 'Tax ID 123-45-6789', '12-3456789'])
      expect(commitMetadata(text)).toBeNull()
  })
  it('deduplicates automatic attempts across concurrent requests, failures and uncertain results but allows retries', async () => {
    const { entry, store, rules, prefs, read, confirm } = sample()
    const item = entry(1, 'Show available dates')
    const draft = vi.fn(async () => ({ items: [{ index: 0, kind: 'uncertain' }] }))
    const run = (automatic = true) =>
      suggestBatch(store, [item], rules, prefs, '/tmp', draft, automatic)
    expect(read(item).autoEligible).toBe(true)
    await Promise.all([run(), run()])
    expect(draft).toHaveBeenCalledTimes(1)
    expect(read(item)).toMatchObject({ autoEligible: false, state: 'review' })
    await run()
    expect(draft).toHaveBeenCalledTimes(1)
    await run(false)
    expect(draft).toHaveBeenCalledTimes(2)
    store.recordTimeActivity({
      projectId,
      userEmail,
      kind: 'git_commit',
      at: Date.parse(item.started_at),
      ref: 'new',
      metaJson: commitMetadata('Allow cancellations'),
    })
    expect(read(item).autoEligible).toBe(true)
    draft.mockRejectedValueOnce(new Error('Offline'))
    await expect(run()).rejects.toThrow(/Offline/)
    expect(read(item).autoEligible).toBe(false)
    await run()
    expect(draft).toHaveBeenCalledTimes(3)
    confirm(item)
    await run(false)
    expect(draft).toHaveBeenCalledTimes(3)
  })
  it.each(['excluded', 'billing disabled'])(
    'rechecks queued suggestions after an earlier batch when the change is %s',
    async (change) => {
      const { entry, store, rules, prefs, read } = sample()
      const batch = Array.from({ length: policy.batchSize }, (_, i) =>
        entry(i + 1, 'Show available dates'),
      )
      const last = entry(policy.batchSize + 1, 'Allow cancellations')
      const next = entry(policy.batchSize + 2, 'Review guest messages')
      const draft = vi
        .fn<WorkDrafter>(async () => ({ items: [] }))
        .mockImplementationOnce(async () => {
          if (change === 'excluded')
            saveWork(store, last, rules, { state: 'excluded', revision: read(last).revision })
          else store.upsertProjectSettings(projectId, { billingEnabled: false })
          return { items: [] }
        })
      await suggestBatch(store, [...batch, last, next], rules, prefs, '/tmp', draft, true)
      expect(draft.mock.calls.map(([evidence]) => evidence)).toEqual([
        batch.map(() => ['Show available dates']),
        ...(change === 'excluded' ? [[['Review guest messages']]] : []),
      ])
      expect(store.ownerBilling('attempt:' + projectId + ':' + last.id)).toBeNull()
    },
  )
  it('only sends scoped outcomes, keeps launch support general, and never changes time or replaces edits', async () => {
    const { store, entry, rules, prefs, read, confirm } = sample()
    const items = [
      entry(1, 'Show available dates'),
      entry(2, 'Deploy SSH keys for launch'),
      entry(3, 'Other Lodge calendar'),
      entry(4),
      entry(5, 'Added checkout'),
      entry(6, 'Fix server logs'),
    ]
    const draft = vi.fn(async () => ({
      items: [
        { index: 0, ...outcome, minutes: 5000 },
        { index: 1, ...outcome },
        { index: 2, kind: 'unrelated' },
      ],
    }))
    expect(await suggestBatch(store, items, rules, prefs, '/tmp', draft)).toEqual({ updated: 2 })
    expect(draft).toHaveBeenCalledWith(
      [['Show available dates'], ['Launch preparation'], ['Added checkout']],
      '/tmp',
    )
    expect(items.map((e) => read(e).state)).toEqual([
      'suggested',
      'suggested',
      'review',
      'review',
      'review',
      'review',
    ])
    expect(read(items[1]).title).toBe('Launch support')
    expect(() => confirm(items[2])).toThrow(/Other project/)
    expect(store.getTimeEntry(items[0].id)).toEqual(items[0])
    saveWork(store, items[0], rules, {
      revision: read(items[0]).revision,
      state: 'ready',
      title: 'Reservations',
      description: 'Customers can check availability.',
    })
    const skip = vi.fn()
    expect(await suggestBatch(store, items.slice(0, 4), rules, prefs, '/tmp', skip)).toEqual({
      updated: 0,
    })
    expect(skip).not.toHaveBeenCalled()
    expect(read(items[0])).toMatchObject({ state: 'ready', title: 'Reservations' })
  })
  it('rejects ambiguous replies, private text, changed evidence and concurrent updates', async () => {
    const { store, entry, rules, prefs, read, confirm } = sample()
    const items = [1, 2, 3, 4, 5].map((i) => entry(i, 'Show available dates'))
    const revision = read(items[0]).revision
    const response = await suggestBatch(store, items, rules, prefs, '/tmp', async () => {
      confirm(items[0])
      return {
        items: [
          { index: 0, ...outcome },
          { index: 1, ...outcome },
          { index: 1, ...outcome },
          { index: 2, ...outcome, title: 'Other Lodge' },
          { index: 3, ...outcome, description: 'Aico sessions' },
          { index: 4, kind: 'uncertain' },
        ],
      }
    })
    expect(response.updated).toBe(0)
    expect(read(items[0]).state).toBe('ready')
    expect(() => saveWork(store, items[0], rules, { state: 'excluded', revision })).toThrow(
      /changed/,
    )
    store.recordTimeActivity({
      projectId,
      userEmail,
      kind: 'git_commit',
      ref: 'new',
      at: Date.parse(items[0].started_at),
      metaJson: commitMetadata('Cancel booking change'),
    })
    expect(read(items[0])).toMatchObject({
      state: 'review',
      reason: expect.stringContaining('changed'),
    })
    for (const title of [
      'ops@example.test',
      'server logs',
      'Other Lodge',
      'http://internal.example.test',
      'SSH keys',
      'private token',
      'Deploy vendor updates',
    ]) {
      expect(() =>
        saveWork(store, items[1], rules, {
          ...outcome,
          title,
          state: 'ready',
          revision: read(items[1]).revision,
        }),
      ).toThrow(/internal details/)
    }
    await expect(
      suggestBatch(store, items, rules, prefs, '/tmp', async () => ({})),
    ).rejects.toThrow(/read the suggested/)
  })
  it('distinguishes the project tool from other clients without publishing internal text', () => {
    const { store, entry, prefs } = sample()
    const rules = publicTextPolicy(
      { list: () => [{ id: 'aico', name: 'Aico' }] as ReturnType<Registry['list']> },
      store,
      projectId,
    )
    const scoped = entry(1, 'Manage Cedar Test in Aico')
    expect(reviewFor(store, scoped, rules, prefs)).toMatchObject({
      mixed: false,
      view: { evidence: [] },
    })
    expect(rules.safe('Manage Cedar Test in Aico')).toBe(false)
    for (const [i, text] of [
      'Other Lodge in Aico',
      'Cedar and Other Lodge in Aico',
      'Update Aico work',
      'Changes in Aico',
    ].entries()) {
      expect(reviewFor(store, entry(2 + i, text), rules, prefs).mixed).toBe(true)
    }
    store.recordTimeActivity({
      projectId: 'other',
      userEmail,
      kind: 'ws_input',
      at: Date.parse(scoped.started_at),
    })
    expect(reviewFor(store, scoped, rules, prefs).mixed).toBe(true)
  })
  it('holds mixed activity and same-time aliases without rekeying entries', () => {
    const { store, entry, read, confirm } = sample()
    const first = entry(1, 'Booking calendar')
    confirm(first)
    const alt = 'alias@example.test'
    const second = entry(1, 'Calendar dates', alt)
    expect(read(first).state).toBe('ready')
    savePreferences(store, projectId, {
      period: 'week',
      appendix: true,
      aliases: { [alt]: userEmail },
    })
    expect(read(first).state).toBe('review')
    expect(() => confirm(second)).toThrow(/overlapping/)
    expect(store.getTimeEntry(second.id)?.user_email).toBe(alt)
    const third = entry(2, 'Checkout')
    store.recordTimeActivity({
      projectId: 'birch',
      userEmail,
      kind: 'ws_input',
      at: Date.parse(third.started_at),
    })
    expect(() => confirm(third)).toThrow(/Other project/)
    expect(() =>
      savePreferences(store, projectId, {
        period: 'week',
        appendix: true,
        aliases: { [alt]: userEmail, [userEmail]: alt },
      }),
    ).toThrow(/directly/)
  })
})

it('groups different proposed titles across the period without rewriting detail, edits or time', async () => {
  const { store, entry, read, rules, prefs, confirm } = sample()
  store.upsertProjectSettings(projectId, { billingEnabled: true })
  const rows = [
    entry(1, 'Verify Sunday times'),
    entry(2, 'Check Sunday schedule'),
    entry(3, 'Calendar review'),
  ]
  const before = store.listTimeEntries()
  const mock = async () => ({
    items: ['Sunday times', 'Worship hours', 'Schedule'].map((title, index) => ({
      title,
      index,
      kind: 'outcome',
      description: 'Reviewed ' + title + '.',
    })),
  })
  await suggestBatch(store, rows, rules, prefs, '/tmp', mock, true, async () => {
    confirm(rows[2])
    return { groups: [{ title: 'Service times', indices: [0, 1, 2] }] }
  })
  expect(rows.map((r) => read(r).title)).toEqual([
    'Service times',
    'Service times',
    'Booking calendar',
  ])
  expect(read(rows[1]).description).toBe('Reviewed Worship hours.')
  expect(store.listTimeEntries()).toEqual(before)
})

it('suggests wording for all recorded entries and invalidates it on a partial selection', async () => {
  const { store, entry, rules, prefs } = sample()
  store.upsertProjectSettings(projectId, { billingEnabled: true })
  const rows = [
    entry(1, 'Updated the signup form'),
    entry(2, 'Reviewed signup'),
    entry(3, 'Edited signup fields'),
  ]
  const draft = vi.fn(async () => ({
    items: [{ index: 0, kind: 'outcome', description: 'Simplified signup.' }],
  }))
  await summarizeGroups(store, projectId, rows, rules, '/tmp', draft)
  expect(draft).toHaveBeenCalledWith(
    [['Signup and forms', 'Updated the signup form', 'Reviewed signup', 'Edited signup fields']],
    '/tmp',
  )
  const pending = rows.map((r) => pendingEntry(r, reviewFor(store, r, rules, prefs), 15))
  expect(pendingWork(pending, rules, store, projectId)?.briefs).toEqual([
    { groupId: pending[0].groupId, title: 'Signup and forms', description: 'Simplified signup.' },
  ])
  expect(pendingWork(pending.slice(1), rules, store, projectId)?.briefs).toEqual([])
  expect(store.listTimeEntries({ status: 'approved' })).toEqual([])
})

it('keeps names and operational wording out of generated work without hiding the client identity', async () => {
  const { store, entry, prefs } = sample()
  store.upsertProjectSettings(projectId, { billingEnabled: true, billingClient: 'Jamie Walker' })
  const rules = publicTextPolicy({ list: () => [] }, store, projectId)
  const rows = [entry(1, 'Updated website'), entry(2, 'Reviewed website')]
  const result = await suggestBatch(store, rows, rules, prefs, '/tmp', async () => ({
    items: [
      { ...outcome, index: 0, title: 'New link for Jamie' },
      { ...outcome, index: 1, description: 'Changed DNS settings.' },
    ],
  }))
  expect(result.updated).toBe(0)
  expect(rules.safe('Jamie Walker')).toBe(true)
})

it('keeps a specific suggested heading when an incidental mention matches another topic', async () => {
  const { store, entry, rules, prefs } = sample()
  const row = entry(1, 'Check map pins for the welcome video and captions')
  await suggestBatch(store, [row], rules, prefs, '/tmp', async () => ({
    items: [
      {
        index: 0,
        kind: 'outcome',
        title: 'Directory and search',
        description: 'Checked map locations.',
      },
    ],
  }))
  expect(reviewFor(store, row, rules, prefs).topic).toBe('Directory and search')
})

it('uses a launch support summary only for launch work backed by original activity', async () => {
  const { store, entry, rules, prefs } = sample()
  store.upsertProjectSettings(projectId, { billingEnabled: true })
  const rows = [entry(1, 'Checked launch'), entry(2, 'Tested signup')]
  await summarizeGroups(store, projectId, rows, rules, '/tmp', async () => ({
    items: rows.map((_, index) => ({ index, kind: 'support', description: 'Changed DNS.' })),
  }))
  const pending = rows.map((row) => pendingEntry(row, reviewFor(store, row, rules, prefs), 15))
  expect(pendingWork(pending, rules, store, projectId)?.briefs).toEqual([
    {
      groupId: pending[0].groupId,
      title: 'Website launch',
      description: 'Prepared the service for launch.',
    },
  ])
})

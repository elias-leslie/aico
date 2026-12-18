import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { AskPort } from '@aico/notify'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebStore } from './db'
import { Router } from './http'
import {
  applyTimelineChange,
  type Milestone,
  projectMilestones,
  registerMilestones,
} from './project-milestones'
import type { RequestUser } from './users'

const milestone = {
  title: 'Pilot',
  scope: 'Test the registration flow.',
  waitingOn: 'Pilot group',
  target: '2026-12-17',
  checkOn: '2026-12-15',
  confirmed: false,
}
const assessment: NonNullable<Milestone['review']> = {
  asOf: '2026-12-14',
  outlook: 'at-risk',
  why: 'The sign-up form needs a mobile check.',
  question: 'Who can try it?',
  steps: ['Try the form on a phone.'],
}

function fixture() {
  const store = new WebStore(':memory:', { hostName: 'test' })
  onTestFinished(() => store.close())
  let day = '2026-12-14'
  const project = { name: 'Example', root_path: null, retired_at: null as number | null }
  const registry = { get: (id: string) => (id === 'missing' ? undefined : project) }
  const review = vi.fn(async (_projectId: string, _m: Milestone) => assessment)
  let count = 0
  const create = vi.fn<AskPort['create']>(async () => 'ask-' + ++count)
  const close = vi.fn<AskPort['close']>(async () => {})
  const router = new Router()
  const due = registerMilestones(router, {
    store,
    registry,
    review,
    publicHost: 'example.test',
    asks: { create, close },
    now: () => Date.parse(day + 'T16:00:00Z'),
  })
  async function call(action?: string, input?: unknown, projectId = 'app', guest = false) {
    const url = new URL(`http://localhost/api/projects/${projectId}/milestones`)
    const req = Readable.from([
      Buffer.from(JSON.stringify({ action, milestone: input })),
    ]) as IncomingMessage
    req.method = action ? 'POST' : 'GET'
    let payload = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(json: string) {
        payload = json
      },
    } as unknown as ServerResponse
    const user = guest ? ({ multiUser: true, role: 'collaborator' } as RequestUser) : undefined
    await router.handle(req, res, url, user)
    const { milestones, today } = JSON.parse(payload) as { today: string; milestones: Milestone[] }
    return { today, milestones, status: res.statusCode }
  }
  async function act(action: string, input: unknown) {
    const result = await call(action, input)
    expect(result.status).toBe(200)
    return result.milestones[0]
  }
  return {
    store,
    due,
    create,
    close,
    review,
    project,
    call,
    act,
    at: (value: string) => {
      day = value
    },
  }
}

it('keeps milestones owner-only and isolated by project without requiring billing', async () => {
  const { call, act, store, project, due, create } = fixture()
  expect(await call()).toEqual({ status: 200, today: '2026-12-14', milestones: [] })
  expect((await call(undefined, undefined, 'app', true)).status).toBe(403)
  expect((await call('save', milestone, 'app', true)).status).toBe(403)
  expect((await call('save', milestone, 'missing')).status).toBe(404)
  const saved = await act('save', { ...milestone, review: assessment, checkOn: null, target: null })
  expect(saved.done).toBe(false)
  expect(saved.review).toBeUndefined()
  expect(projectMilestones(store, 'app')).toEqual([saved])
  expect((await call(undefined, undefined, 'another')).milestones).toEqual([])
  expect((await call('remove', saved, 'another')).status).toBe(409)
  await due()
  expect(create).not.toHaveBeenCalled()
  const updated = await act('save', { ...saved, done: true, target: '2026-12-14' })
  expect(updated.done).toBe(false)
  project.retired_at = 1
  expect((await call()).status).toBe(409)
  expect((await call('save', milestone)).status).toBe(409)
  await due()
  expect(create).not.toHaveBeenCalled()
})

it('records a historical completion in one save without sending a late reminder', async () => {
  const { act, create, due } = fixture()
  const saved = await act('save', { ...milestone, done: true, target: '2026-12-13', checkOn: null })
  expect(saved.done).toBe(true)
  const edited = await act('save', { ...saved, title: 'Launch', done: false })
  expect(edited.done).toBe(true)
  await due()
  expect(create).not.toHaveBeenCalled()
})

it('archives unfinished work without losing private notes or the assessment, and withdraws reminders', async () => {
  const { act, call, at, close, create, due, store, review } = fixture()
  const saved = await act('save', milestone)
  const checked = await act('review', saved)
  at('2026-12-15')
  await due()
  expect((await call('archive', saved)).status).toBe(409)
  expect((await call('archive', checked, 'app', true)).status).toBe(403)
  const archived = await act('archive', checked)
  expect(archived).toEqual({ ...checked, version: expect.any(String), archived: true })
  expect(archived.version).not.toBe(checked.version)
  expect(archived.done).toBe(false)
  expect(close).toHaveBeenCalledWith('ask-1', 'withdraw')
  expect((await call()).milestones).toEqual([archived])
  expect(projectMilestones(store, 'app')).toEqual([])
  expect(() => applyTimelineChange(store, 'app', saved.id, 'Updated', null)).toThrow()
  for (const action of ['save', 'review', 'complete'])
    expect((await call(action, archived)).status).toBe(409)
  expect(review).toHaveBeenCalledTimes(1)
  at('2026-12-17')
  await due()
  expect(create).toHaveBeenCalledTimes(1)
  const restored = await act('reopen', archived)
  expect(restored).toEqual({ ...checked, version: expect.any(String) })
  expect(projectMilestones(store, 'app')).toEqual([restored])
  await due()
  expect(create).toHaveBeenCalledTimes(2)
})

it('restores completed milestones without turning them into open work', async () => {
  const { act, create, due } = fixture()
  const done = await act('save', { ...milestone, done: true, target: '2026-12-13' })
  const restored = await act('reopen', await act('archive', done))
  expect(restored).toEqual({ ...done, version: expect.any(String) })
  await due()
  expect(create).not.toHaveBeenCalled()
})

it('rejects invalid dates, missing titles and confirmation without a target', async () => {
  const { call } = fixture()
  for (const patch of [
    { target: '2026-02-29' },
    { target: '2026-12-9' },
    { checkOn: '2026-04-31' },
    { title: '  ' },
    { target: null, confirmed: true },
    { confirmed: 'yes' },
  ])
    expect((await call('save', { ...milestone, ...patch })).status).toBe(422)
  expect((await call()).milestones).toEqual([])
})

it('shows the last dated assessment once per checkpoint and target, with no automatic model calls', async () => {
  const { call, act, at, create, close, review, due } = fixture()
  const saved = await act('save', milestone)
  const reviewed = await act('review', { ...saved, confirmed: true })
  expect(review).toHaveBeenCalledWith('app', saved)
  expect(reviewed).toMatchObject({ ...milestone, review: assessment })
  await due()
  expect(create).not.toHaveBeenCalled()
  at('2026-12-15')
  await Promise.all([due(), due()])
  await due()
  expect(create).toHaveBeenCalledTimes(1)
  const card = create.mock.calls[0][0]
  expect(card.open).toBe('https://example.test/projects?id=app&tab=roadmap#milestones')
  expect(card.body).toContain('2026-12-14')
  expect(card.body).toContain('at risk')
  expect(card.body).toContain(assessment.why)
  expect(card.body).toContain('Tentative')
  expect((await call()).milestones).toEqual([reviewed])
  const checked = await act('review', reviewed)
  expect(close).toHaveBeenCalledWith('ask-1', 'done')
  await due()
  expect(create).toHaveBeenCalledTimes(1)
  at('2026-12-17')
  await due()
  const complete = await act('complete', checked)
  expect(complete.done).toBe(true)
  expect(close).toHaveBeenCalledWith('ask-2', 'done')
  await due()
  expect(create).toHaveBeenCalledTimes(2)
  expect(review).toHaveBeenCalledTimes(2)
  const reopened = await act('reopen', complete)
  expect(reopened.done).toBe(false)
  expect(reopened.review).toBeUndefined()
  await due()
  await act('remove', reopened)
  expect(close).toHaveBeenCalledWith('ask-3', 'withdraw')
  expect((await call()).milestones).toEqual([])
})

it('withdraws superseded reminders, combines simultaneous dates and clears stale assessments on edits', async () => {
  const { act, at, create, close, due } = fixture()
  const saved = await act('review', await act('save', milestone))
  at('2026-12-15')
  await due()
  const moved = await act('save', { ...saved, checkOn: milestone.target, confirmed: true })
  expect(moved.review).toBeUndefined()
  expect(close).toHaveBeenCalledWith('ask-1', 'withdraw')
  await due()
  expect(create).toHaveBeenCalledTimes(1)
  at('2026-12-17')
  await due()
  await due()
  expect(create).toHaveBeenCalledTimes(2)
  expect(create.mock.calls[1][0].body).toContain('Confirmed')
  await act('save', { ...moved, waitingOn: '' })
  await due()
  expect(create).toHaveBeenCalledTimes(2)
})

it('supersedes an unanswered checkpoint when its target arrives and withdraws on archive', async () => {
  const { act, at, create, close, due, project } = fixture()
  await act('save', milestone)
  at('2026-12-15')
  await due()
  at('2026-12-17')
  await due()
  expect(close).toHaveBeenCalledWith('ask-1', 'withdraw')
  expect(create).toHaveBeenCalledTimes(2)
  project.retired_at = 1
  await due()
  expect(close).toHaveBeenCalledWith('ask-2', 'withdraw')
})

it('keeps edits made during AI review and rejects stale actions', async () => {
  const { act, call, review } = fixture()
  const saved = await act('save', milestone)
  review.mockImplementationOnce(async () => {
    await act('save', { ...saved, title: 'Updated' })
    return assessment
  })
  expect((await call('review', saved)).status).toBe(409)
  expect((await call('remove', saved)).status).toBe(409)
  const [current] = (await call()).milestones
  expect(current.title).toBe('Updated')
  expect(current.review).toBeUndefined()
})

it('withdraws a late card without resurrecting a removed milestone', async () => {
  const { act, call, create, close, due, at } = fixture()
  const saved = await act('save', milestone)
  at('2026-12-15')
  create.mockImplementationOnce(async () => {
    await act('remove', saved)
    return 'late'
  })
  await due()
  expect(close).toHaveBeenCalledWith('late', 'withdraw')
  expect((await call()).milestones).toEqual([])
})

it('keeps distinct milestones with the same name independent even after a failed delivery', async () => {
  const { act, at, create, due } = fixture()
  await act('save', milestone)
  await act('save', milestone)
  at('2026-12-15')
  create.mockRejectedValueOnce(new Error('Unavailable'))
  await expect(due()).rejects.toThrow('Unavailable')
  expect(create).toHaveBeenCalledTimes(2)
  const [first, second] = create.mock.calls
  expect(first[0].question).not.toBe(second[0].question)
  await due()
  expect(create).toHaveBeenCalledTimes(3)
  expect(create.mock.calls[2][0].question).toBe(first[0].question)
})

it('records planning evidence once per period, separate from elapsed time and private details', async () => {
  const { store, act } = fixture()
  store.upsertProjectSettings('app', { billingEnabled: true })
  store.saveOwnerBilling('agreement:app', { first: '2026-12-12', dueDays: 14 })
  const key = 'billing-evidence:app:2026-12-12'
  store.saveOwnerBilling(key, 'Earlier verified work.')
  const p = await act('save', milestone)
  const checked = await act('review', p)
  await act('save', { ...checked, scope: 'Internal review details' })
  const facts = JSON.parse(store.ownerBilling(key)!)
  expect(facts).toContain('Earlier verified work.')
  expect(facts.match(/Project management/g)).toHaveLength(1)
  expect(facts).toContain('open decisions')
  expect(facts).toContain('timeline for risks')
  expect(facts).not.toMatch(/Pilot|Internal review details|registration|mobile check/)
  expect(store.listTimeEntries()).toEqual([])
})

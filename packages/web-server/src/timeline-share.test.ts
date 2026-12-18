import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebStore } from './db'
import { Router } from './http'
import { type Milestone, projectMilestones } from './project-milestones'
import { registerTimelineShare } from './timeline-share'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

function user(name: string, role: RequestUser['role']) {
  return {
    name,
    email: name.toLowerCase() + '@example.com',
    role,
    permissions: resolvePermissions(role, { projects: ['app'] }),
    mode: 'cloudflare-access' as const,
    multiUser: true,
  }
}
const owner = user('Owner', 'owner')
const contact = user('Contact', 'collaborator')
const other = user('Other', 'collaborator')
const visible = { id: 'pilot', title: 'Pilot', target: '2027-01-04', confirmed: false, done: false }
const privatePlan: Milestone = {
  ...visible,
  version: 'original',
  scope: 'Private requirements',
  waitingOn: 'Internal dependencies',
  checkOn: '2026-12-28',
  review: {
    asOf: '2026-12-14',
    outlook: 'blocked',
    why: 'Private concern',
    steps: ['Call'],
    question: 'Who?',
  },
}
const date = { kind: 'date', milestoneId: visible.id, target: '2027-01-11' }
const message = 'Please review these dates.\n[Timeline link]'
const send = { action: 'send', subject: 'Review the timeline', message, approveSend: true }

function fixture() {
  const store = new WebStore(':memory:', { hostName: 'test' })
  onTestFinished(() => store.close())
  const project = { id: 'app', name: 'Example', root_path: null, retired_at: null }
  const registry = { get: (id: string) => (id === 'app' ? project : null) }
  const users = new UserDirectory({ users: [owner, contact, other] })
  const setPlan = (milestone: Milestone) =>
    store.saveOwnerBilling('project-milestone:' + milestone.id, { projectId: 'app', milestone })
  setPlan(privatePlan)
  store.saveOwnerBilling('delivery:app', {
    approver: contact.email,
    sender: owner.email,
    to: other.email,
    enabled: true,
  })
  const sendText = vi.fn(async (_to: string, _content: { subject: string; message: string }) => {})
  const mail = { sender: () => owner.email, send: vi.fn(), sendText }
  const asks = { create: vi.fn(async () => 'feedback-ask'), close: vi.fn(async () => {}) }
  const router = new Router()
  const syncFeedback = registerTimelineShare(router, {
    store,
    registry,
    users: () => users,
    mail,
    asks,
    publicHost: 'example.test',
  })
  async function call(path: string, who: RequestUser, input?: unknown) {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []) as IncomingMessage
    req.method = input ? 'POST' : 'GET'
    const url = new URL('https://example.test/api/projects/app/milestones/' + path)
    let payload = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(json: string) {
        payload = json
      },
    } as unknown as ServerResponse
    expect(await router.handle(req, res, url, who)).toBe(true)
    return { status: res.statusCode, body: JSON.parse(payload) }
  }
  const manage = (input?: unknown) => call('share', owner, input)
  async function publish() {
    const { version } = (await manage()).body
    expect((await manage({ ...send, version })).status).toBe(200)
    const [recipient, content] = sendText.mock.calls.at(-1)!
    expect(recipient).toBe(contact.email)
    expect(content.subject).toBe(send.subject)
    const url = new URL(content.message.split('\n')[1])
    expect(url.origin + url.pathname).toBe('https://example.test/review-timeline')
    expect(url.searchParams.get('project')).toBe('app')
    expect(url.searchParams.get('id')).toBeTruthy()
    expect(content.message).toBe(message.replace('[Timeline link]', url.href))
    return 'shared/' + url.searchParams.get('id')
  }
  return {
    store,
    syncFeedback,
    call,
    manage,
    publish,
    setPlan,
    sendText,
    asks,
    plan: () => projectMilestones(store, 'app'),
  }
}

it('previews only public dates and requires the owner to approve the current snapshot before sending', async () => {
  const { call, manage, sendText, setPlan, asks } = fixture()
  const { body } = await manage()
  expect(body).toMatchObject({
    sender: owner.email,
    recipient: contact.email,
    active: false,
    feedback: [],
  })
  expect(body.message).toContain('[Timeline link]')
  expect((await call('shared/preview', owner)).body).toEqual({
    project: 'Example',
    asOf: expect.any(String),
    preview: true,
    milestones: [visible],
  })
  expect((await call('shared/preview', contact)).status).toBeGreaterThanOrEqual(400)
  await call('shared/preview', owner, date)
  expect((await manage()).body.feedback).toEqual([])
  expect((await call('share', contact)).status).toBe(403)
  const draft = { ...send, version: body.version }
  expect((await call('share', contact, draft)).status).toBe(403)
  expect((await manage({ ...draft, approveSend: false })).status).toBeGreaterThanOrEqual(400)
  expect((await manage({ ...draft, message: 'No link' })).status).toBeGreaterThanOrEqual(400)
  setPlan({ ...privatePlan, version: 'edited', title: 'New pilot' })
  expect((await manage(draft)).status).toBe(409)
  expect(sendText).not.toHaveBeenCalled()
  expect(asks.create).not.toHaveBeenCalled()
})

it('limits a sent snapshot to its authenticated contact and revokes both reading and feedback', async () => {
  const { call, manage, publish, setPlan, asks } = fixture()
  const path = await publish()
  for (const who of [owner, other, { ...contact, mode: 'local' as const }]) {
    expect((await call(path, who)).status).toBe(403)
    expect((await call(path, who, date)).status).toBe(403)
  }
  setPlan({ ...privatePlan, title: 'Not shared yet', version: 'later' })
  expect((await call(path, contact)).body).toEqual({
    project: 'Example',
    asOf: expect.any(String),
    preview: false,
    milestones: [visible],
  })
  const { active, version } = (await manage()).body
  expect(active).toBe(true)
  expect((await manage({ action: 'revoke', version })).status).toBe(200)
  expect((await manage()).body.active).toBe(false)
  expect((await call(path, contact)).status).toBeGreaterThanOrEqual(400)
  expect((await call(path, contact, date)).status).toBeGreaterThanOrEqual(400)
  expect(asks.create).not.toHaveBeenCalled()
})

it('excludes archived milestones from new shares without changing an earlier snapshot', async () => {
  const { publish, call, manage, setPlan } = fixture()
  const path = await publish()
  setPlan({ ...privatePlan, archived: true, version: 'archived' })
  expect((await call(path, contact)).body.milestones).toEqual([visible])
  expect((await manage()).body.milestoneVersions).toEqual({})
  setPlan({ ...privatePlan, id: 'later', title: 'Second milestone' })
  const next = await publish()
  expect((await call(next, contact)).body.milestones).toEqual([
    { ...visible, id: 'later', title: 'Second milestone' },
  ])
})

it.each([
  date,
  { kind: 'add', title: 'Training', target: '2027-01-19' },
  { kind: 'note', note: 'I can help.' },
])(
  'holds $kind feedback for owner review without changing the plan or approving spending',
  async (proposal) => {
    const { store, call, manage, publish, plan, asks, sendText } = fixture()
    const path = await publish()
    expect(await call(path, contact, proposal)).toEqual({ status: 200, body: { ok: true } })
    expect(plan()).toEqual([privatePlan])
    expect(asks.create).toHaveBeenCalledTimes(1)
    const { feedback, version } = (await manage()).body
    expect(feedback).toHaveLength(1)
    expect(feedback[0]).toMatchObject({ ...proposal, id: expect.any(String), from: contact.email })
    const action = proposal.kind === 'note' ? 'dismiss' : 'apply'
    expect((await manage({ action, id: feedback[0].id, version })).status).toBe(200)
    if (proposal.kind === 'date')
      expect(plan()[0]).toMatchObject({ target: date.target, scope: privatePlan.scope })
    if (proposal.kind === 'add')
      expect(plan()).toContainEqual(expect.objectContaining({ title: 'Training' }))
    if (proposal.kind === 'note') expect(plan()).toEqual([privatePlan])
    expect((await manage()).body.feedback).toEqual([])
    expect(asks.close).toHaveBeenCalled()
    expect(store.listOwnerBilling('spending')).toEqual([])
    expect(sendText).toHaveBeenCalledTimes(1)
  },
)

it('prevents stale feedback from overwriting a newer private date even after refresh', async () => {
  const { call, publish, manage, setPlan, plan } = fixture()
  await call(await publish(), contact, date)
  const before = (await manage()).body
  const newer = { ...privatePlan, version: 'updated', target: '2027-01-21' }
  setPlan(newer)
  const apply = { action: 'apply', id: before.feedback[0].id }
  expect((await manage({ ...apply, version: before.version })).status).toBe(409)
  const after = (await manage()).body
  expect(after.feedback[0].applicable).toBe(false)
  expect((await manage({ ...apply, version: after.version })).status).toBe(409)
  expect(plan()).toEqual([newer])
})

it('keeps agreement on a tentative date private until the owner explicitly confirms it', async () => {
  const { call, publish, manage, plan, asks } = fixture()
  const link = await publish()
  const same = { ...date, target: visible.target, note: 'That works.' }
  for (const target of ['2027-02-29', null])
    expect((await call(link, contact, { ...date, target })).status).toBe(422)
  expect((await call(link, contact, same)).status).toBe(200)
  expect((await call(link, contact, same)).status).toBe(200)
  expect(asks.create).toHaveBeenCalledTimes(1)
  expect(plan()[0].confirmed).toBe(false)
  const { feedback, version } = (await manage()).body
  await manage({ action: 'apply', id: feedback[0].id, version })
  expect(plan()[0]).toMatchObject({
    confirmed: true,
    target: visible.target,
    scope: privatePlan.scope,
  })
  expect((await call(link, contact)).body.milestones[0].confirmed).toBe(false)
})

it('supersedes an earlier copy and disables access when the designated contact changes', async () => {
  const { store, publish, call } = fixture()
  const first = await publish()
  const next = await publish()
  expect((await call(first, contact)).status).toBe(403)
  expect((await call(next, contact)).status).toBe(200)
  store.saveOwnerBilling('delivery:app', { approver: other.email })
  expect((await call(next, contact)).status).toBe(403)
  expect((await call(next, other)).status).toBe(403)
})

it('keeps a link revocable if Gmail did not confirm delivery and refuses a duplicate send', async () => {
  const { manage, sendText } = fixture()
  const input = { ...send, version: (await manage()).body.version }
  sendText.mockRejectedValueOnce(new Error('unconfirmed'))
  expect((await manage(input)).status).toBe(502)
  expect((await manage(input)).status).toBe(409)
  expect(sendText).toHaveBeenCalledTimes(1)
  const { body } = await manage()
  expect(body).toMatchObject({ active: true, status: 'unconfirmed' })
  expect((await manage({ action: 'revoke', version: body.version })).body.active).toBe(false)
})

it('recovers Needs you notices without losing the saved decision or adding a second milestone', async () => {
  const { call, manage, publish, asks, plan, syncFeedback } = fixture()
  asks.create.mockRejectedValueOnce(new Error('offline'))
  expect((await call(await publish(), contact, { kind: 'add', title: 'Review' })).status).toBe(200)
  const { feedback, version } = (await manage()).body
  expect(feedback).toHaveLength(1)
  await syncFeedback()
  await syncFeedback()
  expect(asks.create).toHaveBeenCalledTimes(2)
  asks.close.mockRejectedValueOnce(new Error('offline'))
  expect((await manage({ action: 'apply', id: feedback[0].id, version })).status).toBe(200)
  await syncFeedback()
  await syncFeedback()
  expect(asks.close).toHaveBeenCalledTimes(2)
  expect(plan().filter((m) => m.title === 'Review')).toHaveLength(1)
  expect((await manage()).body.feedback).toEqual([])
})

it('makes the latest copy discoverable only to the invited project account, with or without email', async () => {
  const { manage, call, sendText, publish } = fixture()
  const latest = async (who: RequestUser) => (await call('invitation', who)).body.id
  expect(await latest(contact)).toBeNull()
  const { version } = (await manage()).body
  expect((await manage({ action: 'share', version })).status).toBe(422)
  const result = await manage({ action: 'share', version, approveShare: true })
  expect(result.body.status).toBe('shared')
  expect(sendText).not.toHaveBeenCalled()
  for (const who of [
    owner,
    other,
    { ...contact, mode: 'local' as const },
    { ...contact, permissions: { ...contact.permissions, projects: [] } },
  ]) {
    expect(await latest(who)).toBeNull()
  }
  const id = await latest(contact)
  expect(id).toBeTruthy()
  expect((await call('shared/' + id, contact)).body.milestones).toEqual([visible])
  expect(await publish()).toBe('shared/' + (await latest(contact)))
  expect((await call('shared/' + id, contact)).status).toBe(403)
  await manage({ action: 'revoke', version: (await manage()).body.version })
  expect(await latest(contact)).toBeNull()
})

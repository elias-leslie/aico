import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WebStore } from './db'
import { Router } from './http'
import { type assistWorkflow, registerProjectWorkflows } from './project-workflows'
import { type RequestUser, resolvePermissions, UserDirectory } from './users'

function user(name: string, role: RequestUser['role'], projects = ['app']) {
  return {
    name,
    email: name.toLowerCase() + '@example.com',
    role,
    permissions: resolvePermissions(role, { projects }),
    mode: 'cloudflare-access' as const,
    multiUser: true,
  }
}
const owner = user('Owner', 'owner')
const editor = user('Editor', 'collaborator')
const other = user('Other', 'collaborator')
const outsider = user('Outsider', 'collaborator', ['another'])
const proposal = {
  title: 'Sign up',
  summary: 'Send a reply.',
  questions: ['Where?\nOnline • In person'],
  steps: [
    { title: 'Ask', detail: 'Request permission.', branches: [{ label: 'Yes', to: 2 }] },
    { title: 'Send', detail: 'Thank them.', branches: [] },
  ],
}
const shared = {
  ...proposal,
  source: 'Form.pdf',
  notes: 'Ask about timing.',
  editors: [editor.email],
}
const save = (workflow: unknown) => ({ action: 'save', workflow })

function fixture() {
  const store = new WebStore(':memory:', { hostName: 'test' })
  onTestFinished(() => store.close())
  const registry = { get: () => ({ root_path: null }) }
  const users = new UserDirectory({ users: [owner, editor, other, outsider] })
  const router = new Router()
  const assist = vi.fn<typeof assistWorkflow>()
  registerProjectWorkflows(router, { store, registry, users: () => users, assist })
  async function call(who: RequestUser, input?: unknown, project = 'app') {
    const json = typeof input === 'string' ? input : JSON.stringify(input)
    const req = Readable.from(input ? [Buffer.from(json)] : []) as IncomingMessage
    req.method = input ? 'POST' : 'GET'
    const url = new URL('https://example.test/api/projects/' + project + '/workflows')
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
  return { call, assist }
}

it('shares only selected workflows with named signed-in editors who can access this project', async () => {
  const { call } = fixture()
  const {
    body: { workflow },
  } = await call(owner, save(shared))
  expect(workflow).toMatchObject(shared)
  await call(owner, save({ ...proposal, title: 'Private' }))
  expect((await call(owner)).body.workflows).toHaveLength(2)
  expect(
    (await call(owner)).body.availableEditors.map((e: { email: string }) => e.email).sort(),
  ).toEqual([editor.email, other.email])
  const { body } = await call(editor)
  expect(body).toMatchObject({ owner: false, availableEditors: [], workflows: [proposal] })
  expect(JSON.stringify(body)).not.toContain('@example.com')
  expect((await call(other)).body.workflows).toEqual([])
  expect((await call(outsider)).status).toBe(403)
  expect((await call({ ...editor, multiUser: false })).status).toBe(403)
  expect((await call(owner, save({ ...shared, editors: [outsider.email] }))).status).toBe(422)
  expect((await call(owner, save(workflow), 'another')).status).toBe(403)
  expect((await call(editor, save(proposal))).status).toBe(403)
  expect((await call(editor, save({ ...workflow, editors: [other.email] }))).status).toBe(403)
  expect((await call(other, save(body.workflows[0]))).status).toBe(403)
  const update = await call(
    editor,
    save({ ...body.workflows[0], notes: 'Ready', updatedBy: 'Fake' }),
  )
  expect(update.body.workflow).toMatchObject({ notes: 'Ready', updatedBy: 'Editor' })
  expect(update.body.workflow.editors).toBeUndefined()
  expect((await call(owner, save(workflow))).status).toBe(409)
  const latest = (await call(owner)).body.workflows.find(
    (w: { id: string }) => w.id === workflow.id,
  )
  expect(latest.editors).toEqual([editor.email])
  expect((await call(owner, save({ ...latest, editors: [] }))).status).toBe(200)
  expect((await call(editor)).body.workflows).toEqual([])
  expect((await call(editor, save(update.body.workflow))).status).toBe(403)
})

it('rejects empty workflows and broken destinations', async () => {
  const { call } = fixture()
  for (const steps of [
    [],
    [{ title: 'Ask', branches: [{ label: 'Yes', to: 2 }] }],
    [{ title: '  ' }],
  ])
    expect((await call(owner, save({ ...shared, steps }))).status).toBe(422)
})

it('round-trips manual positions through shared edits and restores automatic layout on omission', async () => {
  const { call } = fixture()
  await call(owner, save(shared))
  const [original] = (await call(editor)).body.workflows
  expect(original.steps).toStrictEqual(proposal.steps)
  const position = { x: -42.375, y: 0 }
  const steps = [{ ...proposal.steps[0], position }, proposal.steps[1]]
  expect((await call(other, save({ ...original, steps }))).status).toBe(403)
  const result = await call(editor, save({ ...original, steps }))
  expect(result.body.workflow.steps).toStrictEqual(steps)
  expect(result.body.workflow.editors).toBeUndefined()
  const [moved] = (await call(owner)).body.workflows
  expect(moved).toMatchObject({ ...shared, steps, updatedBy: 'Editor' })
  expect((await call(editor, save(original))).status).toBe(409)
  const reset = await call(owner, save({ ...moved, steps: proposal.steps }))
  expect(reset.body.workflow.steps).toStrictEqual(proposal.steps)
  expect((await call(editor)).body.workflows[0].steps).toStrictEqual(proposal.steps)
})

it('rejects malformed and non-finite coordinates without storing a partial workflow', async () => {
  const { call } = fixture()
  for (const position of [
    null,
    [1, 2],
    '1,2',
    { x: 0 },
    { y: 1 },
    { x: '1', y: 2 },
    { x: 1, y: null },
    { x: true, y: 0 },
    { x: 'overflow', y: 0 },
    { x: 0, y: 'overflow' },
  ]) {
    const steps = [proposal.steps[0], { ...proposal.steps[1], position }]
    // A JSON number can overflow a JS double. JSON.stringify(Infinity) would send null.
    const json = JSON.stringify(save({ ...shared, steps })).replace('"overflow"', '1e400')
    expect((await call(owner, json)).status).toBe(422)
  }
  expect((await call(owner)).body.workflows).toEqual([])
})

it('returns unsaved proposals, reviews only saved content, and checks versions again after AI returns', async () => {
  const { call, assist } = fixture()
  const brief = { action: 'generate', brief: 'Sign up for the pilot' }
  const generation = { proposal, model: 'demo' }
  assist.mockResolvedValueOnce(generation)
  expect((await call(editor, brief)).status).toBe(403)
  expect((await call(owner, brief)).body).toEqual(generation)
  expect((await call(owner)).body.workflows).toEqual([])
  const {
    body: { workflow },
  } = await call(
    owner,
    save({
      ...shared,
      steps: [{ ...proposal.steps[0], position: { x: 10, y: 30 } }, proposal.steps[1]],
    }),
  )
  const review = { action: 'review', workflow: { ...workflow, notes: 'Override' } }
  const result = { findings: ['Check timing.'], model: 'demo' }
  assist.mockResolvedValueOnce(result)
  expect((await call(other, review)).status).toBe(403)
  expect((await call(editor, review)).body).toEqual(result)
  expect(assist).toHaveBeenLastCalledWith(
    { action: 'review', workflow: { ...proposal, notes: shared.notes } },
    expect.any(String),
  )
  assist.mockImplementationOnce(async () => {
    await call(owner, save({ ...workflow, title: 'New' }))
    return result
  })
  expect((await call(editor, review)).status).toBe(409)
  expect((await call(editor, review)).status).toBe(409)
  expect(assist).toHaveBeenCalledTimes(3)
})

it('persists explicit exits and rejects conflicting choices or invalid end markers', async () => {
  const { call, assist } = fixture()
  const steps = [
    { ...proposal.steps[0], terminal: false, branches: [] },
    { ...proposal.steps[1], terminal: true },
  ]
  const saved = await call(owner, save({ ...shared, steps }))
  expect(saved.body.workflow.steps).toStrictEqual(steps)
  const [workflow] = (await call(editor)).body.workflows
  expect(workflow.steps).toStrictEqual(steps)
  for (const terminal of [null, 0, 'false', {}, true]) {
    const invalid = [{ ...proposal.steps[0], terminal }, steps[1]]
    expect((await call(editor, save({ ...workflow, steps: invalid }))).status).toBe(422)
  }
  assist.mockResolvedValueOnce({ findings: ['Check the outcome.'], model: 'demo' })
  await call(editor, { action: 'review', workflow })
  expect(assist).toHaveBeenCalledWith(
    { action: 'review', workflow: { ...proposal, steps, notes: shared.notes } },
    expect.any(String),
  )
})

import { randomUUID } from 'node:crypto'
import type { ProjectWorkflow, WorkflowContent, WorkflowList } from '@aico/shared/project-workflow'
import { maskSecrets } from '@aico/shared/secrets'
import { billingPrompt } from './billing-prompt'
import type { WebStore } from './db'
import {
  objectBody,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import { billingResponse } from './invoice-work'
import { HttpError } from './tether'
import { canAccessProject, type UserDirectory } from './users'

type Stored = ProjectWorkflow & { editors: string[] }
interface Row {
  projectId: string
  workflow: Stored
}
interface Deps {
  store: WebStore
  registry: {
    get(
      id: string,
    ):
      | { root_path: string | null; archived?: boolean; retired_at?: number | null }
      | null
      | undefined
  }
  users(): UserDirectory
  assist?: typeof assistWorkflow
}

const kind = 'project-workflow'
const denied = () => new HttpError(403, 'You don’t have access to this workflow.')
const conflict = () =>
  new HttpError(409, 'Someone else saved changes. Compare the latest copy with your edits.')

function heading(row: Record<string, unknown>, key: string) {
  const text = requiredString(row, key, { max: 240 }).trim()
  if (!text || /[\n\r]/.test(text))
    throw new HttpError(422, 'Use a single line for each title or choice.')
  return text
}

function lines(value: unknown) {
  if (
    !Array.isArray(value) ||
    !value.every((line) => typeof line === 'string' && line.trim() && line.length <= 4000)
  )
    throw new HttpError(422, 'Enter each item as text.')
  return value.map((line) => line.trim())
}

function position(value: unknown) {
  const { x, y } = objectBody(value)
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y))
    throw new HttpError(422, 'Each step position needs two finite coordinates.')
  return { x, y }
}

export function parseContent(raw: unknown): WorkflowContent {
  const input = objectBody(raw)
  const steps = input.steps
  if (!Array.isArray(steps) || !steps.length) throw new HttpError(422, 'Add at least one step.')
  return {
    title: heading(input, 'title'),
    summary: optionalString(input, 'summary', { max: 4000 })?.trim() ?? '',
    questions: lines(input.questions ?? []),
    steps: steps.map((item) => {
      const step = objectBody(item)
      const branches = step.branches ?? []
      if (!Array.isArray(branches)) throw new HttpError(422, 'Check the choices in each step.')
      if (step.terminal !== undefined && typeof step.terminal !== 'boolean')
        throw new HttpError(422, 'Check which steps end a path.')
      if (step.terminal && branches.length)
        throw new HttpError(422, 'Remove the choices before ending a path here.')
      return {
        title: heading(step, 'title'),
        detail: optionalString(step, 'detail', { max: 8000 })?.trim() ?? '',
        ...(step.position === undefined ? {} : { position: position(step.position) }),
        ...(step.terminal === undefined ? {} : { terminal: step.terminal }),
        branches: branches.map((b) => {
          const branch = objectBody(b)
          const to = branch.to
          if (typeof to !== 'number' || !Number.isInteger(to) || to < 1 || to > steps.length)
            throw new HttpError(422, 'Choose a valid step for each branch.')
          return { label: heading(branch, 'label'), to }
        }),
      }
    }),
  }
}

export function selectedWorkflow(store: WebStore, projectId: string, id: string, version: string) {
  const row: Row | null = JSON.parse(store.ownerBilling(kind + ':' + id) ?? 'null')
  if (row?.projectId !== projectId || row.workflow.version !== version) throw conflict()
  return parseContent(row.workflow)
}

const text = { type: 'string' }
const list = (items: unknown) => ({ type: 'array', items })
const record = (properties: Record<string, unknown>) => ({
  type: 'object',
  required: Object.keys(properties),
  additionalProperties: false,
  properties,
})
const generateSchema = record({
  title: text,
  summary: text,
  questions: list(text),
  steps: list(
    record({
      title: text,
      detail: text,
      branches: list(record({ label: text, to: { type: 'integer' } })),
    }),
  ),
})
const reviewSchema = record({ findings: list(text) })

type Job =
  | { action: 'generate'; brief: string }
  | { action: 'review'; workflow: WorkflowContent & { notes: string } }
// The no-tool review route gets only the selected workflow or the new brief.
// Returning an editable proposal never overwrites an author's work.
export async function assistWorkflow(job: Job, cwd: string) {
  const generate = job.action === 'generate'
  const answer = await billingResponse(
    'summary',
    {
      cwd,
      schema: generate ? generateSchema : reviewSchema,
      question: billingPrompt('project-workflow-review') + '\n' + maskSecrets(JSON.stringify(job)),
    },
    (raw) => {
      try {
        if (maskSecrets(JSON.stringify(raw)) !== JSON.stringify(raw)) return
        if (generate) return { proposal: parseContent(raw) }
        const findings = lines(objectBody(raw).findings)
        if (findings.length) return { findings }
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
      }
    },
  )
  return { ...answer.result, model: answer.model }
}

export function registerProjectWorkflows(router: Router, deps: Deps) {
  const { store, registry, assist = assistWorkflow } = deps
  const path = '/api/projects/:id/workflows'
  const access = { collaborator: true }
  function permissions({ user, params: { id } }: RequestContext) {
    if (!canAccessProject(user, id)) throw denied()
    const project = registry.get(id)
    if (!project || project.archived || project.retired_at != null)
      throw new HttpError(404, 'Project unavailable.')
    const owner = !user || user.role === 'owner'
    const dir = deps.users()
    const availableEditors = dir
      .list()
      .filter(({ email }) => {
        const result = dir.resolve({ viaCloudflare: true, email })
        return result.ok && result.user.role === 'collaborator' && canAccessProject(result.user, id)
      })
      .map(({ email, name }) => ({ email: email.toLowerCase(), name }))
    const email = user?.email?.toLowerCase()
    if (
      !owner &&
      (!user?.multiUser ||
        user.mode !== 'cloudflare-access' ||
        !availableEditors.some((e) => e.email === email))
    )
      throw denied()
    const visible = (row: Row | null) =>
      row?.projectId === id && (owner || (!!email && row.workflow.editors.includes(email)))
    function present(workflow: Stored): ProjectWorkflow {
      const { editors, ...shared } = workflow
      return owner ? { ...shared, editors } : shared
    }
    return { owner, availableEditors, visible, present, cwd: project.root_path ?? process.cwd() }
  }
  router.on(
    'GET',
    path,
    (ctx): WorkflowList => {
      const { owner, availableEditors, visible, present } = permissions(ctx)
      const workflows = store
        .listOwnerBilling(kind)
        .map(({ data }): Row => JSON.parse(data))
        .filter(visible)
        .map(({ workflow }) => present(workflow))
        .sort((a, b) => a.title.localeCompare(b.title))
      return { owner, availableEditors: owner ? availableEditors : [], workflows }
    },
    access,
  )
  router.on(
    'POST',
    path,
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const { owner, availableEditors, present, cwd } = permissions(ctx)
      const action = requiredString(body, 'action')
      if (action === 'generate') {
        if (!owner) throw denied()
        const brief = requiredString(body, 'brief', { max: 32000 }).trim()
        if (!brief) throw new HttpError(422, 'Describe the workflow first.')
        return assist({ action, brief }, cwd)
      }
      const input = objectBody(body.workflow)
      const id = optionalString(input, 'id')
      const current = () => {
        const row: Row | null = JSON.parse(store.ownerBilling(kind + ':' + id) ?? 'null')
        if (!row || !permissions(ctx).visible(row)) throw denied()
        if (row.workflow.version !== input.version) throw conflict()
        return row.workflow
      }
      const prior = id === undefined ? null : current()
      if (action === 'review') {
        if (!prior) throw new HttpError(422, 'Save the workflow before reviewing it.')
        const { title, summary, steps, questions, notes } = prior
        const content = steps.map(({ position: _position, ...step }) => step)
        const review = await assist(
          { action, workflow: { title, summary, steps: content, questions, notes } },
          cwd,
        )
        current()
        return review
      }
      if (action !== 'save') throw new HttpError(422, 'Unknown workflow action.')
      if (!owner && (!prior || input.editors !== undefined)) throw denied()
      if (!prior && input.version !== undefined) throw conflict()
      let editors = prior?.editors ?? []
      if (input.editors !== undefined) {
        editors = [...new Set(lines(input.editors).map((email) => email.toLowerCase()))]
        if (editors.some((email) => !availableEditors.some((e) => e.email === email)))
          throw new HttpError(422, 'Only people with access to this project can edit a workflow.')
      }
      const workflow: Stored = {
        ...parseContent(input),
        id: id ?? randomUUID(),
        version: randomUUID(),
        notes: optionalString(input, 'notes', { max: 32000 })?.trim() ?? '',
        source: owner
          ? (optionalString(input, 'source', { max: 512 })?.trim() ?? prior?.source ?? '')
          : (prior?.source ?? ''),
        editors,
        updatedAt: Date.now(),
        updatedBy: ctx.user?.name || 'Owner',
      }
      store.saveOwnerBilling(kind + ':' + workflow.id, { projectId: ctx.params.id, workflow })
      return { workflow: present(workflow) }
    },
    access,
  )
}

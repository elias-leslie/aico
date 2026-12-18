import { randomUUID } from 'node:crypto'
import type { AskPort, AskRequest } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { ASK_LIMITS } from '@aico/tether-client/asks'
import { agreement, billingCycle } from './billing-cycle'
import type { WebStore } from './db'
import { objectBody, optionalString, type Router, requiredString } from './http'
import { ownerDay } from './owner-billing'
import { HttpError } from './tether'

export interface Milestone {
  id: string
  version: string
  title: string
  target: string | null
  confirmed: boolean
  checkOn: string | null
  scope: string
  waitingOn: string
  done: boolean
  archived?: boolean
  review?: {
    outlook: 'unknown' | 'on-track' | 'at-risk' | 'blocked'
    why: string
    steps: string[]
    question: string
    asOf: string
  }
}

interface Project {
  name: string
  root_path: string | null
  archived?: boolean
  retired_at?: number | null
}

interface Deps {
  store: WebStore
  registry: { get(id: string): Project | null | undefined }
  asks: AskPort
  publicHost: string | null
  review: (projectId: string, m: Milestone) => Promise<NonNullable<Milestone['review']>>
  now?: () => number
}

// One private synced row per milestone. Reminders never change the editable version.
interface Row {
  projectId: string
  milestone: Milestone
  handled?: string
  notice?: { id: string; day: string }
}

const kind = 'project-milestone'
const changed = () => new HttpError(409, 'This milestone changed. Reload it before continuing.')
const archived = (p: Project) => p.archived || p.retired_at != null

function read(store: WebStore, key: string): Row | null {
  return JSON.parse(store.ownerBilling(key) ?? 'null')
}

function allMilestones(store: WebStore, projectId: string): Milestone[] {
  return store
    .listOwnerBilling(kind)
    .map(({ data }) => JSON.parse(data) as Row)
    .filter((row) => row.projectId === projectId)
    .map((row) => row.milestone)
    .sort(
      (a, b) =>
        Number(a.done) - Number(b.done) ||
        (a.target ?? 'z').localeCompare(b.target ?? 'z') ||
        a.title.localeCompare(b.title),
    )
}

// Only the owner's milestone manager needs the archive. Leave it out of
// timeline snapshots, shared records, readiness reviews and billing drafts.
export function projectMilestones(store: WebStore, projectId: string): Milestone[] {
  return allMilestones(store, projectId).filter((item) => !item.archived)
}

// Named timeline invitations omit private reminders, assessments and notes.
export function milestoneSummary({ id, title, target, confirmed, done }: Milestone) {
  return { id, title, target, confirmed, done }
}

export function milestoneDate(input: Record<string, unknown>, key: string) {
  const value = optionalString(input, key, { pattern: /^\d{4}-\d\d-\d\d$/ })
  if (!value) return null
  const day = Date.parse(value)
  if (
    !Number.isFinite(day) ||
    value.startsWith('0000') ||
    new Date(day).toISOString().slice(0, 10) !== value
  )
    throw new HttpError(422, 'Enter a valid calendar date.')
  return value
}

export function milestoneTitle(input: Record<string, unknown>) {
  const title = requiredString(input, 'title', { max: 160 }).trim()
  if (!title || /[\r\n]/.test(title)) throw new HttpError(422, 'Enter a one-line milestone name.')
  return title
}

function edit(input: Record<string, unknown>, id: string, done: boolean): Milestone {
  const title = milestoneTitle(input)
  const target = milestoneDate(input, 'target')
  if (typeof input.confirmed !== 'boolean' || (input.confirmed && !target))
    throw new HttpError(422, 'Only a milestone with a date can have a confirmed date.')
  return {
    id,
    version: randomUUID(),
    done,
    title,
    target,
    confirmed: input.confirmed,
    checkOn: milestoneDate(input, 'checkOn'),
    scope: optionalString(input, 'scope', { max: 4000 })?.trim() ?? '',
    waitingOn: optionalString(input, 'waitingOn', { max: 4000 })?.trim() ?? '',
  }
}

// Apply only the proposed title/date. Preserve private fields and let the
// normal reminder pass reconcile any open card for the old date.
export function applyTimelineChange(
  store: WebStore,
  projectId: string,
  id: string,
  title: string,
  target: string | null,
) {
  const key = kind + ':' + id
  const prior = read(store, key)
  if (prior && (prior.projectId !== projectId || prior.milestone.done || prior.milestone.archived))
    throw changed()
  const confirmed = !!target && prior?.milestone.target === target
  const milestone = edit({ ...prior?.milestone, title, target, confirmed }, id, false)
  store.saveOwnerBilling(key, { ...prior, projectId, milestone })
}

// A missed check-in and a due target need one current card, even after downtime.
function due(m: Milestone, today: string) {
  if (m.done || m.archived) return
  return [m.checkOn, m.target]
    .filter((d): d is string => !!d && d <= today)
    .sort()
    .at(-1)
}

function reminder(row: Row, project: Project, day: string, host: string | null): AskRequest {
  const { milestone: m, projectId } = row
  const plain = (text: string) =>
    maskSecrets(text)
      .replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
      .trim()
  const clip = (text: string, limit: number) =>
    [...text].length <= limit ? text : [...text].slice(0, limit - 1).join('') + '…'
  // Tether merges identical questions. The card hides this suffix.
  const suffix = `? (#${m.id.slice(0, 6)})`
  const title = plain(`Review ${project.name} · ${m.title}`)
  const { review } = m
  const body = [
    day !== m.target && `Check-in scheduled for ${day}.`,
    m.target && `${m.confirmed ? 'Confirmed' : 'Tentative'} target is ${m.target}.`,
    review &&
      `Assessment as of ${review.asOf} was ${review.outlook.replace('-', ' ')}. ${review.why}`,
    'Open Roadmap to review progress, update dates or mark it complete.',
  ]
    .filter(Boolean)
    .join(' ')
  return {
    origin: 'notice',
    requester: 'Aico Plan',
    question: clip(title, ASK_LIMITS.question - suffix.length) + suffix,
    body: clip(plain(body), ASK_LIMITS.body),
    open: host
      ? `https://${host}/projects?id=${encodeURIComponent(projectId)}&tab=roadmap#milestones`
      : null,
    options: [],
    command: null,
  }
}

// Capture planning as evidence, never as a new time entry. Events are
// idempotent within a billing period. No private roadmap text enters a PDF.
function planningEvidence(
  store: WebStore,
  id: string,
  today: string,
  m: Milestone,
  previous: Milestone | undefined,
  action: string,
) {
  if (m.done || m.archived || !store.billingEnabled(id)) return
  const plan = agreement(store, id)
  if (!plan || today < plan.first) return
  const facts: string[] = []
  if (action === 'save') {
    if (m.scope && m.scope !== previous?.scope)
      facts.push(
        'Project management included mapping milestones and recording what each phase needs.',
      )
    if (m.waitingOn && m.waitingOn !== previous?.waitingOn)
      facts.push('Tracked open decisions and dependencies in the project plan.')
  } else if (action === 'review')
    facts.push('Reviewed the project timeline for risks and remaining steps.')
  if (!facts.length) return
  const key = 'billing-evidence:' + id + ':' + billingCycle(plan, today).from
  const existing: string = JSON.parse(store.ownerBilling(key) ?? '""')
  const added = facts.filter((f) => !existing.includes(f))
  if (added.length) store.saveOwnerBilling(key, [existing, ...added].filter(Boolean).join('\n'))
}

export function registerMilestones(router: Router, deps: Deps): () => Promise<void> {
  const { store, registry, asks, publicHost, now = Date.now } = deps
  const path = '/api/projects/:id/milestones'
  const owner = { ownerOnly: true }
  const today = () => ownerDay(now())
  const requireProject = (id: string) => {
    const project = registry.get(id)
    if (!project) throw new HttpError(404, 'Project not found.')
    if (archived(project)) throw new HttpError(409, 'The project is archived.')
  }
  const response = (id: string) => ({ today: today(), milestones: allMilestones(store, id) })
  router.on(
    'GET',
    path,
    ({ params }) => {
      requireProject(params.id)
      return response(params.id)
    },
    owner,
  )

  router.on(
    'POST',
    path,
    async (ctx) => {
      const projectId = ctx.params.id
      requireProject(projectId)
      const body = objectBody(await ctx.body())
      const action = requiredString(body, 'action')
      const input = objectBody(body.milestone)
      const priorId = optionalString(input, 'id')
      const id = priorId ?? randomUUID()
      const key = kind + ':' + id
      const current = () => {
        const row = read(store, key)
        if (!row || row.projectId !== projectId || row.milestone.version !== input.version)
          throw changed()
        return row
      }
      let row = priorId !== undefined ? current() : null
      const prior = row?.milestone
      if (prior?.archived && action !== 'reopen' && action !== 'remove')
        throw new HttpError(409, 'Restore the archived milestone before editing it.')
      let milestone: Milestone | null
      if (action === 'save') {
        if (!prior && input.version != null) throw changed()
        milestone = edit(input, id, prior?.done ?? input.done === true)
      } else {
        if (!prior) throw new HttpError(422, 'Choose a saved milestone.')
        if (action === 'remove') milestone = null
        else if (action === 'archive')
          milestone = { ...prior, archived: true, version: randomUUID() }
        else if (action === 'reopen' && prior.archived) {
          milestone = { ...prior, version: randomUUID() }
          delete milestone.archived
        } else if (action === 'complete' || action === 'reopen') {
          milestone = { ...prior, done: action === 'complete', version: randomUUID() }
          if (!milestone.done) delete milestone.review
        } else if (action === 'review') {
          if (prior.done) throw new HttpError(409, 'Reopen the milestone to review it.')
          const review = await deps.review(projectId, prior)
          requireProject(projectId)
          row = current()
          milestone = { ...prior, version: randomUUID(), review }
        } else throw new HttpError(422, 'Unknown milestone action.')
      }

      if (row?.notice) {
        await asks.close(
          row.notice.id,
          action === 'complete' || action === 'review' ? 'done' : 'withdraw',
        )
        current()
      }
      const day = milestone && due(milestone, today())
      const handled =
        day && action !== 'reopen' && (day === prior?.target || day === prior?.checkOn)
          ? day
          : undefined
      store.saveOwnerBilling(key, milestone ? { projectId, milestone, handled } : null)
      if (milestone) planningEvidence(store, projectId, today(), milestone, prior, action)
      return response(projectId)
    },
    owner,
  )

  async function reconcile(key: string, row: Row, date: string) {
    let day = due(row.milestone, date)
    if (!row.notice && (!day || row.handled === day)) return
    const project = registry.get(row.projectId)
    if (!project || archived(project)) day = undefined
    if (row.notice) {
      if (day === row.notice.day) return
      await asks.close(row.notice.id, 'withdraw')
      if (read(store, key)?.milestone.version !== row.milestone.version) return
      delete row.notice
      store.saveOwnerBilling(key, row)
    }
    if (!project || !day || day === row.handled) return
    const id = await asks.create(reminder(row, project, day, publicHost))
    // A user can edit or complete the milestone while Tether is filing the card.
    if (read(store, key)?.milestone.version !== row.milestone.version) {
      await asks.close(id, 'withdraw')
      return
    }
    store.saveOwnerBilling(key, { ...row, notice: { id, day } })
  }

  async function runDue() {
    const date = today()
    // A failed delivery should not prevent the other projects' reminders.
    const results = await Promise.allSettled(
      store.listOwnerBilling(kind).map(({ id, data }) => reconcile(id, JSON.parse(data), date)),
    )
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }
  let running: Promise<void> | undefined
  return () =>
    (running ??= runDue().finally(() => {
      running = undefined
    }))
}

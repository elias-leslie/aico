import type { Registry } from '@aico/tasks'
import { expect, it, onTestFinished } from 'vitest'
import { activeBlocks } from './billing-cycle'
import { WebStore } from './db'
import { draftReviews, preferences, publicTextPolicy } from './invoice-work'
import { monthlyReview } from './monthly-review'
import { TimeActivityRecorder } from './time'

const owner = 'owner@example.test'
const session = '1bab1e01'
const project = 'seeyousunday'
const start = Date.parse('2026-12-13T17:00:00Z')
const minute = 60_000

function setup() {
  const items = [
    { id: 'aico', name: 'Aico' },
    { id: 'ops', name: 'Site tools', supportRepo: true },
    { id: project, name: 'See You Sunday' },
    { id: 'cedar', name: 'Cedar' },
  ] as ReturnType<Registry['list']>
  const registry = {
    list: () => items,
    get: (id: string) => items.find((p) => p.id === id) ?? null,
  }
  const store = new WebStore(':memory:', { hostName: 'test' })
  onTestFinished(() => store.close())
  for (const id of [project, 'cedar']) {
    store.upsertProjectSettings(id, { billingEnabled: true })
    store.saveOwnerBilling(`agreement:${id}`, { owner, trackingFrom: start, first: '2026-12-12' })
  }
  const recorder = new TimeActivityRecorder({ store, registry, throttleMs: 30_000 })
  const send = (
    offset: number,
    submitted?: string,
    other: Partial<Parameters<typeof recorder.record>[0]> = {},
  ) =>
    recorder.record({
      projectId: 'aico',
      sessionId: session,
      kind: 'ws_input',
      at: start + offset * minute,
      userEmail: owner,
      submitted,
      ...other,
    })
  const activity = (projectId = project) => store.listTimeActivity({ projectId })
  const rules = publicTextPolicy(registry, store, project)
  const blocks = () =>
    activeBlocks(
      [...activity(), ...activity(''), ...activity('cedar')],
      project,
      start + 60 * minute,
      5,
      15,
    )
  const review = () => {
    const entries = blocks().map((b) =>
      store.createTimeEntry({
        projectId: project,
        userEmail: owner,
        source: 'auto',
        sourceRef: b.key,
        startedAt: b.started_at,
        endedAt: b.ended_at,
        rawMinutes: b.raw_minutes,
        billableMinutes: b.billable_minutes,
      }),
    )
    return () =>
      monthlyReview(
        store,
        entries,
        draftReviews(
          store,
          { id: project, rootPath: null },
          entries,
          rules,
          preferences(store, project),
        ),
        rules,
        '2026-12-12',
      )
  }
  return { store, send, activity, review, blocks, recorder, rules }
}

it('flags related owner sends across a working session even without an agent outcome', () => {
  const { send, activity, review, blocks } = setup()
  send(0)
  send(0.1, 'Please onboard Robin for See You Sunday in Aico.')
  send(1)
  send(1.1, 'Can we set up the Mac?')
  send(2, 'How about the workspace?')
  send(3, 'Please share the review site.')
  send(4, 'Next check my calendar.')
  send(5, 'How about access?')
  expect(activity()).toHaveLength(4)
  expect(activity('aico')).toEqual([])
  for (const event of activity()) {
    expect(event.session_id).toBeNull()
    expect(event.ref).toBeNull()
    expect(JSON.parse(event.meta_json ?? 'null')).toEqual({ beneficiaryHint: true })
  }
  expect(blocks()).toMatchObject([{ raw_minutes: 4, billable_minutes: 15 }])
  const result = review()()
  expect(result.status).toMatchObject({ reviewedMinutes: 0, pendingMinutes: 0, flaggedMinutes: 15 })
  expect(JSON.stringify(result)).not.toMatch(/Robin|Aico|1bab1e01|Mac|workspace/)
})

it('considers shared platform changes for the client and stops on billing admin or another client', () => {
  const { send, activity } = setup()
  send(0, 'Improve backups in Aico for seeyousunday.')
  send(1, 'Also verify recovery and protection.')
  send(2, 'Check status and monitoring.')
  send(3, 'Now handle the retainer for See You Sunday.')
  send(4, 'Check backup status.')
  send(5, 'Prepare seeyousunday invoices.')
  send(6, 'Compare seeyousunday and Cedar access.')
  send(7, 'Do not bill for seeyousunday onboarding.')
  send(8, 'Check backup status for seeyousunday.')
  send(9, 'Set up chat access for Cedar.')
  send(10, 'Check infrastructure.')
  expect(activity().map((e) => (e.at - start) / minute)).toEqual([0, 1, 2, 8])
  expect(activity('cedar')).toHaveLength(2)
})

it('recognizes the tool from a third workspace and follows up on a confirmed project', () => {
  const { send, recorder, rules, activity } = setup()
  send(0, 'Review SeeYouSunday backup status in Aico.', { projectId: 'operations' })
  send(1, 'Prepare the team.')
  recorder.outcomes.submit(
    project,
    owner,
    {
      session,
      ref: 'handoff',
      title: 'Team setup',
      summary: 'Prepared the team for shared site reviews.',
    },
    rules,
    () => false,
  )
  send(2, 'Grant the permissions you recommended.')
  send(3, 'Check connectivity and handoff.')
  expect(activity()).toHaveLength(4)
  expect(JSON.parse(activity()[3]!.meta_json!)).toEqual({ beneficiaryHint: true })
})

it('keeps the owner’s turn across another user and never extends it on scroll or typing', () => {
  const { send, activity, blocks } = setup()
  send(0, 'Check SeeYouSunday monitoring using Site tools.')
  send(1, undefined, { kind: 'attention' })
  send(2, 'Something else', { userEmail: 'guest@example.test' })
  send(3)
  send(4, undefined, { kind: 'ask_answered' })
  expect(blocks()).toMatchObject([{ raw_minutes: 5 }])
  send(7, 'Verify the backup.')
  send(9, 'Unrelated task')
  send(11, 'Check seeyousunday setup', { projectId: null })
  expect(activity()).toHaveLength(3)
  expect(blocks().map((b) => b.raw_minutes)).toEqual([5, 2, 5])
})

it.each(['ws_input', 'chat_send'] as const)(
  'confirms a %s hint once on the original clock without agent time',
  (kind) => {
    const { send, activity, review, blocks, recorder, rules } = setup()
    send(0, 'Please check seeyousunday backups', { kind })
    if (kind === 'ws_input') send(1)
    expect(blocks()).toMatchObject([{ raw_minutes: 5, billable_minutes: 15 }])
    const read = review()
    expect(read().status.flaggedMinutes).toBe(15)
    const outcome = {
      session,
      ref: 'backup',
      title: 'Site protection',
      summary: 'Verified recovery of the website.',
    }
    const submit = () => recorder.outcomes.submit(project, owner, outcome, rules, () => false)
    expect(submit().duplicate).toBe(false)
    expect(submit().duplicate).toBe(true)
    expect(activity()).toHaveLength(1)
    expect(read().status).toMatchObject({ reviewedMinutes: 15, flaggedMinutes: 0 })
  },
)

it('never borrows another session, role, already tracked input, or closed tracking window', () => {
  const { store, send, activity } = setup()
  const prompt = 'Check seeyousunday access.'
  send(-1, prompt)
  send(0, prompt, { kind: 'attention' })
  send(1, prompt, { kind: 'git_commit' })
  send(2, prompt, { userEmail: 'guest@example.test' })
  send(3, prompt, { projectId: 'cedar' })
  send(4, 'Check workspace access.')
  store.setSessionOwner(session, 'guest@example.test', 'Guest')
  send(5, prompt)
  expect(activity()).toEqual([])
  expect(activity('cedar')).toMatchObject([{ session_id: session, meta_json: null }])
  store.setSessionOwner(session, owner, 'Owner')
  send(6, prompt)
  send(7, 'Check workspace access.', { sessionId: 'aabbccdd' })
  send(8, '')
  send(9, 'Check workspace access.')
  store.upsertProjectSettings(project, { billingEnabled: false })
  send(10, prompt)
  expect(activity()).toHaveLength(1)
})

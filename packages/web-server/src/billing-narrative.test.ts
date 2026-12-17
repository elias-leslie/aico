import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { withAutomaticBilling } from './automatic-ai'
import { reviewNarrative, savedNarrative } from './billing-narrative'
import { resolveTime } from './billing-reconciliation'
import { WebStore } from './db'
import { draftReviews, preferences, publicTextPolicy } from './invoice-work'
import type { monthlyReview } from './monthly-review'

const { ask, billingPrompt } = vi.hoisted(() => ({
  ask: vi.fn(),
  billingPrompt: vi.fn(() => 'Review fixture'),
}))
vi.mock('@aico/agent', async (original) => ({
  ...(await original<typeof import('@aico/agent')>()),
  ask,
}))
vi.mock('./billing-drafts', () => ({ billingPrompt }))

const period = '2028-05-12'
const copy = {
  progress: ['Visitors can search 1,250 addresses.', 'We tested the mobile map.'],
  invoice: ['We added location search and tested the map.'],
  highlight: 'On May 17, visitors saved 18 addresses.',
}
const reply = (data: unknown) => ({
  outcome: { kind: 'done', model: 'test-reviewer', data },
})

function fixture() {
  const store = new WebStore(':memory:', { hostName: 'test' })
  const project = { id: 'orchard', rootPath: mkdtempSync(join(tmpdir(), 'billing-review-')) }
  onTestFinished(() => {
    store.close()
    rmSync(project.rootPath, { recursive: true })
    ask.mockReset()
    billingPrompt.mockClear()
  })
  writeFileSync(
    join(project.rootPath, 'ROADMAP.md'),
    '# Orchard\nA regional guide.\n\n## Now\n- Plan for 998 new stores\n\n## Next\n- Future expansion\n',
  )
  store.upsertProjectSettings(project.id, { billingEnabled: true })
  const facts = 'billing-evidence:' + project.id + ':' + period
  store.saveOwnerBilling(
    facts,
    'On May 17, visitors saved 18 addresses.\nDo not share owner@example.test',
  )
  const userEmail = 'consultant@example.test'
  const entries = ['Tested the mobile map.', 'Pending edit.', 'Disputed task.'].map((line, i) => {
    const at = Date.UTC(2028, 4, 17, 13 + i)
    const event = { userEmail, projectId: project.id, sessionId: 'test-session', at }
    const activity = store.recordTimeActivity({
      ...event,
      kind: 'ws_input',
      metaJson: JSON.stringify({ workNotes: [line] }),
    })
    if (!i)
      store.recordTimeActivity({
        ...event,
        kind: 'git_commit',
        metaJson: JSON.stringify({ subject: 'Add 1250 addresses' }),
      })
    return store.createTimeEntry({
      userEmail,
      projectId: project.id,
      startedAt: new Date(at).toISOString(),
      endedAt: new Date(at + 60_000).toISOString(),
      rawMinutes: 1,
      billableMinutes: 15,
      source: 'auto',
      sourceRef: 'clock:' + activity.id,
      note: 'Personal reminder',
    })
  })
  const rules = publicTextPolicy({ list: () => [] }, store, project.id)
  const reviews = draftReviews(store, project, entries, rules, preferences(store, project.id))
  const work: ReturnType<typeof monthlyReview>['work'] = {
    [entries[0].id]: {
      title: 'Discovery',
      description: 'Added address search.',
      brief: 'Updated maps.',
    },
    [entries[1].id]: { title: 'Work summary pending', description: 'Pending review.' },
    [entries[2].id]: { title: 'Time under review', description: 'Flagged activity.' },
  }
  const run = () => reviewNarrative(store, project, period, work, reviews)
  const read = () => savedNarrative(store, project.id, period, work)
  return { run, read, store, work, facts, project, entries }
}

it('reviews scoped evidence once and only publishes the client fields, without changing time', async () => {
  const { run, read, store, project, work, entries, facts } = fixture()
  const before = store.listTimeEntries()
  ask.mockResolvedValue(reply({ ...copy, privateNote: 'Keep this out of the PDF.' }))
  await run()
  await run()
  expect(ask).toHaveBeenCalledOnce()
  expect(billingPrompt).toHaveBeenCalledWith('billing-client-review')
  const { question, cwd } = ask.mock.calls[0][0]
  expect(cwd).toBe(project.rootPath)
  expect(question).toContain('Added address search.')
  expect(question).toContain('Tested the mobile map.')
  expect(question).toContain('Add 1250 addresses')
  expect(question).toContain('On May 17, visitors saved 18 addresses.')
  expect(question).toContain('A regional guide.')
  expect(question).toContain('Plan for 998 new stores')
  expect(question).not.toMatch(
    /example.test|Personal reminder|test-session|Pending|Disputed|Flagged|Future expansion/,
  )
  expect(read()).toEqual(copy)
  expect(store.listOwnerBilling('billing-narrative')[0].data).toContain('test-reviewer')
  expect(savedNarrative(store, project.id, '2028-06-12', work)).toBeUndefined()
  expect(store.listTimeEntries()).toEqual(before)
  store.saveOwnerBilling(facts, 'On May 17, visitors saved 18 addresses. New evidence.')
  expect(read()).toBeUndefined()
  await run()
  expect(ask).toHaveBeenCalledTimes(2)
  work[entries[0].id].description = 'Corrected an address.'
  expect(read()).toBeUndefined()
  delete work[entries[0].id]
  await run()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(read()).toBeUndefined()
})

it('rejects unsupported metrics and private copy, then accepts safe paragraphs without a highlight', async () => {
  const { run, read } = fixture()
  ask
    .mockResolvedValueOnce(reply({ ...copy, invoice: ['We opened 998 stores.'] }))
    .mockResolvedValueOnce(reply({ ...copy, progress: ['Contact owner@example.test'] }))
    .mockResolvedValueOnce(reply({ ...copy, highlight: '' }))
  await run()
  expect(ask).toHaveBeenCalledTimes(3)
  expect(read()).toEqual({ progress: copy.progress, invoice: copy.invoice })
})

it('tries the lighter automatic reviewer first and skips a disabled route', async () => {
  const { project, run, read } = fixture()
  ask
    .mockResolvedValueOnce({ outcome: { kind: 'refused', reason: 'model_denied' } })
    .mockResolvedValueOnce(reply(copy))
  await withAutomaticBilling(project.id, run, project.rootPath)
  expect(ask.mock.calls.map(([request]) => [request.model, request.usageSource])).toEqual([
    ['gemini-4-carbon-low', 'billing'],
    ['codex/gpt-6.2-sol', 'billing'],
  ])
  expect(read()).toEqual(copy)
})

it('does not save a response after evidence changes or billing is disabled', async () => {
  const { run, read, store, project, facts } = fixture()
  ask.mockImplementationOnce(async () => {
    store.saveOwnerBilling(facts, null)
    return reply(copy)
  })
  await run()
  expect(read()).toBeUndefined()
  ask.mockImplementationOnce(async () => {
    store.upsertProjectSettings(project.id, { billingEnabled: false })
    return reply({ ...copy, highlight: '' })
  })
  await run()
  await run()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(store.listOwnerBilling('billing-narrative')).toEqual([])
})

it('refreshes a draft once when the billing review instructions change', async () => {
  const { run, read } = fixture()
  ask
    .mockResolvedValueOnce(reply(copy))
    .mockResolvedValueOnce(reply({ ...copy, invoice: ['We tested the map with visitors.'] }))
  await run()
  billingPrompt
    .mockReturnValueOnce('Improved review instructions')
    .mockReturnValueOnce('Improved review instructions')
  await run()
  await run()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(read()?.invoice).toEqual(['We tested the map with visitors.'])
})

it('uses the approved shared description once and excludes private notes and incidental session work', async () => {
  const { store, project, work, entries, run } = fixture()
  const selection = entries.slice(0, 2)
  const flags = selection.map(({ id, started_at }) => ({
    id,
    started_at,
    minutes: 15,
    evidence: [],
    reason: 'Unclear',
    canInclude: true,
    suggestion: '',
    recommendation: { action: 'omit' as const, minutes: 0 },
  }))
  resolveTime(
    store,
    project.id,
    { flags, reconciled: [] },
    selection.map(({ id }) => ({
      id,
      action: 'include',
      reason: 'Private context for consulting',
    })),
    15,
    Date.now(),
  )
  for (const { id } of selection)
    work[id] = {
      title: 'Planning',
      description: 'Reviewed launch priorities.',
      brief: 'Reviewed launch priorities.',
    }
  ask.mockResolvedValue(
    reply({
      progress: ['We reviewed launch priorities.'],
      invoice: ['We reviewed launch priorities.'],
      highlight: '',
    }),
  )
  await run()
  const { question } = ask.mock.calls[0][0]
  expect(question).toContain('"ownerConfirmed":["Reviewed launch priorities."]')
  expect(question.match(/Reviewed launch priorities/g)).toHaveLength(1)
  expect(question).not.toMatch(/Private context|mobile map|1250 addresses|Pending edit/)
})

it('uses only reviewed wording for opted-in manual work, without forwarding the work note or incidental activity', async () => {
  const { store, project, entries } = fixture()
  const entry = store.createTimeEntry({
    projectId: project.id,
    userEmail: entries[0].user_email,
    source: 'manual',
    startedAt: entries[0].started_at,
    endedAt: entries[0].ended_at,
    rawMinutes: 1,
    billableMinutes: 15,
    note: 'Private call with the project director.',
  })
  store.saveOwnerBilling('manual-work:orchard:' + entry.id, 'submission')
  const rules = publicTextPolicy({ list: () => [] }, store, project.id)
  const reviews = draftReviews(store, project, [entry], rules, preferences(store, project.id))
  const description = 'Advised on launch priorities.'
  ask.mockResolvedValue(reply({ progress: [description], invoice: [description], highlight: '' }))
  await reviewNarrative(
    store,
    project,
    period,
    { [entry.id]: { title: 'Consulting', description, brief: description } },
    reviews,
  )
  const { question } = ask.mock.calls[0][0]
  expect(question).toContain('"ownerConfirmed":["Advised on launch priorities."]')
  expect(question).not.toMatch(/Private call|project director|1250 addresses|mobile map/)
})

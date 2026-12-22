import { expect, it, vi } from 'vitest'
import { prepaidWorkSummary, reviewPrepaidSummary } from './billing-summary'
import { WebStore } from './db'
import { publicTextPolicy } from './invoice-work'
import { refreshKey } from './retainer-refresh'

const ask = vi.hoisted(() => vi.fn())
vi.mock('@aico/agent', async (original) => ({
  ...(await original<typeof import('@aico/agent')>()),
  ask,
}))
vi.mock('./billing-prompt', () => ({ billingPrompt: () => 'Fixture' }))

it('groups actual minutes once and reports only new work, using the last successful delivery', async () => {
  const store = new WebStore(':memory:', { hostName: 'test' })
  try {
    const project = 'orchard'
    store.upsertProjectSettings(project, { billingEnabled: true })
    const rules = publicTextPolicy({ list: () => [] }, store, project)
    const period = {
      from: '2026-12-12',
      fromMs: Date.parse('2026-12-12'),
      toMs: Date.parse('2027-01-12') - 1,
    }
    const entries = ['13', '14', '16'].map((day) =>
      store.createTimeEntry({
        projectId: project,
        userEmail: 'person@example.org',
        source: 'manual',
        startedAt: '2026-12-' + day + 'T17:00:00Z',
        endedAt: '2026-12-' + day + 'T18:00:00Z',
        rawMinutes: 60,
        billableMinutes: 60,
      }),
    )
    const review = {
      work: Object.fromEntries(
        entries.map(({ id }, index) => [
          id,
          {
            title: index ? 'Search' : 'Forms',
            description: ['Simplified forms.', 'Added city filters.', 'Tested search.'][index],
            brief: index ? 'Built and tested city filters.' : 'Simplified forms.',
          },
        ]),
      ),
      pending: new Set<string>(),
      status: {
        flags: [],
        reconciled: [],
        pendingMinutes: 0,
        flaggedMinutes: 0,
        reviewedMinutes: 180,
      },
    }
    const report = () => prepaidWorkSummary(store, project, period, entries, review, rules)
    expect(report().update.minutes).toBe(180)
    const sent = { project, at: Date.parse('2026-12-15T17:00:00Z'), status: 'sent' }
    store.saveOwnerBilling(refreshKey(project, 'one'), sent)
    store.saveOwnerBilling(refreshKey(project, 'two'), {
      ...sent,
      at: period.toMs - 1,
      status: 'unconfirmed',
    })
    expect(report().update).toMatchObject({
      since: '2026-12-15',
      minutes: 60,
      work: [{ description: 'Tested search.' }],
    })
    // Second delivery covered part of the first entry and missed the late-posted second entry.
    store.saveOwnerBilling(refreshKey(project, 'three'), {
      ...sent,
      at: sent.at + 1,
      coverage: { [entries[0].id]: 45, [entries[2].id]: 60 },
    })
    const summary = report()
    expect(summary.breakdown.map((row) => row.recentMinutes)).toEqual([15, 60, 0])
    const section = {
      title: 'Website',
      description: 'Simplified forms and tested search.',
      recent: 'Simplified forms and added city filters.',
      sources: [0, 1],
    }
    ask.mockResolvedValue({
      outcome: { kind: 'done', model: 'writer', data: { sections: [section] } },
    })
    await reviewPrepaidSummary(store, { id: project, rootPath: null }, summary, rules)
    const view = report()
    expect(view.update).toMatchObject({
      minutes: 75,
      work: [{ title: 'Website', minutes: 75, description: section.recent }],
    })
    expect(view.outcomes).toEqual([
      { title: 'Website', minutes: 180, description: section.description },
    ])
    expect(view.breakdown.map((x) => x.title)).toEqual(['Website', 'Website', 'Website'])
    expect(ask.mock.calls[0][0].question).not.toContain(entries[0].id)
    for (const sources of [[0, 0, 1], [0], [0, 2]]) {
      store.saveOwnerBilling(view.key, {
        signature: view.signature,
        sections: [{ ...section, sources }],
      })
      expect(report().narrative).toBeUndefined()
      expect(report().outcomes.map((x) => x.minutes)).toEqual([60, 120])
    }
    store.saveOwnerBilling(refreshKey(project, 'four'), {
      ...sent,
      at: period.toMs,
      coverage: Object.fromEntries(entries.map((e) => [e.id, 60])),
    })
    expect(report().update.work).toEqual([])
  } finally {
    store.close()
  }
})

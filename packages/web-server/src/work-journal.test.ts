import type { TetherClient } from '@aico/tether-client'
import { expect, it, vi } from 'vitest'
import { WebStore } from './db'
import {
  fingerprint,
  mergeWorkNotes,
  pendingEntry,
  pendingWork,
  preferences,
  publicTextPolicy,
  reviewFor,
  saveWork,
  siteCheckNote,
  suggestBatch,
  workNotes,
} from './invoice-work'
import { collectWorkNotes } from './work-journal'

it('uses only scoped assistant updates, resumes pages and keeps the journal out of synced time and manual text', async () => {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  try {
    const projectId = 'booking'
    const userEmail = 'owner@example.org'
    const at = Date.parse('2026-12-12T12:00:00Z')
    const registry = { list: () => [] }
    const sessionId = 'work'
    const source = {
      id: 'history',
      project: projectId,
      sessionId,
      startedAt: at - 100,
      endedAt: at + 1000,
    }
    store.upsertProjectSettings('other', { billingClient: 'Other Lodge' })
    const history = vi.fn(async () => ({
      items: [
        source,
        { ...source, project: 'other' },
        { ...source, sessionId: 'peer' },
        { ...source, parentId: 'parent' },
      ],
    }))
    const historyEvents = vi.fn(async (_id: string, { from }: { from: number }) => {
      const events = [
        ['assistant', 'text', 'Reviewed the signup form.'],
        ['assistant', 'text', 'Expires Monday at 4:20 PM ET.'],
        ['user', 'text', 'Private request'],
        ['assistant', 'thinking', 'Thoughts on a form.'],
        ['tool', 'tool_result', 'Public looking tool output.'],
        ['assistant', 'text', 'Updated Other Lodge.'],
        ['assistant', 'text', 'Email jane@example.org'],
        ['assistant', 'text', 'Updated the invoice.'],
        ['assistant', 'text', 'I will launch the calendar.'],
      ]
      return {
        items:
          from === 0
            ? events.map(([role, kind, text]) => ({ role, kind, text, at: at + 1 }))
            : from === 20
              ? [{ role: 'assistant', kind: 'text', text: 'Verified form validation.', at: at + 2 }]
              : [],
        newer: from === 0 ? 20 : null,
        size: 40,
      }
    })
    const run = () =>
      collectWorkNotes(
        store,
        { history, historyEvents } as unknown as TetherClient,
        registry,
        projectId,
        userEmail,
      )
    await run()
    expect(history).not.toHaveBeenCalled()
    store.upsertProjectSettings(projectId, { billingEnabled: true })
    store.setSessionOwner('peer', 'peer@example.org', 'Contributor')
    store.recordTimeActivity({ projectId, userEmail, kind: 'ws_input', at, sessionId })
    const entry = store.createTimeEntry({
      projectId,
      userEmail,
      startedAt: new Date(at).toISOString(),
      endedAt: new Date(at).toISOString(),
      rawMinutes: 1,
      billableMinutes: 15,
      source: 'auto',
    })
    await run()
    await run()
    expect(historyEvents.mock.calls.map(([, query]) => query.from)).toEqual([0, 20, 40])
    const rules = publicTextPolicy(registry, store, projectId)
    const prefs = preferences(store, projectId)
    const read = () => reviewFor(store, entry, rules, prefs).view
    const evidence = ['Reviewed the signup form.', 'Verified form validation.']
    expect(read().evidence).toEqual(evidence)
    const draft = vi.fn(async () => ({
      items: [{ kind: 'outcome', index: 0, title: 'Signup', description: 'Reviewed signup.' }],
    }))
    await suggestBatch(store, [entry], rules, prefs, '/tmp', draft, true)
    expect(draft).toHaveBeenCalledWith([evidence], '/tmp')
    expect(store.getTimeEntry(entry.id)).toEqual(entry)
    expect(store.invoiceReview(projectId, entry.id)).not.toContain('validation')
    saveWork(store, entry, rules, {
      revision: read().revision,
      state: 'ready',
      title: 'Signup',
      description: 'Tested signup.',
    })
    expect(read().state).toBe('ready')
    expect(store.syncHandle().tables.some((row) => row.name === 'time_activity')).toBe(false)
  } finally {
    store.close()
  }
})

it('keeps the result of a long turn across refreshes and never creates time for notes', async () => {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  try {
    const projectId = 'booking'
    const userEmail = 'owner@example.org'
    const sessionId = 'review'
    const at = Date.parse('2026-12-12T12:00:00Z')
    const min = 60_000
    store.upsertProjectSettings(projectId, { billingEnabled: true })
    for (const [kind, offset] of [
      ['ws_input', 0],
      ['ws_visible', 3],
      ['attention', 6],
      ['ws_visible', 25],
    ] as const)
      store.recordTimeActivity({ projectId, userEmail, sessionId, kind, at: at + offset * min })
    const tether = {
      history: async () => ({
        items: [{ id: 'record', sessionId, project: projectId, startedAt: at - 1 }],
      }),
      historyEvents: async (_: string, { from }: { from: number }) => ({
        size: from === 0 ? 10 : 20,
        newer: null,
        items:
          from === 0
            ? [{ role: 'user', kind: 'text', text: 'Do not store my request.', at }]
            : [
                {
                  role: 'assistant',
                  kind: 'text',
                  at: at + 12 * min,
                  text: 'Checked Sunday service times.',
                },
                { role: 'user', kind: 'text', at: at + 17 * min, text: 'A separate turn.' },
                { role: 'assistant', kind: 'text', at: at + 18 * min, text: 'Unanchored reply.' },
                {
                  role: 'assistant',
                  kind: 'text',
                  at: at + 26 * min,
                  text: 'Tested the welcome video.',
                },
              ],
      }),
    } as unknown as TetherClient
    const run = () => collectWorkNotes(store, tether, { list: () => [] }, projectId, userEmail)
    await run()
    await run()
    const events = store.listTimeActivity({ projectId })
    expect(events.map((row) => JSON.parse(row.meta_json ?? '{}').workNotes)).toEqual([
      ['Checked Sunday service times.'],
      undefined,
      undefined,
      ['Tested the welcome video.'],
    ])
    expect(events.map((row) => row.at)).toEqual([at, at + 3 * min, at + 6 * min, at + 25 * min])
    expect(store.listTimeEntries()).toEqual([])
  } finally {
    store.close()
  }
})

it('resumes the same owner’s conversation without replaying it or borrowing another person’s reply', async () => {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  try {
    const projectId = 'booking'
    const userEmail = 'owner@example.org'
    const at = Date.parse('2026-12-12T12:00:00Z')
    store.upsertProjectSettings(projectId, { billingEnabled: true })
    let sessionId = 'old'
    store.setSessionOwner(sessionId, userEmail, 'Owner')
    store.recordTimeActivity({ projectId, userEmail, sessionId, kind: 'ws_input', at })
    const historyEvents = vi.fn(async (_: string, { from }: { from: number }) => ({
      size: from === 0 ? 10 : 20,
      newer: null,
      items:
        from === 0
          ? [{ role: 'user', at, text: 'Private request', kind: 'text' }]
          : [
              { role: 'assistant', at: at + 5000, text: 'Another person’s reply.', kind: 'text' },
              { role: 'user', at: at + 600000, text: 'Resumed request', kind: 'text' },
              { role: 'assistant', at: at + 720000, text: 'Fixed directory search.', kind: 'text' },
            ],
    }))
    const tether = {
      history: async () => ({
        items: [{ id: 'record', sessionId, project: projectId, startedAt: at }],
      }),
      historyEvents,
    } as unknown as TetherClient
    const run = () => collectWorkNotes(store, tether, { list: () => [] }, projectId, userEmail)
    await run()
    sessionId = 'peer'
    store.setSessionOwner(sessionId, 'peer@example.org', 'Contributor')
    await run()
    expect(historyEvents).toHaveBeenCalledTimes(1)
    sessionId = 'resumed'
    store.setSessionOwner(sessionId, userEmail, 'Owner')
    store.recordTimeActivity({ projectId, userEmail, sessionId, kind: 'ws_input', at: at + 600000 })
    await run()
    expect(historyEvents.mock.calls.map(([, query]) => query.from)).toEqual([0, 10])
    expect(store.listTimeActivity({ projectId }).map((row) => workNotes(row.meta_json))).toEqual([
      [],
      ['Fixed directory search.'],
    ])
  } finally {
    store.close()
  }
})

it('keeps completed work beside site checks without storing private sentences or traffic counts', async () => {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  try {
    const projectId = 'booking'
    const userEmail = 'owner@example.org'
    const sessionId = 'review'
    const at = Date.parse('2026-12-12T12:00:00Z')
    store.upsertProjectSettings(projectId, { billingEnabled: true })
    store.recordTimeActivity({ projectId, userEmail, sessionId, kind: 'ws_input', at })
    const key = fingerprint([projectId, sessionId, 'record', userEmail])
    store.recordWorkNotes('work-journal:v3:' + key, 100, new Map(), '')
    const historyEvents = vi.fn(async (_: string, { before }: { before?: number }) => ({
      size: 100,
      newer: null,
      items: before
        ? [
            'Reviewed the signup form. Website status checked. Traffic: 39 visits. Backups successful.',
            'Updated the directory. Private cost was $72. Account number 55555555.',
            'Do not bill. Added new translations.',
          ].map((text) => ({ role: 'assistant', kind: 'text', at: at + 1, text }))
        : [],
    }))
    const tether = {
      history: async () => ({
        items: [{ id: 'record', sessionId, project: projectId, startedAt: at }],
      }),
      historyEvents,
    } as unknown as TetherClient
    await collectWorkNotes(store, tether, { list: () => [] }, projectId, userEmail)
    expect(historyEvents.mock.calls.map(([, query]) => query.before)).toEqual([100, undefined])
    expect(workNotes(store.listTimeActivity({ projectId })[0].meta_json)).toEqual([
      'Reviewed the signup form.',
      'Checked site availability, traffic, and backups.',
      'Updated the directory.',
    ])
  } finally {
    store.close()
  }
})

it('recovers recent site checks from the previous cursor, groups them and keeps private numbers out of work notes', async () => {
  const store = new WebStore(':memory:', { hostName: 'sample' })
  try {
    const projectId = 'example',
      userEmail = 'owner@example.com',
      sessionId = 'test-session'
    const at = Date.parse('2026-12-13T11:56:00Z')
    const later = at + 5 * 3600000
    const registry = { list: () => [] }
    store.upsertProjectSettings(projectId, { billingEnabled: true })
    const rows = [at, later].map((t) => {
      store.recordTimeActivity({ projectId, userEmail, sessionId, at: t, kind: 'ws_input' })
      return store.createTimeEntry({
        projectId,
        userEmail,
        startedAt: new Date(t).toISOString(),
        endedAt: new Date(t + 60000).toISOString(),
        rawMinutes: 1,
        billableMinutes: 15,
        source: 'auto',
        sourceRef: 'clock:' + String(t),
      })
    })
    const key = fingerprint([projectId, sessionId, 'history', userEmail])
    store.recordWorkNotes('work-journal:v2:' + key, 100, new Map(), '')
    const historyEvents = vi.fn(async (_: string, query: { before?: number }) => ({
      size: 100,
      newer: null,
      items: query.before
        ? [
            {
              at: at + 1,
              kind: 'text',
              role: 'assistant',
              text: 'Website and HTTPS healthy. Private storage checked. Backups successful at 7:00.',
            },
            { at: later + 1, kind: 'text', role: 'user', text: 'Check my site' },
            {
              at: later + 2,
              kind: 'text',
              role: 'assistant',
              text: 'Everything is healthy. Traffic: 39 homepage requests. Form submissions: 13. Server errors: 0. Backups: 21 of 21 successful.',
            },
          ]
        : [],
    }))
    const tether = {
      history: async () => ({
        items: [{ sessionId, id: 'history', startedAt: at - 1, project: projectId }],
      }),
      historyEvents,
    } as unknown as TetherClient
    const run = () => collectWorkNotes(store, tether, registry, projectId, userEmail)
    await run()
    await run()
    expect(historyEvents.mock.calls.filter(([, q]) => q.before)).toHaveLength(1)
    const rules = publicTextPolicy(registry, store, projectId)
    expect(
      siteCheckNote('I’ll check site traffic, backups and whether forms are working.', rules),
    ).toBe('')
    expect(siteCheckNote('Do not bill. Website healthy. Backups successful.', rules)).toBe('')
    expect(siteCheckNote('Checked the website status.', rules)).toBe('Checked site availability.')
    const reviews = rows.map((row) => reviewFor(store, row, rules, preferences(store, projectId)))
    expect(reviews.map((r) => r.view.title)).toEqual(['Website monitoring', 'Website monitoring'])
    expect(reviews[0].view.description).toBe('Checked site availability and backups.')
    expect(reviews[1].view.autoEligible).toBe(false)
    const grouped = pendingWork(
      rows.map((r, i) => pendingEntry(r, reviews[i], 15)),
      rules,
      store,
      projectId,
    )
    expect(grouped?.briefs).toMatchObject([
      {
        title: 'Website monitoring',
        description: 'Checked site availability, traffic, form submissions, and backups.',
      },
    ])
    expect(grouped?.minutes).toBe(30)
    expect(
      store
        .listTimeActivity({ projectId })
        .map((e) => e.meta_json)
        .join(''),
    ).not.toMatch(/39|13|21|Private storage|7:00|Check my site/)
    expect(store.listTimeEntries({ projectId })).toHaveLength(2)
    saveWork(store, rows[0], rules, {
      state: 'ready',
      revision: reviews[0].view.revision,
      title: 'Owner decision',
      description: 'Reviewed the website.',
    })
    expect(reviewFor(store, rows[0], rules, preferences(store, projectId)).view.title).toBe(
      'Owner decision',
    )
  } finally {
    store.close()
  }
})

it('keeps all checks when later sentences fill the journal', () => {
  const notes = mergeWorkNotes(
    ['Checked site availability and traffic.', 'Reviewed the website.', 'Verified the forms.'],
    ['Checked backups.', 'Tested the signup flow.'],
  )
  expect(notes).toContain('Checked site availability, traffic, and backups.')
  expect(notes).toContain('Tested the signup flow.')
})

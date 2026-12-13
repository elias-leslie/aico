import type { TetherClient } from '@aico/tether-client'
import { expect, it, vi } from 'vitest'
import { WebStore } from './db'
import { preferences, publicTextPolicy, reviewFor, saveWork, suggestBatch } from './invoice-work'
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

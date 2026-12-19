// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { buildGlobalSearchResults } from './global-search'
import { isGlobalSearchKey } from './search-request'

describe('isGlobalSearchKey', () => {
  it('matches Alt+K and never hijacks Ctrl+K or Cmd+K', () => {
    expect(
      isGlobalSearchKey({
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        code: 'KeyK',
        key: 'k',
      }),
    ).toBe(true)
    // Ctrl+K belongs to readline inside the session PTY.
    expect(
      isGlobalSearchKey({
        altKey: false,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        code: 'KeyK',
        key: 'k',
      }),
    ).toBe(false)
    expect(
      isGlobalSearchKey({
        altKey: false,
        ctrlKey: false,
        metaKey: true,
        shiftKey: false,
        code: 'KeyK',
        key: 'k',
      }),
    ).toBe(false)
    expect(
      isGlobalSearchKey({
        altKey: true,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        code: 'KeyK',
        key: 'k',
      }),
    ).toBe(false)
  })
})

describe('buildGlobalSearchResults', () => {
  const base = {
    liveSessions: [
      {
        id: 's1',
        name: 'sidebar-search',
        project: 'aico',
        branch: 'jt/sidebar',
        firstPrompt: 'Add Alt+K search bar',
        state: 'work' as const,
      },
      {
        id: 's2',
        name: 'checkout-flow',
        project: 'seeyousunday',
        branch: 'nate/checkout',
        firstPrompt: 'Stripe test payment sheet',
        state: 'idle' as const,
      },
    ],
    recentSessions: [
      {
        id: 'conv-live',
        title: 'sidebar-search',
        project: 'aico',
        href: '/history?session=conv-live',
      },
      {
        id: 'conv-old',
        title: 'Fix nightly backup timing',
        project: 'aico',
        branch: 'main',
        tool: 'Codex',
        href: '/history?session=conv-old',
      },
    ],
    projects: [
      {
        id: 'aico',
        name: 'Aico',
        branch: 'main',
        href: '/projects?id=aico',
      },
      {
        id: 'seeyousunday',
        name: 'See You Sunday',
        href: '/projects?id=seeyousunday',
      },
    ],
    pages: [
      { id: 'status', label: 'Status', href: '/status' },
      {
        id: 'history',
        label: 'History',
        href: '/history',
        keywords: ['today'],
      },
      {
        id: 'settings:/ai-providers',
        label: 'Settings · Providers',
        hint: 'coding agents and accounts',
        href: '/ai-providers',
      },
    ],
    notes: [
      { id: 'n1', title: 'Workbench widths', project: 'aico' },
      { id: 'n2', title: 'Dinner checklist', project: 'seeyousunday' },
    ],
    liveConversationIds: new Set(['conv-live']),
  }

  it('matches live sessions by name, project, branch, and first prompt', () => {
    const byBranch = buildGlobalSearchResults({
      ...base,
      query: 'nate/checkout',
    })
    expect(byBranch.map((g) => g.id)).toEqual(['sessions'])
    expect(byBranch[0]?.items[0]?.label).toBe('checkout-flow')

    const byPrompt = buildGlobalSearchResults({
      ...base,
      query: 'stripe payment',
    })
    expect(byPrompt[0]?.items[0]?.label).toBe('checkout-flow')
  })

  it('finds the agent by name and retains the task and exact target', () => {
    const result = buildGlobalSearchResults({
      ...base,
      query: 'kiKi',
      liveSessions: [{ ...base.liveSessions[0]!, agentName: 'Kiki' }],
    })
    expect(result[0]?.items[0]).toMatchObject({
      id: 'session:s1',
      label: 'sidebar-search',
      detail: expect.stringContaining('Kiki'),
    })
  })

  it('searches recent sessions without duplicating live conversations', () => {
    const res = buildGlobalSearchResults({ ...base, query: 'sidebar' })
    expect(res.find((g) => g.id === 'recent')).toBeUndefined()
    expect(res.find((g) => g.id === 'sessions')?.items).toHaveLength(1)

    const old = buildGlobalSearchResults({ ...base, query: 'nightly backup' })
    expect(old.find((g) => g.id === 'recent')?.items[0]?.label).toBe(
      'Fix nightly backup timing',
    )
  })

  it('matches projects, pages (including keywords and Settings places), and note titles', () => {
    const res = buildGlobalSearchResults({ ...base, query: 'providers' })
    expect(res.find((g) => g.id === 'pages')?.items[0]?.label).toBe(
      'Settings · Providers',
    )

    const note = buildGlobalSearchResults({ ...base, query: 'widths' })
    expect(note.find((g) => g.id === 'notes')?.items[0]?.label).toBe(
      'Workbench widths',
    )

    const page = buildGlobalSearchResults({ ...base, query: 'today' })
    expect(page.find((g) => g.id === 'pages')?.items[0]?.label).toBe('History')
  })
})

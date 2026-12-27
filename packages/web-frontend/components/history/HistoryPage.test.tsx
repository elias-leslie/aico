import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api-fetch'
import { HistoryPage } from './HistoryPage'

const api = vi.hoisted(() => ({
  collaborator: false,
  compact: false,
  list: null as unknown,
  detail: null as unknown,
  events: {} as Record<string, unknown>,
  calls: [] as string[],
  live: { items: [] } as unknown,
  sessions: { items: [] } as unknown,
  asks: { asks: [] } as unknown,
  digest: {
    since: Date.now() - 3_600_000,
    generatedAt: Date.now(),
    finished: 0,
    failed: 0,
    stuck: { quiet: 0, waiting: 0 },
    asks: 0,
    problems: { count: 0, failed: 0 },
    spend: null,
    unavailable: [],
  } as unknown,
  search: null as unknown,
  signals: [] as (AbortSignal | undefined)[],
  created: [] as unknown[],
  push: [] as string[],
}))
vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => api.compact,
}))
vi.mock('@/lib/hooks/use-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/use-auth-session')>()),
  useAuthSession: () => ({ status: 'ready', isCollaborator: api.collaborator }),
  useOwnerQueries: () => !api.collaborator,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: (href: string) => api.push.push(href) }),
}))
vi.mock('@/lib/api-fetch', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api-fetch')>('@/lib/api-fetch')
  const { ApiError } = actual
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, options?: RequestInit) => {
      api.calls.push(url)
      if (url.startsWith('/api/history/search'))
        api.signals.push(options?.signal ?? undefined)
      if (url === '/api/history/live') return api.live
      if (url === '/api/asks?state=open') return { asks: [] }
      if (url === '/api/asks') return api.asks
      if (url.startsWith('/api/digest')) return api.digest
      if (url === '/api/agent-tools')
        return [
          {
            id: 't1',
            name: 'Codex',
            slug: 'codex',
            aliases: [],
            enabled: true,
            display_order: 0,
          },
        ]
      if (url === '/api/projects')
        return [
          {
            id: 'demo',
            name: 'Demo',
            root_path: '/work/demo',
            enabled: true,
            mode: 'shell',
            display_order: 0,
          },
        ]
      if (url === '/api/panes' && options?.method === 'POST') {
        api.created.push(JSON.parse(String(options.body)))
        return {
          id: 'p1',
          pane_type: 'project',
          pane_name: 'Demo',
          project_id: 'demo',
          sessions: [
            { id: 'aaaa0001', mode: 'shell' },
            { id: 'aaaa0002', mode: 'codex' },
          ],
        }
      }
      if (url.startsWith('/api/sessions')) return api.sessions
      if (url.startsWith('/api/history/search')) {
        if (api.search instanceof Error) throw api.search
        return api.search
      }
      if (url.startsWith('/api/history?')) {
        if (!api.list) throw new ApiError('Tether is not reachable', 503)
        return api.list
      }
      if (url.includes('/events?')) {
        const answer =
          api.events[
            url.includes('from=')
              ? 'at'
              : url.includes('before=')
                ? 'older'
                : 'newest'
          ]
        if (answer instanceof Error) throw answer
        return answer
      }
      if (url.startsWith('/api/history/')) {
        if (api.detail instanceof Error) throw api.detail
        return api.detail
      }
      throw new Error(`unexpected ${url}`)
    }),
  }
})
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

const session = (over: object = {}) => ({
  id: 'codex:abc',
  tool: 'codex',
  parentId: null,
  project: 'demo',
  cwd: '/work/demo',
  model: 'codex-test',
  startedAt: Date.now() - 600_000,
  endedAt: Date.now() - 300_000,
  outcome: 'completed',
  tokens: { input: 200, cacheRead: 12_000, cacheWrite: 0, output: 20 },
  toolCalls: 3,
  filesWritten: 2,
  ...over,
})

const renderPage = (
  id = '',
  at: number | null = null,
  search = '',
  part?: number,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <HistoryPage session={id} at={at} search={search} part={part} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  api.collaborator = false
  api.compact = false
  api.list = null
  api.detail = null
  api.events = {}
  api.calls = []
  api.signals = []
  api.live = { items: [] }
  api.sessions = { items: [] }
  api.asks = { asks: [] }
  api.search = null
  api.created = []
  api.push = []
})

describe('recent sessions list', () => {
  it.each(['', 'codex:abc'])(
    'keeps owner history private for a shared link (%s)',
    (id) => {
      api.collaborator = true
      renderPage(id)
      expect(
        screen.getByRole('link', { name: 'Open shared sessions' }),
      ).toHaveAttribute('href', '/')
      expect(api.calls).toEqual([])
    },
  )

  it('shows each session with its state, tokens and a link to the transcript', async () => {
    api.list = {
      items: [
        session(),
        session({ id: 'pi:x', tool: 'pi', outcome: 'error', project: null }),
      ],
    }
    renderPage()
    expect(screen.getByText('Loading recent sessions…')).toBeTruthy()
    await screen.findAllByText(/demo/)
    expect(screen.getByText('Finished')).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.getAllByText(/200 in · 12k cached · 20 out/)).toHaveLength(4)
    const link = screen
      .getAllByRole('link')
      .find((a) => a.getAttribute('href')?.includes('codex%3Aabc'))
    expect(link?.getAttribute('href')).toBe('/history?session=codex%3Aabc')
  })

  it('says Newest when the list stops at a full page, and keeps the filters on the phone', async () => {
    const page = (count: number) => ({
      items: Array.from({ length: count }, (_, index) =>
        session({ id: `codex:${index}` }),
      ),
    })
    api.list = page(100)
    const { unmount, container } = renderPage()
    await screen.findByText(/^Newest 100 /)
    expect(container.querySelector('.status-filters')).toHaveClass('keep')
    unmount()
    api.list = page(2)
    renderPage()
    await screen.findAllByText(/demo/)
    expect(screen.queryByText(/^Newest /)).toBeNull()
  })

  it('says plainly when there are none, and when the load failed', async () => {
    api.list = { items: [] }
    const { unmount } = renderPage()
    await screen.findByText('No sessions yet')
    unmount()
    api.list = null
    renderPage()
    await screen.findByText(
      'Couldn’t load recent sessions.',
      {},
      { timeout: 3000 },
    )
    expect(screen.getByText('No sessions to show')).toBeTruthy()
    expect(screen.queryByText('No sessions yet')).toBeNull()
  })

  it('offers Aico agent chats in the tool filter', async () => {
    api.list = { items: [session()] }
    renderPage()
    await screen.findAllByText(/demo/)
    expect(
      screen.getByRole('option', { name: 'Aico agent' }),
    ).toBeInTheDocument()
  })

  it('asks for one tool when it is picked', async () => {
    api.list = { items: [session()] }
    renderPage()
    await screen.findAllByText(/demo/)
    fireEvent.change(screen.getByLabelText('Tool'), { target: { value: 'pi' } })
    await waitFor(() =>
      expect(api.calls.some((c) => c.includes('tool=pi'))).toBe(true),
    )
  })
})

describe('Recent and the running sessions', () => {
  it('never lists a conversation a running session still owns as Finished', async () => {
    api.list = {
      items: [
        session({ id: 'codex:live', project: 'coordinator' }),
        session({ id: 'codex:done', project: 'old job' }),
      ],
    }
    api.sessions = { items: [{ id: 'abcd1234', name: 'Coordinator lane' }] }
    api.live = {
      items: [
        {
          session: 'abcd1234',
          conversation: 'codex:live',
          activity: 'working',
          lastWriteAt: Date.now(),
        },
      ],
    }
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('history-rows')).toBeInTheDocument(),
    )
    const rows = within(screen.getByTestId('history-rows'))
    await rows.findByText('Coordinator lane')
    await waitFor(() => expect(rows.getByText('Working')).toBeTruthy())
    expect(rows.getAllByText('Finished')).toHaveLength(1)
  })

  it('leaves smoke and scratch runs out until asked, and says how many are hidden', async () => {
    api.list = {
      items: [
        session({ id: 'codex:real', project: 'aico' }),
        session({ id: 'codex:t1', project: 'aico-m10d2-live', test: true }),
        session({ id: 'codex:t2', project: 'commit-try', test: true }),
      ],
    }
    renderPage()
    await screen.findAllByText(/aico/)
    expect(screen.queryByText(/commit-try/)).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: '2 test runs hidden · Show' }),
    )
    expect(screen.getByText(/commit-try/)).toBeTruthy()
    expect(screen.getByText(/aico-m10d2-live/)).toBeTruthy()
  })
})

describe('row names', () => {
  it('names a row by its running session, else by the tool and start time, with the project beside it', async () => {
    api.list = {
      items: [
        session({ id: 'codex:a', project: 'aico' }),
        session({ id: 'codex:b', project: 'aico' }),
      ],
    }
    api.sessions = { items: [{ id: 'abcd1234', name: 'Fix quota' }] }
    api.live = {
      items: [
        {
          session: 'abcd1234',
          conversation: 'codex:a',
          activity: 'idle',
          lastWriteAt: Date.now(),
        },
      ],
    }
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('history-rows')).toBeInTheDocument(),
    )
    const rows = within(screen.getByTestId('history-rows'))
    expect(await rows.findByText('Fix quota')).toBeTruthy()
    expect(rows.getByText(/^Codex · /)).toBeTruthy()
    expect(rows.queryByText('aico')).toBeNull()
  })

  it('reports an empty filter result without saying there is no history', async () => {
    api.list = { items: [session()] }
    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <HistoryPage failedOnly />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('No failed sessions')).toBeVisible()
    expect(
      screen.getByText('No recent sessions match these filters.'),
    ).toBeVisible()
    expect(screen.queryByText('None yet')).toBeNull()
  })

  it('lists only failed sessions when asked', async () => {
    api.list = {
      items: [
        session({ id: 'codex:ok' }),
        session({
          id: 'codex:bad',
          outcome: 'error',
          project: 'broke',
          cwd: '/work/broke',
        }),
      ],
    }
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    })
    render(
      <QueryClientProvider client={client}>
        <HistoryPage failedOnly />
      </QueryClientProvider>,
    )
    expect(await screen.findAllByText(/broke/)).not.toHaveLength(0)
    expect(screen.queryByText(/demo/)).toBeNull()
    expect(screen.getByText('Failed')).toBeTruthy()
  })
  it('lists a range total separately from today’s actual clock blocks', async () => {
    api.list = { items: [] }
    const client = new QueryClient()
    const block = {
      project_id: 'demo',
      project_name: 'Demo',
      status: 'draft',
      started_at: '2026-12-14T12:00:00Z',
      ended_at: '2026-12-14T13:00:00Z',
    }
    client.setQueryData(['time', 'today'], {
      day_start: Date.parse('2026-12-14'),
      total_minutes: 300,
      items: [
        { ...block, id: 'timed', effective_minutes: 60 },
        {
          ...block,
          id: 'total',
          effective_minutes: 240,
          work_range: { from: '2026-12-07', to: '2026-12-14' },
        },
      ],
    })
    render(
      <QueryClientProvider client={client}>
        <HistoryPage />
      </QueryClientProvider>,
    )
    const bar = within(await screen.findByTestId('history-billable-overlay'))
    expect(bar.getAllByRole('link')).toHaveLength(1)
    expect(bar.getByText('1h 00m')).toBeVisible()
    expect(
      screen.getByRole('link', {
        name: 'Demo · Dec 7–14, 2026 · 4h 00m total',
      }),
    ).toHaveAttribute('href', '/projects?id=demo&tab=time')
  })
  it('keeps search in reach on a phone and still opens the full day timeline', async () => {
    api.compact = true
    api.list = { items: [session({ endedAt: Date.now() })] }
    renderPage()
    const summary = screen.getByText('Today’s timeline')
    expect(summary.closest('details')).not.toHaveAttribute('open')
    expect(
      screen.getByRole('searchbox', { name: 'Search past sessions' }),
    ).toBeVisible()
    fireEvent.click(summary)
    expect(
      await screen.findByRole('list', { name: 'Sessions today' }),
    ).toBeVisible()
  })

  it('shows the Today timeline above past sessions and browses Answered asks moved out of Needs you', async () => {
    api.list = { items: [session({ id: 'codex:today', project: 'aico' })] }
    api.asks = {
      asks: [
        {
          id: 'abcdef123456',
          session: null,
          requester: 'harness-trim',
          question: 'Drop unused roles?',
          options: ['Drop them', 'Keep'],
          recommended: 0,
          body: null,
          command: null,
          share: null,
          blocking: true,
          state: 'answered',
          answer: 'Drop them',
          note: null,
          delivery: 'wake',
          createdAt: Date.now() - 120_000,
          updatedAt: Date.now() - 60_000,
          answeredAt: Date.now() - 60_000,
        },
      ],
    }
    renderPage()
    expect(screen.getByTestId('history-today')).toBeVisible()
    expect(
      screen.getByText('Today’s timeline').closest('details'),
    ).toHaveAttribute('open')
    expect(await screen.findByTestId('history-rows')).toBeVisible()

    expect(api.calls).toContain('/api/asks?state=open')
    expect(api.calls).toContain('/api/asks')
    fireEvent.click(screen.getByRole('tab', { name: /^Answered/ }))
    expect(await screen.findByTestId('history-answered')).toBeVisible()
    expect(screen.getByText('Drop unused roles?')).toBeVisible()
  })
})

describe('transcript', () => {
  it('leads with the session’s final reply, formatted', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }
    api.events = {
      newest: {
        items: [
          { offset: 1, at: null, role: 'user', kind: 'text', text: 'go' },
          {
            offset: 2,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'All **done**.',
          },
        ],
        older: null,
        newer: null,
        size: 3,
      },
    }
    renderPage('codex:abc')
    const final = await screen.findByTestId('history-final')
    expect(final).toHaveTextContent('Final reply')
    expect(final.querySelector('strong')?.textContent).toBe('done')
    // The same message in the transcript below shows no markup characters.
    const transcript = screen.getByRole('region', { name: 'Transcript' })
    expect(transcript.querySelector('strong')?.textContent).toBe('done')
    expect(transcript).not.toHaveTextContent('**')
  })

  it('reopens an ended session in its own tool and folder, and opens a running one', async () => {
    api.detail = {
      ...session({ id: 'codex:0b9a8f7e-1234-4cde-8abc-0123456789ab' }),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }
    api.events = { newest: { items: [], older: null, newer: null, size: 0 } }
    const view = renderPage('codex:0b9a8f7e-1234-4cde-8abc-0123456789ab')
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(api.push).toEqual(['/?session=aaaa0002']))
    expect(api.created[0]).toMatchObject({
      pane_type: 'project',
      project_id: 'demo',
      working_dir: '/work/demo',
      agent_tool_slug: 'codex',
      resume_id: '0b9a8f7e-1234-4cde-8abc-0123456789ab',
    })
    view.unmount()

    api.live = {
      items: [
        {
          session: 'bbbb0001',
          conversation: 'codex:0b9a8f7e-1234-4cde-8abc-0123456789ab',
          activity: 'idle',
          lastWriteAt: null,
        },
      ],
    }
    renderPage('codex:0b9a8f7e-1234-4cde-8abc-0123456789ab')
    const open = await screen.findByRole('link', { name: 'Open' })
    expect(open.getAttribute('href')).toBe('/?session=bbbb0001')
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
  })

  it('offers no Reopen for a subagent or a transcript written a moment ago', async () => {
    const detail = (over: object) => ({
      ...session(over),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    })
    api.events = { newest: { items: [], older: null, newer: null, size: 0 } }
    api.detail = detail({
      id: 'claude-code:agent-a1',
      parentId: 'claude-code:p',
    })
    const view = renderPage('claude-code:agent-a1')
    await screen.findByTestId('history-facts')
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
    view.unmount()
    api.detail = detail({ outcome: null, endedAt: Date.now() - 1_000 })
    renderPage('codex:abc')
    await screen.findByTestId('history-facts')
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
  })

  it('shows a linked file as its name in the final reply, never as [name](path)', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }
    api.events = {
      newest: {
        items: [
          {
            offset: 1,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'Wrote [the report](/srv/x/report.md). [PDF](sandbox:/mnt/data/contract.pdf)',
          },
        ],
        older: null,
        newer: null,
        size: 1,
      },
    }
    renderPage('codex:abc')
    const final = await screen.findByTestId('history-final')
    expect(final).toHaveTextContent('Wrote the report.')
    expect(final).not.toHaveTextContent('](')
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValue({ focus: vi.fn() } as unknown as Window)
    try {
      fireEvent.click(within(final).getByRole('button', { name: 'PDF' }))
      expect(open.mock.calls[0]?.[0]).toBe(
        '/workbench?tab=files&path=%2Fmnt%2Fdata%2Fcontract.pdf',
      )
    } finally {
      open.mockRestore()
    }
  })

  const detail = () => ({
    ...session(),
    path: '/x',
    files: [{ path: '/work/demo/a.txt', writes: 2 }],
    subagents: {
      count: 0,
      toolCalls: 0,
      tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  })

  it('shows the totals and the messages, with older ones on request', async () => {
    api.detail = detail()
    api.events = {
      newest: {
        items: [
          {
            offset: 10,
            at: null,
            role: 'user',
            kind: 'text',
            text: 'make a file',
          },
          {
            offset: 20,
            at: null,
            role: 'assistant',
            kind: 'tool_call',
            text: 'echo hi',
            tool: 'exec',
          },
          {
            offset: 30,
            at: null,
            role: 'tool',
            kind: 'tool_result',
            text: 'hi',
          },
        ],
        older: 10,
        newer: null,
        size: 40,
      },
      older: {
        items: [
          {
            offset: 0,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'earlier reply',
          },
        ],
        older: null,
        newer: null,
        size: 40,
      },
    }
    renderPage('codex:abc')
    await screen.findByText('make a file')
    expect(screen.getByTestId('history-facts').textContent).toContain(
      '3 tool calls · 1 file written',
    )
    expect(screen.getByText('echo hi')).toBeTruthy()
    fireEvent.click(screen.getByText('Show older messages'))
    await screen.findByText('earlier reply')
    expect(screen.queryByText('Show older messages')).toBeNull()
  })

  it('keeps the totals and explains a removed transcript', async () => {
    const { ApiError } = await import('@/lib/api-fetch')
    api.detail = detail()
    api.events = { newest: new ApiError('gone', 410) }
    renderPage('codex:abc')
    await screen.findByText(/removed this transcript/)
    expect(screen.getByTestId('history-facts')).toBeTruthy()
  })

  it('says when the session is not listed any more', async () => {
    const { ApiError } = await import('@/lib/api-fetch')
    api.detail = new ApiError('No session with that id', 404)
    api.events = { newest: new ApiError('No session with that id', 404) }
    renderPage('codex:zzz')
    await waitFor(() =>
      expect(
        screen.getAllByText(/no longer in the list/).length,
      ).toBeGreaterThan(0),
    )
  })
})

describe('session titles', () => {
  it('names a row by the conversation title when no running session owns it, never by the project alone', async () => {
    api.list = {
      items: [
        session({
          id: 'codex:a',
          project: 'aico',
          title: 'Fix the quota page',
        }),
        session({ id: 'codex:b', project: 'aico', title: null }),
      ],
    }
    renderPage()
    const rows = within(await screen.findByTestId('history-rows'))
    expect(await rows.findByText('Fix the quota page')).toBeTruthy()
    expect(rows.getByText(/^Codex · /)).toBeTruthy()
  })
})

const hit = (over: object = {}) => ({
  session: session({ title: 'Fix the quota page' }),
  matches: 2,
  hits: [
    {
      offset: 120,
      at: null,
      role: 'user',
      kind: 'text',
      snippet: '…why does the Quota page say stale…',
    },
    {
      offset: 340,
      at: null,
      role: 'assistant',
      kind: 'tool_call',
      tool: 'exec',
      snippet: 'rg quota src',
    },
  ],
  ...over,
})

describe('search', () => {
  const type = async (text: string) => {
    api.list = { items: [session()] }
    renderPage()
    await screen.findByTestId('history-rows')
    fireEvent.change(screen.getByLabelText('Search past sessions'), {
      target: { value: text },
    })
  }

  it('lists the sessions that match, says which tools it read, and links each hit to its message', async () => {
    api.search = {
      query: 'quota',
      items: [hit()],
      covers: ['claude-code', 'codex', 'pi'],
      searched: { sessions: 40, since: null, bytes: 1000, ms: 80 },
      more: false,
    }
    await type('quota')
    expect(await screen.findByText('Fix the quota page')).toBeTruthy()
    expect(screen.getByText(/searched Claude Code, Codex and Pi/)).toBeTruthy()
    expect(
      screen.getByText(/Antigravity and Aico agent chats are not searchable/),
    ).toBeTruthy()
    expect(screen.getByText('Quota').tagName).toBe('MARK')
    const link = screen
      .getAllByRole('link')
      .find((a) => a.getAttribute('href')?.endsWith('&at=340&q=quota'))
    expect(link?.getAttribute('href')).toBe(
      '/history?session=codex%3Aabc&at=340&q=quota',
    )
    expect(
      api.calls.some((url) => url.includes('/api/history/search?q=quota')),
    ).toBe(true)
  })

  it('says how far back a search got when it ran out of its read budget', async () => {
    api.search = {
      query: 'quota',
      items: [hit()],
      covers: ['claude-code', 'codex', 'pi'],
      searched: {
        sessions: 120,
        since: Date.UTC(2026, 9, 31, 16),
        bytes: 5,
        ms: 10_000,
      },
      more: true,
      stop: 'budget',
    }
    await type('quota')
    expect(await screen.findByText('Fix the quota page')).toBeTruthy()
    expect(
      screen.getByText(
        /read the newest 120 sessions back to Oct 31, then hit the search’s read limit/,
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/older ones not searched/)).toBeNull()
  })

  it('drops the earlier search when the text changes', async () => {
    api.search = new Promise(() => {})
    await type('quota')
    await waitFor(() => expect(api.signals.length).toBe(1), { timeout: 4000 })
    api.search = {
      query: 'quotas',
      items: [],
      covers: ['claude-code', 'codex', 'pi'],
      searched: { sessions: 1, since: null, bytes: 1, ms: 1 },
      more: false,
    }
    fireEvent.change(screen.getByLabelText('Search past sessions'), {
      target: { value: 'quotas' },
    })
    await waitFor(() => expect(api.signals.length).toBe(2), { timeout: 4000 })
    expect(api.signals[0]?.aborted).toBe(true)
    expect(api.signals[1]?.aborted).toBe(false)
  })

  it('waits for two characters, and says plainly when nothing matches or the search failed', {
    timeout: 10_000,
  }, async () => {
    await type('q')
    expect(screen.getByText('Type one more character to search.')).toBeTruthy()
    expect(api.calls.some((url) => url.startsWith('/api/history/search'))).toBe(
      false,
    )
    api.search = {
      query: 'zzzz',
      items: [],
      covers: ['claude-code', 'codex', 'pi'],
      searched: { sessions: 40, since: null, bytes: 1000, ms: 80 },
      more: false,
    }
    fireEvent.change(screen.getByLabelText('Search past sessions'), {
      target: { value: 'zzzz' },
    })
    expect(await screen.findByText('Nothing found for “zzzz”')).toBeTruthy()
    api.search = new ApiError('Tether is not reachable', 503)
    fireEvent.change(screen.getByLabelText('Search past sessions'), {
      target: { value: 'yyyy' },
    })
    expect(
      await screen.findByText(
        'Couldn’t search the sessions.',
        {},
        { timeout: 4000 },
      ),
    ).toBeTruthy()
  })

  it('hides test runs in the results like the list does', async () => {
    api.search = {
      query: 'quota',
      items: [
        hit({
          session: session({ id: 'codex:t', title: 'smoke', test: true }),
        }),
      ],
      covers: ['claude-code', 'codex', 'pi'],
      searched: { sessions: 1, since: null, bytes: 1, ms: 1 },
      more: true,
    }
    await type('quota')
    expect(await screen.findByText('Nothing found for “quota”')).toBeTruthy()
    expect(screen.getAllByText(/1 test run hidden/).length).toBeGreaterThan(0)
  })
})

describe('opening a search hit', () => {
  it('selects the right block on one line and marks text past the preview cut across whitespace', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: { count: 0 },
    }
    api.events = {
      newest: { items: [], older: null, newer: null, size: 0 },
      at: {
        items: [
          {
            offset: 0,
            at: null,
            role: 'assistant',
            kind: 'thinking',
            text: 'Unrelated block',
          },
          {
            offset: 0,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'word '.repeat(1100) + 'Significance\nMovement',
          },
        ],
      },
    }
    renderPage('codex:abc', 0, 'Significance Movement', 1)
    const found = await screen.findByTestId('history-match')
    expect(
      (await within(found).findByText('Significance Movement')).tagName,
    ).toBe('MARK')
    expect(found).not.toHaveTextContent('Unrelated block')
    expect(api.calls).toContain(
      '/api/history/codex%3Aabc/events?limit=1&from=0&full=1',
    )
  })
  it('does not present a different message at a reused offset as the match', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: { count: 0 },
    }
    api.events = {
      newest: { items: [], older: null, newer: null, size: 0 },
      at: {
        items: [
          {
            offset: 0,
            at: null,
            role: 'user',
            kind: 'text',
            text: 'Replacement text',
          },
        ],
      },
    }
    renderPage('codex:abc', 0, 'original phrase', 0)
    const box = await screen.findByTestId('history-match')
    await within(box).findByText(/no longer/)
    expect(box).not.toHaveTextContent('Found here')
    expect(box).not.toHaveTextContent('Replacement text')
  })
  it('keeps the matching file address highlighted and tappable', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: { count: 0 },
    }
    api.events = {
      newest: { items: [], older: null, newer: null, size: 0 },
      at: {
        items: [
          {
            offset: 340,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'See [Invoice](sandbox:/mnt/data/latest.pdf)',
          },
        ],
        older: null,
        newer: null,
        size: 500,
      },
    }
    renderPage('codex:abc', 340, 'latest')
    const found = await screen.findByTestId('history-match')
    const match = await within(found).findByText('latest')
    expect(match.tagName).toBe('MARK')
    expect(match.closest('button')).toHaveAttribute(
      'title',
      'Open /mnt/data/latest.pdf',
    )
  })

  it('shows the matching message first, marked as found here', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }
    api.events = {
      newest: { items: [], older: null, newer: null, size: 0 },
      at: {
        items: [
          {
            offset: 340,
            at: null,
            role: 'assistant',
            kind: 'text',
            text: 'the quota page says stale',
          },
        ],
        older: 120,
        newer: null,
        size: 500,
      },
    }
    renderPage('codex:abc', 340)
    const found = await screen.findByTestId('history-match')
    expect(found.textContent).toContain('Found here')
    expect(await screen.findByText('the quota page says stale')).toBeTruthy()
  })

  it('marks the searched text in a long message, wherever it sits', async () => {
    api.detail = {
      ...session(),
      path: '/x',
      files: [],
      subagents: {
        count: 0,
        toolCalls: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    }
    const text = `${'task notification line\n'.repeat(60)}the Quota page says stale`
    api.events = {
      newest: { items: [], older: null, newer: null, size: 0 },
      at: {
        items: [{ offset: 340, at: null, role: 'user', kind: 'text', text }],
        older: null,
        newer: null,
        size: 500,
      },
    }
    renderPage('codex:abc', 340, 'quota')
    const found = await screen.findByTestId('history-match')
    const marks = await screen.findAllByText('Quota')
    expect(marks[0]?.tagName).toBe('MARK')
    expect(found.contains(marks[0] as Node)).toBe(true)
    expect(found.querySelectorAll('mark')).toHaveLength(1)
  })
})

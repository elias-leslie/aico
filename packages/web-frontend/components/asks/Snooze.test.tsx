import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerAsk } from '@/lib/hooks/use-asks'
import { toSnoozeDateTimeInput } from '@/lib/snooze'
import { NeedsYouLauncher, NeedsYouPage, NeedsYouSection } from './NeedsYou'

vi.mock('@/lib/hooks/use-terminal-sessions', () => ({
  SESSION_REFRESH_MS: 60_000,
  useTerminalSessions: () => ({
    sessions: [{ id: '0123abcd', name: 'harness-trim' }],
  }),
}))

vi.mock('@/lib/hooks/use-session-attention', () => ({
  useSessionAttention: () => ({
    forSlot: () => null,
    asksFor: () => ({ blocking: 0, other: 0 }),
    needsYouCount: 0,
    waitingNoAsk: 0,
  }),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

const makeAsk = (now: number, patch: Partial<OwnerAsk> = {}): OwnerAsk => ({
  id: 'abcdef123456',
  session: '0123abcd',
  requester: null,
  question: 'Drop the 9 unused Codex roles?',
  options: ['Drop them', 'Keep'],
  recommended: 0,
  body: null,
  command: null,
  share: null,
  blocking: true,
  state: 'open',
  answer: null,
  note: null,
  delivery: null,
  createdAt: now - 60_000,
  updatedAt: now - 60_000,
  answeredAt: null,
  ...patch,
})

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Local ask-only snooze UI', () => {
  let now: number
  let asksState: OwnerAsk[]
  let tapsState: {
    id: string
    title: string
    url: string
    expiresInS: number
  }[]
  let calls: { method: string; url: string; body?: unknown }[]

  beforeEach(() => {
    // Fixed daytime local clock (2:00 PM) so presets read 1 hour, This evening, Tomorrow morning.
    now = new Date(2026, 11, 11, 14, 0, 0, 0).getTime()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    asksState = []
    tapsState = []
    calls = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        calls.push({ method, url, body })

        if (url === '/api/auth/session') return jsonResponse({ enabled: false })
        if (url === '/api/team/requests') return jsonResponse({ requests: [] })
        if (url === '/api/asks?state=open' && method === 'GET') {
          return jsonResponse({ asks: asksState })
        }
        if (url === '/api/approvals' && method === 'GET') {
          return jsonResponse({ state: 'ok', taps: tapsState })
        }
        if (url === '/api/snoozes' && method === 'POST') {
          const { askId, until } = body as { askId: string; until: number }
          asksState = asksState.map((a) =>
            a.id === askId ? { ...a, snoozedUntil: until } : a,
          )
          return jsonResponse({
            snooze: { askId, until, createdAt: now },
          })
        }
        const del = /^\/api\/snoozes\/([0-9a-f]{12})$/.exec(url)
        if (del && method === 'DELETE') {
          const askId = del[1] as string
          asksState = asksState.map((a) => {
            if (a.id !== askId) return a
            const { snoozedUntil: _s, ...rest } = a
            return rest
          })
          return jsonResponse({ deleted: true, askId })
        }
        return jsonResponse({ detail: 'Not found' }, 404)
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('snoozes an ask via RowActionMenu presets, updates Needs you count, shows Snoozed fold, and wakes in 1 tap', async () => {
    asksState = [makeAsk(now)]
    renderWithQuery(
      <>
        <NeedsYouLauncher />
        <NeedsYouSection />
      </>,
    )

    // Initially 1 active ask in Needs you and Rail badge count = 1.
    fireEvent.click(
      within(screen.getByTestId('needs-you-section')).getByRole('button', {
        name: /^Needs you/,
      }),
    )
    await screen.findByTestId('ask-card')
    expect(screen.getByTestId('needs-you-pill')).toHaveAttribute(
      'data-count',
      '1',
    )

    // Open AskCard's RowActionMenu -> Snooze ▸ -> SnoozePicker subview.
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for harness-trim' }),
    )
    const menu = screen.getByRole('menu', { name: 'Actions for harness-trim' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Snooze ▸' }))

    const picker = screen.getByTestId('snooze-picker')
    expect(
      within(picker).getByRole('menuitem', { name: /1 hour/ }),
    ).toBeVisible()
    expect(
      within(picker).getByRole('menuitem', { name: /This evening/ }),
    ).toBeVisible()
    expect(
      within(picker).getByRole('menuitem', { name: /Tomorrow morning/ }),
    ).toBeVisible()
    expect(
      within(picker).getByRole('menuitem', { name: 'Pick a time…' }),
    ).toBeVisible()

    // Select "1 hour" preset -> POST /api/snoozes.
    fireEvent.click(within(picker).getByRole('menuitem', { name: /1 hour/ }))

    await waitFor(() => {
      expect(screen.queryByTestId('ask-card')).toBeNull()
    })
    expect(
      calls.find((c) => c.method === 'POST' && c.url === '/api/snoozes'),
    ).toEqual({
      method: 'POST',
      url: '/api/snoozes',
      body: { askId: 'abcdef123456', until: now + HOUR },
    })

    // Rail count drops to 0 while ask lives in the collapsed "Snoozed 1" fold.
    expect(screen.getByTestId('needs-you-pill')).toHaveAttribute(
      'data-count',
      '0',
    )
    const toggle = screen.getByTestId('snoozed-fold-toggle')
    expect(toggle).toHaveTextContent('Snoozed 1')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    // Expand Snoozed 1 -> shows remaining time ("1h") and 1-tap Wake.
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const row = screen.getByTestId('snoozed-ask-row')
    expect(row).toHaveTextContent('Drop the 9 unused Codex roles?')
    expect(within(row).getByTestId('snoozed-remaining')).toHaveTextContent('1h')

    // 1-tap Wake -> DELETE /api/snoozes/:askId and ask returns to active Needs you.
    fireEvent.click(within(row).getByRole('button', { name: 'Bring back now' }))
    await screen.findByTestId('ask-card')
    expect(
      calls.find(
        (c) => c.method === 'DELETE' && c.url === '/api/snoozes/abcdef123456',
      ),
    ).toBeTruthy()
    expect(screen.queryByTestId('snoozed-fold')).toBeNull()
    expect(screen.getByTestId('needs-you-pill')).toHaveAttribute(
      'data-count',
      '1',
    )
  })

  it('supports custom Pick a time… and rejects past timestamps without calling the API', async () => {
    asksState = [makeAsk(now)]
    renderWithQuery(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))

    await screen.findByTestId('ask-card')
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for harness-trim' }),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Snooze ▸' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pick a time…' }))

    const input = screen.getByLabelText('Pick a time')
    // Past time is rejected client-side.
    fireEvent.change(input, {
      target: { value: toSnoozeDateTimeInput(now - 30 * MIN) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Pick a time in the future.',
    )
    expect(calls.some((c) => c.url === '/api/snoozes')).toBe(false)

    // Valid future time submits exact timestamp.
    const targetUntil = new Date(2026, 11, 12, 10, 30, 0, 0).getTime()
    fireEvent.change(input, {
      target: { value: toSnoozeDateTimeInput(targetUntil) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))

    await waitFor(() => {
      expect(screen.queryByTestId('ask-card')).toBeNull()
    })
    expect(
      calls.find((c) => c.method === 'POST' && c.url === '/api/snoozes')?.body,
    ).toEqual({ askId: 'abcdef123456', until: targetUntil })
  })

  it('never offers Snooze on FIDO ApprovalCard or notice-originated asks, and shows Snoozed remaining labels (45m, 3h, 2d)', async () => {
    tapsState = [
      {
        id: 'tap-1',
        title: 'GitHub admin grant',
        url: 'https://grants.example/tap-1',
        expiresInS: 300,
      },
    ]
    asksState = [
      makeAsk(now, {
        id: 'aaaaaaaaaaaa',
        session: null,
        requester: 'ominull',
        origin: 'notice',
        question: 'Was this you? New connection (#abcdef)',
      }),
      makeAsk(now, {
        id: 'bbbbbbbbbbbb',
        question: 'Short snooze question',
        snoozedUntil: now + 45 * MIN,
      }),
      makeAsk(now, {
        id: 'cccccccccccc',
        question: 'Medium snooze question',
        snoozedUntil: now + 3 * HOUR,
      }),
      makeAsk(now, {
        id: 'dddddddddddd',
        question: 'Long snooze question',
        snoozedUntil: now + 2 * DAY,
      }),
    ]
    renderWithQuery(<NeedsYouPage />)

    // FIDO tap card has no action menu or snooze trigger.
    const list = await screen.findByRole('list', { name: 'Needs you items' })
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('GitHub admin grant')
    expect(
      within(items[0]!).queryByRole('button', { name: /Actions for/ }),
    ).toBeNull()

    // Notice-originated ask menu offers Dismiss only, never Snooze ▸.
    fireEvent.click(
      within(items[1]!).getByRole('button', { name: 'Actions for ominull' }),
    )
    const menu = screen.getByRole('menu', { name: 'Actions for ominull' })
    expect(within(menu).queryByRole('menuitem', { name: /Snooze/ })).toBeNull()
    expect(
      within(menu).getByRole('menuitem', { name: 'Dismiss' }),
    ).toBeVisible()

    // Snoozed fold shows 3 items sorted soonest-first with 45m, 3h, 2d labels.
    const toggle = screen.getByTestId('snoozed-fold-toggle')
    expect(toggle).toHaveTextContent('Snoozed 3')
    fireEvent.click(toggle)
    const remaining = screen
      .getAllByTestId('snoozed-remaining')
      .map((el) => el.textContent)
    expect(remaining).toEqual(['45m', '3h', '2d'])
  })
})

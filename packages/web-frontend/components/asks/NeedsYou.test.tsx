import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openNeedsYou } from '@/lib/frame/needs-you-request'
import type { Approvals, OwnerAsk } from '@/lib/hooks/use-asks'
import { NeedsYouLauncher, NeedsYouPage, NeedsYouSection } from './NeedsYou'

vi.mock('@/lib/hooks/use-team-requests', () => ({
  useTeamRequests: () => ({ requests: state.requests, known: true }),
}))

const state = vi.hoisted(() => ({
  requests: [] as import('@aico/shared/team-threads').TeamRequest[],
  asks: [] as OwnerAsk[],
  teamAsks: [] as OwnerAsk[],
  canReview: false,
  isLoading: false,
  isError: false,
  approvalError: false,
  retryApprovals: vi.fn(),
  approvals: { state: 'ok', taps: [] } as Approvals,
  sent: [] as unknown[],
  push: vi.fn(),
  close: vi.fn(),
  setSheetOpen: vi.fn(),
}))

vi.mock('@/lib/hooks/use-asks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/use-asks')>()),
  useOwnerAsks: () => ({
    asks: state.asks,
    known: !state.isLoading && !state.isError,
    isLoading: state.isLoading,
    isError: state.isError,
    refetch: vi.fn(),
  }),
  useTeamAsks: (active: boolean) => ({
    available: state.canReview,
    asks: active ? state.teamAsks : [],
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useApprovals: () => ({
    approvals: state.approvalError ? null : state.approvals,
    failed: state.approvalError,
    refetch: state.retryApprovals,
    known: true,
    isLoading: false,
  }),
  useAskReply: () => ({
    mutate: (value: unknown) => state.sent.push(value),
    mutateAsync: async (value: { id: string; reply: unknown }) => {
      state.sent.push(value)
      return {
        ask: {
          ...state.asks.find((item) => item.id === value.id),
          state: 'answered',
          delivery: 'wake',
        },
      }
    },
    isPending: false,
    isError: false,
    error: null,
  }),
}))

vi.mock('@/lib/hooks/use-terminal-sessions', () => ({
  SESSION_REFRESH_MS: 5_000,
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
  useRouter: () => ({ push: state.push }),
}))

vi.mock('../frame/FrameContext', () => ({
  useFrame: () => ({
    docked: false,
    close: state.close,
    setSheetOpen: state.setSheetOpen,
  }),
}))

const NOW = Date.now()
const makeAsk = (patch: Partial<OwnerAsk> = {}): OwnerAsk => ({
  id: 'abcdef123456',
  session: '0123abcd',
  requester: null,
  question: 'Drop the unused roles?',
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
  createdAt: NOW - 60_000,
  updatedAt: NOW - 60_000,
  answeredAt: null,
  ...patch,
})

beforeEach(() => {
  state.asks = []
  state.requests = []
  state.teamAsks = []
  state.canReview = false
  state.approvalError = false
  state.isLoading = false
  state.isError = false
  state.approvals = { state: 'ok', taps: [] }
  state.sent = []
})

describe('NeedsYouSection unified top group', () => {
  it('leaves waiting sessions in Projects if the open list cannot load', () => {
    const visible = vi.fn()
    state.asks = [makeAsk()]
    const section = () => <NeedsYouSection onListVisibleChange={visible} />
    const { rerender } = render(section())
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
    expect(visible).toHaveBeenLastCalledWith(true)
    state.isError = true
    rerender(section())
    expect(visible).toHaveBeenLastCalledWith(false)
    state.isError = false
    rerender(section())
    expect(visible).toHaveBeenLastCalledWith(true)
  })

  it('stays compact on arrival and opens a directly requested question', () => {
    const { rerender } = render(<NeedsYouSection />)
    const toggle = screen.getByRole('button', { name: 'Needs you' })
    expect(screen.queryByText('Nothing waiting')).toBeNull()
    state.asks = [makeAsk()]
    rerender(<NeedsYouSection />)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveTextContent('1')
    expect(screen.queryByTestId('ask-card')).toBeNull()
    act(() => openNeedsYou(state.asks[0].id))
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('ask-card')).toBeVisible()
    fireEvent.click(toggle)
    expect(screen.queryByTestId('ask-card')).toBeNull()
  })

  it('lists FIDO key taps first, then open asks inline, with no Waiting/Answered tabs', () => {
    state.approvals = {
      state: 'ok',
      taps: [
        {
          id: 'tap-1',
          title: 'GitHub admin grant',
          url: 'https://grants.example/tap-1',
          expiresInS: 300,
        },
      ],
    }
    state.asks = [makeAsk()]
    render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))

    // Waiting/Answered segmented tabs are removed (Answered lives in History).
    expect(screen.queryByTestId('needs-you-waiting')).toBeNull()
    expect(screen.queryByTestId('needs-you-answered')).toBeNull()

    const list = screen.getByRole('list', { name: 'Needs you items' })
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    // FIDO key tap comes strictly before open asks.
    expect(items[0]).toHaveTextContent('GitHub admin grant')
    expect(items[1]).toHaveTextContent('Drop the unused roles?')

    // FIDO tap card never offers a Dismiss action menu.
    expect(
      within(items[0]).queryByRole('button', { name: /Actions for/ }),
    ).toBeNull()
  })

  it('offers Dismiss in the ask card action menu and sends the dismiss reply', () => {
    state.asks = [makeAsk()]
    render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))

    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for harness-trim' }),
    )
    const menu = screen.getByRole('menu', { name: 'Actions for harness-trim' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Dismiss' }))
    expect(state.sent).toEqual([
      { id: 'abcdef123456', reply: { kind: 'dismiss' } },
    ])
  })

  it('still shows approvals on the page and in the sidebar when questions fail', () => {
    state.isError = true
    state.approvals = {
      state: 'ok',
      taps: [
        { id: 'tap', title: 'Check email?', url: '/grants', expiresInS: 300 },
      ],
    }
    const { unmount } = render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
    expect(screen.getByText('Check email?')).toBeVisible()
    unmount()
    render(<NeedsYouPage />)
    expect(screen.getByText('Check email?')).toBeVisible()
  })

  it('does not claim the queue is empty when approval requests could not load', () => {
    state.approvalError = true
    const { unmount } = render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
    expect(screen.queryByText(/Nothing waiting/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(state.retryApprovals).toHaveBeenCalledOnce()
    unmount()
    render(<NeedsYouPage />)
    expect(screen.queryByText(/Nothing waiting/)).toBeNull()
    expect(screen.getByText(/Couldn’t check approvals/)).toBeVisible()
  })

  it('shows honest empty, loading, and error states', () => {
    const { rerender } = render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Needs you' }))
    expect(screen.getByText('Nothing waiting')).toBeVisible()

    state.isLoading = true
    rerender(<NeedsYouSection />)
    expect(screen.getByText(/Checking/)).toBeVisible()

    state.isLoading = false
    state.isError = true
    rerender(<NeedsYouSection />)
    expect(screen.getByText(/Couldn’t load questions/)).toBeVisible()
  })

  it('keeps the Rail launcher badge count synced with taps and asks', () => {
    state.approvals = {
      state: 'ok',
      taps: [
        {
          id: 'tap-1',
          title: 'GitHub admin grant',
          url: 'https://grants.example/tap-1',
          expiresInS: 300,
        },
      ],
    }
    state.asks = [makeAsk()]
    render(<NeedsYouLauncher />)
    expect(screen.getByTestId('needs-you-pill')).toHaveAttribute(
      'data-count',
      '2',
    )
  })

  it('links Answered asks from NeedsYouPage to History', () => {
    render(<NeedsYouPage />)
    expect(screen.getByRole('link', { name: 'Answered' })).toHaveAttribute(
      'href',
      '/history?tab=answered',
    )
  })

  it('opens the agent’s setup destination without sending an answer', () => {
    const open = 'https://settings.example.org/account?view=permissions#access'
    state.asks = [makeAsk({ open, question: 'Can you finish setup?' })]
    render(<NeedsYouPage />)
    const link = screen.getByRole('link', { name: 'Open settings.example.org' })
    expect(link).toHaveAttribute('href', open)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    link.addEventListener('click', (e) => e.preventDefault())
    fireEvent.click(link)
    expect(state.sent).toEqual([])
    expect(screen.getByRole('button', { name: 'Open session' })).toBeVisible()
  })

  it.each(['page', 'phone'])(
    'opens a paused browser without answering it on the %s',
    (surface) => {
      const open = 'https://browser.summitflow.dev/assist/fixture'
      state.asks = [
        makeAsk({ origin: 'notice', open, options: [], recommended: null }),
      ]
      if (surface === 'phone') {
        render(<NeedsYouSection />)
        fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
      } else render(<NeedsYouPage />)
      const link = screen.getByRole('link', { name: 'Open' })
      expect(link).toHaveAttribute('href', open)
      expect(screen.queryByRole('button', { name: 'Done' })).toBeNull()
      link.addEventListener('click', (e) => e.preventDefault())
      fireEvent.click(link)
      expect(state.sent).toEqual([])
      expect(link).toBeVisible()
    },
  )

  it('keeps the setup link and reply separate in the phone sheet', () => {
    const open = 'https://settings.example.org/setup'
    state.asks = [makeAsk({ open, options: [], recommended: null })]
    render(<NeedsYouSection />)
    fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
    expect(
      screen.getByRole('link', { name: 'Open settings.example.org' }),
    ).toHaveAttribute('href', open)
    expect(screen.getByRole('button', { name: 'Reply “Done”' })).toBeVisible()
    expect(state.sent).toEqual([])
  })

  it('keeps a design on its existing Workbench route', () => {
    state.asks = [
      makeAsk({
        open: 'https://hub.example.org/workbench?tab=designs&design=demo',
      }),
    ]
    render(<NeedsYouPage />)
    const link = screen.getByRole('link', { name: 'Open design' })
    expect(link).toHaveAttribute('href', '/workbench?tab=designs&design=demo')
    expect(link).not.toHaveAttribute('target')
    expect(screen.getAllByRole('link', { name: /^Open/ })).toHaveLength(1)
  })

  it.each(['http://setup.example', 'https://', 'https://name@setup.example'])(
    'does not offer a malformed or credentialed setup destination %s',
    (open) => {
      state.asks = [makeAsk({ open })]
      render(<NeedsYouPage />)
      expect(screen.queryByRole('link', { name: /^Open/ })).toBeNull()
    },
  )

  it('opens the asking session on home without going back to the previous session', () => {
    state.asks = [makeAsk()]
    render(<NeedsYouPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Open session' }))
    expect(state.push).toHaveBeenCalledWith('/?session=0123abcd', {
      scroll: false,
    })
    expect(state.setSheetOpen).toHaveBeenCalledWith(false)
    expect(state.close).not.toHaveBeenCalled()
  })
})

it('switches between Personal and read-only Team without promoting Unassigned questions', () => {
  state.canReview = true
  state.asks = [makeAsk()]
  state.teamAsks = [
    makeAsk({
      id: '111111111111',
      question: 'Teammate review?',
      attribution: { recipient: 'Casey', host: 'guest-mac', project: 'shared' },
    }),
    makeAsk({
      id: '222222222222',
      question: 'Unattributed remote question',
      unassigned: true,
      canTakeResponsibility: true,
      attribution: { recipient: null, host: 'guest-mac', project: null },
    }),
  ]
  const { rerender } = render(<NeedsYouPage />)
  expect(screen.getByRole('button', { name: 'Personal' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect(screen.getByText('Drop the unused roles?')).toBeVisible()
  expect(screen.getByText('1 agent question')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Team' }))
  expect(screen.getByText('Casey · guest-mac · shared')).toBeVisible()
  expect(screen.getByText('Teammate review?')).toBeVisible()
  expect(screen.getByText('Drop the unused roles?')).not.toBeVisible()
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  expect(screen.getByText('Unassigned').closest('details')).not.toHaveAttribute(
    'open',
  )
  fireEvent.click(screen.getByText('Unassigned'))
  expect(screen.getByText('Unattributed remote question')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Review and answer' }))
  const reviewed = within(
    screen.getByRole('list', { name: 'Unassigned questions' }),
  )
  fireEvent.click(reviewed.getByRole('radio', { name: /Drop them/ }))
  fireEvent.click(reviewed.getByRole('button', { name: 'Send' }))
  expect(state.sent).toEqual([
    {
      id: '222222222222',
      reply: { kind: 'answer', option: 0, takeResponsibility: true },
    },
  ])
  fireEvent.click(screen.getByRole('button', { name: 'Personal' }))
  expect(screen.queryByText('Teammate review?')).toBeNull()
  expect(screen.getByText('1 agent question')).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Team' }))
  state.canReview = false
  rerender(<NeedsYouPage />)
  expect(screen.queryByRole('button', { name: 'Team' })).toBeNull()
  expect(screen.queryByText('Teammate review?')).toBeNull()
  expect(screen.getByText('Drop the unused roles?')).toBeVisible()
})

it.each([NeedsYouSection, NeedsYouPage])(
  'links to a shared choice without a second question in %p',
  (View) => {
    const ordinary = {
      project: 'seeyousunday',
      projectName: 'SeeYouSunday',
      threadId: 'other',
      from: 'Robin',
      at: 1,
      title: 'An ordinary question',
    }
    state.requests = [
      ordinary,
      {
        ...ordinary,
        threadId: 'launch',
        title: 'Review public launch',
        decision: {
          kind: 'first-launch',
          version: 'first',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      },
    ]
    const { rerender } = render(<View />)
    if (View === NeedsYouSection)
      fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
    expect(
      screen.getByRole('link', { name: /Review public launch/ }),
    ).toHaveAttribute('href', '/team?project=seeyousunday&thread=launch')
    expect(screen.getByText(/Elias, Nate or Hunt/)).toBeVisible()
    expect(screen.getByText(/Robin asked for a reply/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /approve|hold/i })).toBeNull()
    state.requests = [ordinary]
    rerender(<View />)
    expect(screen.queryByText('Review public launch')).toBeNull()
    expect(screen.getByText('An ordinary question')).toBeVisible()
  },
)

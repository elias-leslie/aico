import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type ActiveSession, fromSession } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { TerminalTabs } from './TerminalTabs'

const endSession = vi.hoisted(() => vi.fn())
const sessions = vi.hoisted(() => ({
  list: [{ id: 'session-a', name: 'Work shell' }] as Array<
    Record<string, unknown>
  >,
}))
const activeSessionsState = vi.hoisted(() => ({
  list: [] as ActiveSession[],
  ending: null as ActiveSession | null,
}))

function makeActiveSession(
  overrides: Partial<Parameters<typeof fromSession>[0]> = {},
): ActiveSession {
  return fromSession(
    {
      ...SESSION_BASE,
      id: 'session-a',
      name: 'Work shell',
      working_dir: '/tmp',
      mode: 'shell',
      is_alive: true,
      source: 'tether',
      ...overrides,
    },
    { as: 'adhoc', place: 'unloaded' },
  )
}

const defaultSession = makeActiveSession()

vi.mock('@/lib/hooks/use-session-view', () => ({
  useSessionView: () => ({
    isLoading: false,
    sessions: sessions.list,
    activeSessions: activeSessionsState.list,
    handleCloseSession: endSession,
  }),
}))
vi.mock('@/lib/hooks/use-session-attention', () => ({
  useMarkActiveSeen: () => {},
  useAttentionTitle: () => {},
  useSessionAttention: () => ({ forSlot: () => null, needsYouCount: 0 }),
}))
vi.mock('@/lib/hooks/use-visual-viewport-height', () => ({
  useVisualViewportHeight: () => undefined,
}))
vi.mock('./TerminalContent', () => ({
  TerminalContent: ({
    onCloseSession,
  }: {
    onCloseSession: (session: ActiveSession) => void
  }) => (
    <button
      type="button"
      onClick={() =>
        onCloseSession(activeSessionsState.ending ?? defaultSession)
      }
    >
      End control
    </button>
  ),
}))
vi.mock('./NewSessionDialog', () => ({ NewSessionDialog: () => null }))
vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({
    agentTools: [{ slug: 'pi', name: 'Pi' }],
  }),
}))

describe('TerminalTabs session controls', () => {
  beforeEach(() => {
    endSession.mockReset()
    sessions.list = [{ id: 'session-a', name: 'Work shell' }]
    activeSessionsState.list = [defaultSession]
    activeSessionsState.ending = null
  })

  it('names the session as its row does, with its agent and host', () => {
    const first = makeActiveSession({
      id: 'session-0',
      name: 'Agent-Hub',
      mode: 'pi',
      host: 'agent-work',
      created_at: '2026-10-30T10:00:00Z',
    })
    const second = makeActiveSession({
      id: 'session-a',
      name: 'Agent-Hub',
      mode: 'pi',
      host: 'agent-work',
      created_at: '2026-10-30T11:00:00Z',
    })
    activeSessionsState.list = [first, second]
    activeSessionsState.ending = second
    render(<TerminalTabs />)
    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    expect(
      screen.getByText(
        'End “Agent-Hub #2” (Pi on agent-work)? This stops its process in every view.',
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    activeSessionsState.list = [defaultSession]
    activeSessionsState.ending = defaultSession
    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    expect(
      screen.getByText(/^End “Work shell” \(Shell on This server\)\?/),
    ).toBeInTheDocument()
  })

  it('requires confirmation and leaves the view available on a failed end request', async () => {
    endSession.mockRejectedValueOnce(new Error('Session owner unavailable'))
    render(<TerminalTabs />)

    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    expect(endSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'End session' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Session owner unavailable',
    )
    expect(screen.getByText('End control')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    endSession.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'End session' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    )
    expect(endSession).toHaveBeenCalledTimes(2)
  })

  it('cancels without ending the session', () => {
    render(<TerminalTabs />)
    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(endSession).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers keep-check-ins and keep-waits options when present', async () => {
    sessions.list = [
      {
        id: 'session-a',
        name: 'Work shell',
        check_ins: [{ id: 'aaaaaaaaaaaa', due_at: 1, time: '5:30 PM' }],
      },
    ]
    endSession.mockResolvedValue(undefined)
    const { unmount } = render(<TerminalTabs />)
    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    fireEvent.click(screen.getByRole('button', { name: 'End, keep check-in' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    )
    expect(endSession).toHaveBeenCalledWith(defaultSession, {
      keepCheckIns: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    fireEvent.click(screen.getByRole('button', { name: 'End session' }))
    await waitFor(() => expect(endSession).toHaveBeenCalledTimes(2))
    expect(endSession).toHaveBeenLastCalledWith(defaultSession, {
      keepCheckIns: false,
    })
    unmount()

    sessions.list = [
      {
        id: 'session-a',
        name: 'Work shell',
        has_waits: true,
        check_ins: [{ id: 'a', due_at: 1, time: '5:30 PM' }],
      },
    ]
    render(<TerminalTabs />)
    fireEvent.click(screen.getByRole('button', { name: 'End control' }))
    expect(
      screen.getByRole('button', { name: 'End, keep check-in and waits' }),
    ).toBeInTheDocument()
  })
})

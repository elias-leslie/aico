import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { openFiles } from '@/lib/files-opener'
import type { TerminalPane } from '@/lib/hooks/use-terminal-panes'
import type { TerminalSession } from '@/lib/hooks/use-terminal-sessions'
import { type ActiveSession, fromPane, fromSession } from '@/lib/utils/slot'
import {
  OWN_TMUX_CAN,
  ROOT_CAN,
  SESSION_BASE,
  TETHER_CAN,
} from '@/test-stubs/session-fixtures'
import { SessionView, type SessionViewProps } from './SessionView'

function session(
  id: string,
  overrides: Partial<TerminalSession> = {},
): TerminalSession {
  return {
    ...SESSION_BASE,
    id,
    name: id,
    project_id: 'project-1',
    working_dir: '/tmp/project-1',
    mode: 'codex',
    is_alive: true,
    is_external: false,
    source: 'tether',
    ...overrides,
  }
}

function projectPane(
  paneId: string,
  overrides: Partial<TerminalSession> = {},
): TerminalPane {
  return {
    id: paneId,
    pane_type: 'project',
    project_id: 'project-1',
    pane_order: 0,
    pane_name: 'Project 1',
    active_mode: 'codex',
    is_detached: false,
    created_at: null,
    sessions: [session(`${paneId}-session`, overrides)],
  }
}

function ownTmuxView(): ActiveSession {
  return fromSession(
    session('external-codex', {
      ...OWN_TMUX_CAN,
      name: 'codex-agent-hub',
      project_id: null,
      working_dir: '/home/testuser/agent-hub',
      source: 'tmux_external',
      is_external: true,
    }),
    { as: 'adhoc', place: 'free' },
  )
}

function ownSession(id: string): ActiveSession {
  return fromPane(
    projectPane(`pane-${id}`, {
      id: `session-${id}`,
      name: `Project ${id}`,
      mode: 'shell',
    }),
  )
}

const terminalProps = vi.hoisted(
  () =>
    [] as Array<{
      sessionId: string
      sessionMode?: string
      isVisible?: boolean
    }>,
)
const headerProps = vi.hoisted(() => [] as Array<Record<string, unknown>>)

const sizeHolderHooks = vi.hoisted(() => ({
  change: null as ((holder: string | null) => void) | null,
  hostChange: null as
    | ((away: { host: string; state: string } | null) => void)
    | null,
  claimSize: vi.fn(),
}))

vi.mock('@/lib/frame/live', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/frame/live')>()),
  useLiveSessions: () => ({
    items: [],
    bySession: new Map(),
    conversations: new Set(),
    failed: false,
    stale: false,
  }),
}))
vi.mock('@/components/Terminal', async () => {
  const { forwardRef, useImperativeHandle } = await import('react')
  return {
    TerminalComponent: forwardRef(function MockTerminal(
      {
        sessionId,
        sessionMode,
        isVisible,
        onSizeHolderChange,
        onHostStateChange,
      }: {
        sessionId: string
        sessionMode?: string
        isVisible?: boolean
        onSizeHolderChange?: (holder: string | null) => void
        onHostStateChange?: (
          away: { host: string; state: string } | null,
        ) => void
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        claimSize: sizeHolderHooks.claimSize,
      }))
      terminalProps.push({ sessionId, sessionMode, isVisible })
      sizeHolderHooks.change = onSizeHolderChange ?? null
      sizeHolderHooks.hostChange = onHostStateChange ?? null
      return <div data-testid={`terminal-${sessionId}`} />
    }),
  }
})

vi.mock('@/components/terminal-header', () => ({
  UnifiedTerminalHeaderContent: (props: Record<string, unknown>) => {
    headerProps.push(props)
    const active = props.session as ActiveSession
    return <div data-testid={`terminal-header-${active.id}`} />
  },
}))

const workbench = vi.hoisted(() => ({
  openFilesWindow: vi.fn((_options: Record<string, unknown>) => false),
}))
vi.mock('@/lib/workbench', async (original) => ({
  ...(await original<typeof import('@/lib/workbench')>()),
  openFilesWindow: workbench.openFilesWindow,
}))

const filesProps = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('@/components/files/FilesDialog', () => ({
  FilesDialog: (props: Record<string, unknown>) => {
    filesProps.push(props)
    return null
  },
}))

vi.mock('./KeptCheckIns', () => ({ KeptCheckIns: () => null }))
vi.mock('./ContinueNotice', () => ({ ContinueNotice: () => null }))
vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({ agentTools: [] }),
}))
vi.mock('@/lib/hooks/use-terminal-panes', () => ({
  usePaneListError: () => ({ isError: false, retry: vi.fn() }),
}))
vi.mock('@/lib/hooks/use-session-attention', () => ({
  useSessionAttention: () => ({ forSlot: () => null, needsYouCount: 0 }),
}))

function renderView(
  props: Partial<SessionViewProps> & { sessions: SessionViewProps['sessions'] },
) {
  terminalProps.length = 0
  headerProps.length = 0
  return render(<SessionView fontSize={14} {...props} />)
}

function headersFor(
  list: ActiveSession[],
  props: Partial<SessionViewProps> = {},
) {
  const all: Array<Record<string, unknown>> = []
  for (const active of list) {
    const view = renderView({
      ...props,
      sessions: [active],
      activeSessionId: active.sessionId,
    })
    all.push(headerProps[headerProps.length - 1] as Record<string, unknown>)
    view.unmount()
  }
  return all
}

describe('SessionView', () => {
  it('shows size-holder state while connected and claims size via Use here', () => {
    const statuses = new Map([['session-1', 'connected' as const]])
    renderView({ sessions: [ownSession('1')], terminalStatuses: statuses })
    expect(screen.queryByTestId('size-holder-notice')).toBeNull()

    act(() => sizeHolderHooks.change?.('Chrome on Android'))
    expect(screen.getByTestId('size-holder-notice')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Use here' }))
    expect(sizeHolderHooks.claimSize).toHaveBeenCalledTimes(1)

    act(() => sizeHolderHooks.change?.(null))
    expect(screen.queryByTestId('size-holder-notice')).toBeNull()
    expect(screen.getByTestId('size-claimed-notice')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByTestId('size-claimed-notice')).toBeNull()
  })

  it('on a phone, docks the size bar above the session frame', () => {
    const statuses = new Map([['session-1', 'connected' as const]])
    renderView({
      sessions: [ownSession('1')],
      terminalStatuses: statuses,
      isMobile: true,
    })
    act(() => sizeHolderHooks.change?.('Chrome on Linux'))
    const notice = screen.getByTestId('size-holder-notice')
    const frame = screen.getByTestId('terminal-session-1').parentElement
    expect(frame?.contains(notice)).toBe(false)
    expect(notice.nextElementSibling).toBe(frame)
  })

  it('reflects remote host offline/connecting state in header status', () => {
    const statuses = new Map([['session-1', 'connected' as const]])
    renderView({ sessions: [ownSession('1')], terminalStatuses: statuses })
    const status = () => headerProps[headerProps.length - 1]?.connectionStatus
    expect(status()).toBe('connected')

    act(() =>
      sizeHolderHooks.hostChange?.({ host: 'agent-work', state: 'offline' }),
    )
    expect(status()).toBe('disconnected')

    act(() =>
      sizeHolderHooks.hostChange?.({ host: 'agent-work', state: 'connecting' }),
    )
    expect(status()).toBe('connecting')

    act(() => sizeHolderHooks.hostChange?.(null))
    expect(status()).toBe('connected')
  })

  it('renders only the active session and never auto-opens an external View unasked', () => {
    const list = [ownSession('1'), ownSession('2'), ownTmuxView()]
    const { unmount } = renderView({
      sessions: list,
      activeSessionId: 'session-2',
    })
    expect(terminalProps.map((p) => p.sessionId)).toEqual(['session-2'])
    unmount()

    const onSwitch = vi.fn()
    const onNewSession = vi.fn()
    const view = ownTmuxView()
    renderView({ sessions: [view], onSwitch, onNewSession })

    expect(terminalProps).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'New session' }))
    expect(onNewSession).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /codex-agent-hub/ }))
    expect(onSwitch).toHaveBeenCalledWith(view)
  })

  it('gates Reset and End strictly by backend capabilities', () => {
    const onReset = vi.fn()
    const onCloseSession = vi.fn()
    const list: ActiveSession[] = [
      fromPane(projectPane('pane-agent', { ...TETHER_CAN })),
      fromPane(projectPane('pane-root', { ...ROOT_CAN, is_root: true })),
      fromPane({
        ...projectPane('pane-adhoc-root', { ...ROOT_CAN, is_root: true }),
        pane_type: 'adhoc',
        project_id: null,
      }),
      fromSession(
        session('free-tether', { ...TETHER_CAN, is_external: true }),
        {
          as: 'adhoc',
          place: 'free',
        },
      ),
      ownTmuxView(),
    ]

    const headers = headersFor(list, { onReset, onCloseSession })

    expect(headers.map((props) => typeof props.onReset)).toEqual([
      'function',
      'undefined',
      'undefined',
      'undefined',
      'undefined',
    ])
    expect(headers.map((props) => typeof props.onCloseSession)).toEqual([
      'function',
      'function',
      'function',
      'function',
      'undefined',
    ])
    ;(headers[0]?.onReset as () => void)?.()
    expect(onReset).toHaveBeenCalledWith(list[0])
  })

  it('opens Files via Workbench first and falls back to FilesDialog with the right source', () => {
    const free = fromSession(
      session('ab12cd34', { mode: 'pi', project_id: 'aico' }),
      { as: 'project', place: 'free' },
    )
    filesProps.length = 0
    workbench.openFilesWindow.mockReturnValueOnce(true)
    const { unmount } = renderView({
      sessions: [free],
      activeSessionId: 'ab12cd34',
    })
    const onFiles = headerProps[headerProps.length - 1]?.onFiles as
      | (() => void)
      | undefined
    onFiles?.()
    expect(workbench.openFilesWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ project: 'aico', session: 'ab12cd34' }),
    )
    expect(filesProps).toHaveLength(0)

    workbench.openFilesWindow.mockReturnValueOnce(true)
    act(() => {
      openFiles({ kind: 'path', path: '/tmp/out.txt' })
    })
    expect(workbench.openFilesWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/tmp/out.txt' }),
    )
    unmount()

    // Fallback when Workbench window cannot open: FilesDialog gets pane vs session source.
    const sources = [fromPane(projectPane('pane-1')), free].map((active) => {
      filesProps.length = 0
      const view = renderView({
        sessions: [active],
        activeSessionId: active.sessionId,
      })
      const openFilesAction = headerProps[headerProps.length - 1]?.onFiles as
        | (() => void)
        | undefined
      act(() => openFilesAction?.())
      const source = filesProps[filesProps.length - 1]?.project
      view.unmount()
      return source
    })
    expect(sources).toEqual([
      { kind: 'pane', paneId: 'pane-1' },
      { kind: 'session', sessionId: 'ab12cd34' },
    ])
  })

  it('opens Files on Home and Shared when no session is open', () => {
    filesProps.length = 0
    renderView({ sessions: [], activeSessionId: null })
    expect(filesProps).toHaveLength(0)
    act(() => {
      expect(openFiles({ kind: 'shared' })).toBe(true)
    })
    const props = filesProps[filesProps.length - 1]
    expect(props?.project).toBeNull()
    expect(props?.request).toEqual({ kind: 'shared' })
    expect(props?.onInsertPath).toBeUndefined()
  })

  it('routes upload to the active session and offers redraw', () => {
    const onUpload = vi.fn()
    const [header] = headersFor([ownTmuxView()], { onUpload })

    ;(header?.onUpload as () => void)?.()
    expect(onUpload).toHaveBeenCalledWith('external-codex')
    expect(header?.onRefresh).toBeTypeOf('function')
  })
})

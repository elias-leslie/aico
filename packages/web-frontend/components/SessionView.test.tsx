import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openFiles } from '@/lib/files-opener'
import { useShownSessionInput } from '@/lib/frame/session-input'
import type { TerminalPane } from '@/lib/hooks/use-terminal-panes'
import type { TerminalSession } from '@/lib/hooks/use-terminal-sessions'
import { addToDraft, currentDraft } from '@/lib/insert-chat'
import { terminalLinkHandler } from '@/lib/terminal-path-links'
import { type ActiveSession, fromPane, fromSession } from '@/lib/utils/slot'
import {
  getWorkbenchDockState,
  openDockedWorkbench,
  resetWorkbenchDockForTest,
} from '@/lib/workbench-dock'
import {
  OWN_TMUX_CAN,
  ROOT_CAN,
  SESSION_BASE,
  TETHER_CAN,
} from '@/test-stubs/session-fixtures'
import { SessionRow } from './frame/SessionRows'
import { foldSessionEntries, sortSessionEntries } from './frame/session-entries'
import { SessionView, type SessionViewProps } from './SessionView'
import type { AccessModeState } from './terminal.types'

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

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

const sizeHolderHooks = vi.hoisted(() => ({
  change: null as ((holder: string | null) => void) | null,
  hostChange: null as
    | ((away: { host: string; state: string } | null) => void)
    | null,
  claimSize: vi.fn(),
  filePaste: null as ((file: File) => void) | null,
  accessChange: null as ((mode: AccessModeState | null) => void) | null,
  setInteractive: vi.fn(),
  search: vi.fn(() => ({
    query: '',
    totalMatches: 2,
    activeIndex: 0,
    found: true,
  })),
  clearSearch: vi.fn(),
  paste: vi.fn(),
  inputArrived: vi.fn().mockResolvedValue(true),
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
        onFilePaste,
        onHostStateChange,
        onAccessModeChange,
      }: {
        sessionId: string
        sessionMode?: string
        isVisible?: boolean
        onSizeHolderChange?: (holder: string | null) => void
        onFilePaste?: (file: File) => void
        onAccessModeChange?: (access: AccessModeState | null) => void
        onHostStateChange?: (
          away: { host: string; state: string } | null,
        ) => void
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        claimSize: sizeHolderHooks.claimSize,
        setInteractive: sizeHolderHooks.setInteractive,
        search: sizeHolderHooks.search,
        clearSearch: sizeHolderHooks.clearSearch,
        pasteInput: (text: string) => sizeHolderHooks.paste(sessionId, text),
        inputArrived: sizeHolderHooks.inputArrived,
        getImagePaths: () => ['/tmp/before.png', '/tmp/after.png'],
      }))
      terminalProps.push({ sessionId, sessionMode, isVisible })
      sizeHolderHooks.change = onSizeHolderChange ?? null
      sizeHolderHooks.filePaste = onFilePaste ?? null
      sizeHolderHooks.hostChange = onHostStateChange ?? null
      sizeHolderHooks.accessChange = onAccessModeChange ?? null
      return <div data-testid={`terminal-${sessionId}`} />
    }),
  }
})

vi.mock('@/components/terminal-header', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/terminal-header')>()
  return {
    ...actual,
    UnifiedTerminalHeaderContent: (props: Record<string, unknown>) => {
      headerProps.push(props)
      const active = props.session as ActiveSession
      return <div data-testid={`terminal-header-${active.id}`} />
    },
  }
})

const files = vi.hoisted(() => ({ stat: vi.fn(), content: vi.fn() }))
vi.mock('@/lib/api/pane-files', async (original) => ({
  ...(await original<typeof import('@/lib/api/pane-files')>()),
  fetchPathInfo: files.stat,
}))
vi.mock('@/lib/hooks/use-pane-files', () => ({ useFileContent: files.content }))
vi.mock('./KeptCheckIns', () => ({ KeptCheckIns: () => null }))
vi.mock('./ContinueNotice', () => ({ ContinueNotice: () => null }))
const auth = vi.hoisted(() => ({
  isCollaborator: false,
  multiUser: false,
  status: 'ready',
}))
vi.mock('@/lib/hooks/use-auth-session', () => ({ useAuthSession: () => auth }))
vi.mock('./asks/SessionAsk', () => ({
  SessionAsk: () => <div data-testid="owner-ask" />,
}))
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
  beforeEach(() => {
    auth.status = 'ready'
    auth.isCollaborator = false
    auth.multiUser = false
    localStorage.clear()
    resetWorkbenchDockForTest()
    router.push.mockClear()
    sizeHolderHooks.search.mockClear()
    sizeHolderHooks.clearSearch.mockClear()
  })

  afterEach(() => {
    resetWorkbenchDockForTest()
  })

  it('matches the terminal for a remote child still in the sidebar after its run ends', () => {
    auth.multiUser = true
    const slots = [
      session('lead', { is_coordinator: true }),
      session('review', {
        coordinator_id: 'lead',
        host: 'collab-nate-mbp',
        generation: 'run-1',
        input_access: 'join',
      }),
    ].map((item) => fromSession(item, { as: 'adhoc', place: 'free' }))
    const [lead] = foldSessionEntries(sortSessionEntries(slots))
    const view = (status: 'session_dead' | 'access_denied') => (
      <>
        <SessionView
          sessions={slots}
          activeSessionId="review"
          fontSize={14}
          terminalStatuses={new Map([['review', status]])}
        />
        <SessionRow
          row={lead.children[0]}
          lead={lead.item}
          ctx={{ onSelect: vi.fn() }}
        />
      </>
    )
    const { rerender } = render(view('session_dead'))
    const row = within(screen.getByTestId('project-session'))
    expect(screen.getByText('Session ended')).toBeVisible()
    expect(row.getByText('Ended')).toBeVisible()
    expect(row.queryByText('Idle')).toBeNull()
    expect(row.queryByText('Unavailable')).toBeNull()
    rerender(view('access_denied'))
    expect(screen.getByText('No access to this session')).toBeVisible()
    expect(row.getByText('Unavailable')).toBeVisible()
    expect(row.queryByText('Ended')).toBeNull()
    expect(row.queryByText('Idle')).toBeNull()
  })

  it('keeps a typing path on landscape Android even when no coarse pointer is reported', async () => {
    const { TerminalMobileSection } = await import(
      './terminal-content/TerminalMobileSection'
    )
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android')
    vi.stubGlobal('innerWidth', 844)
    try {
      render(
        <TerminalMobileSection
          sessions={[{ id: 'landscape' }]}
          activeSessionId="landscape"
          isMobile={false}
          handleKeyboardInput={vi.fn()}
          handleKeyboardPaste={vi.fn()}
          handleFileSelect={vi.fn()}
        />,
      )
      expect(screen.getByLabelText('Type into the session')).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it('offers only an owner the active run, even a workstation shell beside a different agent or a standalone root', () => {
    auth.multiUser = true
    const pane = projectPane('both', { generation: 'agent-run' })
    pane.sessions.push(
      session('shell', { mode: 'shell', generation: 'shell-run' }),
    )
    const shell = fromPane({ ...pane, active_mode: 'shell' })
    const root = fromSession(
      session('root', {
        ...ROOT_CAN,
        generation: 'root-run',
        is_root: true,
        is_external: true,
      }),
      { as: 'adhoc', place: 'free' },
    )
    const dead = fromPane(
      projectPane('dead', { generation: 'ended', is_alive: false }),
    )
    const [shellHeader, agentHeader, standalone, ended] = headersFor([
      shell,
      fromPane(pane),
      root,
      dead,
    ])
    expect(shellHeader?.joinSession).toMatchObject({
      id: 'shell',
      generation: 'shell-run',
    })
    expect(agentHeader?.joinSession).toMatchObject({
      id: 'both-session',
      generation: 'agent-run',
    })
    expect(standalone?.joinSession).toMatchObject({
      id: 'root',
      generation: 'root-run',
    })
    expect(ended?.joinSession).toBeUndefined()
    auth.status = 'checking'
    expect(headersFor([shell])[0]?.joinSession).toBeUndefined()
    auth.status = 'ready'
    auth.isCollaborator = true
    expect(headersFor([shell])[0]?.joinSession).toBeUndefined()
  })

  it('on a shared hub, waits for an interactive frame before offering phone and upload controls', async () => {
    const { TerminalContent } = await import('./TerminalContent')
    auth.isCollaborator = true
    auth.multiUser = true
    const fileInputRef = { current: null }
    const onFile = vi.fn()
    render(
      <TerminalContent
        activeSessions={[ownSession('1')]}
        activeSessionId="session-1"
        sessions={[{ id: 'session-1' }]}
        terminalStatuses={new Map([['session-1', 'connected']])}
        isMobile
        fontSize={14}
        setFontSize={vi.fn()}
        setTerminalRef={vi.fn()}
        handleStatusChange={vi.fn()}
        onSwitchSession={vi.fn()}
        onResetSession={vi.fn()}
        onCloseSession={vi.fn()}
        handleUploadClick={vi.fn()}
        onModeSwitch={vi.fn()}
        isModeSwitching={false}
        fileInputRef={fileInputRef}
        progress={0}
        isUploading={false}
        uploadError={null}
        handleFileInputChange={vi.fn()}
        handleFileSelect={onFile}
        handleKeyboardInput={vi.fn()}
        handleKeyboardPaste={vi.fn()}
      />,
    )
    const keyboard = () => screen.queryByLabelText('Type into the session')
    const badge = renderHook(() => useShownSessionInput('session-1')).result
    expect(badge.current).toBe('checking')
    expect(keyboard()).toBeNull()
    const watch = { mode: 'watch', canJoin: false, owner: null } as const
    act(() => sizeHolderHooks.accessChange?.(watch))
    expect(badge.current).toBe('watch')
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull()
    expect(screen.queryByTestId('mobile-bar-upload')).toBeNull()
    expect(fileInputRef.current).toBeDisabled()
    fireEvent.drop(screen.getByTestId('terminal-session-1'), {
      dataTransfer: { types: ['Files'], files: [new File(['a'], 'a.txt')] },
    })
    expect(onFile).not.toHaveBeenCalled()
    for (const handler of [
      'onModeSwitch',
      'onUpload',
      'onReset',
      'onCloseSession',
    ]) {
      expect(headerProps.at(-1)?.[handler]).toBeUndefined()
    }
    act(() => sizeHolderHooks.accessChange?.({ ...watch, canJoin: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Join' }))
    expect(sizeHolderHooks.setInteractive).toHaveBeenCalledWith(true)
    expect(badge.current).toBe('join')
    expect(keyboard()).toBeNull()
    expect(sizeHolderHooks.filePaste).toBeNull()
    act(() =>
      sizeHolderHooks.accessChange?.({
        ...watch,
        mode: 'interactive',
        canJoin: true,
        temporaryJoin: true,
      }),
    )
    expect(keyboard()).toBeInTheDocument()
    expect(badge.current).toBe('type')
    const image = new File(['sample'], 'sample.png', { type: 'image/png' })
    sizeHolderHooks.filePaste?.(image)
    expect(onFile).toHaveBeenCalledExactlyOnceWith(image, 'session-1')
    expect(screen.queryByTestId('mobile-bar-upload')).toBeNull()
    expect(fileInputRef.current).toBeDisabled()
    for (const handler of [
      'onModeSwitch',
      'onUpload',
      'onReset',
      'onCloseSession',
    ]) {
      expect(headerProps.at(-1)?.[handler]).toBeUndefined()
    }
    act(() => sizeHolderHooks.accessChange?.(watch))
    expect(badge.current).toBe('watch')
    expect(keyboard()).toBeNull()
    expect(sizeHolderHooks.filePaste).toBeNull()
    act(() =>
      sizeHolderHooks.accessChange?.({
        ...watch,
        mode: 'interactive',
        canJoin: true,
      }),
    )
    expect(keyboard()).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bar-upload')).toBeEnabled()
    expect(fileInputRef.current).toBeEnabled()
    expect(screen.queryByTestId('owner-ask')).toBeNull()
    act(() => sizeHolderHooks.accessChange?.(null))
    expect(badge.current).toBe('checking')
    expect(keyboard()).toBeNull()
  })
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
    const badge = renderHook(() => useShownSessionInput('session-1')).result
    expect(status()).toBe('connected')

    act(() =>
      sizeHolderHooks.hostChange?.({ host: 'agent-work', state: 'offline' }),
    )
    expect(status()).toBe('disconnected')
    expect(badge.current).toBe('offline')

    act(() =>
      sizeHolderHooks.hostChange?.({ host: 'agent-work', state: 'connecting' }),
    )
    expect(status()).toBe('connecting')

    act(() => sizeHolderHooks.hostChange?.(null))
    expect(status()).toBe('connected')
    expect(badge.current).toBe('type')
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

  it('mentions an offline session in the open agent draft and stops on access or run changes', async () => {
    const onSelect = vi.fn()
    const source = fromSession(
      session('deadbeef', {
        agent_name: 'Jet',
        host: 'team-mac',
        name: 'Fairfax\r\nreview\x1b[201~',
      }),
      { as: 'adhoc', place: 'free' },
    )
    source.hostState = 'offline'
    const [row] = foldSessionEntries(sortSessionEntries([source]))
    const page = (generation: string, mode = 'codex') => (
      <>
        <SessionView
          sessions={[
            fromSession(session('agent', { mode, generation }), {
              as: 'adhoc',
              place: 'free',
            }),
          ]}
          activeSessionId="agent"
          fontSize={14}
          terminalStatuses={new Map([['agent', 'connected']])}
        />
        <SessionRow row={row} ctx={{ onSelect }} />
      </>
    )
    const { rerender } = render(page('run-1'))
    const open = () =>
      fireEvent.contextMenu(screen.getByTestId('project-session'))
    const mention = () =>
      screen.getByRole('menuitem', { name: 'Mention in current draft' })
    open()
    expect(mention()).toHaveAttribute('title', expect.stringContaining('agent'))
    fireEvent.click(mention())
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(sizeHolderHooks.paste).toHaveBeenCalledExactlyOnceWith(
      'agent',
      ' Jet · Aico session deadbeef@team-mac "Fairfax review [201~" ',
    )
    open()
    rerender(page('run-2'))
    fireEvent.click(mention())
    expect(await screen.findByText(/active draft changed/)).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    open()
    act(() =>
      sizeHolderHooks.accessChange?.({
        mode: 'watch',
        canJoin: true,
        owner: null,
      }),
    )
    fireEvent.click(mention())
    expect(await screen.findByText(/active draft changed/)).toBeVisible()
    expect(currentDraft()).toBeNull()
    act(() => sizeHolderHooks.accessChange?.(null))
    rerender(page('run-3', 'shell'))
    expect(currentDraft()).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
    expect(sizeHolderHooks.paste).toHaveBeenCalledTimes(1)
    sizeHolderHooks.paste.mockClear()
  })

  it('inserts several references in one paste to the now active session, never sending Enter', async () => {
    const sessions = [ownSession('one'), ownSession('two')]
    const statuses = new Map<string, 'connected'>([
      ['session-one', 'connected'],
      ['session-two', 'connected'],
    ])
    const view = renderView({
      sessions,
      activeSessionId: 'session-one',
      isMobile: true,
      terminalStatuses: statuses,
    })
    await act(async () => {
      openFiles({ kind: 'path', path: '/one more.png', terminal: true })
    })
    fireEvent.click(await screen.findByText('Add to chat'))
    await screen.findByText(/Added to draft/)
    expect(sizeHolderHooks.paste).toHaveBeenCalledWith(
      'session-one',
      ' "/one more.png" ',
    )
    fireEvent.click(screen.getByLabelText('Image grid'))
    fireEvent.click(screen.getByText('Select'))
    for (const name of ['/tmp/after.png', '/one more.png', '/tmp/before.png']) {
      fireEvent.click(screen.getByTitle(name))
    }
    fireEvent.click(screen.getByText('Add 3 to chat'))
    await screen.findByText(/Added to draft/)
    expect(sizeHolderHooks.paste).toHaveBeenLastCalledWith(
      'session-one',
      ' /tmp/after.png "/one more.png" /tmp/before.png ',
    )
    fireEvent.click(screen.getByText('Chat'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    view.rerender(
      <SessionView
        sessions={sessions}
        fontSize={14}
        activeSessionId="session-two"
        terminalStatuses={statuses}
      />,
    )
    vi.stubGlobal('opener', window)
    try {
      await addToDraft(['/other.png'], true)
      expect(sizeHolderHooks.paste).toHaveBeenLastCalledWith(
        'session-two',
        ' /other.png ',
      )
      await expect(addToDraft(['/line\nbreak.png'], true)).rejects.toThrow(
        /inserted/,
      )
      view.rerender(
        <SessionView
          sessions={sessions}
          fontSize={14}
          activeSessionId="session-one"
          terminalStatuses={new Map([['session-one', 'disconnected']])}
        />,
      )
      await expect(addToDraft(['/offline.png'], true)).rejects.toThrow(
        /Open a chat/,
      )
      expect(sizeHolderHooks.paste).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('falls back to the same gallery when desktop popups are blocked, with a resume action only for this chat', async () => {
    const popup = vi.spyOn(window, 'open').mockReturnValue(null)
    const sessions = [ownSession('one'), ownSession('two')]
    const view = renderView({ sessions, activeSessionId: 'session-one' })
    try {
      await act(async () => {
        openFiles({ kind: 'path', path: '/tmp/after.png', terminal: true })
      })
      expect(popup).toHaveBeenCalledWith(
        '',
        'aico-images',
        expect.stringContaining('popup'),
      )
      expect(await screen.findByText('2 of 2')).toBeVisible()
      fireEvent.click(screen.getByLabelText('Previous image'))
      fireEvent.click(screen.getByText('Chat'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const resume = headerProps.at(-1)?.onResumeImages as () => void
      act(() => resume())
      expect(screen.getByRole('img', { name: 'before.png' })).toBeVisible()
      fireEvent.click(screen.getByText('Chat'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      view.rerender(
        <SessionView
          sessions={sessions}
          fontSize={14}
          activeSessionId="session-two"
        />,
      )
      expect(headerProps.at(-1)?.onResumeImages).toBeUndefined()
    } finally {
      popup.mockRestore()
    }
  })

  it('reads links without moving the dock, and keeps the explicit Workbench toggle', async () => {
    files.stat.mockResolvedValue({ kind: 'file', path: '/tmp/out.md' })
    files.content.mockReturnValue({
      data: { name: 'out.md', path: 'out.md', content: '# Hi', size: 4 },
    })
    const free = fromSession(
      session('ab12cd34', { mode: 'pi', project_id: 'aico' }),
      { as: 'project', place: 'free' },
    )
    const { unmount } = renderView({
      sessions: [free],
      activeSessionId: 'ab12cd34',
    })
    await act(async () => {
      openFiles({ kind: 'path', path: '/tmp/out.md' })
    })
    expect(await screen.findByTitle('Rendered: out.md')).toBeVisible()
    expect(getWorkbenchDockState('ab12cd34').open).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    files.stat.mockResolvedValueOnce({ kind: 'folder', path: '/tmp' })
    await act(async () => {
      openFiles({ kind: 'path', path: '/tmp' })
    })
    await waitFor(() =>
      expect(getWorkbenchDockState('ab12cd34')).toMatchObject({
        open: true,
        tab: 'files',
        filesRequest: { kind: 'path', path: '/tmp' },
      }),
    )
    unmount()

    renderView({
      sessions: [free],
      activeSessionId: 'ab12cd34',
      isMobile: true,
    })
    const toggle = headerProps[headerProps.length - 1]?.onToggleWorkbench as
      | (() => void)
      | undefined
    act(() => toggle?.())
    expect(router.push).toHaveBeenCalledWith(
      '/workbench?tab=files&session=ab12cd34&project=aico',
    )
    const open = vi.spyOn(window, 'open')
    await act(async () => {
      openFiles({ kind: 'path', path: '/tmp/out.md' })
    })
    expect(open).not.toHaveBeenCalled()
    expect(screen.getByTitle('Rendered: out.md')).toBeVisible()
    open.mockRestore()
  })

  it('opens the hub report through Aico but never resolves a peer’s outside-project path on the hub', async () => {
    const name = 'SeeYouSunday-Security-and-Performance-2026-12-24.pdf'
    const path = '/mnt/data/' + name
    const click = () =>
      terminalLinkHandler.activate(new MouseEvent('click'), 'file://' + path)
    files.stat.mockClear().mockResolvedValue({ kind: 'file', path })
    files.content.mockReturnValue({
      data: { name, path: name, size: 123, is_binary: true },
    })
    const local = renderView({
      sessions: [ownSession('1')],
      activeSessionId: 'session-1',
    })
    await act(async () => click())
    expect(await screen.findByText('Open PDF')).toHaveAttribute(
      'href',
      '/api/files/view?root=%2Fmnt%2Fdata&path=' + name,
    )
    expect(files.stat).toHaveBeenCalledExactlyOnceWith(path)
    local.unmount()

    const peer = fromSession(
      session('aabbccdd', { host: 'studio', working_dir: '/work/site' }),
      { as: 'project', place: 'free' },
    )
    renderView({ sessions: [peer], activeSessionId: 'aabbccdd' })
    await act(async () => click())
    expect(screen.getByText(/Only files in the session folder/)).toBeVisible()
    expect(files.stat).toHaveBeenCalledTimes(1)
  })

  it('reads remote terminal paths from that session while local history stays local', async () => {
    const free = fromSession(
      session('aabbccdd', { host: 'studio', working_dir: '/work/site' }),
      { as: 'project', place: 'free' },
    )
    files.stat
      .mockClear()
      .mockResolvedValue({ kind: 'file', path: '/work/site/report.txt' })
    files.content.mockReturnValue({
      data: {
        name: 'report.txt',
        path: 'report.txt',
        size: 6,
        content: 'Report',
      },
    })
    renderView({ sessions: [free], activeSessionId: 'aabbccdd' })
    act(() => {
      openFiles({ kind: 'path', path: '/work/site/report.txt', terminal: true })
    })
    await waitFor(() =>
      expect(files.content).toHaveBeenCalledWith(
        { kind: 'session', sessionId: 'aabbccdd' },
        'report.txt',
      ),
    )
    expect(files.stat).not.toHaveBeenCalled()
    act(() => {
      openFiles({
        kind: 'path',
        path: '/work/site-old/report.txt',
        terminal: true,
      })
    })
    expect(screen.getByText(/Only files in the session folder/)).toBeVisible()
    expect(files.stat).not.toHaveBeenCalled()
    await act(async () => {
      openFiles({ kind: 'path', path: '/work/site/report.txt' })
    })
    expect(files.stat).toHaveBeenCalledWith('/work/site/report.txt')
    expect(files.content).toHaveBeenCalledWith(
      { kind: 'location', root: '/work/site' },
      'report.txt',
    )
  })

  it('Back dismisses a missing file and a pending file without leaving the conversation', async () => {
    files.stat
      .mockRejectedValueOnce(new Error('File has moved'))
      .mockReturnValueOnce(new Promise(() => {}))
    renderView({ sessions: [ownSession('1')], activeSessionId: 'session-1' })
    for (const label of ['File has moved', 'Opening file…']) {
      await act(async () => {
        openFiles({ kind: 'path', path: '/tmp/draft.pdf' })
      })
      expect(screen.getByText(label)).toBeVisible()
      fireEvent.popState(window)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByTestId('terminal-session-1')).toBeVisible()
    }
  })

  it('opens the floating output find bar on Alt+F while leaving Ctrl+F untouched for the session', () => {
    renderView({ sessions: [ownSession('1')], activeSessionId: 'session-1' })
    expect(screen.queryByTestId('output-find-bar')).toBeNull()

    fireEvent.keyDown(window, { ctrlKey: true, code: 'KeyF', key: 'f' })
    expect(screen.queryByTestId('output-find-bar')).toBeNull()

    fireEvent.keyDown(window, { altKey: true, code: 'KeyF', key: 'f' })
    expect(screen.getByTestId('output-find-bar')).toBeVisible()

    const input = screen.getByTestId('output-find-input')
    fireEvent.change(input, { target: { value: 'hello' } })
    expect(sizeHolderHooks.search).toHaveBeenCalledWith('hello', {
      direction: 'next',
      reset: true,
    })

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('output-find-bar')).toBeNull()
    expect(sizeHolderHooks.clearSearch).toHaveBeenCalled()
  })

  it('focuses the docked Shell tab instead of mounting a competing shell when ModeToggle picks shell on desktop', () => {
    const paneWithShell = fromPane({
      ...projectPane('pane-1', { id: 'sess-agent', mode: 'claude-code' }),
      active_mode: 'claude-code',
      sessions: [
        session('sess-agent', { mode: 'claude-code' }),
        session('sess-shell', { mode: 'shell' }),
      ],
    })
    const onModeSwitch = vi.fn()
    renderView({
      sessions: [paneWithShell],
      activeSessionId: 'sess-agent',
      onModeSwitch,
    })

    // Workbench open on Shell: selecting shell focuses the docked Shell tab, never calls onModeSwitch.
    act(() => openDockedWorkbench('sess-agent', 'shell'))
    const beforeNonce = getWorkbenchDockState('sess-agent').shellFocusNonce
    const headerModeSwitch = headerProps[headerProps.length - 1]
      ?.onModeSwitch as (mode: string) => void
    act(() => headerModeSwitch('shell'))
    expect(onModeSwitch).not.toHaveBeenCalled()
    expect(getWorkbenchDockState('sess-agent').shellFocusNonce).toBeGreaterThan(
      beforeNonce,
    )

    // Workbench on another tab: ModeToggle works as before.
    act(() => openDockedWorkbench('sess-agent', 'files'))
    const nextHeaderSwitch = headerProps[headerProps.length - 1]
      ?.onModeSwitch as (mode: string) => void
    act(() => nextHeaderSwitch('shell'))
    expect(onModeSwitch).toHaveBeenCalledWith(paneWithShell, 'shell')
  })

  it('opens Files on Home and Shared when no session is open', () => {
    renderView({ sessions: [], activeSessionId: null })
    act(() => {
      expect(openFiles({ kind: 'shared' })).toBe(true)
    })
    expect(getWorkbenchDockState('__default__')).toMatchObject({
      open: true,
      tab: 'files',
      filesRequest: { kind: 'shared' },
    })
  })

  it('routes upload to the active session and offers redraw', () => {
    const onUpload = vi.fn()
    const [header] = headersFor([ownTmuxView()], { onUpload })

    ;(header?.onUpload as () => void)?.()
    expect(onUpload).toHaveBeenCalledWith('external-codex')
    expect(header?.onRefresh).toBeTypeOf('function')
  })

  it('opens the Preview tab in docked Workbench on desktop and full-screen /workbench on phone from the header Preview pill', () => {
    const [desktopHeader] = headersFor([ownSession('1')], { isMobile: false })
    const openDesktopPreview = desktopHeader?.onOpenPreview as (
      projectId: string,
    ) => void
    act(() => openDesktopPreview('project-1'))
    expect(getWorkbenchDockState('session-1')).toMatchObject({
      open: true,
      tab: 'preview',
    })

    const [mobileHeader] = headersFor([ownSession('2')], { isMobile: true })
    const openMobilePreview = mobileHeader?.onOpenPreview as (
      projectId: string,
    ) => void
    act(() => openMobilePreview('project-1'))
    expect(router.push).toHaveBeenCalledWith(
      '/workbench?tab=preview&session=session-2&project=project-1',
    )
  })
})

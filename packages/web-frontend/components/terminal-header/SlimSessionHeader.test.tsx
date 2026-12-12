import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { fromPane } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { UnifiedTerminalHeaderContent } from './UnifiedTerminalHeaderContent'
import { WhereChip } from './WhereChip'

vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({
    enabledTools: [
      { slug: 'codex', name: 'Codex' },
      { slug: 'claude-code', name: 'Claude Code' },
    ],
    agentTools: [],
    isLoading: false,
  }),
}))
vi.mock('@/lib/hooks/use-terminal-panes', () => ({
  useTerminalPanes: () => ({ renamePane: vi.fn() }),
}))
vi.mock('@/lib/hooks/use-terminal-sessions', () => ({
  SESSION_REFRESH_MS: 5_000,
  useTerminalSessions: () => ({ update: vi.fn() }),
}))
vi.mock('@/lib/hooks/use-session-context', () => ({
  useSessionContext: () => 42_000,
  contextLabel: (tokens: number) => `${Math.round(tokens / 1000)}k`,
}))
vi.mock('../frame/FrameContext', () => ({
  useFrame: () => ({ docked: true, tier: 'panel' }),
}))
vi.mock('../capture/CaptureSheet', () => ({
  CaptureSheet: ({ open }: { open: boolean }) =>
    open ? <div data-testid="capture-sheet-stub" /> : null,
}))

const projectSession = fromPane({
  id: 'pane-1',
  pane_type: 'project',
  project_id: 'aico',
  pane_order: 0,
  pane_name: 'Aico',
  active_mode: 'claude-code',
  is_detached: false,
  created_at: null,
  sessions: [
    {
      ...SESSION_BASE,
      id: 'sess-1',
      name: 'Workbench dock',
      project_id: 'aico',
      working_dir: '/srv/workspaces/projects/aico',
      mode: 'claude-code',
      is_alive: true,
      source: 'tether',
    },
  ],
})

beforeEach(() => {
  resetAuthSessionForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

describe('Slim session header', () => {
  it('puts the phone picker in the session menu and drops a stale confirmation on refresh', () => {
    const onModeSwitch = vi.fn()
    const header = (generation: string) => (
      <UnifiedTerminalHeaderContent
        session={{
          ...projectSession,
          paneAgent: {
            id: 'sess-1',
            mode: 'claude-code',
            generation,
            can_respawn: true,
          },
          workingDir: null,
        }}
        onModeSwitch={onModeSwitch}
        isMobile
      />
    )
    const view = render(header('old'))
    expect(screen.queryByTestId('mode-toggle')).toBeNull()
    fireEvent.click(screen.getByRole('img', { name: 'Runs Claude Code' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('pane-overflow-menu'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Shell and agents' }))
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    fireEvent.click(screen.getByText('Replace Claude Code here…'))
    expect(screen.getByTestId('confirm-dialog')).toBeVisible()
    view.rerender(header('new'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onModeSwitch).not.toHaveBeenCalled()
  })

  it('discards the previous checkout and never guesses another folder or host', async () => {
    const row = {
      project_id: 'aico',
      host: 'studio',
      worktree_path: '/work',
      branch: 'first',
      insertions: 7,
      deletions: 1,
    }
    const open = vi.fn()
    const fetch = vi.fn(async () => Response.json(row))
    vi.stubGlobal('fetch', fetch)
    const session = { ...projectSession, host: 'studio', workingDir: '/work/' }
    const view = render(<WhereChip session={session} onOpenChanges={open} />)
    expect(await screen.findByText('studio · first')).toBeVisible()
    expect(fetch).toHaveBeenCalledWith(
      '/api/changes/checkout?project=aico&worktree=%2Fwork&host=studio',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    view.rerender(
      <WhereChip
        session={{ ...session, sessionId: 'other' }}
        onOpenChanges={open}
      />,
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    view.rerender(
      <WhereChip
        session={{ ...session, sessionId: 'other', workingDir: '/other' }}
        onOpenChanges={open}
      />,
    )
    const button = screen.getByRole('button', { name: /Choose branch/ })
    expect(button.textContent).toBe('On studio')
    fireEvent.click(button)
    expect(open).toHaveBeenCalledWith({
      project: 'aico',
      host: 'studio',
      branch: null,
    })
  })

  it('skips checkout requests without a folder, permission or a reachable host', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const view = render(
      <WhereChip session={projectSession} viewChanges={false} />,
    )
    view.rerender(
      <WhereChip session={{ ...projectSession, workingDir: null }} />,
    )
    view.rerender(
      <WhereChip
        session={{ ...projectSession, host: 'studio', hostState: 'offline' }}
      />,
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('shows state badge, name, context fill, read-only where chip, preview slot, Workbench toggle, and menu without decluttered buttons', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/changes/checkout?')) {
          return Response.json({
            project_id: 'aico',
            host: 'davion-sidarli',
            branch: 'feat/dock',
            worktree_path: '/srv/workspaces/projects/aico',
            insertions: 48,
            deletions: 12,
          })
        }
        return new Response('{}', { status: 404 })
      }),
    )

    const onOpenChanges = vi.fn()
    const onToggleWorkbench = vi.fn()
    const onOpenFind = vi.fn()

    const { container } = render(
      <UnifiedTerminalHeaderContent
        session={projectSession}
        isActive
        connectionStatus="connected"
        onOpenChanges={onOpenChanges}
        onToggleWorkbench={onToggleWorkbench}
        onOpenFind={onOpenFind}
      />,
    )

    // Decluttered desktop header: no standalone Files, Notes, Capture, Compose, or permanent search input.
    expect(screen.queryByRole('button', { name: 'Files' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Notes' })).toBeNull()
    expect(screen.queryByTestId('capture-btn')).toBeNull()
    expect(screen.queryByTestId('output-find-input')).toBeNull()
    expect(
      container.querySelector('[data-slot="header-preview"]'),
    ).not.toBeNull()

    // Core slim header elements are present.
    expect(screen.getByTestId('connection-status')).toBeVisible()
    expect(screen.getByText('Workbench dock')).toBeVisible()
    expect(screen.getByTestId('context-fill')).toHaveTextContent('42k')

    // Read-only where chip displays host + branch + dirty summary and opens Changes on click.
    const where = screen.getByTestId('session-where-chip')
    await waitFor(() => {
      expect(where).toHaveTextContent('davion-sidarli')
      expect(where).toHaveTextContent('feat/dock')
      expect(where).toHaveTextContent('+48')
      expect(where).toHaveTextContent('−12')
    })
    expect(where).toHaveAccessibleName(
      /Runs on davion-sidarli. Branch feat\/dock. 48 lines added, 12 removed. Open Changes./,
    )
    fireEvent.click(where)
    expect(onOpenChanges).toHaveBeenCalledWith({
      project: 'aico',
      host: 'davion-sidarli',
      branch: 'feat/dock',
    })

    // Workbench toggle button triggers callback.
    fireEvent.click(screen.getByTestId('header-workbench-toggle'))
    expect(onToggleWorkbench).toHaveBeenCalledTimes(1)

    // Find in output and Capture live inside the overflow menu on desktop.
    fireEvent.click(screen.getByTestId('pane-overflow-menu'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Find in output' }))
    expect(onOpenFind).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('pane-overflow-menu'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Capture' }))
    expect(screen.getByTestId('capture-sheet-stub')).toBeVisible()
  })

  it('mounts the Preview pill inside data-slot="header-preview" when the project has live previews and opens Preview on click', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/previews')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'davion-sidarli:aico:dock',
                  project_id: 'aico',
                  slug: 'dock',
                  host: 'davion-sidarli',
                  port: 3100,
                  url: 'https://aico-dock.summitflow.dev',
                  branch: 'feat/dock',
                  owner_email: null,
                  owner_name: null,
                  title: 'Dock preview',
                  created_at: '2026-11-08T10:00:00Z',
                  updated_at: '2026-11-08T10:00:00Z',
                },
              ],
              total: 1,
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
        })
      }),
    )

    const onOpenPreview = vi.fn()
    const { container } = render(
      <UnifiedTerminalHeaderContent
        session={projectSession}
        isActive
        connectionStatus="connected"
        onOpenPreview={onOpenPreview}
      />,
    )

    const pill = await screen.findByTestId('header-preview-pill')
    expect(
      container.querySelector('[data-slot="header-preview"]'),
    ).toContainElement(pill)
    expect(pill).toHaveTextContent('Preview')
    fireEvent.click(pill)
    expect(onOpenPreview).toHaveBeenCalledWith('aico')
  })

  it('hides the Preview pill when the active project has zero live previews', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ items: [], total: 0 }), {
            status: 200,
          }),
      ),
    )

    render(
      <UnifiedTerminalHeaderContent
        session={projectSession}
        isActive
        connectionStatus="connected"
        onOpenPreview={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.queryByTestId('header-preview-pill')).toBeNull()
    })
  })
})

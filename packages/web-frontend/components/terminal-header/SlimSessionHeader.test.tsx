import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { fromPane } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { UnifiedTerminalHeaderContent } from './UnifiedTerminalHeaderContent'
import { WhereChip } from './WhereChip'

vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({ enabledTools: [], agentTools: [], isLoading: false }),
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
  it('discards the previous checkout and never guesses another folder or host', async () => {
    const row = {
      kind: 'wip',
      project_id: 'aico',
      host: 'studio',
      worktree_path: '/work',
      branch: 'first',
      insertions: 7,
      deletions: 1,
    }
    const open = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          items: [row, { ...row, host: 'peer', worktree_path: '/other' }],
        }),
      ),
    )
    const session = { ...projectSession, host: 'studio', workingDir: '/work/' }
    const view = render(<WhereChip session={session} onOpenChanges={open} />)
    expect(await screen.findByText('studio · first')).toBeVisible()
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

  it('shows state badge, name, context fill, read-only where chip, preview slot, Workbench toggle, and menu without decluttered buttons', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/changes')) {
          return new Response(
            JSON.stringify({
              localHost: 'davion-sidarli',
              items: [
                {
                  change_key: 'aico:wip:davion-sidarli:feat/dock',
                  kind: 'wip',
                  project_id: 'aico',
                  project_name: 'Aico',
                  host: 'davion-sidarli',
                  branch: 'feat/dock',
                  worktree_path: '/srv/workspaces/projects/aico',
                  sha: null,
                  subject: 'WIP',
                  author_name: 'Kasadis',
                  author_email: null,
                  at: new Date().toISOString(),
                  files_changed: 2,
                  insertions: 48,
                  deletions: 12,
                  files: ['a.ts', 'b.ts'],
                  preview_url: null,
                  review: null,
                },
              ],
              total: 1,
              filters: { projects: ['aico'], authors: [], hosts: [] },
            }),
            { status: 200 },
          )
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

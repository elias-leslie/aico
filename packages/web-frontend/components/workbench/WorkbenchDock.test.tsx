import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { type ActiveSession, fromPane } from '@/lib/utils/slot'
import {
  getWorkbenchDockState,
  openDockedWorkbench,
  resetWorkbenchDockForTest,
  WORKBENCH_DEFAULT_WIDTH,
} from '@/lib/workbench-dock'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { WorkbenchDock } from './WorkbenchDock'

const frameMock = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('@/components/frame/FrameContext', () => ({
  useFrame: () => ({ open: frameMock.open }),
}))
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/components/workbench/FilesTab', () => ({
  DockedFilesTab: ({ session }: { session: ActiveSession | null }) => (
    <div data-testid="dock-files-stub">{session?.workingDir ?? 'none'}</div>
  ),
  FilesTab: () => null,
}))
vi.mock('@/components/changes/ChangesView', () => ({
  ChangesView: ({
    scopeProject,
    scopeBranch,
    showAllChangesLink,
  }: {
    scopeProject?: string | null
    scopeBranch?: string | null
    showAllChangesLink?: boolean
  }) => (
    <div
      data-testid="dock-changes-stub"
      data-project={scopeProject ?? ''}
      data-branch={scopeBranch ?? ''}
      data-all-link={String(Boolean(showAllChangesLink))}
    />
  ),
}))
vi.mock('@/components/workbench/DockedDesignsTab', () => ({
  DockedDesignsTab: () => <div data-testid="dock-designs-stub" />,
}))
vi.mock('@/components/workbench/DockedNotesTab', () => ({
  DockedNotesTab: () => <div data-testid="dock-notes-stub" />,
}))
vi.mock('@/components/workbench/PreviewTab', () => ({
  PreviewTab: ({ projectId }: { projectId?: string | null }) => (
    <div data-testid="dock-preview-stub" data-project={projectId ?? ''} />
  ),
  StandalonePreviewTab: () => null,
}))
vi.mock('@/components/Terminal', async () => {
  const { forwardRef, useImperativeHandle } = await import('react')
  return {
    TerminalComponent: forwardRef(function MockTerminal(
      { sessionId }: { sessionId: string },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        claimSize: vi.fn(),
        reconnect: vi.fn(),
      }))
      return <div data-testid={`dock-shell-terminal-${sessionId}`} />
    }),
  }
})

function makeProjectSession(
  activeMode: 'claude-code' | 'shell',
): ActiveSession {
  return fromPane({
    id: 'pane-1',
    pane_type: 'project',
    project_id: 'aico',
    pane_order: 0,
    pane_name: 'Aico',
    active_mode: activeMode,
    is_detached: false,
    created_at: null,
    sessions: [
      {
        ...SESSION_BASE,
        id: 'sess-agent',
        name: 'Aico agent',
        project_id: 'aico',
        working_dir: '/srv/workspaces/projects/aico',
        mode: 'claude-code',
        is_alive: true,
        source: 'tether',
      },
      {
        ...SESSION_BASE,
        id: 'sess-shell',
        name: 'Aico shell',
        project_id: 'aico',
        working_dir: '/srv/workspaces/projects/aico',
        mode: 'shell',
        is_alive: true,
        source: 'tether',
      },
    ],
  })
}

beforeEach(() => {
  localStorage.clear()
  resetWorkbenchDockForTest()
  resetAuthSessionForTest()
  frameMock.open.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetWorkbenchDockForTest()
  resetAuthSessionForTest()
})

describe('WorkbenchDock', () => {
  it('groups session tabs (Files · Changes · Preview · Shell) separately from global tabs (Designs · Notes) and switches views', () => {
    const session = makeProjectSession('claude-code')
    openDockedWorkbench('sess-agent', 'files')

    render(<WorkbenchDock session={session} />)

    const tabs = screen.getAllByRole('tab').map((el) => el.textContent)
    expect(tabs).toEqual([
      'Files',
      'Changes',
      'Preview',
      'Shell',
      'Designs',
      'Notes',
    ])
    expect(screen.getByTestId('workbench-group-divider')).toBeVisible()
    expect(screen.getByTestId('dock-files-stub')).toHaveTextContent(
      '/srv/workspaces/projects/aico',
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
    const changes = screen.getByTestId('dock-changes-stub')
    expect(changes).toHaveAttribute('data-project', 'aico')
    expect(changes).toHaveAttribute('data-all-link', 'true')

    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTestId('dock-preview-stub')).toHaveAttribute(
      'data-project',
      'aico',
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Shell' }))
    expect(
      screen.getByTestId('dock-shell-terminal-sess-shell'),
    ).toBeInTheDocument()
  })

  it('never mounts a competing second shell terminal when the main view already shows the shell', () => {
    const session = makeProjectSession('shell')
    openDockedWorkbench('sess-shell', 'shell')

    render(<WorkbenchDock session={session} />)

    expect(screen.queryByTestId('dock-shell-terminal-sess-shell')).toBeNull()
    expect(screen.getByTestId('workbench-shell-in-main')).toBeVisible()
  })

  it('filters collaborator tabs to Changes, Preview, and Designs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/session') {
          return new Response(
            JSON.stringify({
              enabled: true,
              role: 'collaborator',
              permissions: { viewChanges: true },
              name: 'Nate Freeman',
              email: 'nate@example.com',
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    const session = makeProjectSession('claude-code')
    openDockedWorkbench('sess-agent', 'files')

    render(<WorkbenchDock session={session} />)

    await waitFor(() => {
      expect(screen.getAllByRole('tab').map((el) => el.textContent)).toEqual([
        'Changes',
        'Preview',
        'Designs',
      ])
    })
    expect(screen.queryByRole('tab', { name: 'Files' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Shell' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Notes' })).toBeNull()
    expect(screen.getByTestId('dock-changes-stub')).toBeVisible()
  })

  it('resizes via keyboard/double-click, pops out, and hides cleanly', () => {
    const session = makeProjectSession('claude-code')
    openDockedWorkbench('sess-agent', 'changes', {
      changesScope: { project: 'aico', branch: 'feat/dock' },
    })
    const openSpy = vi
      .spyOn(window, 'open')
      .mockReturnValue({ focus: vi.fn() } as unknown as Window)

    render(<WorkbenchDock session={session} />)

    const handle = screen.getByTestId('workbench-dock-handle')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(getWorkbenchDockState('sess-agent').width).toBe(
      WORKBENCH_DEFAULT_WIDTH + 40,
    )
    fireEvent.doubleClick(handle)
    expect(getWorkbenchDockState('sess-agent').width).toBe(
      WORKBENCH_DEFAULT_WIDTH,
    )

    fireEvent.click(screen.getByTestId('workbench-dock-popout'))
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining('/workbench?tab=changes'),
      'aico-workbench',
      expect.stringContaining('popup'),
    )
    expect(getWorkbenchDockState('sess-agent').open).toBe(false)
  })

  it('shows horizontal scroll cues only when tabs overflow and scrolls on click', () => {
    const session = makeProjectSession('claude-code')
    openDockedWorkbench('sess-agent', 'files')

    render(<WorkbenchDock session={session} />)

    // At default width with no overflow, no scroll arrows render.
    expect(screen.queryByTestId('workbench-tabs-scroll-left')).toBeNull()
    expect(screen.queryByTestId('workbench-tabs-scroll-right')).toBeNull()

    const tabList = screen.getByRole('tablist', { name: 'Workbench' })
    let scrollLeft = 0
    Object.defineProperty(tabList, 'clientWidth', {
      configurable: true,
      get: () => 280,
    })
    Object.defineProperty(tabList, 'scrollWidth', {
      configurable: true,
      get: () => 400,
    })
    Object.defineProperty(tabList, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = Math.max(0, Math.min(120, value))
      },
    })
    tabList.scrollBy = vi.fn((options?: ScrollToOptions | number) => {
      const delta = typeof options === 'number' ? options : (options?.left ?? 0)
      scrollLeft = Math.max(0, Math.min(120, scrollLeft + delta))
    }) as typeof tabList.scrollBy

    fireEvent.scroll(tabList)
    expect(screen.queryByTestId('workbench-tabs-scroll-left')).toBeNull()
    const rightCue = screen.getByTestId('workbench-tabs-scroll-right')
    expect(rightCue).toBeVisible()

    fireEvent.click(rightCue)
    expect(scrollLeft).toBe(120)
    expect(screen.getByTestId('workbench-tabs-scroll-left')).toBeVisible()
    expect(screen.queryByTestId('workbench-tabs-scroll-right')).toBeNull()

    fireEvent.click(screen.getByTestId('workbench-tabs-scroll-left'))
    expect(scrollLeft).toBe(0)
    expect(screen.queryByTestId('workbench-tabs-scroll-left')).toBeNull()
    expect(screen.getByTestId('workbench-tabs-scroll-right')).toBeVisible()
  })
})

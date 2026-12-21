import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useNewSessionRequests } from '@/lib/frame/new-session-request'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { useSessionView } from './use-session-view'
import type { TerminalSession } from './use-terminal-sessions'

const project = {
  id: 'shared',
  name: 'Shared',
  enabled: true,
  mode: 'codex',
  root_path: '/owner/project',
}
const auth = {
  status: 'ready',
  isCollaborator: true,
  permissions: { interactiveTerminals: true },
}
const sessions: TerminalSession[] = []
const invalidate = vi.hoisted(() => vi.fn())
const create = vi.fn().mockResolvedValue({ sessions: [] })
const open = vi.fn()
const router = { replace: vi.fn(), push: vi.fn() }
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams('project=shared'),
}))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }))
vi.mock('./use-auth-session', () => ({ useAuthSession: () => auth }))
vi.mock('./use-media-query', () => ({ useMediaQuery: () => false }))
vi.mock('./use-terminal-sessions', () => ({
  useTerminalSessions: () => ({ sessions }),
  invalidatePanesAndSessions: invalidate,
}))
vi.mock('./use-project-settings', () => ({
  useProjectSettings: () => ({ projects: [project] }),
}))
vi.mock('./use-terminal-panes', () => ({
  useTerminalPanes: () => ({ allPanes: [], createProjectPane: create }),
}))
vi.mock('./use-agent-polling', () => ({ useAgentPolling: () => ({}) }))
vi.mock('./use-agent-tools', () => ({ useAgentTools: () => ({}) }))
vi.mock('./use-terminal-action-handlers', () => ({
  useTerminalActionHandlers: () => ({}),
}))

function renderLink(projectPath?: string) {
  return renderHook(() => {
    const view = useSessionView({ projectId: project.id, projectPath })
    // TerminalTabs registers this listener after useSessionView on first mount.
    useNewSessionRequests(open)
    return view
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessions.length = 0
  auth.isCollaborator = true
  auth.status = 'ready'
  auth.permissions.interactiveTerminals = true
})
afterEach(cleanup)

it('switches sessions in browser history without refetching the home route', () => {
  const original = window.location.href
  try {
    window.history.replaceState(null, '', '/?project=shared&session=old')
    sessions.push({
      ...SESSION_BASE,
      id: 'next',
      name: 'Shared',
      project_id: project.id,
      mode: 'codex',
      working_dir: '/remote/project',
      is_alive: true,
    })
    const { result } = renderHook(() => useSessionView({}))
    const length = window.history.length
    act(() =>
      result.current.handleSwitchSession(result.current.activeSessions[0]),
    )
    expect(window.location.search).toBe('?project=shared&session=next')
    expect(window.history.length).toBe(length + 1)
    expect(router.push).not.toHaveBeenCalled()
  } finally {
    window.history.replaceState(null, '', original)
  }
})

it.each(['session_dead', 'access_denied'] as const)(
  'refreshes the session list and panes on %s without routing to another host',
  (status) => {
    const { result } = renderHook(() => useSessionView({}))
    act(() => result.current.handleStatusChange('child', 'disconnected'))
    expect(invalidate).not.toHaveBeenCalled()
    act(() => result.current.handleStatusChange('child', status))
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  },
)

it('opens the project picker once for a collaborator instead of starting implicitly on the owner host', async () => {
  const { rerender } = renderLink('/owner/path')
  await Promise.resolve()
  rerender()
  await Promise.resolve()
  expect(create).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledExactlyOnceWith(project.id)
})

it('waits for authentication before deciding how to start', async () => {
  auth.status = 'checking'
  auth.isCollaborator = false
  const { rerender } = renderLink()
  expect(create).not.toHaveBeenCalled()
  auth.status = 'ready'
  auth.isCollaborator = true
  rerender()
  await Promise.resolve()
  expect(open).toHaveBeenCalledExactlyOnceWith(project.id)
  expect(create).not.toHaveBeenCalled()
})

it('does not prompt or start without session permission', async () => {
  auth.permissions.interactiveTerminals = false
  renderLink()
  await Promise.resolve()
  expect(open).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it.each([true, false])(
  'reuses an existing session without a second start or picker (collaborator: %s)',
  async (collaborator) => {
    auth.isCollaborator = collaborator
    sessions.push({
      ...SESSION_BASE,
      id: 'existing',
      name: 'Shared',
      project_id: project.id,
      mode: 'codex',
      working_dir: '/remote/project',
      is_alive: true,
    })
    const { result } = renderLink()
    await Promise.resolve()
    expect(result.current.activeSessionId).toBe('existing')
    expect(open).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  },
)

it('opens the same host picker for an owner following a fresh project link', async () => {
  auth.isCollaborator = false
  const { rerender } = renderLink()
  await Promise.resolve()
  rerender()
  await Promise.resolve()
  expect(create).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledExactlyOnceWith(project.id)
})

it('keeps an explicit owner directory on the local machine', async () => {
  auth.isCollaborator = false
  renderLink('/owner/path')
  await Promise.resolve()
  expect(open).not.toHaveBeenCalled()
  expect(create).toHaveBeenCalledExactlyOnceWith(
    'Shared',
    project.id,
    '/owner/path',
    'codex',
    expect.objectContaining({ host: undefined }),
  )
})

it.each([null, undefined])(
  'leaves an absent remote directory (%s) for the destination to resolve',
  async (root) => {
    const { result } = renderLink('/owner/path')
    await Promise.resolve()
    create.mockResolvedValueOnce({
      sessions: [{ id: 'remote-shell', mode: 'shell' }],
    })
    await result.current.handleNewTerminalForProject(
      project.id,
      'shell',
      root,
      'guest',
    )
    expect(create).toHaveBeenCalledExactlyOnceWith(
      'Shared',
      project.id,
      undefined,
      'shell',
      expect.objectContaining({ host: 'guest' }),
    )
  },
)

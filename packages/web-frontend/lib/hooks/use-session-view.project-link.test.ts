import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useNewSessionRequests } from '@/lib/frame/new-session-request'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { useSessionView } from './use-session-view'
import type { TerminalSession } from './use-terminal-sessions'

const project = { id: 'shared', name: 'Shared', enabled: true, mode: 'codex' }
const auth = {
  status: 'ready',
  isCollaborator: true,
  permissions: { interactiveTerminals: true },
}
const sessions: TerminalSession[] = []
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

function renderLink(id = project.id) {
  return renderHook(() => {
    const view = useSessionView({ projectId: id, projectPath: '/owner/path' })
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

it('opens the project picker once for a collaborator instead of starting implicitly on the owner host', async () => {
  const { rerender } = renderLink()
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

it('opens a collaborator’s existing session without a second start or picker', async () => {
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
})

it('keeps the owner project link start on the local machine', () => {
  auth.isCollaborator = false
  renderLink()
  expect(create).toHaveBeenCalledExactlyOnceWith(
    'Shared',
    project.id,
    '/owner/path',
    'codex',
    expect.objectContaining({ host: undefined }),
  )
})

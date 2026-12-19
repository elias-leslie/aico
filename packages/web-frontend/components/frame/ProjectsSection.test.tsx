import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attention } from '@/lib/attention'
import { resetPinnedSessionsForTest } from '@/lib/frame/pinned-sessions'
import { useReportSessionInput } from '@/lib/frame/session-input'
import {
  resetAuthSessionForTest,
  updateWorkAccess,
} from '@/lib/hooks/use-auth-session'
import type { ProjectSummary } from '@/lib/projects'
import type { AdHocSlot } from '@/lib/utils/slot'
import { SLOT_BASE } from '@/test-stubs/session-fixtures'
import { ProjectsSection } from './ProjectsSection'

const NOW = Date.now()

const hooks = vi.hoisted(() => ({
  attention: {} as Record<string, unknown>,
  overview: {} as Record<string, unknown>,
  requestNew: vi.fn(),
  openFrame: vi.fn(),
}))

vi.mock('./FrameContext', () => ({
  useFrame: () => ({
    open: hooks.openFrame,
    docked: true,
    tier: 'panel',
    pathname: '/',
  }),
}))
vi.mock('@/lib/hooks/use-session-attention', () => ({
  useSessionAttention: () => hooks.attention,
}))
vi.mock('@/lib/hooks/use-projects', () => ({
  useProjectOverview: () => hooks.overview,
}))
vi.mock('@/lib/frame/new-session-request', () => ({
  requestNewSession: hooks.requestNew,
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
vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({ agentTools: [] }),
}))
vi.mock('../KeptCheckIns', () => ({ KeptCheckIns: () => null }))

let started = 0
function slot(
  id: string,
  name: string,
  projectKey: string | null,
  extra: Partial<AdHocSlot> = {},
): AdHocSlot {
  started += 1
  return {
    ...SLOT_BASE,
    createdAt: `2026-11-07T00:00:${String(started).padStart(2, '0')}Z`,
    type: 'adhoc',
    sessionId: id,
    name,
    workingDir: null,
    sessionMode: 'codex',
    projectKey,
    ...extra,
  }
}
const state = (group: Attention['group'], at = NOW, age = '1m'): Attention => ({
  group,
  activity: group === 'working' ? 'working' : 'idle',
  at,
  detail: null,
  age,
})
const summary = (id: string, name: string): ProjectSummary => ({
  id,
  name,
  archived: false,
  top: null,
  waiting: null,
  runState: null,
  problems: [],
  agents: 0,
  lastActivity: null,
})
function setAttention(
  states: Record<string, Attention>,
  asks: Record<string, { blocking: number; other: number }> = {},
) {
  hooks.attention = {
    forSlot: (s: unknown) => states[(s as AdHocSlot).sessionId] ?? null,
    asksFor: (s: unknown) =>
      asks[(s as AdHocSlot).sessionId] ?? { blocking: 0, other: 0 },
    needsYouCount: 0,
    waitingNoAsk: 0,
  }
}
const overviewOk = (data: ProjectSummary[]) => ({
  data,
  isError: false,
  isPending: false,
  refetch: vi.fn(),
})

beforeEach(() => {
  localStorage.clear()
  resetPinnedSessionsForTest()
  resetAuthSessionForTest()
  hooks.requestNew.mockClear()
  hooks.openFrame.mockClear()
  hooks.overview = overviewOk([
    summary('aico', 'Aico'),
    summary('neri', 'Neri'),
    summary('docs', 'Docs'),
  ])
  setAttention({})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetAuthSessionForTest()
})

describe('ProjectsSection', () => {
  it('shows distinct machine shapes and colors and previews them without opening the session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ enabled: false, localMachine: 'davion-sidarli' }),
      ),
    )
    const onSelect = vi.fn()
    render(
      <ProjectsSection
        slots={[
          slot('local', 'Main', 'aico', { inputAccess: 'type' }),
          slot('vm', 'Team work', 'aico', {
            host: 'collab-kasadis-gem',
            inputAccess: 'watch',
          }),
          slot('mac', 'Review', 'aico', {
            host: 'collab-nate-mbp',
            hostState: 'offline',
            inputAccess: 'type',
          }),
        ]}
        onSelect={onSelect}
      />,
    )
    const local = await screen.findByRole('button', {
      name: /Machine for Main · davion-sidarli/,
    })
    const vm = screen.getByRole('button', {
      name: /Machine for Team work · collab-kasadis-gem/,
    })
    const mac = screen.getByRole('button', {
      name: /Machine for Review · collab-nate-mbp/,
    })
    const machines = [local, vm, mac]
    expect(new Set(machines.map((b) => b.style.color)).size).toBe(3)
    expect(
      new Set(machines.map((b) => b.querySelector('svg')?.innerHTML)).size,
    ).toBe(3)
    fireEvent.pointerEnter(vm, { pointerType: 'mouse' })
    const preview = screen.getByRole('tooltip')
    expect(preview).toHaveTextContent('Elias’s collaboration VM')
    expect(preview).toHaveTextContent('collab-kasadis-gem')
    expect(preview).toHaveTextContent('Elias’s office · Hosted on davion-gem')
    expect(preview).toHaveTextContent('Read only')
    fireEvent.pointerLeave(vm)
    expect(screen.queryByRole('tooltip')).toBeNull()
    act(() => local.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent('Elias’s workstation')
    expect(screen.getByRole('tooltip')).toHaveTextContent('davion-sidarli')
    expect(screen.getByRole('tooltip')).toHaveTextContent('Elias’s office')
    expect(local).toHaveFocus()
    fireEvent.keyDown(local, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(mac)
    const details = screen.getByRole('dialog', { name: /Machine for Review/ })
    expect(details).toHaveTextContent('Nate’s Mac')
    expect(details).toHaveTextContent('collab-nate-mbp')
    expect(details).toHaveTextContent('Nate’s office')
    expect(details).toHaveTextContent('Offline')
    expect(details).not.toHaveTextContent('Can type')
    fireEvent.click(
      within(details).getByRole('button', { name: 'Close machine details' }),
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mac).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Review' }))
    expect(screen.getByRole('menuitem', { name: 'Pin' })).toBeVisible()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('opens the phone machine sheet on tap and keeps the row and menu separate', () => {
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), {
        matches: query.includes('max-width: 767px'),
      }),
    )
    const onSelect = vi.fn()
    const slots = [
      slot('remote', 'Draft', 'aico', {
        host: 'new-peer',
        inputAccess: 'join',
      }),
    ]
    render(<ProjectsSection slots={slots} onSelect={onSelect} />)
    const machine = screen.getByRole('button', { name: /Machine for Draft/ })
    fireEvent.pointerEnter(machine, { pointerType: 'touch' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(machine)
    const sheet = screen.getByRole('dialog', { name: /Machine for Draft/ })
    expect(sheet).toHaveTextContent('new-peer')
    expect(sheet).toHaveTextContent('Can join')
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('project-session'))
    expect(onSelect).toHaveBeenCalledWith(slots[0])
  })

  it('shows viewer input rights per run and drops a Join when the view closes or the run changes', () => {
    const slots = [
      slot('mine', 'Preview', 'aico', { inputAccess: 'type' }),
      slot('other', 'Research', 'aico', { inputAccess: 'watch' }),
      slot('shared', 'Shell', 'aico', {
        inputAccess: 'join',
        liveGeneration: 'new',
        sessionMode: 'shell',
      }),
      slot('away', 'Remote', 'aico', {
        inputAccess: 'type',
        host: 'remote',
        hostState: 'offline',
      }),
    ]
    const onSelect = vi.fn()
    function Sidebar({ generation }: { generation?: string }) {
      useReportSessionInput(generation ? 'shared' : null, generation, 'type')
      return <ProjectsSection slots={slots} onSelect={onSelect} />
    }
    const { rerender } = render(<Sidebar generation="old" />)
    const row = (name: string) =>
      within(screen.getByRole('button', { name: new RegExp('^' + name) }))
    expect(row('Preview').getByText('Can type')).toBeVisible()
    expect(row('Research').getByText('Read only')).toBeVisible()
    expect(row('Remote').getByText('Offline')).toBeVisible()
    fireEvent.click(row('Shell').getByText('Can join'))
    expect(onSelect).toHaveBeenCalledWith(slots[2])
    rerender(<Sidebar generation="new" />)
    expect(row('Shell').getByText('Can type')).toBeVisible()
    expect(
      screen.getByRole('button', { name: /^Shell.*Can type/ }),
    ).toBeVisible()
    rerender(<Sidebar />)
    expect(row('Shell').getByText('Can join')).toBeVisible()
  })

  it('keeps a stale connected view from claiming input while its host is offline', () => {
    const slots = [
      slot('away', 'Remote', 'aico', {
        hostState: 'offline',
        inputAccess: 'type',
      }),
    ]
    function Sidebar({ input }: { input: 'type' | 'unavailable' }) {
      useReportSessionInput('away', undefined, input)
      return <ProjectsSection slots={slots} onSelect={vi.fn()} />
    }
    const { rerender } = render(<Sidebar input="type" />)
    expect(screen.getByText('Offline')).toBeVisible()
    expect(screen.queryByText('Can type')).toBeNull()
    rerender(<Sidebar input="unavailable" />)
    expect(screen.getByText('Unavailable')).toBeVisible()
  })

  function projectMenu(pointer: 'fine' | 'coarse' | 'none') {
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), {
        matches: query === `(pointer: ${pointer})`,
      }),
    )
    const open = vi.fn()
    vi.stubGlobal('open', open)
    render(
      <ProjectsSection
        slots={[slot('a', 'Live', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    const select = (project: string, name = 'Project settings') => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Actions for ' + project }),
      )
      fireEvent.click(screen.getByRole('menuitem', { name }))
    }
    return { open, select }
  }

  it('opens active and quiet projects beside chat, preserving a draft when switching to settings', () => {
    const { open, select } = projectMenu('fine')
    const location = { pathname: 'blank', search: '', replace: vi.fn() }
    const popup = {
      location,
      history: { replaceState: vi.fn() },
      focus: vi.fn(),
    }
    open.mockReturnValue(popup)
    select('Aico', 'Open project')
    expect(location.replace).toHaveBeenCalledWith('/projects/window?id=aico')
    location.pathname = '/projects/window/'
    location.search = '?id=aico'
    select('Aico')
    expect(popup.history.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/projects/window?id=aico&settings=1',
    )
    location.search = '?id=aico&settings=1'
    select('Aico', 'Open project')
    expect(location.replace).toHaveBeenCalledTimes(1)
    expect(popup.history.replaceState).toHaveBeenCalledTimes(1)
    expect(popup.focus).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
    select('Docs', 'Open project')
    expect(open).toHaveBeenLastCalledWith(
      '',
      'aico-project-docs',
      expect.stringContaining('popup'),
    )
    expect(location.replace).toHaveBeenLastCalledWith(
      '/projects/window?id=docs',
    )
    expect(hooks.openFrame).not.toHaveBeenCalled()
  })

  it.each(['fine', 'none'] as const)(
    'reuses the desktop settings window without reloading edits or navigating chat (pointer: %s)',
    (pointer) => {
      const { open, select } = projectMenu(pointer)
      const location = { pathname: 'blank', search: '', replace: vi.fn() }
      const popup = { location, focus: vi.fn() }
      open.mockReturnValue(popup)
      select('Aico')
      expect(open).toHaveBeenCalledWith(
        '',
        'aico-project-aico',
        expect.stringContaining('popup'),
      )
      expect(location.replace).toHaveBeenCalledWith(
        '/projects/window?id=aico&settings=1',
      )
      location.pathname = '/projects/window/'
      location.search = '?id=aico&settings=1'
      select('Aico')
      expect(location.replace).toHaveBeenCalledTimes(1)
      expect(popup.focus).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
      select('Docs')
      expect(open).toHaveBeenLastCalledWith(
        '',
        'aico-project-docs',
        expect.stringContaining('popup'),
      )
      expect(location.replace).toHaveBeenLastCalledWith(
        '/projects/window?id=docs&settings=1',
      )
      expect(hooks.openFrame).not.toHaveBeenCalled()
    },
  )

  it.each(['phone', 'blocked', 'restricted'])(
    'keeps project details and settings inline when %s',
    (reason) => {
      const { open, select } = projectMenu(
        reason === 'phone' ? 'coarse' : 'fine',
      )
      open.mockImplementation(() => {
        if (reason === 'restricted') throw new Error('Window unavailable')
        return null
      })
      select('Aico', 'Open project')
      expect(hooks.openFrame).toHaveBeenCalledWith('/projects?id=aico')
      select('Aico')
      expect(open).toHaveBeenCalledTimes(reason === 'phone' ? 0 : 2)
      expect(hooks.openFrame).toHaveBeenCalledWith(
        '/projects?id=aico&settings=1',
      )
    },
  )

  it.each([
    { width: 390, agent: 'WebView' },
    { width: 960, agent: 'Android' },
  ])(
    'keeps a phone reporting no pointer inline at $width px',
    ({ width, agent }) => {
      vi.stubGlobal('innerWidth', width)
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent)
      const { open, select } = projectMenu('none')
      select('Aico')
      expect(open).not.toHaveBeenCalled()
      expect(hooks.openFrame).toHaveBeenCalledWith(
        '/projects?id=aico&settings=1',
      )
    },
  )

  it.each(['Subagents working', 'Swarm active'] as const)(
    'shows %s on the parent row',
    (workerActivity) => {
      setAttention({ a: { ...state('working'), workerActivity } })
      render(
        <ProjectsSection
          slots={[slot('a', 'Team', 'aico')]}
          onSelect={vi.fn()}
        />,
      )
      const row = within(screen.getByTestId('project-session'))
      expect(row.getByText(workerActivity)).toBeVisible()
      expect(row.queryByText('Idle')).toBeNull()
    },
  )

  it('links the Projects heading directly to /projects', () => {
    setAttention({ a: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Tray fix', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    const link = screen.getByRole('link', { name: /Projects/ })
    expect(link).toHaveAttribute('href', '/projects')
    fireEvent.click(link)
    expect(hooks.openFrame).toHaveBeenCalledWith('/projects')
  })

  it.each(['owner', 'collaborator'])(
    'opens My machines from Projects for an interactive %s without leaving the session',
    async (role) => {
      const fetcher = vi.fn(async (url: string) => {
        if (url === '/api/auth/session')
          return Response.json({
            enabled: true,
            role,
            permissions: { interactiveTerminals: role === 'collaborator' },
          })
        if (url.startsWith('/api/session-hosts'))
          return Response.json({
            items: [{ name: 'team-vm', state: 'connected' }],
          })
        return new Response('{}', { status: 404 })
      })
      vi.stubGlobal('fetch', fetcher)
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ProjectsSection slots={[]} onSelect={vi.fn()} />
        </QueryClientProvider>,
      )
      const trigger = await screen.findByRole('button', { name: 'My machines' })
      expect(
        fetcher.mock.calls.some(([url]) =>
          url.startsWith('/api/session-hosts'),
        ),
      ).toBe(false)
      expect(trigger).toHaveTextContent('My machines')
      expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const dialog = await screen.findByRole('dialog', { name: 'My machines' })
      expect(await within(dialog).findByRole('status')).toBeVisible()
      await waitFor(() =>
        expect(within(dialog).getByRole('status')).toHaveTextContent('team-vm'),
      )
      fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await waitFor(() => expect(trigger).toHaveFocus())
      expect(hooks.openFrame).not.toHaveBeenCalled()
    },
  )

  it('offers New session here, Open project, and owner-only Project settings in project heading menus', async () => {
    vi.stubGlobal(
      'open',
      vi.fn(() => null),
    )
    setAttention({ a: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Tray fix', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Aico' }))
    const menu = screen.getByRole('menu', { name: 'Actions for Aico' })
    expect(within(menu).getAllByRole('menuitem').length).toBeLessThanOrEqual(6)
    fireEvent.click(
      within(menu).getByRole('menuitem', { name: 'New session here' }),
    )
    expect(hooks.requestNew).toHaveBeenCalledWith('aico')

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Aico' }))
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: 'Open project',
      }),
    )
    expect(hooks.openFrame).toHaveBeenCalledWith('/projects?id=aico')

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Aico' }))
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: 'Project settings',
      }),
    )
    expect(hooks.openFrame).toHaveBeenCalledWith('/projects?id=aico&settings=1')

    // Quiet project menu also links Project settings directly.
    fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Docs' }))
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: 'Project settings',
      }),
    )
    expect(hooks.openFrame).toHaveBeenCalledWith('/projects?id=docs&settings=1')
  })

  it('updates the signed-in collaborator’s project launch actions as work access changes', async () => {
    const email = 'partner@example.test'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          enabled: true,
          role: 'collaborator',
          email,
          workProjects: ['docs'],
          permissions: { interactiveTerminals: false },
        }),
      ),
    )
    setAttention({ a: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Tray fix', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    await screen.findByRole('button', { name: 'My machines' })
    fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
    const launch = () =>
      screen.queryByRole('button', { name: 'New session in Docs' })
    expect(launch()).toBeVisible()
    act(() => updateWorkAccess('other@example.test', []))
    expect(launch()).toBeVisible()
    act(() => updateWorkAccess(email, ['aico']))
    expect(launch()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Aico' }))
    expect(
      screen.getByRole('menuitem', { name: 'New session here' }),
    ).toBeVisible()
    act(() => updateWorkAccess(email, []))
    expect(screen.queryByRole('button', { name: 'My machines' })).toBeNull()
  })

  it('hides project settings and session creation for a view-only collaborator', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/session') {
          return new Response(
            JSON.stringify({
              enabled: true,
              role: 'collaborator',
              name: 'Nate Freeman',
              email: 'nate@example.com',
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )
    setAttention({ a: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Tray fix', 'aico', { liveGeneration: 'live' })]}
        onSelect={vi.fn()}
      />,
    )
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Aico' }))
      const menu = screen.getByRole('menu', { name: 'Actions for Aico' })
      expect(
        within(menu).queryByRole('menuitem', { name: 'Project settings' }),
      ).toBeNull()
    })
    expect(
      screen.queryByRole('menuitem', { name: 'New session here' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'My machines' })).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for Tray fix' }),
    )
    expect(screen.queryByRole('menuitem', { name: 'Allow Join' })).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
    expect(
      screen.queryByRole('button', { name: 'New session in Docs' }),
    ).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Docs' }))
    expect(
      screen.queryByRole('menuitem', { name: 'New session here' }),
    ).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Open project' })).toBeVisible()
  })

  it('pins a session via its action menu and floats it to the top of its project', () => {
    setAttention({ a: state('idle'), b: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Older', 'aico'), slot('b', 'Newer', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    const names = () =>
      screen
        .getAllByTestId('project-session')
        .map((row) => row.querySelector('.name')?.textContent)
    expect(names()).toEqual(['Older', 'Newer'])

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Newer' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }))

    expect(names()).toEqual(['Newer', 'Older'])
    expect(screen.getAllByTestId('project-session')[0]).toHaveAttribute(
      'data-pinned',
      'true',
    )
  })

  it('shares and stops sharing the chosen sidebar run without opening it or changing the active session', async () => {
    const onSelect = vi.fn()
    const writes: unknown[] = []
    const email = 'person@example.org'
    const request = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        switch (String(input)) {
          case '/api/auth/session':
            return Response.json({ enabled: true, role: 'owner' })
          case '/api/sessions/other/session-control':
            return Response.json({
              generation: 'other-run',
              collaborators: [
                {
                  name: 'Alex',
                  email,
                  granted: writes.length === 1,
                  expiresAt: null,
                },
              ],
            })
          case '/api/collab/users/person%40example.org/session-control':
            writes.push(JSON.parse(String(init?.body)))
            return Response.json({ updated: true })
          default:
            return new Response('{}', { status: 404 })
        }
      },
    )
    vi.stubGlobal('fetch', request)
    setAttention({
      selected: state('working'),
      other: state('idle'),
      ended: state('idle'),
    })
    render(
      <ProjectsSection
        slots={[
          slot('selected', 'Current', 'aico', {
            liveGeneration: 'current-run',
          }),
          slot('other', 'Research', 'aico', {
            liveGeneration: 'other-run',
            alsoRunning: ['shell'],
          }),
          slot('ended', 'Ended', 'aico'),
        ]}
        currentId="adhoc-selected"
        onSelect={onSelect}
      />,
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for Research' }),
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Allow Join' }))
    const dialog = within(
      screen.getByRole('dialog', { name: 'Actions for Research' }),
    )
    const picker = await dialog.findByRole('combobox', { name: 'Collaborator' })
    expect(dialog.getByRole('button', { name: 'Allow Join' })).toBeDisabled()
    fireEvent.change(picker, { target: { value: email } })
    expect(writes).toEqual([])
    fireEvent.click(dialog.getByRole('button', { name: 'Allow Join' }))
    fireEvent.click(await dialog.findByRole('button', { name: 'Stop sharing' }))
    expect(
      await dialog.findByRole('combobox', { name: 'Collaborator' }),
    ).toHaveValue('')
    expect(writes).toEqual([
      { id: 'other', generation: 'other-run', grant: true, minutes: null },
      { id: 'other', generation: 'other-run', grant: false },
    ])
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(
      dialog.getByRole('button', { name: 'Back to the session menu' }),
    )
    expect(screen.getByRole('menuitem', { name: 'Open' })).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Ended' }))
    expect(screen.queryByRole('menuitem', { name: 'Allow Join' })).toBeNull()
  })

  it('opens the exact session a teammate is viewing even under a folded project', () => {
    const onSelect = vi.fn()
    const target = slot('deadbeef', 'Research', 'aico', {
      agentName: 'Jet',
      viewers: ['Nate'],
    })
    render(<ProjectsSection slots={[target]} onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button', { name: /^Aico/i }))
    const jump = screen.getByRole('button', {
      name: /Open Jet · Research, viewed by Nate/,
    })
    expect(jump).toBeVisible()
    fireEvent.click(jump)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(target)
  })

  it.each([undefined, 'Ripley'])(
    'copies the session reference with agent name %s without an open draft or sharing access',
    async (agentName) => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal('navigator', { clipboard: { writeText } })
      const onSelect = vi.fn()
      render(
        <ProjectsSection
          slots={[
            slot('deadbeef', 'Research', 'aico', {
              agentName,
              inputAccess: 'watch',
              doing: 'Private activity',
            }),
          ]}
          onSelect={onSelect}
        />,
      )
      fireEvent.click(
        screen.getByRole('button', { name: 'Actions for Research' }),
      )
      expect(screen.queryByRole('menuitem', { name: /Mention/ })).toBeNull()
      fireEvent.click(
        screen.getByRole('menuitem', { name: 'Copy session reference' }),
      )
      expect(
        await screen.findByText('Session name and ID copied.'),
      ).toBeVisible()
      if (agentName)
        expect(screen.getByTestId('project-session')).toHaveTextContent(
          'Ripley · Research',
        )
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        agentName
          ? 'Ripley · Aico session deadbeef Research'
          : 'Aico session deadbeef Research',
      )
      expect(onSelect).not.toHaveBeenCalled()
    },
  )

  it('offers Open in Workbench in a session row action menu when wired', () => {
    setAttention({ a: state('working') })
    const rowSlot = slot('a', 'Dock work', 'aico')
    const onOpenWorkbench = vi.fn()
    render(
      <ProjectsSection
        slots={[rowSlot]}
        onSelect={vi.fn()}
        onOpenWorkbench={onOpenWorkbench}
      />,
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for Dock work' }),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Workbench' }))
    expect(onOpenWorkbench).toHaveBeenCalledWith(rowSlot)
  })

  it('omits blocked no-ask sessions and suppresses duplicated waiting badges when dedupeNeedsYou is enabled', () => {
    setAttention(
      {
        a: state('needs-you'),
        b: state('needs-you'),
        c: state('working'),
      },
      { b: { blocking: 1, other: 0 } },
    )
    render(
      <ProjectsSection
        slots={[
          slot('a', 'Blocked no ask', 'aico'),
          slot('b', 'Blocked with ask', 'aico'),
          slot('c', 'Busy', 'aico'),
        ]}
        onSelect={vi.fn()}
        dedupeNeedsYou
      />,
    )
    const block = screen.getByRole('region', { name: 'Aico' })
    expect(within(block).queryByText('Blocked no ask')).toBeNull()
    expect(within(block).queryByText(/waiting/)).toBeNull()
    expect(within(block).queryByText('Waiting for you')).toBeNull()
    expect(within(block).getByText('Blocked with ask')).toBeVisible()
    expect(within(block).getByText('Busy')).toBeVisible()
  })

  it('folds quiet projects into one line with New session here', () => {
    setAttention({ a: state('working') })
    render(
      <ProjectsSection
        slots={[slot('a', 'Live', 'aico')]}
        onSelect={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '2 quiet projects' }))
    fireEvent.click(screen.getByRole('button', { name: 'New session in Docs' }))
    expect(hooks.requestNew).toHaveBeenCalledWith('docs')
  })

  it('nests coordinator lanes under their coordinator and selects a session on click', () => {
    setAttention({ lead: state('working'), lane: state('working') })
    const onSelect = vi.fn()
    const lead = slot('lead', 'Neri lead', 'neri', { coordinator: true })
    const lane = slot('lane', 'Neri — Scanner', 'docs', {
      coordinatorId: 'lead',
    })
    render(<ProjectsSection slots={[lead, lane]} onSelect={onSelect} />)

    expect(screen.queryByRole('region', { name: 'Docs' })).toBeNull()
    const team = screen.getByRole('group', { name: 'Neri lead team' })
    expect(within(team).getAllByTestId('project-session')).toHaveLength(1)
    fireEvent.click(within(team).getByTestId('project-session'))
    expect(onSelect).toHaveBeenCalledWith(lane)
  })
})

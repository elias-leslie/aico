import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetProviderUpdatesForTest } from '@/lib/hooks/use-provider-updates'
import { NewSessionDialog } from './NewSessionDialog'

type Start = ComponentProps<typeof NewSessionDialog>['onStart']

const projectState = vi.hoisted(() => ({
  projects: [] as Array<{ id: string; name: string; root_path: string | null }>,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}))
const tools = [
  {
    slug: 'claude-code',
    name: 'Claude Code',
    color: null,
    description: null,
    aliases: ['claude'],
    accepts_first_message: true,
  },
  { slug: 'codex', name: 'Codex', color: null, description: null, aliases: [] },
  { slug: 'pi', name: 'Pi', color: null, description: null, aliases: [] },
]

vi.mock('@/lib/hooks/use-project-settings', () => ({
  useProjectSettings: () => projectState,
}))
const projectSetup = vi.hoisted(() => ({
  root: '/srv/workspaces/projects',
  create: vi.fn(),
}))
vi.mock('@/lib/hooks/use-project-setup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/use-project-setup')>()),
  useProjectSetup: () => projectSetup,
}))
const auth = vi.hoisted(() => ({
  status: 'ready',
  isCollaborator: false,
  email: 'partner@example.test',
}))
vi.mock('@/lib/hooks/use-auth-session', () => ({ useAuthSession: () => auth }))
const hostState = vi.hoisted(() => ({
  hostname: 'davion-sidarli' as string | null,
  order: [] as string[],
  bestAvailable: false,
  ranked: [] as { host: string; measured: boolean; projects: string[] }[],
  work: undefined as
    | { host: string; project: string; expiresAt: number | null }[]
    | undefined,
  unlinked: [] as string[],
  browserHubs: [] as { host: string; origin: string; project: string }[],
  saveOrder: vi.fn<(names: string[]) => Promise<void>>(),
  refetch: vi.fn(),
  hosts: [] as Array<{
    name: string
    hostname?: string
    state: string
    wake?: unknown
    canWake?: boolean
  }>,
  isLoading: false,
  isError: false,
}))
const hostProjects = vi.hoisted(() => ({
  lists: {} as Record<
    string,
    Array<{ id: string; name: string; root_path: string | null }>
  >,
  failures: {} as Record<string, string>,
}))
const guestState = vi.hoisted(() => ({
  guests: [] as Array<{
    machine: string
    kind: string
    vmid: number
    node: string
  }>,
}))
vi.mock('@/lib/hooks/use-machine-guests', () => ({
  useMachineGuests: () => guestState,
}))
vi.mock('@/lib/hooks/use-hosts', async (importOriginal) => ({
  startingLabel: (
    await importOriginal<typeof import('@/lib/hooks/use-hosts')>()
  ).startingLabel,
  HOST_STATE_LABELS: {
    connected: '',
    connecting: 'connecting',
    offline: 'offline',
    powered_off: 'powered off',
    identity_changed: 'changed',
  },
  useHosts: () => hostState,
  useHostProjects: (host: string | undefined) => {
    const failure = host ? hostProjects.failures[host] : undefined
    return {
      projects: (host && hostProjects.lists[host]) || [],
      isLoading: false,
      isError: Boolean(failure),
      error: failure ? new Error(failure) : null,
      refetch: vi.fn(),
    }
  },
}))
const toolState = vi.hoisted(() => ({
  lists: {} as Record<string, unknown[]>,
  select: vi.fn(),
  pending: '',
}))
vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useSessionAgentTools: (host: string | undefined, enabled: boolean) => {
    toolState.select(host, enabled)
    return {
      tools: enabled ? (toolState.lists[host ?? 'local'] ?? tools) : [],
      isLoading: enabled && host === toolState.pending,
      isError: false,
      refetch: vi.fn(),
    }
  },
}))

const usage = vi.hoisted(() => ({
  report: null as unknown,
}))
vi.mock('@/lib/hooks/use-usage', () => ({
  useUsage: () => ({ report: usage.report }),
}))

function renderDialog(defaultProjectId?: string, onStart = vi.fn<Start>()) {
  const onClose = vi.fn()
  render(
    <NewSessionDialog
      isOpen
      onClose={onClose}
      onStart={onStart}
      defaultProjectId={defaultProjectId}
    />,
  )
  return { onStart, onClose }
}

describe('NewSessionDialog', () => {
  beforeEach(() => {
    localStorage.clear()
    projectSetup.create.mockReset()
    projectState.projects = [
      { id: 'aico', name: 'Aico', root_path: '/srv/aico' },
      { id: 'neri', name: 'Neri', root_path: '/srv/neri' },
    ]
    projectState.isLoading = false
    projectState.isError = false
    hostState.hosts = []
    hostState.order = []
    hostState.bestAvailable = false
    hostState.ranked = []
    hostState.work = undefined
    hostState.unlinked = []
    hostState.browserHubs = []
    hostState.saveOrder.mockReset().mockResolvedValue(undefined)
    auth.isCollaborator = false
    auth.status = 'ready'
    hostState.refetch.mockClear()
    hostState.isLoading = false
    hostState.hostname = 'davion-sidarli'
    hostState.isError = false
    guestState.guests = []
    toolState.lists = {}
    toolState.select.mockClear()
    toolState.pending = ''
    hostProjects.lists = {
      'agent-work': [{ id: 'neri', name: 'Neri', root_path: '/home/u/neri' }],
      lab: [{ id: 'neri', name: 'Neri', root_path: '/home/u/neri' }],
    }
    hostProjects.failures = {}
  })

  it('creates a repo before starting the agent and delivers the check and the first message', async () => {
    const created = {
      id: 'my-project',
      name: 'My Project',
      root_path: '/srv/workspaces/projects/my-project',
    }
    projectSetup.create.mockResolvedValue(created)
    const { onStart, onClose } = renderDialog('aico')
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    const projectName = screen.getByRole('textbox', { name: 'Project name' })
    expect(projectName).toHaveFocus()
    fireEvent.change(projectName, { target: { value: created.name } })
    expect(screen.getByText('New folder on davion-sidarli')).toBeVisible()
    expect(
      screen.getByText('Aico starts a local Git history here.'),
    ).toBeVisible()
    expect(screen.getByText(created.root_path)).toBeVisible()
    fireEvent.change(screen.getByLabelText('First message'), {
      target: { value: 'Build a sample.' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Create project and start' }),
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(projectSetup.create).toHaveBeenCalledWith(created.name)
    expect(projectSetup.create).toHaveBeenCalledBefore(onStart)
    expect(onStart).toHaveBeenCalledWith(
      created.id,
      created.root_path,
      'claude-code',
      undefined,
      undefined,
      expect.stringMatching(/Project setup verified[\s\S]+Build a sample\.$/),
    )
  })

  it('keeps a created project selected and verifies it on a launch retry', async () => {
    projectSetup.create.mockResolvedValue({
      id: 'my-project',
      name: 'My Project',
      root_path: '/srv/workspaces/projects/my-project',
    })
    const launch = vi
      .fn<Start>()
      .mockRejectedValueOnce(new Error('The agent is busy.'))
    const { onClose } = renderDialog('aico', launch)
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), {
      target: { value: 'My Project' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Create project and start' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Project created. The agent is busy.',
    )
    expect(screen.getByRole('radio', { name: /My Project/ })).toBeChecked()
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in My Project' }),
    )
    expect(onClose).toHaveBeenCalledOnce()
    expect(projectSetup.create).toHaveBeenCalledOnce()
    expect(launch.mock.calls[1]?.[5]).toContain('Project setup verified')
  })

  it('keeps the draft visible if project creation is refused', async () => {
    projectSetup.create.mockRejectedValue(
      new Error('The folder already exists.'),
    )
    const { onStart } = renderDialog('aico')
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), {
      target: { value: 'My Project' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Create project and start' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The folder already exists.',
    )
    const projectName = screen.getByRole('textbox', { name: 'Project name' })
    expect(projectName).toHaveValue('My Project')
    expect(projectName).toHaveFocus()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('says what each subscription has left beside its agent, and nothing when not known', () => {
    const provider = (id: string, status: string, left: number | null) => ({
      id,
      name: id,
      status,
      answer: `${id} answer`,
      credits: null,
      windows:
        left === null
          ? []
          : [
              {
                label: 'Weekly',
                state: 'ok',
                left_percent: left,
                text: `Weekly ${left}% left`,
                resets_at: null,
                length_seconds: 604800,
                resets_in_seconds: null,
              },
            ],
    })
    usage.report = {
      providers: [
        provider('claude', 'ok', 73),
        provider('codex', 'on_credits', 0),
      ],
    }
    renderDialog()
    const agent = () => screen.getByRole('group', { name: 'Agent' })
    const claude = () =>
      within(agent()).getByRole('button', { name: /Claude Code/ })
    expect(claude()).toHaveTextContent('73% left')
    expect(claude()).toHaveAttribute('title', 'claude answer')
    expect(
      within(agent()).getByRole('button', { name: /Codex/ }),
    ).toHaveTextContent('on credits')
    expect(
      within(agent()).getByRole('button', { name: 'Pi' }),
    ).not.toHaveAttribute('title')
    cleanup()
    usage.report = {
      providers: [
        provider('claude', 'partly_unknown', 90),
        provider('codex', 'used_up', 0),
      ],
    }
    renderDialog()
    // A window not reporting could be the tighter one, so no number; the tooltip says why.
    expect(claude()).toHaveTextContent(/^Claude Code$/)
    expect(claude()).toHaveAttribute('title', 'claude answer')
    expect(
      within(agent()).getByRole('button', { name: /Codex/ }),
    ).toHaveTextContent('used up')
    cleanup()
    // Pi's subscription has another name; the usage report lists Pi under it.
    usage.report = {
      providers: [{ ...provider('opencode-go', 'used_up', 0), tools: ['pi'] }],
    }
    renderDialog()
    const pi = within(agent()).getByRole('button', { name: /^Pi/ })
    expect(pi).toHaveTextContent('opencode-go used up')
    expect(pi).toHaveAttribute('title', 'opencode-go answer')
    usage.report = null
  })

  it.each([false, true])(
    'routes a collaborator to the permitted peer and its own checkout (mobile %s)',
    (isMobile) => {
      auth.isCollaborator = true
      hostState.hostname = null
      hostState.hosts = [{ name: 'lab', state: 'connected' }]
      const onStart = vi.fn<Start>()
      render(
        <NewSessionDialog
          isOpen
          isMobile={isMobile}
          onClose={vi.fn()}
          onStart={onStart}
          defaultProjectId="neri"
        />,
      )
      expect(screen.queryByText('This server')).toBeNull()
      expect(screen.getByText(/personal AI sign-ins/)).toBeVisible()
      expect(screen.queryByText('New project')).toBeNull()
      expect(screen.getByRole('button', { name: 'lab' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
      fireEvent.click(
        screen.getByRole('button', { name: 'Start Codex in Neri on lab' }),
      )
      expect(onStart).toHaveBeenCalledWith(
        'neri',
        '/home/u/neri',
        'codex',
        'lab',
      )
    },
  )

  it('does not silently redirect a collaborator or guess a host on a failed lookup', () => {
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.isError = true
    const { onStart } = renderDialog('neri')
    expect(screen.queryByText('This server')).toBeNull()
    fireEvent.click(screen.getByText('Retry hosts'))
    expect(hostState.refetch).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('offers only projects shared for work on the chosen VM and sends the first task there', () => {
    auth.isCollaborator = true
    hostState.hostname = 'collab-hub'
    hostState.work = [
      { host: 'collab-hub', project: 'neri', expiresAt: null },
      { host: 'lab', project: 'aico', expiresAt: null },
    ]
    const { onStart } = renderDialog()
    expect(screen.queryByRole('button', { name: /^Aico/ })).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'First message' }), {
      target: { value: 'Check the docs' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/srv/neri',
      'claude-code',
      'collab-hub',
      undefined,
      'Check the docs',
    )
  })

  it('sends a permitted local host explicitly for collaborators', () => {
    auth.isCollaborator = true
    hostState.hostname = 'collab-hub'
    const { onStart } = renderDialog('neri')
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/srv/neri',
      'claude-code',
      'collab-hub',
    )
  })

  it.each(['local', 'remote'])(
    'lets the owner override the saved first choice with a %s machine for just this session',
    (choice) => {
      const local = 'davion-sidarli'
      const remote = 'agent-work'
      const here = choice === 'local'
      hostState.hosts = [{ name: remote, state: 'connected' }]
      hostState.order = here ? [remote, local] : [local, remote]
      const { onStart } = renderDialog('neri')
      const machines = within(screen.getByRole('group', { name: 'Runs on' }))
      const primary = machines.getByRole('button', {
        name: here ? /agent-work/ : /davion-sidarli/,
      })
      const once = machines.getByRole('button', {
        name: here ? /davion-sidarli/ : /agent-work/,
      })
      expect(primary).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(once)
      expect(once).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(
        screen.getByRole('button', { name: 'Use preferred order' }),
      )
      expect(primary).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(once)
      fireEvent.click(
        screen.getByRole('button', { name: /^Start Claude Code in Neri/ }),
      )
      expect(onStart.mock.calls).toEqual([
        here
          ? ['neri', '/srv/neri', 'claude-code']
          : ['neri', '/home/u/neri', 'claude-code', remote],
      ])
      expect(hostState.saveOrder).not.toHaveBeenCalled()
    },
  )

  it('uses the best online machine for this project, pins a draft, and never retries a failed dispatch elsewhere', async () => {
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    hostState.order = ['davion-sidarli', 'lab']
    hostState.bestAvailable = true
    hostState.ranked = [
      { host: 'davion-sidarli', projects: ['aico'], measured: true },
      { host: 'lab', projects: ['neri'], measured: true },
    ]
    const onStart = vi.fn<Start>(async () => {
      throw new Error('Lost connection')
    })
    renderDialog('neri', onStart)
    expect(screen.getByText('Best available · lab')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Preferred order' }))
    const preferences = within(
      screen.getByRole('dialog', { name: 'Preferred order' }),
    )
    expect(preferences.getByRole('status')).toHaveTextContent('lab')
    fireEvent.click(preferences.getByRole('button', { name: 'Done' }))
    fireEvent.click(screen.getByRole('button', { name: /davion-sidarli/ }))
    expect(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    ).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Use best available' }))
    fireEvent.change(screen.getByLabelText('First message'), {
      target: { value: 'Check the docs' },
    })
    hostState.ranked[0].projects.push('neri')
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find a project' }),
      {
        target: { value: 'ner' },
      },
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri on lab' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Lost connection',
    )
    expect(onStart.mock.calls).toEqual([
      [
        'neri',
        '/home/u/neri',
        'claude-code',
        'lab',
        undefined,
        'Check the docs',
      ],
    ])
    expect(hostState.saveOrder).not.toHaveBeenCalled()
  })

  it('explains missing readings and requires a choice if no eligible machine has the project', () => {
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    hostState.bestAvailable = true
    hostState.ranked = [{ host: 'lab', projects: ['neri'], measured: false }]
    renderDialog('neri')
    expect(screen.getByText('No resource readings. Using lab.')).toBeVisible()
    cleanup()
    renderDialog('aico')
    expect(screen.getByText(/No online match/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
  })

  it.each([false, true])(
    'uses the first linked VM for the normal agent flow, ignoring browser bookmarks (mobile %s)',
    (isMobile) => {
      const mac = 'collab-nate-mbp'
      const vm = 'collab-kasadis-gem'
      auth.isCollaborator = true
      hostState.hostname = null
      hostState.hosts = [
        { name: vm, state: 'powered_off', canWake: true },
        { name: mac, state: 'connected' },
      ]
      hostState.order = [mac, vm]
      hostState.browserHubs = [
        { host: mac, project: 'neri', origin: 'https://mac.example.org' },
      ]
      hostProjects.lists[mac] = [
        { id: 'neri', name: 'Neri', root_path: '/home/dev/neri' },
      ]
      const onStart = vi.fn<Start>()
      render(
        <NewSessionDialog
          isOpen
          isMobile={isMobile}
          onClose={vi.fn()}
          onStart={onStart}
          defaultProjectId="neri"
        />,
      )
      const machines = within(screen.getByRole('group', { name: 'Runs on' }))
      const first = machines.getAllByRole('button')[0]
      expect(first).toHaveAccessibleName(/collab-nate-mbp/)
      expect(first).toHaveTextContent('Nate’s office')
      expect(first).toHaveAccessibleDescription('Nate’s office')
      expect(
        machines.getByRole('button', { name: /collab-kasadis-gem/ }),
      ).toHaveTextContent('Elias’s office')
      expect(first).toHaveAttribute('aria-pressed', 'true')
      expect(screen.queryByRole('link')).toBeNull()
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Start Claude Code in Neri on collab-nate-mbp',
        }),
      )
      expect(onStart).toHaveBeenCalledExactlyOnceWith(
        'neri',
        '/home/dev/neri',
        'claude-code',
        mac,
      )
    },
  )

  it('opens the normal picker for a requested shell, pins the host and waits for Start', () => {
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    hostState.order = ['davion-sidarli', 'lab']
    const onStart = vi.fn<Start>()
    render(
      <NewSessionDialog
        isOpen
        onClose={vi.fn()}
        onStart={onStart}
        defaultShellHost="lab"
      />,
    )
    expect(screen.getByRole('button', { name: 'Shell' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: 'lab' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(onStart).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole('button', { name: 'Start a shell in Neri on lab' }),
    )
    expect(onStart).toHaveBeenCalledExactlyOnceWith(
      'neri',
      '/home/u/neri',
      'shell',
      'lab',
    )
    expect(hostState.saveOrder).not.toHaveBeenCalled()
  })

  it('never substitutes a different host if Open shell loses access before the picker opens', () => {
    hostState.order = ['davion-sidarli']
    const onStart = vi.fn<Start>()
    render(
      <NewSessionDialog
        isOpen
        onClose={vi.fn()}
        onStart={onStart}
        defaultShellHost="lab"
      />,
    )
    expect(screen.getByText(/lab is no longer listed/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('keeps the unlinked Mac preferred until the user explicitly chooses the backup VM', () => {
    const mac = 'collab-nate-mbp'
    const vm = 'collab-kasadis-gem'
    projectState.projects = [
      {
        id: 'seeyousunday',
        name: 'SeeYouSunday',
        root_path: '/srv/owner/checkout',
      },
    ]
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.hosts = [{ name: vm, state: 'powered_off', canWake: true }]
    hostState.unlinked = [mac]
    hostState.order = [mac, vm]
    const { onStart } = renderDialog('seeyousunday')
    const machines = within(screen.getByRole('group', { name: 'Runs on' }))
    expect(
      machines.getByRole('button', { name: /collab-nate-mbp Not linked/ }),
    ).toBeDisabled()
    expect(
      machines.getByRole('button', { name: /collab-nate-mbp Not linked/ }),
    ).toHaveAttribute('aria-pressed', 'true')
    const backup = machines.getByRole('button', {
      name: /collab-kasadis-gem Starts on demand/,
    })
    expect(backup).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/collab-nate-mbp isn’t linked yet/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    expect(onStart).not.toHaveBeenCalled()
    fireEvent.click(backup)
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Claude Code in SeeYouSunday on collab-kasadis-gem',
      }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'seeyousunday',
      null,
      'claude-code',
      vm,
    )
    expect(hostState.saveOrder).not.toHaveBeenCalled()
  })

  it('waits for the first link, then uses normal fallback if the linked guest goes offline', () => {
    const mac = 'collab-nate-mbp'
    const backup = { name: 'agent-work', state: 'powered_off', canWake: true }
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.unlinked = [mac]
    hostState.hosts = [backup]
    const onStart = vi.fn<Start>()
    const dialog = () => (
      <NewSessionDialog isOpen onClose={vi.fn()} onStart={onStart} />
    )
    const { rerender } = render(dialog())
    const choice = (name: RegExp) => screen.getByRole('button', { name })
    expect(choice(/agent-work Starts on demand/)).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    hostState.order = [mac, backup.name]
    rerender(dialog())
    expect(choice(/collab-nate-mbp Not linked/)).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(choice(/Pick a host/)).toBeDisabled()
    hostState.unlinked = []
    hostState.hosts = [{ name: mac, state: 'connected' }, backup]
    rerender(dialog())
    expect(choice(/^collab-nate-mbp$/)).toHaveAttribute('aria-pressed', 'true')
    hostState.hosts = [{ name: mac, state: 'offline' }, backup]
    rerender(dialog())
    expect(choice(/agent-work Starts on demand/)).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(onStart).not.toHaveBeenCalled()
  })

  it('requires a manual choice when no ranked machine can start, even with an available local host', () => {
    hostState.hosts = [
      { name: 'lab', state: 'offline', canWake: false },
      {
        name: 'agent-work',
        state: 'powered_off',
        canWake: true,
        wake: { state: 'failed' },
      },
    ]
    hostState.order = ['lab', 'agent-work']
    const { onStart } = renderDialog('neri')
    expect(screen.getByText(/No preferred machine is available/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    const local = screen.getByRole('button', { name: /davion-sidarli/ })
    expect(local).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(local)
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith('neri', '/srv/neri', 'claude-code')
    expect(hostState.saveOrder).not.toHaveBeenCalled()
  })

  it('skips a preferred machine whose identity changed even if it supports wake', () => {
    hostState.hosts = [
      { name: 'agent-work', state: 'identity_changed', canWake: true },
      { name: 'lab', state: 'connected' },
    ]
    hostState.order = ['agent-work', 'lab']
    const { onStart } = renderDialog('neri')
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri on lab' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/home/u/neri',
      'claude-code',
      'lab',
    )
  })

  it('never auto-selects an identity-changed machine as the only host for a collaborator', () => {
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.hosts = [
      { name: 'agent-work', state: 'identity_changed', canWake: true },
    ]
    const { onStart } = renderDialog('neri')
    const changed = screen.getByRole('button', {
      name: /agent-work Identity changed/,
    })
    expect(changed).toHaveAttribute('aria-pressed', 'false')
    expect(changed).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    expect(onStart).not.toHaveBeenCalled()
  })

  it.each(['loading', 'failed'])(
    'prevents local or cached remote launches while the owner roster is %s',
    (state) => {
      hostState.hosts = [{ name: 'agent-work', state: 'connected' }]
      hostState.order = ['agent-work', 'davion-sidarli']
      hostState.isLoading = state === 'loading'
      hostState.isError = state === 'failed'
      const { onStart } = renderDialog('neri')
      expect(
        screen.queryByRole('button', { name: /agent-work|davion-sidarli/ }),
      ).toBeNull()
      if (hostState.isLoading) {
        expect(screen.getByText('Checking available hosts…')).toBeVisible()
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Retry hosts' }))
        expect(hostState.refetch).toHaveBeenCalledOnce()
      }
      fireEvent.click(screen.getByRole('button', { name: 'Shell' }))
      expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
      expect(onStart).not.toHaveBeenCalled()
    },
  )

  it('requires a choice between two peers when the server is excluded', () => {
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.hosts = [
      { name: 'lab', state: 'connected' },
      { name: 'agent-work', state: 'connected' },
    ]
    const { onStart } = renderDialog('neri')
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'lab' }))
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri on lab' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/home/u/neri',
      'claude-code',
      'lab',
    )
  })

  it('shows the standalone host’s own hostname even without any links', () => {
    hostState.hostname = 'lab-box'
    renderDialog()
    const hosts = screen.getByRole('group', { name: 'Runs on' })
    expect(
      within(hosts).getByRole('button', { name: /lab-box/ }),
    ).toHaveAttribute('aria-pressed', 'true')
  })

  it('distinguishes the current guest, its physical host and a linked hostname', () => {
    hostState.hostname = 'aico'
    hostState.hosts = [
      { name: 'desk-link', hostname: 'davion-sidarli', state: 'offline' },
    ]
    guestState.guests = [
      { machine: 'aico', kind: 'ct', vmid: 190, node: 'davion-gem' },
    ]
    renderDialog('neri')
    const hosts = screen.getByRole('group', { name: 'Runs on' })
    const here = within(hosts).getByRole('button', {
      name: /aico CT 190 on davion-gem/,
    })
    expect(here).toHaveAttribute('aria-pressed', 'true')
    expect(here).toHaveAttribute(
      'title',
      'Serving this page · CT 190 on davion-gem',
    )
    expect(
      within(hosts).getByRole('button', { name: 'davion-sidarli offline' }),
    ).toBeVisible()
  })

  it('starts on a chosen host and uses its registered link for routing', () => {
    hostState.hosts = [
      { name: 'agent-work', hostname: 'build-box', state: 'connected' },
      { name: 'lab', state: 'offline' },
    ]
    const { onStart } = renderDialog('neri')
    const hosts = screen.getByRole('group', { name: 'Runs on' })
    expect(
      screen.getByRole('button', { name: /davion-sidarli/ }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(hosts).toHaveTextContent('offline')
    fireEvent.click(screen.getByRole('button', { name: 'build-box' }))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Claude Code in Neri on build-box',
      }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/home/u/neri',
      'claude-code',
      'agent-work',
    )
  })

  it('selects from the connected host’s available tools and marks a missing launcher', () => {
    hostState.hosts = [{ name: 'lab', hostname: 'lab-box', state: 'connected' }]
    toolState.lists.lab = [
      { ...tools[0], launchable: false },
      { ...tools[1], slug: 'lab-agent', name: 'Lab Agent', launchable: true },
    ]
    const { onStart } = renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: 'lab-box' }))
    expect(
      screen.getByRole('button', { name: 'Claude Code Missing on lab-box' }),
    ).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('button', { name: 'Pi' })).toBeNull()
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Lab Agent in Neri on lab-box',
      }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/home/u/neri',
      'lab-agent',
      'lab',
    )
  })

  it('waits for the selected host’s agent list and keeps shell available', () => {
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    toolState.pending = 'lab'
    toolState.lists.lab = []
    const { onStart } = renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: 'lab' }))
    expect(screen.getByText('Checking agents…')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))
    fireEvent.click(
      screen.getByRole('button', { name: 'Start a shell in Neri on lab' }),
    )
    expect(onStart).toHaveBeenCalledWith('neri', '/home/u/neri', 'shell', 'lab')
  })

  it('shows the host starting while a create waits on it', async () => {
    hostState.hosts = [
      {
        name: 'agent-work',
        state: 'powered_off',
        wake: { state: 'starting', step: 'powering_on' },
      },
    ]
    renderDialog(
      'neri',
      vi.fn<Start>(() => new Promise<void>(() => {})),
    )
    fireEvent.click(screen.getByRole('button', { name: /^agent-work/ }))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Claude Code in Neri on agent-work',
      }),
    )
    expect(
      await screen.findByText('Starting agent-work… powering on'),
    ).toBeInTheDocument()
  })

  it("lists the chosen host's projects, and says why when it can't", () => {
    hostState.hosts = [
      { name: 'agent-work', state: 'connected' },
      { name: 'lab', state: 'offline' },
    ]
    hostProjects.lists['agent-work'] = [
      { id: 'tools', name: 'Tools', root_path: '/home/u/tools' },
    ]
    delete hostProjects.lists.lab
    hostProjects.failures.lab = 'lab is offline (link down)'
    renderDialog('aico')
    fireEvent.click(screen.getByRole('button', { name: 'agent-work' }))
    expect(screen.queryByRole('radio', { name: /Aico/ })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Pick a project' }),
    ).toBeDisabled()
    const toolsProject = screen.getByRole('radio', { name: /Tools/ })
    expect(toolsProject).not.toBeChecked()
    fireEvent.click(toolsProject)
    expect(
      screen.getByRole('button', {
        name: 'Start Claude Code in Tools on agent-work',
      }),
    ).toBeEnabled()

    // Connected but its list fails: say why, and nothing to start in.
    hostState.hosts[1] = { name: 'lab', state: 'connected' }
    fireEvent.click(screen.getByRole('button', { name: /^lab/ }))
    expect(screen.getByText(/lab is offline \(link down\)\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Start/ })).toBeDisabled()
  })

  it('does not promise to wake an unreachable host without a wake command', () => {
    hostState.hosts = [{ name: 'agent-work', state: 'offline', canWake: false }]
    renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: /^agent-work/ }))
    expect(screen.getByText(/agent-work is unreachable/)).toBeVisible()
    expect(screen.queryByText(/Will try to start/)).toBeNull()
  })

  it("starts on a host that is off in this computer's projects, which turns it on", () => {
    hostState.hosts = [
      { name: 'agent-work', state: 'powered_off', canWake: true },
    ]
    delete hostProjects.lists['agent-work']
    hostProjects.failures['agent-work'] =
      'agent-work is offline (not reachable)'
    const { onStart } = renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: /^agent-work/ }))
    expect(screen.getByText(/Will try to start agent-work/)).toBeVisible()
    expect(screen.getByText(/agent-work is off/)).toBeTruthy()
    expect(
      screen.getByText('Agents will be checked when this host connects.'),
    ).toBeVisible()
    expect(toolState.select).not.toHaveBeenCalledWith('agent-work', true)
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Start Claude Code in Neri on agent-work',
      }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      null,
      'claude-code',
      'agent-work',
    )
  })

  it('keeps the dialog open with the reason when the host is away', async () => {
    hostState.hosts = [{ name: 'lab', state: 'offline' }]
    const onStart = vi.fn<Start>(() =>
      Promise.reject(new Error('lab is offline (link down)')),
    )
    const { onClose } = renderDialog('neri', onStart)
    fireEvent.click(screen.getByRole('button', { name: /^lab/ }))
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri on lab' }),
    )
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'lab is offline (link down)',
      ),
    )
    expect(onClose).not.toHaveBeenCalled()
  })

  it("starts the default agent in the open session's project", () => {
    const { onStart, onClose } = renderDialog('neri')

    expect(screen.getByRole('radio', { name: /Neri/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith('neri', '/srv/neri', 'claude-code')
    expect(onClose).toHaveBeenCalled()
  })

  it('starts in the project in view, never in one the search hides', () => {
    projectState.projects = [
      { id: 'agent-skills', name: 'Agent Skills', root_path: '/srv/skills' },
      ...projectState.projects,
    ]
    const { onStart } = renderDialog('aico')
    expect(
      screen.getByRole('button', { name: 'Start Claude Code in Aico' }),
    ).toBeEnabled()

    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find a project' }),
      { target: { value: 'ner' } },
    )
    const start = screen.getByRole('button', { name: 'Pick a project' })
    expect(start).toBeDisabled()
    expect(screen.queryByRole('button', { name: /in Aico/ })).toBeNull()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('starts in the last project started when none is in view', () => {
    const { onStart } = renderDialog()
    fireEvent.click(screen.getByRole('radio', { name: /Neri/ }))
    fireEvent.click(screen.getByRole('button', { name: /Start .* in Neri/ }))
    expect(onStart).toHaveBeenCalledOnce()
    cleanup()

    renderDialog()
    expect(screen.getByRole('radio', { name: /Neri/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('puts project search first and keeps search and settings out of the scrolling results', () => {
    renderDialog()

    const search = screen.getByRole('searchbox', { name: 'Find a project' })
    const agents = screen.getByRole('group', { name: 'Agent' })
    const list = screen.getByRole('radiogroup', { name: 'Project' })
    expect(search).toHaveFocus()
    expect(
      list.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(list).not.toContainElement(search)
    expect(list).not.toContainElement(agents)
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const first = screen.getByRole('radio', { name: /Aico/ })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    const next = screen.getByRole('radio', { name: /Neri/ })
    expect(next).toHaveFocus()
    expect(next).toBeChecked()
    expect(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    ).toBeEnabled()
  })

  it('starts the chosen agent, or a shell, in the chosen project', () => {
    const { onStart } = renderDialog()

    fireEvent.click(screen.getByRole('radio', { name: /Neri/ }))
    fireEvent.click(screen.getByRole('button', { name: /Codex/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex in Neri' }))
    expect(onStart).toHaveBeenLastCalledWith('neri', '/srv/neri', 'codex')
  })

  it('keeps an unavailable agent choice from silently starting another agent', () => {
    const onStart = vi.fn<Start>()
    const dialog = (
      <NewSessionDialog isOpen isMobile onClose={vi.fn()} onStart={onStart} />
    )
    const view = render(dialog)
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    toolState.lists.local = [tools[0]]
    view.rerender(
      <NewSessionDialog isOpen isMobile onClose={vi.fn()} onStart={onStart} />,
    )
    expect(screen.getByRole('button', { name: 'Pick an agent' })).toBeDisabled()
    expect(screen.getByText(/selected agent is unavailable/)).toBeVisible()
    expect(onStart).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    expect(
      screen.getByRole('button', { name: 'Start Claude Code in Aico' }),
    ).toBeEnabled()
  })

  it('keeps the selected agent when the host changes and asks again if unavailable', () => {
    hostState.hosts = [
      { name: 'lab', state: 'connected' },
      { name: 'agent-work', state: 'connected' },
    ]
    toolState.lists['agent-work'] = [tools[0]]
    const { onStart } = renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'lab' }))
    expect(
      screen.getByRole('button', { name: 'Start Codex in Neri on lab' }),
    ).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'agent-work' }))
    expect(screen.getByRole('button', { name: 'Pick an agent' })).toBeDisabled()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('does not move a draft if the preferred machine reconnects mid-message', () => {
    hostState.order = ['lab', 'davion-sidarli']
    hostState.hosts = [{ name: 'lab', state: 'offline', canWake: false }]
    const onStart = vi.fn<Start>()
    const dialog = () => (
      <NewSessionDialog
        isOpen
        onClose={vi.fn()}
        onStart={onStart}
        defaultProjectId="neri"
      />
    )
    const view = render(dialog())
    fireEvent.change(screen.getByLabelText('First message'), {
      target: { value: 'Continue here' },
    })
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    view.rerender(dialog())
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/srv/neri',
      'claude-code',
      undefined,
      undefined,
      'Continue here',
    )
  })

  it('keeps a draft here if a refresh removes the last linked machine', () => {
    auth.isCollaborator = true
    hostState.hostname = null
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    hostState.browserHubs = [
      { host: 'mac', project: 'neri', origin: 'https://mac.example.org' },
    ]
    const onStart = vi.fn<Start>()
    const dialog = () => (
      <NewSessionDialog
        isOpen
        onClose={vi.fn()}
        onStart={onStart}
        defaultProjectId="neri"
      />
    )
    const view = render(dialog())
    fireEvent.change(screen.getByLabelText('First message'), {
      target: { value: 'Stay on lab' },
    })
    hostState.hosts = []
    view.rerender(dialog())
    expect(screen.getByLabelText('First message')).toHaveValue('Stay on lab')
    expect(screen.queryByRole('link')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh machines' }))
    expect(hostState.refetch).toHaveBeenCalledOnce()
    expect(onStart).not.toHaveBeenCalled()
  })

  it('keeps a vanished host choice from silently launching on the local machine', () => {
    hostState.hosts = [{ name: 'lab', state: 'connected' }]
    const onStart = vi.fn<Start>()
    const view = render(
      <NewSessionDialog isOpen isMobile onClose={vi.fn()} onStart={onStart} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'lab' }))
    hostState.hosts = []
    view.rerender(
      <NewSessionDialog isOpen isMobile onClose={vi.fn()} onStart={onStart} />,
    )
    expect(screen.getByRole('button', { name: 'Pick a host' })).toBeDisabled()
    expect(screen.getByText(/lab is no longer listed/)).toBeVisible()
    expect(onStart).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /davion-sidarli/ }))
    expect(
      screen.getByRole('button', { name: 'Start Claude Code in Aico' }),
    ).toBeEnabled()
  })

  it('starts a shell when Shell is chosen', () => {
    const { onStart } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))
    expect(screen.queryByRole('button', { name: /Codex/ })).toBeNull()
    fireEvent.click(
      screen.getByRole('button', { name: 'Start a shell in Aico' }),
    )
    expect(onStart).toHaveBeenCalledWith('aico', '/srv/aico', 'shell')
  })

  it('has no New chat button: a chat starts from its own place', () => {
    renderDialog()
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull()
  })

  it('starts with the name the owner typed, trimmed, and without one when blank', () => {
    const { onStart } = renderDialog('neri')
    fireEvent.change(screen.getByTestId('new-session-name'), {
      target: { value: '  Fix login  ' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Neri' }),
    )
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/srv/neri',
      'claude-code',
      undefined,
      'Fix login',
    )
  })

  it('preselects the agent last started on this device and says so', () => {
    localStorage.setItem('aico:new-session-agent', JSON.stringify('codex'))
    const { onStart } = renderDialog('neri')
    expect(screen.getByTestId('last-used-agent')).toHaveTextContent(
      'Codex was the last one you used.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex in Neri' }))
    expect(onStart).toHaveBeenCalledWith('neri', '/srv/neri', 'codex')
    expect(
      JSON.parse(localStorage.getItem('aico:new-session-agent') ?? ''),
    ).toBe('codex')
  })

  it('hands over a first message for an agent, not for a shell, and keeps it through a refusal', async () => {
    const onStart = vi.fn<Start>(() => Promise.reject(new Error('No room')))
    const { onClose } = renderDialog('neri', onStart)
    const box = screen.getByLabelText('First message')
    fireEvent.change(box, { target: { value: '  say hi\nthen stop  ' } })
    fireEvent.click(screen.getByRole('button', { name: /^Start Claude Code/ }))
    await screen.findByTestId('new-session-error')
    expect(onStart).toHaveBeenCalledWith(
      'neri',
      '/srv/neri',
      'claude-code',
      undefined,
      undefined,
      'say hi\nthen stop',
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('First message')).toHaveValue(
      '  say hi\nthen stop  ',
    )

    onStart.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))
    expect(screen.queryByLabelText('First message')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Start a shell/ }))
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith('neri', '/srv/neri', 'shell'),
    )
  })

  it('without a remembered agent, follows the newest session, then the registry default', () => {
    render(
      <NewSessionDialog
        isOpen
        onClose={vi.fn()}
        onStart={vi.fn()}
        recentAgentSlug="codex"
      />,
    )
    expect(
      screen.getByRole('button', { name: /^Start Codex in/ }),
    ).toBeInTheDocument()
    cleanup()
    renderDialog()
    expect(
      screen.getByRole('button', { name: /^Start Claude Code in/ }),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('last-used-agent')).toBeNull()
  })

  it('passes a remembered or default agent with no plan, until it is picked', () => {
    usage.report = {
      providers: [
        {
          id: 'claude',
          name: 'Claude',
          status: 'no_plan',
          answer: 'No plan since Nov 8, 2:20 PM EST',
          windows: [],
          credits: null,
          plan: null,
          problem: null,
        },
      ],
    }
    renderDialog()
    expect(
      screen.getByRole('button', { name: /^Start Codex in/ }),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Claude Code/ }))
    expect(
      screen.getByRole('button', { name: /^Start Claude Code in/ }),
    ).toBeInTheDocument()
    usage.report = null
  })

  it('remembers the agent that was started', () => {
    renderDialog('neri')
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex in Neri' }))
    expect(
      JSON.parse(localStorage.getItem('aico:new-session-agent') ?? ''),
    ).toBe('codex')
  })

  it('filters projects by name or path', () => {
    renderDialog()

    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find a project' }),
      {
        target: { value: 'srv/ner' },
      },
    )
    expect(screen.getAllByRole('radio')).toHaveLength(1)
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find a project' }),
      {
        target: { value: 'zzz' },
      },
    )
    expect(screen.getByText('No project matches “zzz”.')).toBeInTheDocument()
  })

  it('offers a retry when projects fail to load, and cannot start', () => {
    projectState.projects = []
    projectState.isError = true
    renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(projectState.refetch).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
  })

  it('skips model choices and their request when starting a regular session', () => {
    resetProviderUpdatesForTest()
    const fetch = vi.fn(async () => Response.json({ models: [] }))
    vi.stubGlobal('fetch', fetch)
    renderDialog('aico')
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByTestId('new-session-model-picker')).toBeNull()
  })

  it('offers discovered models when the launch callback supports selecting one', async () => {
    resetProviderUpdatesForTest()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/models') {
          return Response.json({
            updatedAt: '2026-12-11T00:00:00.000Z',
            models: [
              ...Array.from({ length: 7 }, (_, i) => ({
                id: `claude-alt-${i}`,
                name: `Alternative ${i}`,
                provider: 'claude',
                family: 'claude',
                aliases: [],
                isNew: false,
              })),
              {
                id: 'claude-sonnet-5-5',
                name: 'Claude Sonnet 5.5',
                provider: 'claude',
                family: 'claude-sonnet',
                aliases: ['sonnet'],
                isNew: false,
              },
              {
                id: 'claude-discovered-6',
                name: 'Claude Discovered 6',
                provider: 'claude',
                family: 'claude-discovered',
                aliases: [],
                discovered: true,
                firstSeenAt: '2026-12-10T00:00:00.000Z',
                discoveredBy: 'claude-code',
                isNew: true,
              },
            ],
          })
        }
        return Response.json({}, { status: 404 })
      }),
    )

    const onStart = vi.fn()
    render(
      <NewSessionDialog
        isOpen
        supportsModelSelection
        defaultProjectId="aico"
        onClose={vi.fn()}
        onStart={onStart}
      />,
    )

    fireEvent.click(
      await screen.findByRole('button', { name: 'All models (9)' }),
    )
    const modelBtn = await screen.findByTestId(
      'new-session-model-claude-discovered-6',
    )
    expect(
      screen.getByTestId('model-new-badge-claude-discovered-6'),
    ).toHaveTextContent('new')
    expect(screen.queryByTestId('model-new-badge-claude-sonnet-5-5')).toBeNull()

    fireEvent.click(modelBtn)
    fireEvent.click(
      screen.getByRole('button', { name: 'Start Claude Code in Aico' }),
    )

    await waitFor(() => {
      expect(onStart).toHaveBeenCalledWith(
        'aico',
        '/srv/aico',
        'claude-code',
        undefined,
        undefined,
        undefined,
        'claude-discovered-6',
      )
    })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetProviderUpdatesForTest()
})

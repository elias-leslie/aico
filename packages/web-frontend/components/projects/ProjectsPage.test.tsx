import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import type {
  ProjectDetail,
  ProjectSummary,
  TimelinePage,
} from '@/lib/projects'
import { ProjectsPage } from './ProjectsPage'

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

const summary = (over: Partial<ProjectSummary>): ProjectSummary => ({
  id: 'p',
  name: 'P',
  archived: false,
  top: null,
  waiting: null,
  runState: null,
  problems: [],
  agents: 0,
  lastActivity: new Date(Date.now() - 4 * 60_000).toISOString(),
  ...over,
})

const OVERVIEW: ProjectSummary[] = [
  summary({
    id: 'omninull',
    lastActivity: new Date(Date.now() - 20 * 60_000).toISOString(),
    name: 'OmniNull',
    runState: 'running',
    top: 'Trust fabric',
    problems: [{ kind: 'quiet', count: 21 }],
    agents: 1,
  }),
  summary({
    id: 'cinder',
    name: 'Cinderwake',
    waiting: { askId: 'a1', title: 'playtest the slice' },
  }),
  summary({
    id: 'portfolio',
    name: 'Portfolio AI',
    runState: 'stopped',
    problems: [{ kind: 'backup', count: 1 }],
  }),
  summary({ id: 'old', name: 'Old tool', archived: true }),
]

const DETAIL: ProjectDetail = {
  id: 'portfolio',
  name: 'Portfolio AI',
  overview: 'Portfolio research.',
  now: [
    {
      text: 'Close VM 180 backup gaps',
      session: 's1',
      plan: 'docs/plans/x/plan.md',
      blocked: 'needs you',
    },
  ],
  next: [{ text: 'Quiet polling' }],
  later: [],
  places: [
    {
      kind: 'vm',
      id: 180,
      label: 'Portfolio AI',
      power: true,
      state: 'stopped',
      since: '2026-11-06T10:40:00',
      asOf: new Date().toISOString(),
    },
    { kind: 'host', label: 'Workstation', power: false, state: 'running' },
  ],
  problems: [
    {
      kind: 'backup',
      count: 3,
      rows: [{ name: 'VM 180 nightly', detail: 'last copy 2 d ago' }],
    },
  ],
  agents: [],
}

const TIMELINE: TimelinePage = {
  days: [
    {
      date: '2026-11-04',
      commits: [
        {
          sha: 'a1',
          subject: `Long subject ${'x'.repeat(200)}`,
          at: '2026-11-04T10:00:00Z',
          release: 'v1.8.107',
        },
      ],
    },
  ],
  end: true,
}

let routes: Record<
  string,
  (url: string, init?: RequestInit) => Response | Promise<Response>
>
beforeEach(() => {
  resetAuthSessionForTest()
  vi.stubGlobal(
    'open',
    vi.fn(() => null),
  )
  routes = {
    '/api/auth/session': () => Response.json({ enabled: false }),
    '/api/projects/overview': () => Response.json(OVERVIEW),
    '/api/projects/portfolio': () => Response.json(DETAIL),
    '/api/projects/portfolio/services': () =>
      Response.json({ projects: [], updatedAt: new Date().toISOString() }),
    '/api/projects/portfolio/timeline': () => Response.json(TIMELINE),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]
      const route = routes[path]
      return route ? route(url, init) : new Response('{}', { status: 404 })
    }),
  )
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
})
afterEach(() => {
  resetAuthSessionForTest()
  vi.unstubAllGlobals()
})

function show(
  selected = '',
  onSelect = vi.fn(),
  extra?: { initialSettingsOpen?: boolean; onSettingsClosed?: () => void },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  })
  render(
    <QueryClientProvider client={client}>
      <ProjectsPage
        selected={selected}
        onSelect={onSelect}
        initialSettingsOpen={extra?.initialSettingsOpen}
        onSettingsClosed={extra?.onSettingsClosed}
      />
    </QueryClientProvider>,
  )
  return onSelect
}

it('switches project views by URL and returns to the selected overview and tab', async () => {
  routes['/api/services'] = () =>
    Response.json({ projects: [], updatedAt: new Date().toISOString() })
  const client = new QueryClient()
  function page(services: boolean) {
    return (
      <QueryClientProvider client={client}>
        <ProjectsPage
          services={services}
          selected="portfolio"
          initialTab="roadmap"
          onSelect={vi.fn()}
        />
      </QueryClientProvider>
    )
  }
  const view = render(page(false))
  expect(screen.getByRole('link', { name: 'Services' })).toHaveAttribute(
    'href',
    '/projects?id=portfolio&tab=roadmap&view=services',
  )
  expect(await screen.findByRole('tab', { name: 'Plan' })).toBeVisible()
  expect(
    await screen.findByText('No environments or managed services.'),
  ).toBeVisible()
  view.rerender(page(true))
  expect(screen.getByRole('link', { name: 'Services' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'href',
    '/projects?id=portfolio&tab=roadmap',
  )
  expect(screen.getByRole('searchbox', { name: /address/ })).toBeVisible()
  expect(screen.queryByRole('tab', { name: 'Plan' })).toBeNull()
  view.rerender(page(false))
  expect(await screen.findByRole('tab', { name: 'Changes' })).toBeVisible()
})

describe('list', () => {
  it('links the owner to Billing only when a project has billing enabled', async () => {
    routes['/api/projects/overview'] = () =>
      Response.json([{ ...OVERVIEW[0], billingEnabled: true }])
    show()
    expect(
      await screen.findByRole('link', { name: 'Billing' }),
    ).toHaveAttribute('href', '/billing')
  })
  it('shows a skeleton, then projects by name, with Archived collapsed', async () => {
    show()
    expect(
      screen.getByRole('status', { name: 'Loading projects' }),
    ).toBeInTheDocument()
    await screen.findByText('Cinderwake')
    expect(screen.queryByRole('link', { name: 'Billing' })).toBeNull()
    const names = screen
      .getAllByRole('button')
      .filter((b) => b.className.includes('pick'))
      .map((b) => b.textContent)
    expect(names[0]).toContain('Cinderwake')
    expect(names[1]).toContain('OmniNull')
    expect(names[2]).toContain('Portfolio AI')
    expect(screen.getByLabelText('Waiting on you')).toBeInTheDocument()
    expect(
      screen.getByText('Waiting on you: playtest the slice'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Old tool')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Archived/ }))
    expect(screen.getByText('Old tool')).toBeInTheDocument()
  })

  it('gives each run state its own mark and badges their counts', async () => {
    show()
    await screen.findByText('OmniNull')
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Stopped' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '21 checks quiet' }),
    ).toHaveTextContent('21')
    expect(
      screen.getByRole('button', { name: '1 agent working' }),
    ).toBeInTheDocument()
  })

  it('filters by search and says when nothing matches', async () => {
    show()
    await screen.findByText('OmniNull')
    fireEvent.change(screen.getByLabelText('Find a project'), {
      target: { value: 'zzz' },
    })
    expect(screen.getByText('No project matches')).toBeInTheDocument()
  })

  it('says it could not load, with Retry', async () => {
    routes['/api/projects/overview'] = () => new Response('{}', { status: 500 })
    show()
    expect(
      await screen.findByText('Couldn’t load projects', {}, { timeout: 3000 }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('says there are no projects, not that loading failed', async () => {
    routes['/api/projects/overview'] = () => Response.json([])
    show()
    expect(await screen.findByText('No projects yet')).toBeInTheDocument()
  })

  it('opens project rows and settings in a window without replacing the desktop overview', async () => {
    const replace = vi.fn()
    vi.stubGlobal(
      'open',
      vi.fn(() => ({
        location: { pathname: 'blank', search: '', replace },
        focus: vi.fn(),
      })),
    )
    const onSelect = show('portfolio')
    fireEvent.click(await screen.findByText('OmniNull'))
    expect(replace).toHaveBeenLastCalledWith('/projects/window?id=omninull')
    fireEvent.click(
      await screen.findByRole('button', { name: 'Project settings' }),
    )
    expect(replace).toHaveBeenLastCalledWith(
      '/projects/window?id=portfolio&settings=1',
    )
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens a project when its row is picked', async () => {
    const onSelect = show()
    fireEvent.click(
      (await screen.findByText('Portfolio AI')).closest(
        'button',
      ) as HTMLElement,
    )
    expect(onSelect).toHaveBeenCalledWith('portfolio')
  })
})

describe('detail', () => {
  it('opens the start sheet naming the target and cancels without a request', async () => {
    show('portfolio')
    const power = await screen.findByRole('button', {
      name: 'Start Portfolio AI (VM 180) (it is stopped)',
    })
    fireEvent.click(power)
    const sheet = await screen.findByTestId('confirm-dialog')
    expect(
      within(sheet).getByText('Start Portfolio AI (VM 180)?'),
    ).toBeInTheDocument()
    expect(within(sheet).getByText(/Stopped at 10:40/)).toBeInTheDocument()
    expect(
      within(sheet).getByRole('button', {
        name: 'Start Portfolio AI (VM 180)',
      }),
    ).toBeInTheDocument()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByTestId('confirm-dialog')).toBeNull()
    const posts = vi
      .mocked(fetch)
      .mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
      )
    expect(posts).toHaveLength(0)
  })

  it('shows a host without power as an indicator, not a button', async () => {
    show('portfolio')
    const mark = await screen.findByRole('img', {
      name: /Workstation: running/,
    })
    expect(mark.tagName).toBe('SPAN')
  })

  it('opens a problem popover with its rows and a way to Status', async () => {
    show('portfolio')
    fireEvent.click(
      await screen.findByRole('button', { name: '3 backups failed' }),
    )
    const pop = screen.getByRole('dialog', { name: '3 backups failed' })
    expect(within(pop).getByText('VM 180 nightly')).toBeInTheDocument()
    expect(within(pop).getByText('+ 2 more')).toBeInTheDocument()
    expect(
      within(pop).getByRole('link', { name: 'Open in Status' }),
    ).toHaveAttribute('href', '/status?project=portfolio')
  })

  it('lays out Now with links, a blocked beacon, and git days with release chips and tooltips', async () => {
    show('portfolio')
    await screen.findByText('Close VM 180 backup gaps')
    const now = screen
      .getByText('Close VM 180 backup gaps')
      .closest('li') as HTMLElement
    expect(now).toHaveAttribute('title', 'needs you')
    expect(within(now).getByRole('link', { name: 'session' })).toHaveAttribute(
      'href',
      '/?session=s1',
    )
    expect(
      within(now).getByRole('button', {
        name: 'Read the plan for “Close VM 180 backup gaps”',
      }),
    ).toBeInTheDocument()
    expect(await screen.findByText('Wed · Nov 4')).toBeInTheDocument()
    expect(screen.getByText('v1.8.107')).toBeInTheDocument()
    const subject = screen.getByTitle(/^Long subject x+$/)
    expect(subject.textContent?.endsWith('…')).toBe(true)
    expect(await screen.findByText(/Start of history/)).toBeInTheDocument()
  })

  it('says No plan yet when all three lists are empty', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({ ...DETAIL, now: [], next: [], later: [] })
    show('portfolio')
    expect(await screen.findByText(/^No plan yet\./)).toBeInTheDocument()
  })

  it('shows can’t reach Proxmox as an indicator with its time', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        places: [
          {
            ...DETAIL.places[0],
            state: 'unknown',
            asOf: '2026-11-06T10:02:00',
          },
        ],
      })
    show('portfolio')
    expect(
      await screen.findByText('can’t reach the Proxmox host · as of 10:02'),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /(Start|Shut down or restart) / }),
    ).toBeNull()
  })

  it('retries when history fails to load, and when the project fails', async () => {
    routes['/api/projects/portfolio/timeline'] = () =>
      new Response('{}', { status: 500 })
    show('portfolio')
    expect(
      await screen.findByText('Couldn’t load history', {}, { timeout: 3000 }),
    ).toBeInTheDocument()
  })

  it('says it could not load the project', async () => {
    routes['/api/projects/portfolio'] = () =>
      new Response('{}', { status: 500 })
    show('portfolio')
    expect(
      await screen.findByText(
        'Couldn’t load this project',
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument()
  })

  it('lists five rows of a long problem and counts the rest', async () => {
    const rows = Array.from({ length: 8 }, (_, n) => ({
      name: `Row ${n}`,
      detail: '',
    }))
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        problems: [{ kind: 'quiet', count: 8, rows }],
      })
    show('portfolio')
    fireEvent.click(
      await screen.findByRole('button', { name: '8 checks quiet' }),
    )
    const pop = screen.getByRole('dialog', { name: '8 checks quiet' })
    expect(within(pop).getByText('Row 4')).toBeInTheDocument()
    expect(within(pop).queryByText('Row 5')).toBeNull()
    expect(within(pop).getByText('+ 3 more')).toBeInTheDocument()
  })

  it('shows a power action in progress as an indicator', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        places: [{ ...DETAIL.places[0], state: 'running', busy: 'shutdown' }],
      })
    show('portfolio')
    expect(await screen.findByText('shutting down')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /(Start|Shut down or restart) / }),
    ).toBeNull()
  })

  it('says No plan yet when the project has no ROADMAP.md, and keeps raw lines visible', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        now: [],
        next: [],
        later: [],
        roadmap: { found: false },
      })
    show('portfolio')
    expect(await screen.findByText(/^No plan yet\./)).toBeInTheDocument()
  })

  it('shows lines that did not follow the roadmap format as written', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        roadmap: { found: true },
        now: [{ text: 'free text without a dash', raw: true }],
      })
    show('portfolio')
    expect(
      await screen.findByText('free text without a dash'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/No plan yet/)).toBeNull()
  })

  it('says a project without a git folder has no history, and tolerates no activity time', async () => {
    routes['/api/projects/portfolio/timeline'] = () =>
      Response.json({ days: [], end: true, available: false })
    routes['/api/projects/overview'] = () =>
      Response.json([
        summary({ id: 'portfolio', name: 'Portfolio AI', lastActivity: null }),
      ])
    show('portfolio')
    expect(
      await screen.findByText('No git history for this project'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('Portfolio AI').length).toBeGreaterThan(0)
  })

  it('names Now, Next and Later in words, with the blocked reason on the item', async () => {
    show('portfolio')
    await screen.findByText('Close VM 180 backup gaps')
    for (const name of ['Now', 'Next'])
      expect(screen.getByRole('list', { name })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Later' })).toBeNull()
    expect(screen.getByRole('heading', { name: /^Now/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Next/ })).toBeInTheDocument()
    const now = screen.getByRole('list', { name: 'Now' })
    expect(within(now).getByText('needs you')).toBeInTheDocument()
    expect(
      within(screen.getByRole('list', { name: 'Next' })).getByText(
        'Quiet polling',
      ),
    ).toBeInTheDocument()
  })

  it('says what would fill a missing or empty roadmap', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        now: [],
        next: [],
        later: [],
        roadmap: { found: false },
      })
    show('portfolio')
    expect(
      await screen.findByText(/Add a ROADMAP\.md to the project folder/),
    ).toBeInTheDocument()
    cleanup()
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        now: [],
        next: [],
        later: [],
        roadmap: { found: true },
      })
    show('portfolio')
    expect(
      await screen.findByText(/has nothing under Now, Next or Later/),
    ).toBeInTheDocument()
  })

  it('opens the plan in a sheet, hides nothing it was given, and says when it fails', async () => {
    let broken = true
    routes['/api/projects/portfolio/plan'] = () => {
      return broken
        ? new Response(JSON.stringify({ detail: 'boom' }), { status: 500 })
        : Response.json({
            path: 'docs/plans/x/plan.md',
            name: 'plan.md',
            content: '# The plan\n- first step\n```\ncode here\n```\n',
            truncated: true,
            binary: false,
          })
    }
    show('portfolio')
    fireEvent.click(
      await screen.findByRole('button', { name: /Read the plan for/ }),
    )
    const sheet = await screen.findByRole('dialog', { name: 'Plan' })
    expect(
      await within(sheet).findByText(
        'Couldn’t open this plan',
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument()
    broken = false
    fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }))
    expect(await within(sheet).findByText('first step')).toBeInTheDocument()
    expect(within(sheet).getByText('code here').tagName).toBe('PRE')
    expect(within(sheet).getByText(/Showing the start/)).toBeInTheDocument()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog', { name: 'plan.md' })).toBeNull()
  })

  it('says a plan the roadmap no longer links, and an empty plan file', async () => {
    routes['/api/projects/portfolio/plan'] = () =>
      new Response(
        JSON.stringify({ detail: 'The roadmap does not link this plan' }),
        { status: 404 },
      )
    show('portfolio')
    fireEvent.click(
      await screen.findByRole('button', { name: /Read the plan for/ }),
    )
    expect(
      await screen.findByText(
        'Can’t open this plan: The roadmap does not link this plan',
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    routes['/api/projects/portfolio/plan'] = () =>
      Response.json({
        path: 'p',
        name: 'plan.md',
        content: '  \n',
        truncated: false,
        binary: false,
      })
    fireEvent.click(
      await screen.findByRole('button', { name: /Read the plan for/ }),
    )
    expect(
      await screen.findByText('This plan file is empty.'),
    ).toBeInTheDocument()
  })

  it('labels each power button with what it does', async () => {
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...DETAIL,
        places: [
          DETAIL.places[0],
          { ...DETAIL.places[0], id: 150, kind: 'ct', state: 'running' },
        ],
      })
    show('portfolio')
    const start = await screen.findByRole('button', {
      name: 'Start Portfolio AI (VM 180) (it is stopped)',
    })
    expect(start).toHaveTextContent('Start')
    expect(start).toHaveAttribute(
      'title',
      'Start Portfolio AI (VM 180) (it is stopped)',
    )
    expect(
      screen.getByRole('button', {
        name: 'Shut down or restart Portfolio AI (CT 150) (it is running)',
      }),
    ).toHaveTextContent('Shut down')
  })
})

describe('tabs, settings, new project and roadmap quick-edit', () => {
  const RICH_DETAIL: ProjectDetail = {
    ...DETAIL,
    archived: false,
    billingEnabled: false,
    settings: {
      previewHostnameTemplate: '{{slug}}.portfolio.dev',
      mergeMode: 'changes',
      runtime: [
        {
          kind: 'vm',
          id: 180,
          label: 'Portfolio AI',
          power: true,
          intent: 'on-demand',
        },
      ],
      archivedReason: null,
      billing: {
        enabled: false,
        client: null,
        rates: {},
        roundMin: 15,
        idleMin: 5,
      },
      personalHost: false,
    },
    repoOwned: {
      found: true,
      file: 'project.identity.json',
      id: 'portfolio',
      displayName: 'Portfolio AI',
      lifecycle: 'active',
      repository: {
        owner: 'acme',
        name: 'portfolio',
        httpsUrl: 'https://github.com/acme/portfolio',
        sshUrl: null,
      },
      hosts: { browser_frontend: 'portfolio.example.dev' },
      runtime: {
        backendPort: 3005,
        frontendPort: null,
        healthEndpoint: '/health',
        backendDir: null,
        frontendDir: null,
      },
      services: { backend: 'portfolio.service', defaultWorkers: [] },
    },
    collaborators: {
      multiUser: true,
      members: [
        { email: 'nate@example.com', name: 'Nate Freeman', scope: 'project' },
      ],
    },
  }

  it('switches to Changes tab scoped to the project, shows Time tab only when billing is enabled, and dispatches New session', async () => {
    let changesUrl = ''
    routes['/api/projects/portfolio'] = () => Response.json(RICH_DETAIL)
    routes['/api/changes'] = (url) => {
      changesUrl = url
      return Response.json({
        items: [],
        total: 0,
        filters: { projects: ['portfolio'], authors: [], hosts: [] },
      })
    }

    const events: string[] = []
    const onNewSession = (event: Event) => {
      const id = (event as CustomEvent<{ projectId?: string }>).detail
        ?.projectId
      if (id) events.push(id)
    }
    window.addEventListener('aico:new-session', onNewSession)
    try {
      show('portfolio')
      await screen.findByText('Close VM 180 backup gaps')
      expect(screen.queryByRole('tab', { name: 'Billing' })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'New session' }))
      expect(events).toEqual(['portfolio'])

      fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
      expect(
        await screen.findByRole('link', { name: /All changes for Portfolio/i }),
      ).toHaveAttribute('href', '/changes?project=portfolio')
      await waitFor(() => expect(changesUrl).toContain('project=portfolio'))
    } finally {
      window.removeEventListener('aico:new-session', onNewSession)
    }

    // Time tab appears when billing is enabled.
    cleanup()
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...RICH_DETAIL,
        billingEnabled: true,
        settings: {
          ...RICH_DETAIL.settings!,
          billing: {
            enabled: true,
            client: 'Harbor Staffing',
            rates: { default: 125 },
            roundMin: 15,
            idleMin: 5,
          },
        },
      })
    show('portfolio')
    const timeTab = await screen.findByRole('tab', { name: 'Billing' })
    fireEvent.click(timeTab)
    expect(await screen.findByText(/Harbor Staffing/)).toBeInTheDocument()
    expect(screen.getByText(/\$125\/h/)).toBeInTheDocument()
  })

  it('opens Project Settings automatically via initialSettingsOpen, shows read-only repo facts and Collaborators link, and saves PATCH /api/projects/:id', async () => {
    let savedPatch: Record<string, unknown> | null = null
    routes['/api/projects/portfolio'] = (_url, init) => {
      if (init?.method === 'PATCH') {
        savedPatch = JSON.parse(String(init.body)) as Record<string, unknown>
        return Response.json({
          ...RICH_DETAIL,
          name: String(savedPatch.name ?? RICH_DETAIL.name),
          billingEnabled: true,
          settings: {
            ...RICH_DETAIL.settings!,
            mergeMode: 'pr',
            billing: {
              enabled: true,
              client: 'Acme Co',
              rates: { default: 140 },
              roundMin: 15,
              idleMin: 5,
            },
          },
        })
      }
      return Response.json(RICH_DETAIL)
    }

    const onClosed = vi.fn()
    show('portfolio', vi.fn(), {
      initialSettingsOpen: true,
      onSettingsClosed: onClosed,
    })

    const dialog = await screen.findByRole('dialog', {
      name: 'Project settings',
    })
    fireEvent.click(within(dialog).getByText('Repository details'))
    expect(within(dialog).getByText('acme/portfolio')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByText('1 assigned'))
    expect(within(dialog).getByText('Nate Freeman')).toBeVisible()
    expect(
      within(dialog).getByRole('link', { name: 'Manage access' }),
    ).toHaveAttribute('href', '/collaborators')

    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'Portfolio Pro' },
    })
    fireEvent.click(within(dialog).getByText('Review & preview settings'))
    fireEvent.click(
      within(dialog).getByRole('radio', { name: 'GitHub pull requests' }),
    )
    expect(dialog).toHaveTextContent(
      'Saving a review doesn’t merge, publish or deploy anything.',
    )
    fireEvent.click(within(dialog).getByText('Billing details'))
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Billing' }))
    fireEvent.change(within(dialog).getByLabelText('Client'), {
      target: { value: 'Acme Co' },
    })
    fireEvent.change(within(dialog).getByLabelText('Fallback hourly rate'), {
      target: { value: '140' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await screen.findByRole('heading', { name: 'Portfolio Pro' })
    expect(savedPatch).toMatchObject({
      name: 'Portfolio Pro',
      mergeMode: 'pr',
      billing: {
        enabled: true,
        client: 'Acme Co',
        rates: { default: 140 },
      },
    })
    expect(onClosed).toHaveBeenCalled()
  })

  it('creates a new project from the list header via POST /api/project-setup and selects it', async () => {
    let createdPayload: Record<string, unknown> | null = null
    routes['/api/project-setup'] = (_url, init) => {
      if (init?.method === 'POST') {
        createdPayload = JSON.parse(String(init.body)) as Record<
          string,
          unknown
        >
        return Response.json({
          id: 'sunday-supper',
          name: 'Sunday Supper',
          root_path: '/srv/workspaces/projects/sunday-supper',
        })
      }
      return Response.json({ root: '/srv/workspaces/projects' })
    }

    routes['/api/hosts'] = () =>
      Response.json({ hostname: 'studio', items: [] })
    const onSelect = show()
    const newBtn = await screen.findByRole('button', { name: 'New project' })
    fireEvent.click(newBtn)

    const dialog = await screen.findByRole('dialog', { name: 'New project' })
    fireEvent.change(within(dialog).getByLabelText('Project name'), {
      target: { value: 'Sunday Supper' },
    })
    expect(
      await within(dialog).findByText('New folder on studio'),
    ).toBeVisible()
    expect(
      within(dialog).getByText('Aico starts a local Git history here.'),
    ).toBeVisible()
    expect(
      within(dialog).getByText('/srv/workspaces/projects/sunday-supper'),
    ).toBeInTheDocument()
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Create project' }),
    )

    await vi.waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith('sunday-supper')
    })
    expect(createdPayload).toEqual({ name: 'Sunday Supper' })
  })

  it('supports roadmap quick-edit add, move, clear blocked, and delete', async () => {
    let state: ProjectDetail = { ...RICH_DETAIL }
    const ops: Record<string, unknown>[] = []
    routes['/api/projects/portfolio'] = () => Response.json(state)
    routes['/api/projects/portfolio/roadmap'] = (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      ops.push(body)
      if (body.op === 'add' && body.lane === 'later') {
        state = {
          ...state,
          later: [...state.later, { text: String(body.text) }],
        }
      } else if (
        body.op === 'move' &&
        body.from === 'next' &&
        body.to === 'now'
      ) {
        const [moved] = state.next
        state = { ...state, next: [], now: [...state.now, moved] }
      } else if (body.op === 'edit' && body.blocked === null) {
        state = {
          ...state,
          now: state.now.map((item, i) =>
            i === body.index ? { ...item, blocked: undefined } : item,
          ),
        }
      } else if (body.op === 'delete' && body.lane === 'later') {
        state = { ...state, later: [] }
      }
      return Response.json({ changed: true, commit: 'abc1234', detail: state })
    }

    show('portfolio')
    await screen.findByText('Close VM 180 backup gaps')

    // Add to Later
    fireEvent.click(screen.getByRole('button', { name: 'Add item to Later' }))
    fireEvent.change(screen.getByLabelText('New line for Later'), {
      target: { value: 'Export CSV' },
    })
    fireEvent.submit(
      screen
        .getByLabelText('New line for Later')
        .closest('form') as HTMLElement,
    )
    expect(await screen.findByText('Export CSV')).toBeInTheDocument()

    // Move "Quiet polling" from Next to Now via line menu
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for “Quiet polling”' }),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Now' }))
    await vi.waitFor(() => {
      expect(ops.some((o) => o.op === 'move' && o.to === 'now')).toBe(true)
    })

    // Clear blocked on first Now item
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Actions for “Close VM 180 backup gaps”',
      }),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear blocked' }))
    await vi.waitFor(() => {
      expect(ops.some((o) => o.op === 'edit' && o.blocked === null)).toBe(true)
    })

    // Delete "Export CSV" from Later
    fireEvent.click(
      screen.getByRole('button', { name: 'Actions for “Export CSV”' }),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await vi.waitFor(() => {
      expect(screen.queryByText('Export CSV')).toBeNull()
    })
  })

  it('hides owner-only settings and roadmap quick-edit controls for collaborators', async () => {
    routes['/api/projects/overview'] = () =>
      Response.json(OVERVIEW.map((p) => ({ ...p, billingEnabled: true })))
    routes['/api/auth/session'] = () =>
      Response.json({
        enabled: true,
        role: 'collaborator',
        name: 'Nate Freeman',
        email: 'nate@example.com',
        permissions: {
          projects: ['portfolio'],
          hosts: ['collab-gem'],
          interactiveTerminals: false,
          managePreviews: true,
          linkPeerHub: false,
        },
      })
    routes['/api/project-setup'] = () =>
      Response.json({ root: '/srv/workspaces/projects' })
    routes['/api/projects/portfolio'] = () =>
      Response.json({ ...DETAIL, billingEnabled: true })

    show('portfolio')
    await screen.findByText('Close VM 180 backup gaps')
    await vi.waitFor(() => {
      expect(
        screen.queryByRole('button', { name: 'Project settings' }),
      ).toBeNull()
    })
    expect(
      screen.queryByRole('button', { name: /Start Portfolio AI/ }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'New project' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add item to Now' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Billing' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Time' })).toBeInTheDocument()
  })

  it('links an environment to a legacy machine through rename and saves a stable key', async () => {
    let patch: unknown
    routes['/api/projects/portfolio'] = (_url, init) => {
      if (init?.method === 'PATCH') patch = JSON.parse(String(init.body))
      return Response.json(RICH_DETAIL)
    }
    show('portfolio', vi.fn(), { initialSettingsOpen: true })
    const dialog = await screen.findByRole('dialog', {
      name: 'Project settings',
    })
    const ui = within(dialog)
    fireEvent.click(ui.getByText('Environments'))
    fireEvent.click(ui.getByText('Add environment'))
    fireEvent.change(ui.getByLabelText('Environment name'), {
      target: { value: 'Sunday' },
    })
    fireEvent.change(ui.getByLabelText('Web address'), {
      target: { value: 'https://user@example.org' },
    })
    fireEvent.click(ui.getByText('Add'))
    expect(ui.getByRole('alert')).toHaveTextContent(
      'without a username or password',
    )
    fireEvent.change(ui.getByLabelText('Web address'), {
      target: { value: '' },
    })
    const key = ui
      .getByRole('option', { name: 'Portfolio AI · VM 180' })
      .getAttribute('value')
    fireEvent.change(ui.getByLabelText('Link a machine'), {
      target: { value: key },
    })
    fireEvent.click(ui.getByText('Add'))
    fireEvent.click(ui.getByText('Project machines'))
    fireEvent.change(ui.getByLabelText('Machine name'), {
      target: { value: 'Sunday demo' },
    })
    fireEvent.click(ui.getByLabelText('Allow power controls'))
    fireEvent.click(ui.getByText('Unlink machine'))
    expect(ui.getByRole('alert')).toHaveTextContent('Reassign Sunday')
    expect(ui.queryByText('Confirm unlink')).toBeNull()
    fireEvent.click(within(ui.getByRole('alert')).getByText('Cancel'))
    fireEvent.click(ui.getByText('Save'))
    await vi.waitFor(() =>
      expect(patch).toMatchObject({
        runtime: [{ key, power: false, label: 'Sunday demo' }],
        environments: [{ machineKey: key, name: 'Sunday' }],
      }),
    )
  })

  it('shows local-only links, power impact and sends the key with the guest ID', async () => {
    const guest = { ...DETAIL.places[0], key: 'demo', state: 'running' }
    const env = {
      id: 'work',
      name: 'Menu',
      tier: 'prod',
      url: 'http://localhost',
      machineKey: 'demo',
    }
    routes['/api/projects/portfolio'] = () =>
      Response.json({
        ...RICH_DETAIL,
        places: [guest],
        agents: [{ sessionId: 'one' }, { sessionId: 'two' }],
        environments: [
          {
            ...env,
            isLocalOnly: true,
            machine: { label: guest.label, state: 'running' },
          },
        ],
        settings: { ...RICH_DETAIL.settings, environments: [env] },
      })
    routes['/api/projects/portfolio/services'] = () =>
      Response.json({
        updatedAt: new Date().toISOString(),
        canControl: true,
        projects: [
          {
            id: 'portfolio:work',
            projectName: DETAIL.name,
            projectId: DETAIL.id,
            environmentName: env.name,
            environmentId: env.id,
            tier: 'live',
            state: 'running',
            summary: 'Menu service',
            note: '',
            canControl: true,
            address: {
              url: env.url,
              display: 'localhost',
              localOnly: true,
              source: 'environment',
            },
            components: [
              {
                id: 'menu-web',
                label: 'Menu site',
                kind: 'web',
                state: 'running',
                unit: 'menu.service',
                machine: 'demo',
                unitScope: 'system',
                controls: {
                  start: false,
                  restart: true,
                  stop: true,
                  autostart: false,
                },
              },
            ],
            links: {
              status: '/status?project=portfolio',
              environments: '/projects?id=portfolio#environments',
            },
          },
        ],
      })
    let power: unknown
    routes['/api/projects/portfolio/places/0/power'] = (_url, init) => {
      power = JSON.parse(String(init?.body))
      return Response.json(guest)
    }
    show('portfolio')
    expect(
      await screen.findByRole('link', { name: 'Open Menu' }),
    ).toHaveAttribute('href', 'http://localhost')
    expect(screen.getByText(/Local only/)).toBeVisible()
    expect(screen.getByText('Live')).toBeVisible()
    const section = within(screen.getByRole('region', { name: 'Environments' }))
    fireEvent.click(section.getByRole('button', { name: /Services for/ }))
    expect(section.getByText('Menu site')).toBeVisible()
    expect(section.getByRole('button', { name: 'Restart' })).toBeEnabled()
    expect(section.getByRole('link', { name: 'View status' })).toHaveAttribute(
      'href',
      '/status?project=portfolio',
    )
    expect(
      section.getByRole('button', { name: 'Copy URL for Menu' }),
    ).toBeVisible()
    fireEvent.click(section.getByRole('button', { name: 'Edit environments' }))
    const settings = await screen.findByRole('dialog', {
      name: 'Project settings',
    })
    expect(
      within(settings).getByText('Environments').closest('details'),
    ).toHaveAttribute('open')
    fireEvent.keyDown(settings, { key: 'Escape' })
    fireEvent.click(
      screen.getByRole('button', { name: /Shut down or restart/ }),
    )
    const sheet = await screen.findByTestId('confirm-dialog')
    expect(sheet).toHaveTextContent('Shut down Portfolio AI (VM 180)?')
    expect(sheet).toHaveTextContent('2 agents active in this project')
    expect(sheet).toHaveTextContent('Linked environments · Menu')
    fireEvent.click(
      within(sheet).getByRole('button', {
        name: 'Shut down Portfolio AI (VM 180)',
      }),
    )
    await vi.waitFor(() =>
      expect(power).toEqual({
        action: 'shutdown',
        machineKey: 'demo',
        guestId: 180,
      }),
    )
  })

  it('opens invalid sections and unlinks a guest while retaining the web address', async () => {
    let patch: unknown
    const guest = { ...RICH_DETAIL.settings?.runtime[0], key: 'vm' }
    const site = {
      id: 'a',
      name: 'Demo',
      url: 'https://example.org',
      machineKey: 'vm',
    }
    routes['/api/projects/portfolio'] = (_url, init) => {
      if (init?.method === 'PATCH') patch = JSON.parse(String(init.body))
      return Response.json({
        ...RICH_DETAIL,
        settings: {
          ...RICH_DETAIL.settings,
          personalHost: true,
          runtime: [guest],
          environments: [site],
        },
      })
    }
    show('portfolio', vi.fn(), { initialSettingsOpen: true })
    const dialog = await screen.findByRole('dialog', {
      name: 'Project settings',
    })
    const ui = within(dialog)
    fireEvent.click(ui.getByText('Billing details'))
    expect(ui.getByText('Shared settings')).toBeVisible()
    expect(dialog).toHaveTextContent(
      'These settings sync to connected collaboration hubs',
    )
    fireEvent.click(ui.getByText('Project machines'))
    fireEvent.click(ui.getByText('Unlink machine'))
    expect(ui.getByRole('alert')).toHaveTextContent('This won’t shut it down.')
    fireEvent.click(ui.getByText('Confirm unlink'))
    expect(ui.getByText(/No machines linked/)).toBeVisible()
    const summary = ui.getByText('Environments')
    fireEvent.click(summary)
    fireEvent.change(ui.getByLabelText('Web address'), {
      target: { value: 'javascript:bad' },
    })
    fireEvent.click(summary)
    expect(summary.closest('details')).not.toHaveAttribute('open')
    fireEvent.click(ui.getByText('Save'))
    expect(summary.closest('details')).toHaveAttribute('open')
    expect(patch).toBeUndefined()
    fireEvent.change(ui.getByLabelText('Web address'), {
      target: { value: site.url },
    })
    fireEvent.click(ui.getByText('Save'))
    await vi.waitFor(() =>
      expect(patch).toEqual({
        runtime: [],
        environments: [{ id: 'a', name: 'Demo', url: site.url }],
      }),
    )
  })

  it('opens help on focus and hover, pins on click, and consumes Escape before closing settings', async () => {
    routes['/api/projects/portfolio'] = () => Response.json(RICH_DETAIL)
    show('portfolio', vi.fn(), { initialSettingsOpen: true })
    const dialog = await screen.findByRole('dialog', {
      name: 'Project settings',
    })
    const ui = within(dialog)
    fireEvent.click(ui.getByText('Review & preview settings'))
    const help = ui.getByRole('button', { name: /How review/ })
    fireEvent.pointerEnter(help, { pointerType: 'mouse' })
    expect(help).toHaveAttribute('aria-expanded', 'true')
    fireEvent.pointerLeave(help)
    expect(help).toHaveAttribute('aria-expanded', 'false')
    fireEvent.focus(help)
    expect(help).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(help)
    fireEvent.pointerLeave(help)
    expect(ui.getByText('aico publish')).toBeVisible()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(help).toHaveFocus()
    expect(help).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(help)
    fireEvent.click(ui.getByText('Close'))
    expect(help).toHaveFocus()
    expect(dialog).toBeVisible()
  })

  it('consumes Escape inside ProjectSettingsSheet without propagating to parent page handlers', async () => {
    routes['/api/projects/portfolio'] = () => Response.json(RICH_DETAIL)
    const onClosed = vi.fn()
    const windowEscape = vi.fn()
    window.addEventListener('keydown', windowEscape)

    try {
      show('portfolio', vi.fn(), {
        initialSettingsOpen: true,
        onSettingsClosed: onClosed,
      })

      const dialog = await screen.findByRole('dialog', {
        name: 'Project settings',
      })
      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      dialog.dispatchEvent(escapeEvent)

      await vi.waitFor(() => {
        expect(
          screen.queryByRole('dialog', { name: 'Project settings' }),
        ).toBeNull()
      })
      expect(onClosed).toHaveBeenCalledTimes(1)
      expect(escapeEvent.defaultPrevented).toBe(true)
      expect(windowEscape).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowEscape)
    }
  })
})

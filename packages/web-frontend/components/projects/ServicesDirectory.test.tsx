import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchServices,
  type ServiceComponent,
  type ServiceEntry,
} from '@/lib/api/services'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { ServicesDirectory } from './ServicesDirectory'

const controls = { start: false, stop: true, restart: true, autostart: true }
const readOnly = {
  start: false,
  stop: false,
  restart: false,
  autostart: false,
  reason: 'No managed unit is mapped.',
}
const web: ServiceComponent = {
  id: 'site',
  kind: 'web',
  label: 'Website',
  unit: 'site-web.service',
  machine: 'demo',
  unitScope: 'user',
  state: 'running',
  autostart: true,
  controls,
}
const worker: ServiceComponent = {
  ...web,
  id: 'work',
  kind: 'worker',
  label: 'Job worker',
  unit: 'demo-queue.service',
  unitScope: 'system',
  autostart: false,
}
const stopped: ServiceComponent = {
  ...worker,
  state: 'stopped',
  controls: { ...readOnly, reason: undefined, start: true, autostart: true },
}
const demo: ServiceEntry = {
  id: 'demo:live',
  projectId: 'demo',
  projectName: 'Demo site',
  tier: 'live',
  environmentName: 'Public',
  environmentId: 'live',
  state: 'running',
  summary: 'Website and background jobs',
  note: '',
  ports: [],
  components: [web, worker],
  canControl: true,
  address: {
    url: 'https://example.org/path',
    display: 'example.org/path',
    source: 'identity',
    localOnly: false,
  },
  machine: {
    id: 'demo',
    label: 'VM 180',
    kind: 'vm',
    guestId: 180,
    machineLink: '/machines?machine=demo',
    power: 'on',
  },
  links: {
    status: '/status?project=demo',
    machine: '/machines?machine=demo',
    project: '/projects?id=demo',
    environments: '/projects?id=demo#environments',
    routines: '/routines?project=demo',
    backups: '/backups?project=demo',
  },
}
const sunday: ServiceEntry = {
  ...demo,
  id: 'sunday:test',
  projectId: 'sunday',
  projectName: 'SeeYouSunday',
  tier: 'test',
  environmentName: 'Test',
  environmentId: 'test',
  address: {
    url: 'http://127.0.0.1:3040',
    display: '127.0.0.1:3040',
    localOnly: true,
    source: 'environment',
  },
  machine: {
    id: 'here',
    label: 'Workstation',
    kind: 'host',
    machineLink: '/machines?machine=here',
    power: 'on',
  },
  summary: 'Local build only',
  state: 'setup-needed',
  healthEndpoint: '/api/health',
  note: 'No managed service is configured.',
  links: {
    ...demo.links,
    project: '/projects?id=sunday',
    environments: '/projects?id=sunday#environments',
    machine: '/machines?machine=here',
  },
  components: [
    {
      id: 'app',
      kind: 'local',
      state: 'unknown',
      label: 'Web app',
      controls: readOnly,
    },
    {
      id: 'batch',
      kind: 'local',
      state: 'idle',
      label: 'Batch CLI',
      controls: readOnly,
    },
  ],
  canControl: false,
}
const noService: ServiceEntry = {
  ...demo,
  id: 'wiki',
  projectName: 'Project notes',
  projectId: 'wiki',
  state: 'none',
  tier: 'unspecified',
  environmentId: undefined,
  environmentName: undefined,
  address: undefined,
  components: [],
  summary: 'No managed service',
  canControl: false,
}
const posts: { url: string; body: unknown }[] = []
const reads: string[] = []
let rows: ServiceEntry[]
let collaborator: boolean
let failed: boolean
let refused: boolean
const copy = vi.fn(async () => {})
beforeEach(() => {
  rows = [demo]
  collaborator = false
  failed = false
  refused = false
  posts.length = 0
  reads.length = 0
  resetAuthSessionForTest()
  vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/session')
        return Response.json(
          collaborator
            ? { enabled: true, role: 'collaborator' }
            : { enabled: false },
        )
      const data = {
        projects: rows,
        updatedAt: '2026-12-11T19:25:00Z',
        stale: rows.some((r) => r.state === 'stale'),
        canControl: rows.some((r) => r.canControl),
        summary: { total: rows.length, counts: {} },
      }
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body)) })
        if (refused)
          return Response.json(
            { detail: 'No longer available.' },
            { status: 409 },
          )
        return Response.json({ ...data, message: 'Service change checked.' })
      }
      reads.push(url)
      return failed
        ? Response.json({ detail: 'Unavailable' }, { status: 503 })
        : Response.json(data)
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  resetAuthSessionForTest()
})

function show(...projects: ServiceEntry[]) {
  if (projects.length) rows = projects
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <ServicesDirectory />
    </QueryClientProvider>,
  )
}
async function expand() {
  fireEvent.click(await screen.findByRole('button', { name: /Services for/ }))
}
function expectReadOnly() {
  expect(
    screen.queryByRole('button', { name: /^(Start|Stop|Restart)$/ }),
  ).toBeNull()
  expect(screen.queryByRole('checkbox', { name: /Autostart/ })).toBeNull()
  expect(posts).toHaveLength(0)
}
describe('Services directory', () => {
  it('opens the project or its environment settings without leaving Services on desktop', async () => {
    const replace = vi.fn()
    vi.stubGlobal(
      'open',
      vi.fn(() => ({
        location: { pathname: 'blank', search: '', replace },
        focus: vi.fn(),
      })),
    )
    show(demo)
    await expand()
    fireEvent.click(screen.getByRole('link', { name: 'Open project' }))
    expect(replace).toHaveBeenLastCalledWith('/projects/window?id=demo')
    fireEvent.click(screen.getByRole('link', { name: 'Environment settings' }))
    expect(replace).toHaveBeenLastCalledWith(
      '/projects/window?id=demo&settings=1&section=environments#environments',
    )
  })

  it('preserves the project filter, fresh and all in a single API request', async () => {
    await fetchServices({ project: 'team/site', fresh: true, all: true })
    expect(reads).toEqual(['/api/services?project=team%2Fsite&fresh=1&all=1'])
  })
  it('searches names, environment, URL, unit, machine, summary and component, combines filters, clears them and includes inactive projects on demand', async () => {
    show(demo, sunday, noService)
    await screen.findByText('SeeYouSunday')
    expect(screen.queryByText('Project notes')).toBeNull()
    const search = screen.getByRole('searchbox')
    for (const value of [
      'Demo site',
      'public',
      'example.org',
      'DEMO-QUEUE',
      'VM 180',
      'background jobs',
      'Job worker',
    ]) {
      fireEvent.change(search, { target: { value } })
      expect(screen.getByText('Demo site')).toBeVisible()
      expect(screen.queryByText('SeeYouSunday')).toBeNull()
    }
    fireEvent.change(search, { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Environment'), {
      target: { value: 'test' },
    })
    expect(screen.queryByText('Demo site')).toBeNull()
    fireEvent.change(screen.getByLabelText('Service state'), {
      target: { value: 'running' },
    })
    expect(screen.getByText(/No projects match/)).toBeVisible()
    fireEvent.click(screen.getByText('Clear filters'))
    expect(screen.getAllByRole('article')).toHaveLength(2)
    fireEvent.click(screen.getByLabelText('Show all projects'))
    await screen.findByText('Project notes')
    expect(reads).toEqual(['/api/services', '/api/services?all=1'])
    expect(
      within(screen.getByRole('article', { name: 'Project notes' })).getByText(
        'No managed service',
      ),
    ).toBeVisible()
  })
  it('shows the Test address, local app and batch CLI separately with no controls', async () => {
    show(sunday)
    await expand()
    const row = within(screen.getByRole('article'))
    expect(row.getByText('Test')).toBeVisible()
    expect(row.getByText(/Local only · opens on this device/)).toBeVisible()
    expect(row.getByText('Setup needed')).toBeVisible()
    expect(row.getByText('Web app')).toBeVisible()
    expect(row.getByText('Batch CLI')).toBeVisible()
    expect(row.getByText(/api\/health/)).toBeVisible()
    expect(row.getByText('Set up')).toHaveAttribute(
      'href',
      '/projects?id=sunday&settings=1&section=environments#environments',
    )
    const link = row.getByRole('link', { name: 'Open Test' })
    expect(link).toHaveAttribute('href', sunday.address?.url)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    fireEvent.click(row.getByRole('button', { name: /Copy URL/ }))
    expect(await row.findByText('Copied')).toHaveAttribute(
      'aria-live',
      'polite',
    )
    expect(copy).toHaveBeenCalledWith(sunday.address?.url)
    expectReadOnly()
  })
  it.each(['http://localhost', 'http://[::1]:4000'])(
    'identifies %s as local',
    async (url) => {
      show({ ...demo, address: { ...demo.address!, url } })
      expect(await screen.findByText(/Local only/)).toBeVisible()
    },
  )
  it.each([undefined, 'javascript:alert(1)', 'https://user@example.org'])(
    'never creates a link from inherited ports or unsafe URL %s',
    async (url) => {
      show({
        ...demo,
        ports: [3040],
        address: url ? { ...demo.address!, url } : undefined,
        summary: 'Externally managed',
        note: 'This app is managed elsewhere.',
        components: [],
        canControl: false,
      })
      await expand()
      expect(screen.getByText(/managed elsewhere/)).toBeVisible()
      expect(screen.queryByText('Open ↗')).toBeNull()
      expect(screen.queryByText('Copy')).toBeNull()
      expectReadOnly()
    },
  )
  it('shows a partial outage, identifies the stopped worker and starts it alone', async () => {
    show({ ...demo, state: 'partial', components: [web, stopped] })
    fireEvent.click(await screen.findByText('Manage'))
    const [site, queue] = screen.getAllByRole('listitem')
    expect(site).toHaveTextContent('Running')
    expect(queue).toHaveTextContent('Stopped')
    fireEvent.click(within(queue).getByText('Start'))
    await screen.findByText('Service change checked.')
    expect(posts).toEqual([
      {
        url: '/api/services/demo/action',
        body: {
          machine: 'demo',
          unit: 'demo-queue.service',
          unitScope: 'system',
          action: 'start',
        },
      },
    ])
    expect(reads).toEqual(['/api/services', '/api/services'])
  })
  it.each(['Restart', 'Stop'])(
    'confirms a live %s with scope, restores focus on Escape, sends only the worker',
    async (verb) => {
      show()
      await expand()
      const trigger = within(screen.getAllByRole('listitem')[1]).getByText(verb)
      fireEvent.click(trigger)
      const dialog = await screen.findByRole('dialog')
      for (const text of [
        'Demo site',
        'Public',
        'Live',
        'Job worker',
        'demo-queue.service',
        'VM 180 stays on',
        'current live release',
      ])
        expect(dialog).toHaveTextContent(text)
      expect(within(dialog).getByText('Cancel')).toHaveFocus()
      const parent = vi.fn()
      window.addEventListener('keydown', parent)
      fireEvent.keyDown(dialog, { key: 'Escape' })
      window.removeEventListener('keydown', parent)
      expect(parent).not.toHaveBeenCalled()
      await waitFor(() => expect(trigger).toHaveFocus())
      expect(posts).toHaveLength(0)
      fireEvent.click(trigger)
      fireEvent.click(screen.getByText(`${verb} service`))
      await screen.findByText('Service change checked.')
      expect(posts).toEqual([
        {
          url: '/api/services/demo/action',
          body: {
            machine: 'demo',
            unit: 'demo-queue.service',
            unitScope: 'system',
            action: verb.toLowerCase(),
          },
        },
      ])
    },
  )
  it('confirms interruptions of a running non-live unit and allows cancellation', async () => {
    show({ ...demo, tier: 'dev', components: [worker] })
    await expand()
    fireEvent.click(screen.getByText('Stop'))
    fireEvent.click(screen.getByText('Cancel'))
    expect(posts).toHaveLength(0)
  })
  it('toggles autostart independently of running state', async () => {
    show()
    await expand()
    rows = [{ ...demo, components: [web, { ...worker, autostart: true }] }]
    fireEvent.click(screen.getByLabelText('Autostart Job worker'))
    await screen.findByText('Service change checked.')
    expect(screen.getByLabelText('Autostart Job worker')).toBeChecked()
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('Running')
    expect(posts).toEqual([
      {
        url: '/api/services/demo/autostart',
        body: {
          machine: 'demo',
          unit: 'demo-queue.service',
          unitScope: 'system',
          enabled: true,
        },
      },
    ])
  })
  it('starts one stopped unit directly and expands multiple choices without sending a group action', async () => {
    show({ ...demo, state: 'stopped', components: [stopped] })
    fireEvent.click(await screen.findByText('Start'))
    await screen.findByText('Service change checked.')
    expect(posts).toHaveLength(1)
    rows = [
      {
        ...demo,
        state: 'stopped',
        components: [
          stopped,
          { ...stopped, id: 'other', unit: 'other.service' },
        ],
      },
    ]
    fireEvent.click(screen.getByText('Refresh'))
    await waitFor(() => expect(reads.at(-1)).toBe('/api/services?fresh=1'))
    await waitFor(() => expect(screen.queryByText('Refreshing…')).toBeNull())
    fireEvent.click(screen.getByText('Start'))
    expect(screen.getAllByText('Start')).toHaveLength(2)
    expect(posts).toHaveLength(1)
  })
  it('keeps an off guest distinct from a listening forwarder and links to each owner page', async () => {
    show({
      ...demo,
      state: 'machine-off',
      machine: { ...demo.machine!, power: 'off' },
      note: 'A forwarding socket is listening, but the machine is off.',
      canControl: false,
      components: [
        {
          ...web,
          kind: 'socket',
          machine: 'here',
          state: 'listening',
          stateDetail: 'Listening on Workstation',
          controls: readOnly,
        },
        {
          ...worker,
          kind: 'schedule',
          unit: 'demo-backup.timer',
          state: 'machine-off',
          controls: readOnly,
        },
      ],
    })
    await expand()
    const row = within(screen.getByRole('article'))
    expect(row.getByText('Listening on Workstation')).toBeVisible()
    expect(row.queryByText('Failed')).toBeNull()
    expect(row.getAllByText('Machine off')).toHaveLength(2)
    for (const [label, href] of Object.entries({
      'View machine': demo.links.machine,
      Machine: demo.links.machine,
      'View status': demo.links.status,
      Routines: demo.links.routines,
      Backups: demo.links.backups,
      'Open project': demo.links.project,
    })) {
      expect(row.getByRole('link', { name: label })).toHaveAttribute(
        'href',
        href,
      )
    }
    expectReadOnly()
  })
  it('keeps an on-demand socket distinct from the idle process and unconfirmed units', async () => {
    show({
      ...demo,
      state: 'on-demand',
      canControl: false,
      components: [
        {
          ...web,
          kind: 'socket',
          unit: 'site.socket',
          state: 'listening',
          controls: readOnly,
        },
        { ...worker, state: 'idle', controls: readOnly },
        {
          id: 'optional',
          kind: 'supporting',
          label: 'Optional',
          state: 'unconfirmed',
          stateDetail: 'Declared · installation unconfirmed',
          controls: readOnly,
        },
      ],
    })
    await expand()
    const row = within(screen.getByRole('article'))
    for (const text of [
      'On demand',
      'Listening',
      'Idle',
      'Declared · installation unconfirmed',
      'Open ↗',
    ])
      expect(row.getByText(text)).toBeVisible()
    expectReadOnly()
  })
  it('reports refusal without retrying or claiming the service started', async () => {
    refused = true
    show({ ...demo, state: 'stopped', components: [stopped] })
    fireEvent.click(await screen.findByText('Start'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No longer available.',
    )
    expect(posts).toHaveLength(1)
    expect(
      within(screen.getByRole('article')).getByText('Stopped'),
    ).toBeVisible()
  })
  it('hides incomplete targets and respects each control flag even in a manageable project', async () => {
    show({
      ...demo,
      components: [
        { ...worker, unitScope: undefined },
        { ...web, controls: { ...controls, stop: false, restart: false } },
      ],
    })
    await expand()
    expect(
      screen.queryByRole('button', { name: /^(Start|Stop|Restart)$/ }),
    ).toBeNull()
    expect(screen.getByLabelText('Autostart Website')).toBeChecked()
    expect(screen.queryByLabelText('Autostart Job worker')).toBeNull()
  })
  it('shows an unmapped running service read-only with its reason', async () => {
    show({
      ...demo,
      projectName: 'Dadbot',
      canControl: false,
      components: [{ ...web, controls: readOnly }],
    })
    await expand()
    expect(screen.getByText('No managed unit is mapped.')).toBeVisible()
    expectReadOnly()
  })
  it('keeps Open, Copy and the project link available to collaborators while withholding owner controls', async () => {
    collaborator = true
    show({ ...demo, canControl: false })
    await expand()
    expect(screen.getByText('Open ↗')).toBeVisible()
    expect(screen.getByText('Copy')).toBeVisible()
    expect(screen.getByText('Open project')).toBeVisible()
    expect(screen.queryByText('Environment settings')).toBeNull()
    expectReadOnly()
  })
  it('distinguishes loading, failure, retry, stale reading and failed refresh', async () => {
    failed = true
    show()
    expect(screen.getByText('Loading services…')).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t load services',
    )
    expect(screen.queryByText(/No projects match/)).toBeNull()
    failed = false
    rows = [{ ...demo, state: 'stale' }]
    fireEvent.click(screen.getByText('Retry'))
    await expand()
    expect(screen.getByText(/Stale · Updated/)).toBeVisible()
    failed = true
    fireEvent.click(screen.getByText('Refresh'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t refresh',
    )
    expect(screen.getByText('Demo site')).toBeVisible()
    expectReadOnly()
  })
})

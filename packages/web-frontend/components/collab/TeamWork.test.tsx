import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  Head,
  RecordAction,
  RecordsSnapshot,
  SharedRecord,
} from '@/lib/api/project-records'
import { usePlanRecords } from '../projects/use-plan'
import { activeWork, TeamWork } from './TeamWork'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    status: 'ready',
    email: 'me@example.org',
    role: 'collaborator',
  }),
}))

const peerNote = {
  title: 'Map listing',
  body: 'Map planning',
  branch: 'map',
  files: ['web/maps/legend.ts'],
  source: 'team-work',
  status: 'active',
}

function work(id: string, author: string, data = peerNote): SharedRecord {
  return {
    kind: 'work',
    id,
    heads: [
      {
        version: `${id}-head`,
        at: 1797444000000,
        author,
        data,
        state: 'published',
        parents: [],
      },
    ],
  }
}

function snapshot(
  records: SharedRecord[] = [],
  overrides: Partial<RecordsSnapshot> = {},
): RecordsSnapshot {
  return {
    author: 'me',
    enabled: true,
    canEdit: true,
    state: 'published',
    detail: 'Up to date.',
    lastSyncAt: 1797444000000,
    pending: 0,
    records,
    ...overrides,
  }
}

function fixture(
  initial = snapshot([work('one', 'nate')]),
  topic = 'Home page design',
) {
  const snapshots: Record<string, RecordsSnapshot> = {
    site: initial,
    other: snapshot([
      work('other', 'lee', { ...peerNote, title: 'Other project' }),
    ]),
  }
  const get = vi.fn((project: string) => Response.json(snapshots[project]))
  const save = vi.fn((_project: string, _action: RecordAction) =>
    Response.json(initial),
  )
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const project = /^\/api\/projects\/([^/]+)\/records$/.exec(url)?.[1]
    if (!project) throw new Error('Unexpected request')
    return init?.body
      ? save(project, JSON.parse(String(init.body)))
      : get(project)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  function Activity({ project }: { project: string }) {
    const records = usePlanRecords(project)
    return (
      <TeamWork
        project={project}
        topic={topic}
        records={records}
        work={activeWork(records.snapshot?.records ?? [])}
      />
    )
  }
  const view = (project: string) => (
    <QueryClientProvider client={client}>
      <Activity key={project} project={project} />
    </QueryClientProvider>
  )
  const { rerender } = render(view('site'))
  return {
    get,
    save,
    fetch,
    showProject: (project: string) => rerender(view(project)),
    snapshots,
  }
}

afterEach(() => {
  onlineManager.setOnline(true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

it('reads work across topics without starting sync or showing another project’s work', async () => {
  const { get, save, showProject } = fixture()
  expect(await screen.findByText('Map listing')).toBeVisible()
  expect(screen.getByText(/nate · Map planning/)).toBeVisible()
  expect(screen.getByText(/^Last sync/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'Shared records' })).toHaveAttribute(
    'href',
    '/projects?id=site&tab=shared',
  )
  showProject('other')
  expect(await screen.findByText('Other project')).toBeVisible()
  expect(screen.queryByText('Map listing')).toBeNull()
  expect(get.mock.calls).toEqual([['site'], ['other']])
  expect(save).not.toHaveBeenCalled()
})

it('warns for same branch and overlapping folder segments and starts signed work for the selected topic', async () => {
  const { save } = fixture()
  await screen.findByText('Map listing')
  change('Work title', 'Map interactions')
  change('Branch', 'map')
  change('Repository paths', 'web/maps-old/index.ts')
  expect(screen.getByText('Same branch as nate')).toBeVisible()
  expect(screen.queryByText('Overlapping paths with nate')).toBeNull()
  change('Repository paths', 'web/maps')
  expect(screen.getByText('Overlapping paths with nate')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Start overlapping work' }),
  ).toBeVisible()
  change(
    'Repository paths',
    'web/maps/index.ts\nweb/maps/index.ts\nweb/home.ts',
  )
  expect(screen.queryByText('Overlapping paths with nate')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Start work' }))
  await waitFor(() =>
    expect(screen.getByLabelText('Work title')).toHaveValue(''),
  )
  expect(save).toHaveBeenCalledExactlyOnceWith('site', {
    action: 'save',
    kind: 'work',
    id: expect.any(String),
    data: {
      title: 'Map interactions',
      body: 'Home page design',
      branch: 'map',
      files: ['web/maps/index.ts', 'web/home.ts'],
      source: 'team-work',
      status: 'active',
    },
  })
})

it('shows conflicted versions by author and finishes only your active work with its current parent', async () => {
  const own = work('own', 'me', { ...peerNote, title: 'My work' })
  const conflict = work('conflict', 'nate', { ...peerNote, title: 'Version A' })
  conflict.heads.push({
    ...conflict.heads[0],
    author: 'me',
    version: 'second',
    data: { ...peerNote, title: 'Version B' },
  } satisfies Head)
  const { save } = fixture(snapshot([own, conflict]))
  const list = await screen.findByRole('list', { name: 'Active work' })
  expect(within(list).getByText('Version A')).toBeVisible()
  expect(within(list).getByText('Version B')).toBeVisible()
  expect(within(list).getAllByText(/Conflicting versions/)).toHaveLength(2)
  expect(within(list).getAllByRole('button', { name: /^Finish/ })).toHaveLength(
    1,
  )
  save.mockReturnValueOnce(Response.json(snapshot([conflict])))
  fireEvent.click(within(list).getByRole('button', { name: 'Finish My work' }))
  await waitFor(() => expect(within(list).queryByText('My work')).toBeNull())
  expect(save).toHaveBeenCalledExactlyOnceWith('site', {
    action: 'save',
    kind: 'work',
    id: 'own',
    parents: ['own-head'],
    data: { ...peerNote, title: 'My work', status: 'done' },
  })
})

it('shows that work is local while offline and honors read-only access', async () => {
  onlineManager.setOnline(false)
  const { save } = fixture(snapshot([work('one', 'nate')], { canEdit: false }))
  expect(
    await screen.findByText('Offline · showing work saved on this device.'),
  ).toBeVisible()
  expect(await screen.findByText('Read only')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Start work' })).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('does not show cached work after the project withdraws access', async () => {
  const { get } = fixture()
  expect(await screen.findByText('Map listing')).toBeVisible()
  get.mockReturnValueOnce(Response.json({}, { status: 403 }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Couldn’t load shared work.',
  )
  expect(screen.queryByText('Map listing')).toBeNull()
})

it.each([409, 422, 503])(
  'preserves the draft and create ID on HTTP %i and defaults to General without a topic',
  async (status) => {
    const { save } = fixture(snapshot(), '')
    save.mockReturnValueOnce(
      Response.json({ detail: 'Save failed.' }, { status }),
    )
    await screen.findByLabelText('Work title')
    change('Work title', 'Fresh work')
    change('Repository paths', '../private')
    expect(screen.getByRole('button', { name: 'Start work' })).toBeDisabled()
    change('Repository paths', 'src/index.ts')
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Save failed.')
    expect(screen.getByLabelText('Work title')).toHaveValue('Fresh work')
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1])
    expect(save.mock.calls[0]?.[1]).toMatchObject({ data: { body: 'General' } })
    await waitFor(() =>
      expect(screen.getByLabelText('Work title')).toHaveValue(''),
    )
  },
)

it('keeps committed work separate from project deployment evidence and distinguishes verified site changes from components', async () => {
  const commit = 'a'.repeat(40)
  const note = { ...peerNote, status: 'done', commit, deployment: 'verified' }
  const done = work('one', 'nate', note)
  const at = 1797444000000
  const { get } = fixture(
    snapshot([done], {
      deliveries: [
        { at, target: 'review', status: 'conflict', revision: 'b'.repeat(40) },
        { at, target: 'review', status: 'verified', revision: 'c'.repeat(40) },
        {
          at,
          target: 'review',
          status: 'verified',
          component: 'schema',
          revision: commit,
        },
      ],
    }),
  )
  const list = await screen.findByRole('list', { name: 'Deployments' })
  expect(within(list).getByText('Conflict')).toBeVisible()
  expect(within(list).getAllByText('Review · site')).toHaveLength(2)
  expect(within(list).getByText('Review · schema')).toBeVisible()
  expect(screen.getByText('No active work in this project.')).toBeVisible()
  fireEvent.click(screen.getByText('Commits without a matching deployment (1)'))
  expect(screen.getByText('aaaaaaaaaaaa · map')).toBeVisible()
  get.mockReturnValueOnce(
    Response.json(
      snapshot([done], {
        deliveries: [
          {
            at,
            target: 'review',
            status: 'verified',
            guestRevision: commit,
            revision: 'b'.repeat(40),
            recovery: 'Rollback available',
          },
        ],
      }),
    ),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Rollback available')).toBeVisible()
  expect(screen.queryByText(/Commits without/)).toBeNull()
  expect(screen.queryByText('Conflict')).toBeNull()
})

it('marks included commits from a combined verified site build, and says when the hub is unavailable', async () => {
  const included = 'f'.repeat(40)
  const done = work('guest', 'collaborator', {
    ...peerNote,
    status: 'done',
    ...{ commit: included },
  })
  const { get } = fixture(snapshot([done], { deliveryUnavailable: true }))
  expect(
    await screen.findByText('Couldn’t reach the hub to check deployments.'),
  ).toBeVisible()
  expect(screen.getByText('Reported commits (1)')).toBeVisible()
  get.mockReturnValueOnce(
    Response.json(
      snapshot([done], {
        deliveries: [
          {
            target: 'review',
            status: 'verified',
            at: 1797444000000,
            revision: 'a'.repeat(40),
            includedRevisions: [included],
          },
        ],
      }),
    ),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Verified')).toBeVisible()
  expect(screen.queryByText(/Reported commits|Commits without/)).toBeNull()
})

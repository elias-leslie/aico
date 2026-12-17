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
import { TeamWork } from './TeamWork'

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
  const view = (project: string) => (
    <QueryClientProvider client={client}>
      <TeamWork project={project} topic={topic} />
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

const open = () => fireEvent.click(screen.getByRole('button', { name: 'Work' }))
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

it('loads only on open and reads work across topics without starting sync or showing another project’s work', async () => {
  const { get, save, showProject } = fixture()
  expect(get).not.toHaveBeenCalled()
  open()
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
  open()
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
  open()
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

it('shows that work is local while offline, honors read-only access, and keeps focus on close', async () => {
  onlineManager.setOnline(false)
  const { save } = fixture(snapshot([work('one', 'nate')], { canEdit: false }))
  open()
  expect(
    await screen.findByText('Offline · showing work saved on this device.'),
  ).toBeVisible()
  expect(await screen.findByText('Read only')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Start work' })).toBeNull()
  expect(save).not.toHaveBeenCalled()
  const close = screen.getByRole('button', { name: 'Close shared work' })
  fireEvent.click(close)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Work' })).toHaveFocus(),
  )
})

it('does not show cached work after the project withdraws access', async () => {
  const { get } = fixture()
  open()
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
    open()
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

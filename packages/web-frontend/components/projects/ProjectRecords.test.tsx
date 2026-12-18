import { planData } from '@aico/shared/project-plan'
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  Head,
  RecordAction,
  RecordsSnapshot,
  SharedRecord,
} from '@/lib/api/project-records'
import ProjectRecords from './ProjectRecords'

const note = {
  title: 'Map labels',
  body: 'Check the narrow layout.',
  files: ['map.ts'],
  assignee: 'Lee',
}
const workflow = {
  title: 'Join a group',
  summary: 'Find your area',
  questions: ['Which city?'],
  steps: [{ title: 'Open the map', detail: 'Choose a pin.', branches: [] }],
}
const milestone = {
  title: 'Launch',
  target: '2027-02-03',
  done: false,
  confirmed: true,
}
function head(
  version: string,
  data: Head['data'] = note,
  author = 'lee',
): Head {
  return { version, at: 1000, author, data, state: 'published', parents: [] }
}
const record: SharedRecord = {
  id: 'doc',
  kind: 'handoff',
  heads: [head('one')],
}
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))

function show(overrides: Partial<RecordsSnapshot> = {}, owner = true) {
  const snapshot: RecordsSnapshot = {
    enabled: true,
    canEdit: true,
    author: 'lee',
    canReview: true,
    state: 'published',
    detail: 'Up to date.',
    lastSyncAt: 0,
    pending: 0,
    records: [record],
    ...overrides,
  }
  const actions: RecordAction[] = []
  const read = vi.fn(async () => Response.json(snapshot))
  const submit = vi
    .fn<(action: RecordAction) => Response>()
    .mockImplementation(() => Response.json(snapshot))
  const sync = vi
    .fn<() => Promise<Response>>()
    .mockImplementation(async () => Response.json(snapshot))
  const sources: Record<string, unknown> = {}
  const project = '/api/projects/atlas'
  const requests: string[] = []
  vi.stubGlobal('fetch', async (url: string, opts?: RequestInit) => {
    if (url !== `${project}/records`)
      return Response.json(sources[url.replace(`${project}/`, '')] ?? {}, {
        status: sources[url.replace(`${project}/`, '')] ? 200 : 404,
      })
    requests.push(opts?.method ?? 'GET')
    if (!opts?.body) return read()
    const action: RecordAction = JSON.parse(String(opts.body))
    actions.push(action)
    return action.action === 'sync' ? sync() : submit(action)
  })
  const client = new QueryClient()
  const openPlan = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <ProjectRecords
        project="atlas"
        viewer="lee@example.org"
        owner={owner}
        openPlan={openPlan}
      />
    </QueryClientProvider>,
  )
  return { snapshot, actions, read, sync, submit, sources, requests, openPlan }
}
afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([403, 409, 'offline'])(
  'reads the local snapshot once after sync fails (%s), even with pending records',
  async (failure) => {
    const { sync, requests, snapshot } = show({ pending: 1 })
    sync.mockImplementation(async () => {
      snapshot.detail = 'Local copy.'
      if (failure === 'offline') throw new TypeError('Failed to fetch')
      return Response.json({}, { status: Number(failure) })
    })
    expect(await screen.findByText('Local copy.')).toBeVisible()
    expect(screen.getByText(note.title)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(requests).toEqual(['GET', 'POST', 'GET'])
  },
)

it.each(['before', 'after'])(
  'opens offline %s the offline event reaches React Query and syncs once per reconnect',
  async (when) => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    if (when === 'after') onlineManager.setOnline(false)
    const { requests, actions, snapshot } = show()
    expect(await screen.findByText(note.title)).toBeVisible()
    expect(requests).toEqual(['GET'])
    online.mockReturnValue(true)
    snapshot.detail = 'Reconnected.'
    fireEvent(window, new Event('online'))
    expect(await screen.findByText(snapshot.detail)).toBeVisible()
    snapshot.detail = 'Back again.'
    fireEvent(window, new Event('offline'))
    fireEvent(window, new Event('online'))
    expect(await screen.findByText(snapshot.detail)).toBeVisible()
    expect(actions).toEqual([{ action: 'sync' }, { action: 'sync' }])
    expect(requests).toEqual(['GET', 'POST', 'POST'])
  },
)

it('hides stale records when sync is denied and the fallback read fails', async () => {
  const { read, sync, requests } = show()
  sync.mockResolvedValueOnce(Response.json({}, { status: 403 }))
  read.mockRejectedValueOnce(new TypeError('Offline'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load')
  expect(screen.queryByText(note.title)).toBeNull()
  expect(requests).toEqual(['GET', 'POST', 'GET'])
})

it('shows cached data during exchange, syncs on reconnect and respects read-only and disabled projects', async () => {
  const { sync, snapshot, actions } = show({ canEdit: false })
  let finish!: (res: Response) => void
  sync.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  expect(await screen.findByText(note.title)).toBeVisible()
  expect(screen.getByText(/Read only/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'New record' })).toBeNull()
  fireEvent.click(screen.getByText(note.title))
  expect(await screen.findByText(note.body)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  finish(Response.json(snapshot))
  await screen.findByRole('button', { name: 'Sync' })
  snapshot.enabled = false
  snapshot.state = 'off'
  snapshot.detail = 'Project sharing is off.'
  act(() => {
    onlineManager.setOnline(false)
    onlineManager.setOnline(true)
  })
  expect(await screen.findByText(snapshot.detail)).toBeVisible()
  expect(screen.queryByText(note.title)).toBeNull()
  click('Refresh')
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled(),
  )
  expect(actions).toEqual([{ action: 'sync' }, { action: 'sync' }])
})

it('keeps one id and the form on rejection, then refreshes a pending save', async () => {
  const { submit, actions, snapshot } = show({ canReview: false }, false)
  await screen.findByText(note.title)
  expect(screen.queryByRole('button', { name: 'Share a copy' })).toBeNull()
  click('New record')
  expect(screen.queryByRole('button', { name: 'Milestone' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  click('Handoff')
  change('Title', 'Beta')
  change('Details', 'Ready')
  fireEvent.click(screen.getByText(/People, status/))
  change('Dependencies', 'Access\n DNS \n')
  change('Time zone', 'UTC')
  submit.mockReturnValueOnce(
    Response.json({ detail: 'Check the branch.' }, { status: 422 }),
  )
  click('Save')
  await screen.findByText('Check the branch.')
  expect(screen.getByLabelText('Title')).toHaveValue('Beta')
  submit.mockReturnValueOnce(
    Response.json({ ...snapshot, pending: 1, state: 'saved' }),
  )
  click('Save')
  await screen.findByText(note.title)
  const save = {
    action: 'save',
    kind: 'handoff',
    id: expect.any(String),
    parents: [],
    data: {
      title: 'Beta',
      body: 'Ready',
      dependencies: ['Access', 'DNS'],
      timeZone: 'UTC',
    },
  }
  expect(actions).toEqual([{ action: 'sync' }, save, save, { action: 'sync' }])
  expect(actions[1]).toEqual(actions[2])
})

it('resolves against every current version including a deletion and excludes history', async () => {
  const { submit } = show({
    state: 'conflict',
    records: [
      {
        ...record,
        heads: [head('b'), head('a', null, 'sam')],
        history: [head('past', { title: 'Old', body: 'Previous' })],
      },
    ],
  })
  fireEvent.click(await screen.findByText(note.title))
  await screen.findByText('Removed')
  fireEvent.click(screen.getByText(/Earlier versions/))
  expect(screen.getByText('Previous')).toBeVisible()
  click('Start with this version')
  change('Details', 'Merged')
  click('Save resolution')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'save',
      id: 'doc',
      kind: 'handoff',
      parents: ['a', 'b'],
      data: { ...note, body: 'Merged' },
    }),
  )
})

it('keeps a draft on stale save until the new version is explicitly considered', async () => {
  const { snapshot, submit } = show()
  fireEvent.click(await screen.findByText(note.title))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  change('Details', 'My edits')
  snapshot.records = [
    { ...record, heads: [head('two', { ...note, body: 'New edits' })] },
  ]
  submit.mockReturnValueOnce(
    Response.json({ detail: 'Record changed.' }, { status: 409 }),
  )
  click('Save')
  expect(await screen.findByText('New edits')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  click('Continue with my edits')
  expect(screen.getByLabelText('Details')).toHaveValue('My edits')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        parents: ['two'],
        data: { ...note, body: 'My edits' },
      }),
    ),
  )
})

it('previews only the selected workflow and never offers a detached milestone copy', async () => {
  const { sources, submit } = show()
  sources.workflows = {
    workflows: [
      {
        ...workflow,
        id: 'original',
        version: 'exact',
        notes: 'Private',
        scope: 'Private',
        source: 'Private',
      },
    ],
  }
  await screen.findByText(note.title)
  click('Share a copy')
  await screen.findByLabelText('Original')
  expect(
    screen.queryByRole('option', { name: 'Private milestones' }),
  ).toBeNull()
  change('Original', 'original:exact')
  expect(screen.queryByText('Private')).toBeNull()
  expect(screen.getByRole('heading', { name: workflow.title })).toBeVisible()
  click('Share this copy')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'share',
      kind: 'workflow',
      id: 'original',
      version: 'exact',
    }),
  )
})

it('edits a published workflow with the step editor and sends only workflow content', async () => {
  const { submit } = show({
    records: [{ ...record, kind: 'workflow', heads: [head('one', workflow)] }],
  })
  fireEvent.click(await screen.findByText(workflow.title))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  expect(screen.queryByLabelText('Shared notes')).toBeNull()
  change('Step 1 name', 'Open Atlas')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'save',
      kind: 'workflow',
      id: 'doc',
      parents: ['one'],
      data: {
        ...workflow,
        steps: [{ ...workflow.steps[0], title: 'Open Atlas' }],
      },
    }),
  )
})

it('requires the exact version when removing and confirms before submitting', async () => {
  const { submit } = show()
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValue(true)
  fireEvent.click(await screen.findByText(note.title))
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
  expect(submit).not.toHaveBeenCalled()
  click('Remove')
  expect(confirm).toHaveBeenCalledTimes(2)
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'remove',
      kind: 'handoff',
      id: 'doc',
      parents: ['one'],
    }),
  )
})

it('matches copies by reviewer and revision across different record IDs and repeated change rows', async () => {
  const sha = 'a'.repeat(40)
  const mine = 'b'.repeat(40)
  const removed = 'c'.repeat(40)
  const { sources, submit } = show(
    {
      records: [
        {
          kind: 'review',
          id: 'theirs',
          heads: [head('1', { ...note, revision: sha }, 'sam')],
        },
        {
          kind: 'review',
          id: 'ours',
          heads: [head('2', { ...note, revision: mine })],
        },
        {
          kind: 'review',
          id: 'removed',
          heads: [head('4', null)],
          history: [head('3', { ...note, revision: removed })],
        },
      ],
    },
    false,
  )
  const review = {
    project_id: 'atlas',
    updated_by_email: 'lee@example.org',
    status: 'reviewed',
    note: 'Looks good.',
  }
  const item = {
    review,
    sha,
    reviewVersion: 'checksum',
    change_key: `atlas:${sha}`,
  }
  sources['/api/changes?project=atlas&window=all'] = {
    items: [
      {
        ...item,
        reviewVersion: 'other',
        review: { ...review, updated_by_email: 'sam@example.org' },
      },
      item,
      item,
      { ...item, sha: mine, change_key: `atlas:${mine}` },
      { ...item, sha: removed, change_key: `atlas:${removed}` },
    ],
  }
  fireEvent.click(await screen.findByRole('button', { name: 'Share a copy' }))
  await screen.findByLabelText('Original')
  expect(screen.getAllByRole('option', { name: /^Review / })).toHaveLength(3)
  change('Original', `atlas:${removed}:checksum`)
  expect(screen.getByText(/The shared copy was removed/)).toBeVisible()
  change('Original', `atlas:${mine}:checksum`)
  expect(screen.getByText(/A copy already exists/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Share this copy' })).toBeNull()
  change('Original', `${item.change_key}:checksum`)
  click('Share this copy')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'share',
      kind: 'review',
      id: item.change_key,
      version: 'checksum',
    }),
  )
})

it('shows the delivery environment and status up front and round-trips shared metadata', async () => {
  const data = {
    title: 'Production release requested',
    body: 'Please review for production.',
    revision: 'a'.repeat(40),
    environment: 'production',
    status: 'needs_review',
    estimate: '2 hours',
    rollback: 'Restore previous version',
    deployment: 'Release 12',
    rationale: 'Fix the map',
    role: 'Editor',
    constraint: 'No downtime',
    question: 'When?',
    resolution: 'Friday',
    risk: 'Low',
    owner: 'Lee',
    base: 'ab12345',
    preview: 'https://preview.example.org/map',
  }
  const { submit } = show({
    records: [{ ...record, kind: 'delivery', heads: [head('1', data)] }],
  })
  const title = await screen.findByText(data.title)
  expect(title.closest('summary')).toHaveTextContent('production')
  expect(title.closest('summary')).toHaveTextContent('Needs review')
  fireEvent.click(title)
  expect(
    await screen.findByRole('link', { name: data.preview }),
  ).toHaveAttribute('href', data.preview)
  for (const value of Object.values(data)) {
    expect(
      screen.getByText(value === data.status ? 'Needs review' : value),
    ).toBeVisible()
  }
  click('Edit')
  expect(screen.getByLabelText('Environment')).toHaveValue('production')
  expect(screen.getByLabelText('Status')).toHaveValue('needs_review')
  expect(screen.getByLabelText('Risk')).toBeVisible()
  expect(screen.getByLabelText('Blocker')).not.toBeVisible()
  change('Risk', 'Medium')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { ...data, risk: 'Medium' },
      }),
    ),
  )
})

it('opens Plan instead of showing a second editor for a plan item', async () => {
  const data = planData({ ...milestone, lane: 'now', rank: 1, phase: 'Launch' })
  const { openPlan } = show({
    records: [{ ...record, kind: 'milestone', heads: [head('1', data)] }],
  })
  fireEvent.click(await screen.findByText(data.title))
  await screen.findByText('Now · Launch')
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  click('Open Plan')
  expect(openPlan).toHaveBeenCalledOnce()
})

it('protects priority, phase and links when resolving a Plan conflict', async () => {
  const data = planData(
    { ...milestone, lane: 'now', rank: 2, phase: 'Opening', messageId: 'msg' },
    { ...milestone, source: 'roadmap:line', status: 'On track' },
  )
  const { submit } = show({
    records: [
      {
        ...record,
        kind: 'milestone',
        heads: [head('one', data), head('two', null)],
      },
    ],
  })
  fireEvent.click(await screen.findByText(data.title))
  await screen.findByText('Now · Opening · On track')
  expect(screen.queryByText(/roadmap:line|plan:\{/)).toBeNull()
  click('Start with this version')
  expect(screen.queryByLabelText('Status')).toBeNull()
  expect(screen.queryByLabelText('Source')).toBeNull()
  change('Title', 'Opening day')
  click('Save resolution')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'save',
      kind: 'milestone',
      id: 'doc',
      parents: ['one', 'two'],
      data: { ...data, title: 'Opening day' },
    }),
  )
})

it('shows and edits shared milestone fields alongside its date and completion state', async () => {
  const data = {
    ...milestone,
    owner: 'Lee',
    checks: ['Build', 'Review'],
    status: 'On track',
  }
  const { submit } = show({
    records: [{ ...record, kind: 'milestone', heads: [head('1', data)] }],
  })
  fireEvent.click(await screen.findByText(data.title))
  expect(await screen.findByText('On track')).toBeVisible()
  expect(screen.getByText('Lee')).toBeVisible()
  click('Edit')
  change('Owner', 'Sam')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { ...data, owner: 'Sam' },
      }),
    ),
  )
})

it('allows a review without notes and prevents a second assessment by the same author', async () => {
  const data = {
    title: 'Map review',
    body: '',
    revision: 'abc1234',
    status: 'reviewed',
  }
  const { submit } = show({
    records: [{ kind: 'review', id: 'mine', heads: [head('1', data)] }],
  })
  await screen.findByText(data.title)
  click('New record')
  click('Review')
  expect(screen.getByLabelText('Details')).not.toBeRequired()
  change('Title', data.title)
  change('Revision', data.revision)
  change('Status', data.status)
  click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(/already/)
  expect(submit).not.toHaveBeenCalled()
  change('Revision', 'def5678')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { ...data, revision: 'def5678' },
      }),
    ),
  )
})

it('unconfirms a moved date on the published milestone without touching the private plan', async () => {
  const { submit } = show({
    records: [
      { ...record, kind: 'milestone', heads: [head('one', milestone)] },
    ],
  })
  fireEvent.click(await screen.findByText('Launch'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  expect(screen.getByLabelText('Confirmed date')).toBeChecked()
  change('Target date', '2027-02-05')
  expect(screen.getByLabelText('Confirmed date')).not.toBeChecked()
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'save',
      kind: 'milestone',
      id: 'doc',
      parents: ['one'],
      data: { ...milestone, confirmed: false, target: '2027-02-05' },
    }),
  )
})

it('keeps other reviewers read-only and ties a withdrawal to the original revision', async () => {
  const data = {
    title: 'Map review',
    body: 'Previous assessment',
    revision: 'c0197f2',
    status: 'reviewed',
  }
  const { submit } = show({
    records: [
      {
        kind: 'review',
        id: 'theirs',
        heads: [
          head(
            'a',
            { ...data, title: 'Another review', body: 'Another assessment' },
            'sam',
          ),
        ],
      },
      { kind: 'review', id: 'mine', heads: [head('b', data)] },
    ],
  })
  fireEvent.click(await screen.findByText('Another review'))
  expect(await screen.findByText('Another assessment')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  fireEvent.click(screen.getByText(data.title))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  expect(screen.getByLabelText('Revision')).toHaveAttribute('readonly')
  change('Status', 'withdrawn')
  click('Save')
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      action: 'save',
      kind: 'review',
      id: 'mine',
      parents: ['b'],
      data: { ...data, status: 'withdrawn' },
    }),
  )
})

it('opens device pairing for the local owner only and keeps GitHub CLI sign-in an explicit choice', async () => {
  const off = {
    enabled: false,
    canEdit: false,
    state: 'off' as const,
    records: [],
  }
  show(off, false)
  await screen.findByRole('button', { name: 'Refresh' })
  expect(
    screen.queryByRole('button', { name: 'Connect shared records' }),
  ).toBeNull()
  cleanup()
  const { sources } = show(off)
  sources['records/pairing'] = {
    device: { name: 'workstation', publicKey: 'public' },
    code: 'ABCD-1234-0000',
    login: 'atlas-records',
    editors: [],
  }
  fireEvent.click(
    await screen.findByRole('button', { name: 'Connect shared records' }),
  )
  const download = await screen.findByRole('link', {
    name: 'Download device file',
  })
  expect(download).toHaveAttribute('download', 'workstation-device.json')
  expect(decodeURIComponent(download.getAttribute('href')!)).not.toContain(
    'ABCD-1234-0000',
  )
  expect(screen.getByText(/workstation · ABCD-1234-0000/)).toBeVisible()
  expect(screen.getByLabelText('Local GitHub login name')).toHaveValue(
    'atlas-records',
  )
  const checkbox = screen.getByRole('checkbox', {
    name: 'Use my GitHub CLI sign-in',
  })
  expect(checkbox).not.toBeChecked()
  fireEvent.click(checkbox)
  expect(screen.queryByLabelText('Local GitHub login name')).toBeNull()
  expect(screen.getByText(/Switching accounts pauses sync/)).toBeVisible()
  click('Start a new shared project')
  expect(screen.getByLabelText('Empty private GitHub repository')).toBeVisible()
  click('Close')
  expect(
    screen.getByRole('button', { name: 'Connect shared records' }),
  ).toBeVisible()
})

it('requires the owner to choose a project editor before adding a device', async () => {
  const { sources } = show()
  sources['records/pairing'] = {
    device: { name: 'workstation', publicKey: 'public' },
    code: 'ABCD',
    login: 'atlas-records',
    editors: [{ email: 'alex@example.org', name: 'Alex', author: 'alex' }],
  }
  fireEvent.click(
    await screen.findByRole('button', { name: 'Pair another device' }),
  )
  const add = await screen.findByRole('button', { name: 'Add editor device' })
  expect(add).toBeDisabled()
  change('Device owner', 'alex@example.org')
  expect(screen.getByText('alex')).toBeVisible()
  expect(add).toBeEnabled()
})

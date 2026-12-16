import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Team, TeamAction, TeamProject } from '@/lib/api/project-team'
import { TeamActivity, TeamButton, TeamPresence } from './TeamPresence'

vi.mock('../frame/FrameContext', () => ({ useFrame: () => null }))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    role: 'collaborator',
    email: 'test@example.org',
    status: 'ready',
  }),
}))

afterEach(() => vi.unstubAllGlobals())

function fixture(sessionProject = 'app') {
  const projects: TeamProject[] = [
    {
      id: 'app',
      roomId: 'room',
      name: 'Community',
      online: 1,
      unread: 0,
      latestId: null,
    },
    {
      id: 'two',
      roomId: 'room2',
      name: 'Other',
      online: 0,
      unread: 0,
      latestId: null,
    },
  ]
  const team: Team = {
    enabled: true,
    canSend: true,
    roomId: 'room',
    revision: 'v1',
    older: false,
    localHistory: false,
    remote: true,
    me: 'me',
    unread: 0,
    heartbeatMs: 5000,
    members: [
      {
        id: 'me',
        name: 'Me',
        state: 'online',
        focus: null,
        lastSeen: null,
        sessions: [],
      },
      {
        id: 'alex',
        name: 'Alex',
        state: 'online',
        focus: 'Checking the layout',
        lastSeen: null,
        sessions: [
          { id: 'permitted', name: 'Registration form', state: 'working' },
        ],
      },
    ],
    messages: [
      {
        id: 'first',
        name: 'Alex',
        author: 'alex',
        text: 'Hello team',
        at: 10000,
        state: 'applied',
        unread: false,
        notified: false,
        mentions: [],
        attachments: [],
        remoteFiles: { count: 2, urls: [] },
      },
    ],
  }
  const actions: TeamAction[] = []
  const uploads: string[] = []
  const onSession = vi.fn()
  let failSend = false
  const respond = (arg: unknown, status = 200) =>
    new Response(JSON.stringify(arg), { status })
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/team/unread') return respond({ projects })
    if (url.includes('/history?'))
      return respond({
        messages: [
          {
            ...team.messages[0],
            id: 'older',
            text: url.includes('local=1')
              ? 'Earlier local conversation'
              : 'Earlier question',
          },
        ],
        older: false,
      })
    if (url.endsWith('/files?roomId=room')) {
      if (!(init?.body instanceof FormData)) throw new Error('Expected upload')
      const file = init.body.get('file') as File
      uploads.push(file.name)
      return respond({
        id: 'file-1',
        name: file.name,
        size: file.size,
        type: file.type,
      })
    }
    const body: TeamAction = JSON.parse(String(init?.body))
    actions.push(body)
    if (body.action === 'send' && failSend)
      return respond({ detail: 'Try sending again.' }, 503)
    if (body.action === 'read')
      for (const message of team.messages)
        if (body.ids.includes(message.id)) message.unread = false
    if (body.action === 'heartbeat' && body.knownRevision === team.revision)
      return respond({ ...team, messages: [], unchanged: true })
    return respond(team)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  const result = render(
    <QueryClientProvider client={client}>
      <TeamPresence sessionProject={sessionProject} onSession={onSession}>
        <TeamActivity project="app" />
        <TeamButton />
        <TeamButton project="app" />
        <TeamButton project="private" />
      </TeamPresence>
    </QueryClientProvider>,
  )
  const open = async () => {
    fireEvent.click(
      await screen.findByRole('button', { name: /Team chat for Community/ }),
    )
    await screen.findByText('Hello team')
  }
  return {
    open,
    onSession,
    team,
    actions,
    uploads,
    fetch,
    projects,
    client,
    result,
    fail: (value: boolean) => {
      failSend = value
    },
  }
}

it('limits presence and notifications to shared projects and opens only the sessions supplied by the server', async () => {
  const { open, fetch, actions, onSession } = fixture('private')
  await screen.findByRole('button', { name: 'Team chat' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: /private/i })).toBeNull()
  await open()
  expect(actions[0]).toMatchObject({ action: 'heartbeat', active: true })
  expect(actions[0]).not.toHaveProperty('focus')
  expect(screen.getByText('Checking the layout')).toBeVisible()
  expect(screen.getByText('Open the original hub for 2 files.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /Registration form/ }))
  expect(onSession).toHaveBeenCalledWith('permitted')
  await waitFor(() => expect(actions.at(-1)).toMatchObject({ action: 'leave' }))
})

it('keeps screenshots and drafts separate by project, sends explicit mentions and reuses the upload after a failed send', async () => {
  const { open, actions, uploads, fail } = fixture()
  await open()
  expect(
    screen.getByText('Alex · Checking the layout', { exact: true }),
  ).toBeInTheDocument()
  const message = () => screen.getByLabelText('Message the team')
  fireEvent.change(message(), { target: { value: 'See this screenshot' } })
  fireEvent.paste(message(), {
    clipboardData: {
      files: [new File(['pixels'], 'screen.png', { type: 'image/png' })],
    },
  })
  expect(screen.getByText('screen.png')).toBeVisible()
  expect(uploads).toHaveLength(0)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'two' } })
  await waitFor(() => expect(message()).toHaveValue(''))
  expect(screen.queryByText('screen.png')).toBeNull()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'app' } })
  await waitFor(() => expect(message()).toHaveValue('See this screenshot'))
  fireEvent.click(screen.getByLabelText('Notify people'))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Alex' }))
  fail(true)
  fireEvent.click(screen.getByLabelText('Send message'))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Try sending again.',
  )
  expect(message()).toHaveValue('See this screenshot')
  fail(false)
  fireEvent.click(screen.getByLabelText('Send message'))
  await waitFor(() => expect(message()).toHaveValue(''))
  const sends = actions.filter((a) => a.action === 'send')
  expect(sends).toHaveLength(2)
  expect(sends[0]).toEqual(sends[1])
  expect(sends[0]).toMatchObject({
    text: 'See this screenshot',
    attachments: ['file-1'],
    notify: ['alex'],
  })
  expect(uploads).toEqual(['screen.png'])
})

it('shows one in-app alert for a new mention and never presents a composer to a read-only member', async () => {
  const { projects, client, team } = fixture('private')
  await screen.findByRole('button', { name: 'Team chat' })
  expect(screen.queryByRole('status')).toBeNull()
  team.canSend = false
  Object.assign(projects[0], { unread: 1, latestId: 'first', notified: true })
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['team-projects'] })
  })
  fireEvent.click(await screen.findByText(/You were mentioned/))
  expect(
    await screen.findByText('This chat is read-only for you.'),
  ).toBeVisible()
  expect(screen.queryByLabelText('Message the team')).toBeNull()
  expect(screen.queryByLabelText('Attach files')).toBeNull()
})

it('acknowledges only messages visible in the chat, never the sidebar alone', async () => {
  const { open, actions, team } = fixture('private')
  team.messages[0].unread = true
  let entered: () => void = () => {}
  vi.stubGlobal(
    'IntersectionObserver',
    class Observer {
      constructor(private callback: (entries: unknown[]) => void) {}
      observe(target: Element) {
        entered = () => this.callback([{ target, isIntersecting: true }])
      }
      unobserve() {}
      disconnect() {}
    },
  )
  await open()
  expect(actions.some((a) => a.action === 'read')).toBe(false)
  act(() => entered())
  await waitFor(() =>
    expect(actions).toContainEqual({
      action: 'read',
      roomId: 'room',
      ids: ['first'],
    }),
  )
})

it('uses authenticated local file URLs and only secure original-hub links', async () => {
  const { open, team } = fixture('private')
  team.messages[0].attachments = [
    { id: 'one', type: 'image/png', name: 'design.png', size: 358 },
  ]
  team.messages[0].remoteFiles = {
    count: 1,
    urls: [
      'https://other.example.org/api/projects/app/team/files/one',
      'javascript:invalid',
    ],
  }
  await open()
  expect(screen.getByRole('img', { name: 'design.png' })).toHaveAttribute(
    'src',
    '/api/projects/app/team/files/one',
  )
  expect(screen.getByLabelText('Download design.png')).toHaveAttribute(
    'href',
    '/api/projects/app/team/files/one?download=1',
  )
  expect(screen.getAllByText(/Open file /)).toHaveLength(1)
  expect(screen.getByText('Open file 1')).toHaveAttribute(
    'href',
    'https://other.example.org/api/projects/app/team/files/one',
  )
})

it('publishes only an explicitly entered focus line', async () => {
  const { open, actions } = fixture('private')
  await open()
  fireEvent.click(
    screen.getByRole('button', { name: 'Share what you’re working on' }),
  )
  fireEvent.change(screen.getByLabelText('Visible to this project'), {
    target: { value: 'Checking permissions' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  await waitFor(() =>
    expect(actions.at(-1)).toMatchObject({
      action: 'heartbeat',
      focus: 'Checking permissions',
    }),
  )
})

it('keeps history readable without sharing an earlier draft across room changes', async () => {
  const { open, team, client, actions } = fixture()
  team.older = true
  team.localHistory = true
  await open()
  fireEvent.change(screen.getByLabelText('Message the team'), {
    target: { value: 'Local draft' },
  })
  fireEvent.click(screen.getByText('Load earlier messages'))
  expect(await screen.findByText('Earlier question')).toBeVisible()
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  expect(
    actions.some(
      (action) =>
        action.action === 'heartbeat' && action.knownRevision === 'v1',
    ),
  ).toBe(true)
  expect(screen.getByText('Hello team')).toBeVisible()
  fireEvent.click(screen.getByText('Earlier messages on this hub'))
  expect(await screen.findByText('Earlier local conversation')).toBeVisible()
  expect(screen.queryByLabelText('Message the team')).toBeNull()
  fireEvent.click(screen.getByText('Back to team chat'))
  expect(screen.getByLabelText('Message the team')).toHaveValue('Local draft')
  team.roomId = 'changed'
  team.revision = 'v2'
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  await waitFor(() =>
    expect(screen.getByLabelText('Message the team')).toHaveValue(''),
  )
})

import { planData } from '@aico/shared/project-plan'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RecordsSnapshot } from '@/lib/api/project-records'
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

function viewport(narrow: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches:
      narrow && ['(pointer: coarse)', '(max-width: 780px)'].includes(query),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
}

function fixture(sessionProject = 'app', viewing?: string) {
  viewport(false)
  const openWindow = vi.fn(() => null)
  vi.stubGlobal('open', openWindow)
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
  const records: RecordsSnapshot = {
    author: 'me',
    enabled: true,
    canEdit: true,
    state: 'published',
    detail: 'Up to date.',
    lastSyncAt: null,
    pending: 0,
    records: [],
  }
  const actions: TeamAction[] = []
  const uploads: string[] = []
  const openedInApp: string[] = []
  const onSession = vi.fn()
  let failSend = false
  let failOpenInApp: string | null = null
  const respond = (arg: unknown, status = 200) =>
    new Response(JSON.stringify(arg), { status })
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/team/agents?'))
      return respond({
        sessions: [
          {
            id: '00000037',
            agent: 'Codex D98BB9',
            generation: 'generation',
            name: 'Local task',
          },
        ],
        canStart: false,
      })
    if (url === '/api/team/unread') return respond({ projects })
    if (url.endsWith('/records') && !init?.body) return respond(records)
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
    if (url.endsWith('/open-in-app')) {
      openedInApp.push(url)
      if (failOpenInApp) return respond({ detail: failOpenInApp }, 503)
      return respond({ host: 'workstation' })
    }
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
    if (body.action === 'retract') {
      team.messages = team.messages.filter((m) => m.id !== body.id)
      team.retractions = 1
      team.revision = 'retracted'
    }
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
      <TeamPresence
        viewing={viewing}
        sessionProject={sessionProject}
        onSession={onSession}
      >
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
    records,
    actions,
    uploads,
    openedInApp,
    fetch,
    projects,
    client,
    result,
    openWindow,
    fail: (value: boolean) => {
      failSend = value
    },
    failOpen: (detail: string | null) => {
      failOpenInApp = detail
    },
  }
}

it('keeps the shared session visible while inviting a teammate in the same project', async () => {
  const { actions, open } = fixture('app', 'abcd1234@guest')
  await waitFor(() =>
    expect(actions[0]).toMatchObject({ viewing: 'abcd1234@guest' }),
  )
  await open()
  fireEvent.click(
    screen.getByRole('button', { name: 'Share what you’re working on' }),
  )
  fireEvent.change(screen.getByLabelText('Visible to this project'), {
    target: { value: 'Come look' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  await waitFor(() =>
    expect(actions.at(-1)).toMatchObject({
      focus: 'Come look',
      viewing: 'abcd1234@guest',
    }),
  )
})

it('limits presence and notifications to shared projects and opens only the sessions supplied by the server', async () => {
  const { open, fetch, actions, onSession } = fixture(
    'private',
    '12345678@private',
  )
  await screen.findByRole('button', { name: 'Team chat' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: /private/i })).toBeNull()
  await open()
  expect(actions[0]).toMatchObject({ action: 'heartbeat', active: true })
  expect(actions[0]).not.toHaveProperty('focus')
  expect(actions[0]).not.toHaveProperty('viewing')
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
  const { projects, client, team, openWindow } = fixture('private')
  await screen.findByRole('button', { name: 'Team chat' })
  expect(screen.queryByRole('status')).toBeNull()
  team.canSend = false
  Object.assign(projects[0], { unread: 1, latestId: 'first', notified: true })
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['team-projects'] })
  })
  expect(openWindow).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByText(/You were mentioned/))
  expect(
    await screen.findByText('This chat is read-only for you.'),
  ).toBeVisible()
  expect(screen.queryByLabelText('Message the team')).toBeNull()
  expect(screen.queryByLabelText('Attach files')).toBeNull()
})

function watchUnreadMessage() {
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
  return () => act(() => entered())
}

it('acknowledges only messages visible in the chat, never the sidebar alone', async () => {
  const { open, actions, team } = fixture('private')
  team.messages[0].unread = true
  const markVisible = watchUnreadMessage()
  await open()
  expect(actions.some((a) => a.action === 'read')).toBe(false)
  markVisible()
  await waitFor(() =>
    expect(actions).toContainEqual({
      action: 'read',
      roomId: 'room',
      ids: ['first'],
    }),
  )
})

it('keeps the chat draft, scroll position and unread messages while Plan covers the phone', async () => {
  const { open, actions, team } = fixture()
  viewport(true)
  team.messages[0].unread = true
  const markVisible = watchUnreadMessage()
  await open()
  const draft = screen.getByLabelText('Message the team')
  const log = screen.getByRole('log')
  log.scrollTop = 135
  fireEvent.change(draft, { target: { value: 'Hang on…' } })
  const trigger = await screen.findByRole('button', { name: 'Plan 0' })
  fireEvent.click(trigger)
  const pane = screen.getByRole('complementary', { name: 'Project plan' })
  expect(log.closest('[inert]')).not.toBeNull()
  expect(within(pane).queryByLabelText('Expand plan')).toBeNull()
  const back = within(pane).getByLabelText('Back to chat')
  expect(back).toHaveFocus()
  markVisible()
  expect(actions.some((action) => action.action === 'read')).toBe(false)
  fireEvent.click(back)
  expect(trigger).toHaveFocus()
  expect(log.closest('[inert]')).toBeNull()
  expect(log.scrollTop).toBe(135)
  expect(draft).toHaveValue('Hang on…')
  markVisible()
  await waitFor(() =>
    expect(actions.some((action) => action.action === 'read')).toBe(true),
  )
})

it('shows linked items in place, expands beside chat and respects read-only records', async () => {
  const { open, records, team } = fixture()
  records.canEdit = false
  const head = {
    version: 'v1',
    parents: [],
    state: 'published' as const,
    author: 'nate',
    at: 10_000,
  }
  const data = planData({
    lane: 'now',
    rank: 1,
    phase: '',
    title: 'Check the map',
    done: false,
    target: null,
    confirmed: false,
    messageId: team.messages[0].id,
  })
  records.records.push(
    { id: 'a', kind: 'milestone', heads: [{ ...head, data }] },
    {
      id: 'b',
      kind: 'milestone',
      heads: [
        {
          ...head,
          data: {
            title: 'Earlier',
            target: null,
            done: true,
            confirmed: false,
          },
        },
      ],
    },
    {
      id: 'c',
      kind: 'work',
      heads: [
        {
          ...head,
          data: {
            title: 'Update widget',
            body: 'Header',
            source: 'team-work',
            status: 'active',
          },
        },
      ],
    },
  )
  team.messages.push({
    ...team.messages[0],
    id: 'second',
    text: 'Another idea',
  })
  await open()
  expect(await screen.findByRole('button', { name: 'Plan 1' })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Add to plan/ })).toBeNull()
  fireEvent.click(screen.getByText('View in plan'))
  const log = screen.getByRole('log')
  expect(log.closest('[inert]')).toBeNull()
  expect(await screen.findByText('Check the map')).toBeVisible()
  fireEvent.click(screen.getByLabelText('Expand plan'))
  expect(log.closest('[inert]')).not.toBeNull()
  fireEvent.click(screen.getByLabelText('Show chat beside plan'))
  expect(log.closest('[inert]')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Active work/ }))
  expect(await screen.findByText('Update widget')).toBeVisible()
  fireEvent.keyDown(screen.getByLabelText('Back to chat'), { key: 'Escape' })
  expect(screen.queryByLabelText('Project plan')).toBeNull()
  expect(screen.getByRole('button', { name: 'Plan 1' })).toHaveFocus()
})

it('confirms a phone retraction for my agent without sending or losing my draft', async () => {
  const { open, team, actions } = fixture()
  viewport(true)
  team.messages.push({
    ...team.messages[0],
    id: 'agent',
    author: 'me',
    name: 'Me',
    agent: 'Codex ABCDEF',
    canRetract: true,
    text: 'Wrong channel',
  })
  await open()
  fireEvent.change(screen.getByLabelText('Message the team'), {
    target: { value: 'Draft' },
  })
  const menu = screen
    .getByText('Wrong channel')
    .closest('article')!
    .querySelector('summary')!
  fireEvent.click(menu)
  fireEvent.click(await screen.findByLabelText('Retract message'))
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
  expect(actions.filter((a) => a.action === 'retract')).toHaveLength(0)
  fireEvent.click(screen.getByLabelText('Retract message'))
  fireEvent.click(await screen.findByRole('button', { name: 'Retract' }))
  await waitFor(() => expect(screen.queryByText('Wrong channel')).toBeNull())
  expect(
    actions.filter((a) => a.action === 'retract' || a.action === 'send'),
  ).toEqual([{ action: 'retract', roomId: 'room', id: 'agent' }])
  expect(screen.getByLabelText('Message the team')).toHaveValue('Draft')
  expect(screen.queryByLabelText('Retract message')).toBeNull()
})

it('drops cached scrollback on withdrawal even when the current page stays identical', async () => {
  const { open, team, client } = fixture()
  team.older = true
  await open()
  fireEvent.click(screen.getByText('Load earlier messages'))
  await screen.findByText('Earlier question')
  team.retractions = 1
  team.revision = 'after'
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  await waitFor(() => expect(screen.queryByText('Earlier question')).toBeNull())
  expect(screen.getByText('Hello team')).toBeVisible()
})

it('does not announce an older unread post when the latest is retracted', async () => {
  const { projects, client } = fixture('private')
  await screen.findByRole('button', { name: 'Team chat' })
  const change = async (unread: number, latestId: string) => {
    Object.assign(projects[0], { unread, latestId })
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['team-projects'] })
    })
  }
  await change(2, 'newer')
  await screen.findByText(/Community · 2 unread/)
  await change(1, 'earlier')
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  await change(2, 'next')
  expect(await screen.findByText(/Community · 2 unread/)).toBeVisible()
})

it('opens a new item from the chat message without including quoted text or sending it', async () => {
  const { open, team, fetch } = fixture()
  viewport(true)
  team.messages[0].text = '> Alex: a prior suggestion\n\nHello team'
  await open()
  const actions = await screen.findByLabelText('Message actions for Alex')
  fireEvent.click(actions)
  expect(await screen.findByText('Add to plan')).toBeVisible()
  fireEvent.keyDown(actions, { key: 'Escape' })
  expect(actions.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(actions)
  fireEvent.click(
    await screen.findByRole('button', { name: 'Add to plan from Alex' }),
  )
  expect(await screen.findByDisplayValue('Hello team')).toBeVisible()
  expect(
    fetch.mock.calls.filter(
      ([url, init]) => url.endsWith('/records') && init?.body,
    ),
  ).toHaveLength(0)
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

it('reuses idle room snapshots but still shows real presence and permission changes', async () => {
  const { open, team, client } = fixture()
  team.members[1].lastSeen = 100
  await open()
  const key = ['project-team', 'test@example.org', 'app']
  const before = client.getQueryData<Team>(key)
  expect(before?.messages).toHaveLength(1)
  team.members[1].lastSeen = 200
  await act(async () => {
    await client.invalidateQueries({ queryKey: key })
  })
  expect(client.getQueryData(key)).toBe(before)
  team.members[1].state = 'away'
  team.canSend = false
  await act(async () => {
    await client.invalidateQueries({ queryKey: key })
  })
  await screen.findByText('This chat is read-only for you.')
  const after = client.getQueryData<Team>(key)
  expect(after?.members[1]).toMatchObject({ state: 'away', lastSeen: 200 })
  expect(after?.messages).toBe(before?.messages)
})

it.each(['me', 'alex'])(
  'credits agents ahead of %s, including quotes and separate same-tool senders',
  async (author) => {
    const { open, team, actions } = fixture()
    const name = author === 'me' ? 'Me' : 'Alex'
    const human = {
      ...team.messages[0],
      author,
      name,
      id: 'human',
      text: 'A human post',
    }
    const agent = { ...human, agent: 'Codex D98BB9', agentRole: 'coordinator' }
    team.messages.push(
      human,
      { ...agent, id: 'one', text: 'First report' },
      { ...agent, id: 'two', agent: 'Codex 1234AB', text: 'Second report' },
      { ...human, id: 'old', agent: 'Codex 65E431', text: 'Older report' },
      { ...human, id: 'last', text: 'Final word' },
    )
    await open()
    const byline = `Community coordinator · Codex #D98BB9 via ${name}`
    const first = screen.getByRole('article', { name: `Agent, ${byline}` })
    expect(first).toHaveTextContent('First report')
    expect(first).not.toHaveTextContent('· You')
    expect(first.querySelector('[data-tone="agent"] svg')).toBeInTheDocument()
    expect(first.querySelector('strong')).toHaveTextContent(
      'Community coordinator · Codex #D98BB9',
    )
    expect(within(first).getByText(`via ${name}`)).toBeVisible()
    expect(
      screen.getByRole('article', { name: /Community agent · Codex #65E431/ }),
    ).toHaveTextContent('Older report')
    expect(
      screen
        .getByText('Final word')
        .closest('article')
        ?.querySelector('strong'),
    ).toHaveTextContent(author === 'me' ? 'Me · You' : 'Alex')
    fireEvent.click(
      within(first).getByRole('button', { name: `Reply to ${byline}` }),
    )
    expect(screen.getByText(`Replying to ${byline}`)).toBeVisible()
    fireEvent.change(screen.getByLabelText('Message the team'), {
      target: { value: 'I agree' },
    })
    fireEvent.click(screen.getByLabelText('Send message'))
    await waitFor(() =>
      expect(actions.find((a) => a.action === 'send')).toMatchObject({
        text: `> ${byline}: First report\n\nI agree`,
      }),
    )
    fireEvent.click(screen.getByLabelText('Find in conversation'))
    const select = screen.getByLabelText('Filter by sender')
    const option = within(select).getByRole<HTMLOptionElement>('option', {
      name: /#1234AB/,
    })
    fireEvent.change(select, { target: { value: option.value } })
    expect(screen.getByText('Second report')).toBeVisible()
    expect(screen.queryByText('First report')).toBeNull()
    expect(screen.queryByText('A human post')).toBeNull()
    fireEvent.change(select, { target: { value: author } })
    expect(screen.queryByText('Second report')).toBeNull()
    expect(screen.getByText('A human post')).toBeVisible()
  },
)

it('keeps the sender’s agent delivery separate from publication and follows heartbeat updates', async () => {
  const { open, team, client } = fixture()
  const other = team.messages[0]
  other.agentDelivery = 'delivered'
  const mine = {
    ...other,
    name: 'Me',
    author: team.me,
    state: 'published' as const,
  }
  team.messages.push(
    {
      ...mine,
      id: 'second',
      text: 'Check the design',
      agentTarget: {
        agent: 'Codex D98BB9',
        agentRole: 'coordinator',
        host: 'collab-app',
      },
      agentDelivery: 'queued',
      agentWaiting: 'busy',
    },
    {
      ...mine,
      id: 'third',
      text: 'Run the tests',
      agentDelivery: 'queued',
      agentWaiting: 'input',
    },
    {
      ...mine,
      id: 'fourth',
      text: 'Review the logs',
      agentDelivery: 'dropped',
    },
    {
      ...mine,
      id: 'fifth',
      text: 'Check the preview',
      agentDelivery: 'unknown',
    },
  )
  await open()
  expect(
    screen.getByText('To Community coordinator · Codex #D98BB9 · collab-app'),
  ).toBeVisible()
  expect(screen.getAllByText('To agent')).toHaveLength(3)
  expect(screen.getAllByText('Published')).toHaveLength(4)
  expect(screen.getAllByText('Queued for agent')).toHaveLength(2)
  expect(screen.getByTitle(/current turn/)).toBeVisible()
  expect(screen.getByTitle(/clear prompt/)).toBeVisible()
  expect(screen.getByText('Agent delivery interrupted')).toBeVisible()
  expect(screen.getByText('Agent delivery unconfirmed')).toBeVisible()
  expect(screen.queryByText('Delivered to session')).toBeNull()
  team.revision = 'v2'
  team.messages[1].agentDelivery = 'delivered'
  delete team.messages[1].agentWaiting
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  expect(await screen.findByText('Delivered to session')).toHaveAttribute(
    'title',
    expect.stringMatching(/read/),
  )
  expect(screen.getByText('Queued for agent')).toBeVisible()
  expect(screen.queryByTitle(/current turn/)).toBeNull()
  team.revision = 'v3'
  team.messages[1].agentDelivery = 'read'
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  expect(await screen.findByText('Read by agent')).toBeVisible()
  expect(
    screen.getByText('To Community coordinator · Codex #D98BB9 · collab-app'),
  ).toBeVisible()
  expect(screen.queryByText('Delivered to session')).toBeNull()
})

it('keeps the scope of multi-person local messages next to the composer with People hidden', async () => {
  const { open, team, client } = fixture()
  team.remote = false
  await open()
  fireEvent.click(screen.getByRole('button', { name: 'Hide people' }))
  const notice = screen.getByText('Messages stay on this Aico only.')
  expect(notice).toBeVisible()
  expect(notice.nextElementSibling).toContainElement(
    screen.getByLabelText('Message the team'),
  )
  team.members = team.members.slice(0, 1)
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['project-team'] })
  })
  await screen.findByText('Only you on this Aico')
  expect(notice).not.toBeInTheDocument()
})

it('keeps history readable without sharing an earlier draft across room changes', async () => {
  const { open, team, client, actions } = fixture()
  team.older = true
  team.localHistory = true
  await open()
  expect(screen.queryByText('Messages stay on this Aico only.')).toBeNull()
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
  expect(screen.queryByText('Messages stay on this Aico only.')).toBeNull()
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

function teamPopup(pathname = 'blank', search = '') {
  const load = (href: string) => {
    const url = new URL(href, window.location.href)
    location.pathname = url.pathname
    location.search = url.search
  }
  const location = { pathname, search, replace: vi.fn(load) }
  return {
    closed: false,
    focus: vi.fn(),
    location,
    history: {
      replaceState: vi.fn((_state, _title, url: string) => load(url)),
    },
  }
}

it('opens the named Team window on the first desktop click, then reuses it in place', async () => {
  const { projects, client } = fixture()
  const popup = teamPopup()
  const openWindow = vi.fn(() => popup)
  vi.stubGlobal('open', openWindow)
  const team = await screen.findByRole('button', { name: 'Team chat' })
  fireEvent.click(team)
  expect(openWindow).toHaveBeenCalledWith(
    '',
    'aico-team',
    'popup,width=840,height=720',
  )
  expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(
    '/team?project=app',
  )
  expect(screen.queryByRole('dialog')).toBeNull()
  popup.location.search = '?project=app&topic=Home+page+design'
  fireEvent.click(team)
  expect(popup.focus).toHaveBeenCalledTimes(2)
  expect(popup.location.replace).toHaveBeenCalledOnce()
  expect(popup.history.replaceState).not.toHaveBeenCalled()
  expect(popup.location.search).toBe('?project=app&topic=Home+page+design')

  projects[1].unread = 1
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['team-projects'] })
  })
  fireEvent.click(
    await screen.findByRole('button', { name: /^Team chat · 1 unread/ }),
  )
  expect(popup.location.replace).toHaveBeenCalledOnce()
  expect(popup.history.replaceState).toHaveBeenCalledExactlyOnceWith(
    null,
    '',
    '/team?project=two',
  )
  expect(popup.focus).toHaveBeenCalledTimes(3)
  fireEvent.click(
    screen.getByRole('button', { name: /Team chat for Community/ }),
  )
  expect(popup.location.replace).toHaveBeenCalledOnce()
  expect(popup.history.replaceState).toHaveBeenLastCalledWith(
    null,
    '',
    '/team?project=app',
  )
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('opens authorized Team session links in the source Aico frame', async () => {
  const { onSession } = fixture()
  const popup = teamPopup()
  vi.stubGlobal(
    'open',
    vi.fn(() => popup),
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team chat' }))
  const request = (source: typeof popup, project: string) =>
    window.dispatchEvent(
      new CustomEvent('aico:team-session-request', {
        cancelable: true,
        detail: { source, project, session: 'permitted' },
      }),
    )
  expect(request(teamPopup(), 'app')).toBe(true)
  expect(request(popup, 'private')).toBe(true)
  expect(onSession).not.toHaveBeenCalled()
  expect(request(popup, 'app')).toBe(false)
  expect(onSession).toHaveBeenCalledExactlyOnceWith('permitted')
})

it('keeps Team inside the mobile frame without trying to open a browser window', async () => {
  const { openWindow, open } = fixture()
  viewport(true)
  await open()
  expect(openWindow).not.toHaveBeenCalled()
  expect(
    screen.queryByRole('button', { name: 'Open in new window' }),
  ).toBeNull()
})

it('pops out Team from a snapped desktop Aico app with a fine pointer', async () => {
  fixture()
  vi.stubGlobal('innerWidth', 560)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: ['(pointer: fine)', '(display-mode: standalone)'].includes(query),
  }))
  const popup = teamPopup()
  vi.stubGlobal(
    'open',
    vi.fn(() => popup),
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Team chat' }))
  expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(
    '/team?project=app',
  )
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('falls back to an inline chat on a blocked first click and supports an explicit retry', async () => {
  const { open } = fixture()
  await open()
  const popup = teamPopup()
  const openSpy = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce(popup)
  vi.stubGlobal('open', openSpy)

  fireEvent.click(screen.getByRole('button', { name: 'Open in new window' }))
  expect(openSpy).toHaveBeenCalledWith(
    '',
    'aico-team',
    'popup,width=840,height=720',
  )
  expect(await screen.findByRole('alert')).toHaveTextContent(/Allow pop-ups/)
  expect(screen.getByText('Hello team')).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Open in new window' }))
  expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(
    '/team?project=app',
  )
  expect(popup.focus).toHaveBeenCalledOnce()
  await waitFor(() => expect(screen.queryByText('Hello team')).toBeNull())
})

it.each([
  { existing: false, topic: 'Home page design' },
  { existing: true, topic: 'Home page design' },
  { existing: true, topic: '' },
])(
  'pops out the embedded selection "$topic" (existing window: $existing)',
  async ({ existing, topic }) => {
    const { open, team } = fixture()
    if (topic) team.messages[0].text = `[#${topic}]\nHello team`
    await open()
    if (topic)
      fireEvent.click(screen.getByRole('button', { name: `#${topic}` }))
    const popup = existing
      ? teamPopup('/team', '?project=app&topic=Old')
      : teamPopup()
    vi.stubGlobal(
      'open',
      vi.fn(() => popup),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open in new window' }))

    const selection = new URLSearchParams(popup.location.search)
    expect(selection.get('project')).toBe('app')
    expect(selection.get('topic')).toBe(topic || null)
    expect(popup.location.replace).toHaveBeenCalledTimes(existing ? 0 : 1)
    expect(popup.history.replaceState).toHaveBeenCalledTimes(existing ? 1 : 0)
    expect(popup.focus).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  },
)

it('pastes screenshots via clipboardData.items with generated names, inline thumbnails, preview lightbox, drag-drop, and limits', async () => {
  const createObjectURL = vi.fn(() => 'blob:shot-preview')
  const revokeObjectURL = vi.fn()
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  URL.createObjectURL = createObjectURL
  URL.revokeObjectURL = revokeObjectURL
  try {
    const { open, team, uploads } = fixture()
    team.maxFileBytes = 50
    await open()

    // Paste unnamed screenshot when focus is on document.body (outside .surface / textarea).
    const pastedShot = new File(['png-data'], 'image.png', {
      type: 'image/png',
    })
    const windowPaste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(windowPaste, 'clipboardData', {
      value: {
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => pastedShot },
        ],
        files: [],
      },
    })
    fireEvent(document.body, windowPaste)
    const generated = await screen.findByText(/^screenshot-\d{8}-\d{6}\.png$/)
    expect(generated).toBeVisible()
    expect(screen.getAllByText(/^screenshot-\d{8}-\d{6}\.png$/)).toHaveLength(1)
    const thumbBtn = screen.getByRole('button', {
      name: /^Preview screenshot-\d{8}-\d{6}\.png$/,
    })
    expect(thumbBtn.querySelector('img')).toHaveAttribute(
      'src',
      'blob:shot-preview',
    )

    // Preview pending screenshot in lightbox before sending, then close lightbox without closing Team dialog.
    fireEvent.click(thumbBtn)
    expect(
      await screen.findByRole('button', { name: 'Close image preview' }),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }))
    expect(screen.getByText('Hello team')).toBeVisible()

    // Reject oversized file before uploading.
    const tooBig = new File([new Uint8Array(64)], 'huge.png', {
      type: 'image/png',
    })
    fireEvent.drop(
      screen.getByLabelText('Message the team').closest('form') as Element,
      {
        dataTransfer: { types: ['Files'], files: [tooBig] },
      },
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/50 B or less/)
    expect(uploads).toHaveLength(0)
  } finally {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  }
})

it('defaults to opening attachments in the system default app for local desktop viewers and shows fallback on error', async () => {
  const { open, team, openedInApp, failOpen } = fixture()
  team.desktopOpen = true
  team.messages[0].attachments = [
    {
      id: 'shot-1',
      name: 'ui.png',
      type: 'image/png',
      size: 512,
      desktop: true,
    },
    {
      id: 'doc-1',
      name: 'Spec.pdf',
      type: 'application/pdf',
      size: 2048,
      desktop: true,
    },
  ]
  await open()

  // Clicking image thumbnail opens in default app.
  fireEvent.click(screen.getByRole('button', { name: 'ui.png' }))
  await waitFor(() =>
    expect(openedInApp).toContain(
      '/api/projects/app/team/files/shot-1/open-in-app',
    ),
  )
  expect(await screen.findByText('Opened in app')).toBeVisible()

  // Secondary Preview button opens in-chat lightbox; a failed Open in app reports the error instead of "Opened in app".
  failOpen('Desktop opener unavailable.')
  fireEvent.click(screen.getByRole('button', { name: 'Preview ui.png' }))
  const lightboxOpen = await screen.findByRole('button', {
    name: 'Open in app',
  })
  fireEvent.click(lightboxOpen)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Desktop opener unavailable.',
  )
  expect(screen.queryByRole('button', { name: 'Opened in app' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }))

  // Clicking non-image PDF opens in default app; error surfaces cleanly with browser fallback.
  failOpen('No desktop is signed in.')
  fireEvent.click(screen.getByRole('button', { name: /Spec\.pdf/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'No desktop is signed in.',
  )
  expect(screen.getByRole('link', { name: 'Open in browser' })).toHaveAttribute(
    'href',
    '/api/projects/app/team/files/doc-1',
  )
})

it('degrades cleanly to in-chat lightbox, browser tab, and download when viewing remotely over Cloudflare Access', async () => {
  const { open, team, openedInApp } = fixture()
  team.desktopOpen = false
  team.messages[0].attachments = [
    { id: 'img-r', name: 'remote.png', type: 'image/png', size: 400 },
    { id: 'pdf-r', name: 'guide.pdf', type: 'application/pdf', size: 1200 },
    {
      id: 'bin-r',
      name: 'archive.zip',
      type: 'application/octet-stream',
      size: 900,
    },
  ]
  await open()

  // Clicking image opens in-chat lightbox, never calling /open-in-app.
  fireEvent.click(screen.getByRole('button', { name: 'remote.png' }))
  expect(
    await screen.findByRole('dialog', { name: 'remote.png' }),
  ).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Open in app' })).toBeNull()
  expect(openedInApp).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }))

  // PDF links to inline browser view; download-only binary links directly to ?download=1.
  expect(screen.getByRole('link', { name: /^guide\.pdf/ })).toHaveAttribute(
    'href',
    '/api/projects/app/team/files/pdf-r',
  )
  expect(screen.getByRole('link', { name: /^archive\.zip/ })).toHaveAttribute(
    'href',
    '/api/projects/app/team/files/bin-r?download=1',
  )
  expect(screen.getByLabelText('Download guide.pdf')).toHaveAttribute(
    'href',
    '/api/projects/app/team/files/pdf-r?download=1',
  )
})

it('refreshes once more after a burst while the current Team snapshot loads', async () => {
  let notify: () => Promise<void> = async () => {}
  vi.stubGlobal(
    'EventSource',
    class {
      static CLOSED = 2
      readyState = 1
      set onmessage(handler: () => Promise<void>) {
        notify = handler
      }
      close() {
        this.readyState = 2
      }
    },
  )
  const { open, client } = fixture()
  await open()
  const snapshot = Promise.withResolvers<void>()
  const refresh = vi
    .spyOn(client, 'invalidateQueries')
    .mockImplementation(() => snapshot.promise)
  await act(async () => {
    const first = notify()
    for (let i = 0; i < 25; i++) await notify()
    expect(refresh).toHaveBeenCalledTimes(3)
    snapshot.resolve()
    await first
  })
  expect(refresh).toHaveBeenCalledTimes(6)
  expect(refresh).toHaveBeenCalledWith({ queryKey: ['project-records', 'app'] })
})

it('colors only matching agent bylines from the permitted picker and keeps signed tags', async () => {
  const { team, open } = fixture()
  team.canAskAgent = true
  team.messages.push(
    {
      ...team.messages[0],
      id: 'one',
      agent: 'Codex D98BB9',
      text: 'Active report',
    },
    {
      ...team.messages[0],
      id: 'two',
      agent: 'Codex 1234AB',
      text: 'Past report',
    },
  )
  await open()
  const name = await screen.findByText('Rey')
  expect(name).toHaveStyle({ color: '#85dbff' })
  expect(name.closest('strong')).toHaveTextContent(
    'Rey · Community agent · Codex #D98BB9',
  )
  expect(
    screen.getByText('Past report').closest('article'),
  ).not.toHaveTextContent('Rey')
})

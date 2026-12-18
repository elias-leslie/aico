import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Team, TeamMessage, TeamProject } from '@/lib/api/project-team'
import { TeamView } from './TeamDialog'
import { TeamTopics } from './TeamTopics'
import type { TeamAct } from './use-team'

vi.mock('@/lib/hooks/use-media-query', () => ({ useMediaQuery: () => false }))

const home = 'Home page design'
const launch = 'Launch prep'
const origin = 'https://team.example.org'
const project: TeamProject = {
  id: 'app',
  roomId: 'room',
  name: 'Community',
  online: 1,
  unread: 3,
  latestId: null,
}

function message(name: string, text: string, at: number): TeamMessage {
  const author = name.toLowerCase()
  return {
    id: `${author}-message`,
    author,
    name,
    text,
    at,
    state: 'applied',
    unread: false,
    notified: false,
    attachments: [],
    mentions: [],
  }
}

function fixture(canSend = true) {
  const homeMessage = message(
    'Alex',
    `[#${home}]\nPut the date near the top`,
    2000,
  )
  const launchMessage = message(
    'Morgan',
    `[#${launch}]\nCheck the preview link`,
    3000,
  )
  const messages = [
    message('Casey', 'General update', 1000),
    homeMessage,
    launchMessage,
  ]
  const histories = new Map([
    [home, [homeMessage]],
    [launch, [launchMessage]],
  ])
  const team: Team = {
    roomId: project.roomId,
    revision: 'v1',
    older: false,
    localHistory: false,
    enabled: true,
    canSend,
    me: 'me',
    remote: false,
    members: messages.map(({ author: id, name }) => ({
      id,
      name,
      state: 'online',
      focus: null,
      lastSeen: null,
      sessions: [],
    })),
    messages,
    unread: project.unread,
    heartbeatMs: 5000,
  }
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, origin)
    if (url.searchParams.get('roomId') !== team.roomId)
      return new Response(null, { status: 403 })
    if (url.pathname === '/api/projects/app/team/discussions') {
      return Response.json({
        origin,
        topics: [
          { name: home, unread: 2, count: 4 },
          { name: launch, unread: 0, count: 1 },
        ],
      })
    }
    if (url.pathname === '/api/projects/app/team/history') {
      return Response.json({
        messages: histories.get(url.searchParams.get('topic') ?? '') ?? [],
        older: false,
      })
    }
    if (
      url.pathname === '/api/projects/app/team/files' &&
      init?.body instanceof FormData
    ) {
      const file = init.body.get('file')
      if (file instanceof File)
        return Response.json({
          id: 'uploaded-notes',
          name: file.name,
          size: file.size,
          type: file.type,
        })
    }
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return { team, fetch, client: new QueryClient() }
}

const discussions = (topic = 'all messages') =>
  screen.getByRole('button', { name: `Discussions, ${topic}` })

async function chooseDiscussion(current: string, choice: string | RegExp) {
  fireEvent.click(discussions(current))
  const dialog = screen.getByRole('dialog', { name: 'Discussions' })
  fireEvent.click(await within(dialog).findByRole('button', { name: choice }))
}

afterEach(() => vi.unstubAllGlobals())

it('uses the existing discussion spelling and stages a new name locally', async () => {
  const { team, fetch, client } = fixture()
  const select = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <TeamTopics project={project.id} team={team} topic="" select={select} />
    </QueryClientProvider>,
  )
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(discussions())
  expect(
    await screen.findByRole('button', { name: `${home} 2 unread` }),
  ).toBeVisible()
  expect(fetch).toHaveBeenCalledWith(
    '/api/projects/app/team/discussions?roomId=room',
    expect.objectContaining({ cache: 'no-store' }),
  )
  const input = screen.getByRole('textbox', { name: 'Discussion name' })
  fireEvent.change(input, { target: { value: '  home PAGE design ' } })
  expect(screen.queryByRole('button', { name: /Start/ })).toBeNull()
  const form = input.closest('form')
  if (!form) throw new Error('Discussion name must be in a form')
  fireEvent.submit(form)
  expect(select).toHaveBeenLastCalledWith(home)

  fireEvent.click(discussions())
  await screen.findByRole('button', { name: /^Launch prep/ })
  fireEvent.change(screen.getByRole('textbox', { name: 'Discussion name' }), {
    target: { value: '  Release   notes ' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Start “Release notes”' }))
  expect(select.mock.calls).toEqual([[home], ['Release notes']])
  expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true)
})

it('lets a read-only participant select an existing discussion and copy its reference', async () => {
  const { team, client } = fixture(false)
  const writeText = vi.fn(async (_text: string) => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const select = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <TeamTopics
        project={project.id}
        team={team}
        topic={home}
        select={select}
      />
    </QueryClientProvider>,
  )
  fireEvent.click(discussions(home))
  expect(
    await screen.findByRole('button', { name: `${home} 2 unread` }),
  ).toHaveAttribute('aria-current', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
  expect(await screen.findByText('Discussion link copied.')).toBeVisible()
  expect(writeText).toHaveBeenLastCalledWith(
    `${origin}/team/discussion/app/Home%20page%20design/`,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Copy for agent' }))
  expect(await screen.findByText('Agent instructions copied.')).toBeVisible()
  expect(writeText).toHaveBeenLastCalledWith(
    expect.stringContaining(`st -P app team read --topic '${home}'`),
  )
  fireEvent.change(screen.getByRole('textbox', { name: 'Discussion name' }), {
    target: { value: 'New discussion' },
  })
  expect(screen.queryByRole('button', { name: /Start/ })).toBeNull()
  expect(select).not.toHaveBeenCalled()
  fireEvent.change(screen.getByRole('textbox', { name: 'Discussion name' }), {
    target: { value: 'launch' },
  })
  fireEvent.click(screen.getByRole('button', { name: /^Launch prep/ }))
  expect(select).toHaveBeenCalledWith(launch)
})

it('routes replies to the named discussion and preserves each discussion’s draft', async () => {
  const { client, team, fetch } = fixture()
  const send = vi.fn<TeamAct>(async () => {})
  const select = vi.fn()
  function Standalone() {
    const [topic, setTopic] = useState('')
    return (
      <TeamView
        project={project}
        projects={[project]}
        select={vi.fn()}
        team={team}
        visible
        error={false}
        retry={vi.fn()}
        act={send}
        onSession={vi.fn()}
        standalone
        selectedTopic={topic}
        selectTopic={(value) => {
          select(value)
          setTopic(value)
        }}
      />
    )
  }
  render(
    <QueryClientProvider client={client}>
      <Standalone />
    </QueryClientProvider>,
  )
  const composer = () =>
    screen.getByRole('textbox', { name: 'Message the team' })
  const messages = () =>
    within(screen.getByRole('log', { name: 'Team messages' }))
  const replyTo = (name: string) =>
    fireEvent.click(screen.getByRole('button', { name: `Reply to ${name}` }))

  replyTo('Casey')
  fireEvent.change(composer(), { target: { value: 'General draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Notify people' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Casey' }))
  replyTo('Alex')
  expect(select).toHaveBeenLastCalledWith(home)
  expect(discussions(home)).toBeVisible()
  expect(composer()).toHaveValue('')
  expect(screen.getByText('Replying to Alex')).toBeVisible()
  expect(screen.queryByRole('list', { name: 'People to notify' })).toBeNull()
  expect(await messages().findByText('Put the date near the top')).toBeVisible()
  expect(messages().queryByText('General update')).toBeNull()
  expect(messages().queryByText('Check the preview link')).toBeNull()
  expect(fetch).toHaveBeenCalledWith(
    '/api/projects/app/team/history?roomId=room&topic=Home+page+design',
    expect.objectContaining({ cache: 'no-store' }),
  )
  fireEvent.change(composer(), { target: { value: 'Home draft' } })
  fireEvent.paste(composer(), {
    clipboardData: {
      files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })],
    },
  })
  expect(
    screen.getByRole('list', { name: 'Attached files' }),
  ).toHaveTextContent('notes.txt')

  await chooseDiscussion(home, /^Launch prep/)
  expect(await messages().findByText('Check the preview link')).toBeVisible()
  expect(composer()).toHaveValue('')
  expect(screen.queryByRole('button', { name: 'Cancel reply' })).toBeNull()
  expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  fireEvent.change(composer(), { target: { value: 'Launch draft' } })

  await chooseDiscussion(launch, /^All messages/)
  expect(composer()).toHaveValue('General draft')
  expect(screen.getByText('Replying to Casey')).toBeVisible()
  expect(
    screen.getByRole('list', { name: 'People to notify' }),
  ).toHaveTextContent('Casey')
  expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: `#${home}` }))
  expect(composer()).toHaveValue('Home draft')
  expect(screen.getByText('Replying to Alex')).toBeVisible()
  expect(
    screen.getByRole('list', { name: 'Attached files' }),
  ).toHaveTextContent('notes.txt')

  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await waitFor(() => {
    expect(send).toHaveBeenCalledExactlyOnceWith({
      action: 'send',
      roomId: project.roomId,
      id: expect.any(String),
      text: `[#${home}]\n> Alex: Put the date near the top\n\nHome draft`,
      attachments: ['uploaded-notes'],
      notify: [],
    })
    expect(composer()).toHaveValue('')
  })
  expect(screen.queryByRole('button', { name: 'Cancel reply' })).toBeNull()

  await chooseDiscussion(home, /^Launch prep/)
  expect(composer()).toHaveValue('Launch draft')
  await chooseDiscussion(launch, /^All messages/)
  expect(composer()).toHaveValue('General draft')
  expect(screen.getByText('Replying to Casey')).toBeVisible()
})

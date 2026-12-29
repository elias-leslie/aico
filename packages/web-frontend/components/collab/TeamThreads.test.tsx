import type {
  TeamThread,
  ThreadAction,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Team } from '@/lib/api/project-team'
import css from './TeamThreads.module.css'
import { TeamWindow } from './TeamWindow'
import { teamWindowHref } from './use-team'

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }))
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }))
vi.mock('@/lib/hooks/use-media-query', () => ({ useMediaQuery: () => true }))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({
    status: 'ready',
    role: 'owner',
    email: 'me@example.org',
  }),
}))
afterEach(() => {
  vi.unstubAllGlobals()
})

const post = {
  id: 'a'.repeat(64),
  name: 'Nate',
  author: 'nate',
  text: 'Are the hours correct?',
  at: 1000,
}
const reply = {
  ...post,
  id: 'reply',
  agent: 'Astra',
  text: 'Verify the holiday leaflet.',
}
const item = {
  id: 'item',
  version: 'item-version',
  title: 'Check the map',
  target: '2026-12-24',
  done: false,
  lane: 'next' as const,
  references: [],
}

function fixture(query = '', canSend = true, mine = false) {
  nav.params = new URLSearchParams('project=app&' + query)
  const thread: TeamThread = {
    id: post.id,
    root: mine ? { ...post, author: 'me', name: 'Elias' } : post,
    canEdit: mine && canSend,
    version: 'v1',
    replies: [reply],
    requested: ['me', 'nate'],
    planIds: [],
    references: [],
    updatedAt: 2000,
  }
  const settled = {
    ...thread,
    id: 'older',
    root: { ...post, id: 'older', text: 'Previous decision' },
    requested: [],
    settled: {
      by: 'nate',
      at: 1800,
      outcome: 'noted' as const,
      summary: 'Only confirmed times',
    },
  }
  const members = [
    { id: 'nate', name: 'Nate' },
    { id: 'me', name: 'Elias' },
  ]
  const snapshot: ThreadSnapshot = {
    project: 'app',
    roomId: 'room',
    me: 'me',
    members,
    canSend,
    canAskAgent: canSend,
    threads: [thread, settled],
    plans: [item],
    untrusted: true,
  }
  const team: Team = {
    ...snapshot,
    remote: true,
    revision: 'roomrev',
    older: false,
    localHistory: false,
    enabled: true,
    heartbeatMs: 5000,
    unread: 0,
    members: members.map((m) => ({
      ...m,
      state: 'online',
      focus: null,
      lastSeen: null,
      sessions: [],
    })),
    messages: [
      thread.root,
      { ...post, id: 'new', text: 'Add service details' },
    ].map((m) => ({
      ...m,
      unread: false,
      notified: false,
      mentions: [],
      state: 'published',
      attachments: [
        { id: 'file', name: 'Poster.pdf', type: 'application/pdf', size: 30 },
      ],
    })),
  }
  const records = {
    enabled: true,
    canEdit: canSend,
    records: [
      {
        kind: 'milestone',
        id: item.id,
        heads: [{ version: item.version, data: { ...item, confirmed: false } }],
      },
    ],
  }
  const save = vi.fn((action: ThreadAction) =>
    Response.json({ ...snapshot, threadId: action.threadId ?? thread.id }),
  )
  const plan = vi.fn(() => Response.json(records))
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/team/unread')
      return Response.json({
        projects: [
          {
            id: 'app',
            name: 'Community',
            roomId: 'room',
            online: 1,
            unread: 0,
            latestId: null,
          },
        ],
      })
    if (url.endsWith('/team')) return Response.json(team)
    if (url.endsWith('/records'))
      return init?.body ? plan() : Response.json(records)
    if (url.endsWith('/team/threads'))
      return init?.body
        ? save(JSON.parse(String(init.body)))
        : Response.json(snapshot)
    if (url.includes('/team/agents?'))
      return Response.json({
        sessions: [{ id: 'agent', name: 'Astra', generation: 'gen' }],
        canStart: true,
      })
    if (url.includes('/api/mockups?'))
      return Response.json({
        items: [
          {
            project: 'app',
            id: '123412341234',
            title: 'Christmas card',
            updatedAt: '2026-12-12T12:00:00Z',
            host: 'peer',
            viewUrl: '/api/mockups/123412341234/view?project=app&host=peer',
          },
        ],
      })
    if (url.includes('/team/files?'))
      return Response.json({ id: 'uploaded', name: 'Photo.jpg' })
    throw new Error('Unexpected ' + url)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  const view = () => (
    <QueryClientProvider client={client}>
      <TeamWindow />
    </QueryClientProvider>
  )
  const { rerender } = render(view())
  const navigate = (href: string) => {
    window.history.replaceState(null, '', href)
    nav.params = new URLSearchParams(window.location.search)
    rerender(view())
  }
  return { snapshot, thread, save, plan, fetch, navigate }
}

async function click(name: string | RegExp) {
  fireEvent.click(await screen.findByRole('button', { name }))
}

it('retracts my agent reply from the phone thread without writing a follow-up', async () => {
  const { thread, fetch, save } = fixture()
  thread.replies = [{ ...reply, author: 'me', canRetract: true }]
  await click('1 reply in thread')
  await click('Retract')
  await click('Retract')
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([url, init]) =>
          url.endsWith('/team') &&
          init?.body &&
          JSON.parse(String(init.body)).action === 'retract' &&
          JSON.parse(String(init.body)).id === reply.id,
      ),
    ).toBe(true),
  )
  expect(save).not.toHaveBeenCalled()
})

it('keeps chat and reply drafts through project threads and opens searchable settled discussions', async () => {
  fixture()
  const chat = await screen.findByLabelText('Message the team')
  fireEvent.change(chat, { target: { value: 'Quick chat' } })
  await click('Threads 1')
  expect(chat.closest('[inert]')).not.toBeNull()
  await click('Needs you 1')
  await click(/Are the hours correct/)
  const reply = await screen.findByLabelText('Reply in this thread')
  fireEvent.change(reply, { target: { value: 'Wait for Nate' } })
  await click('Go back')
  await click('Search threads')
  fireEvent.change(screen.getByLabelText('Search discussions and decisions'), {
    target: { value: 'confirmed' },
  })
  await click(/Previous decision/)
  expect(await screen.findByText('Only confirmed times')).toBeVisible()
  await click('Back to chat')
  expect(chat).toHaveValue('Quick chat')
  await click('1 reply in thread')
  expect(await screen.findByLabelText('Reply in this thread')).toHaveValue(
    'Wait for Nate',
  )
})

it('starts from the exact original post with explicit recipients, then changes only the request', async () => {
  const { save } = fixture()
  await click('Start thread')
  const panel = within(screen.getByLabelText('Project threads'))
  expect(panel.getByText('Add service details')).toBeVisible()
  fireEvent.click(panel.getByRole('checkbox', { name: 'Nate' }))
  fireEvent.click(panel.getByRole('button', { name: 'Start thread' }))
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'start',
        messageId: 'new',
        requested: ['nate'],
        roomId: 'room',
      }),
    ),
  )
  expect(save.mock.calls[0][0].text).toBeUndefined()
  await click('Change request')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Nate' }))
  await click('Save request')
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'request',
        threadId: post.id,
        requested: ['me'],
        version: 'v1',
      }),
    ),
  )
})

it('opens a direct request, retries the same answer safely and keeps other requests open', async () => {
  const { save, thread } = fixture('thread=' + post.id)
  save.mockReturnValueOnce(
    Response.json({ detail: 'Offline' }, { status: 503 }),
  )
  const field = await screen.findByLabelText('Reply in this thread')
  fireEvent.change(field, { target: { value: 'Yes' } })
  await click('Answer')
  expect(await screen.findByText('Offline')).toBeVisible()
  expect(field).toHaveValue('Yes')
  thread.requested = ['nate']
  await click('Answer')
  await waitFor(() => expect(field).toHaveValue(''))
  expect(save.mock.calls[0]).toEqual(save.mock.calls[1])
  expect(save.mock.calls[0][0]).toMatchObject({
    action: 'answer',
    text: 'Yes',
    version: 'v1',
  })
  expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull()
  await click('Settle')
  expect(
    screen.getByText(/Settling closes outstanding requests for Nate/),
  ).toBeVisible()
  thread.settled = {
    by: 'me',
    at: 3000,
    outcome: 'answered',
    answerId: 'reply',
  }
  await click(/Use as answer · Astra · Agent for Nate/)
  expect(await screen.findByText('Chosen answer')).toBeVisible()
  expect(save.mock.calls[2][0]).toMatchObject({
    action: 'settle',
    outcome: 'answered',
    answerId: 'reply',
  })
  await click('Reopen')
  await waitFor(() => expect(save.mock.calls[3][0].action).toEqual('reopen'))
})

it('adds a new discussion with existing files, a design, a device photo and a link', async () => {
  const { save } = fixture()
  await click('Threads 1')
  await click('New thread')
  fireEvent.change(screen.getByLabelText('Start a discussion'), {
    target: { value: 'Review this design' },
  })
  fireEvent.click(screen.getByText('Add reference'))
  const design = await screen.findByRole('option', { name: /Christmas card/ })
  const options = screen.getByLabelText(/Project designs/)
  fireEvent.change(options, { target: { value: design.getAttribute('value') } })
  fireEvent.change(options, { target: { value: 'file' } })
  fireEvent.change(screen.getByLabelText('File from this device'), {
    target: { files: [new File(['photo'], 'Photo.jpg')] },
  })
  await screen.findByText('Photo.jpg')
  fireEvent.change(screen.getByLabelText('Web or Drive link'), {
    target: { value: 'https://example.org/map' },
  })
  await click('Add link')
  fireEvent.click(
    within(screen.getByLabelText('Project threads')).getByRole('button', {
      name: 'Start thread',
    }),
  )
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'start',
        text: 'Review this design',
        references: [
          expect.objectContaining({
            kind: 'design',
            id: '123412341234',
            updatedAt: '2026-12-12T12:00:00Z',
          }),
          { kind: 'file', id: 'file' },
          { kind: 'file', id: 'uploaded' },
          expect.objectContaining({
            kind: 'link',
            url: 'https://example.org/map',
          }),
        ],
      }),
    ),
  )
})

it('opens a direct Plan action and asks a specific project agent about that revision', async () => {
  const href = teamWindowHref('app', undefined, {
    action: 'ask',
    plan: item.id,
  })
  expect(href).toBe('/team?project=app&plan=item&action=ask')
  const { save } = fixture(href.split('?')[1])
  await screen.findByRole('option', { name: 'Astra' })
  fireEvent.change(screen.getByLabelText('Agent'), {
    target: { value: 'agent' },
  })
  fireEvent.change(screen.getByLabelText(/What can the agent/), {
    target: { value: 'plan' },
  })
  fireEvent.change(screen.getByLabelText('Instructions'), {
    target: { value: 'Compare map entries' },
  })
  await click('Ask agent')
  await waitFor(() =>
    expect(save.mock.calls[0][0]).toMatchObject({
      action: 'ask-agent',
      mode: 'plan',
      planId: 'item',
      planVersion: 'item-version',
      target: { kind: 'session', id: 'agent', generation: 'gen' },
    }),
  )
})

it('links to an existing Plan revision without changing the item or settling by default', async () => {
  const { save, plan } = fixture('thread=' + post.id)
  await click('Link to Plan')
  expect(screen.getByLabelText('Plan item')).toHaveValue('item')
  await click('Link to Plan')
  await waitFor(() =>
    expect(save.mock.calls[0][0]).toMatchObject({
      action: 'link',
      version: 'v1',
      planId: 'item',
      planVersion: 'item-version',
    }),
  )
  expect(plan).not.toHaveBeenCalled()
})

it('does not settle when adding work conflicts, preserving the Plan draft', async () => {
  const { save, plan } = fixture('thread=' + post.id)
  plan.mockReturnValueOnce(
    Response.json({ detail: 'Review newer changes' }, { status: 409 }),
  )
  await click('Settle')
  await click('Link or add to Plan')
  await click('Add new')
  fireEvent.change(screen.getByLabelText('Title'), {
    target: { value: 'Confirm hours' },
  })
  await click('Add & settle')
  expect(await screen.findByText('Review newer changes')).toBeVisible()
  expect(screen.getByLabelText('Title')).toHaveValue('Confirm hours')
  expect(save).not.toHaveBeenCalled()
})

it('opens a linked Plan row and omits thread writes for a read-only viewer', async () => {
  const { save } = fixture('plan=item', false)
  await waitFor(() =>
    expect(document.activeElement).toHaveAttribute('data-item', 'item'),
  )
  await click('Back to chat')
  expect(screen.queryByRole('button', { name: 'Start thread' })).toBeNull()
  await click('1 reply in thread')
  expect(screen.queryByLabelText('Reply in this thread')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Settle' })).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('opens work already linked through a discussion instead of offering to add a duplicate', async () => {
  const { thread, plan } = fixture()
  thread.planIds = [item.id]
  const link = await screen.findByRole('button', { name: 'View in plan' })
  const source = within(link.closest('article')!)
  fireEvent.click(source.getByLabelText('Message actions for Nate'))
  expect(source.queryByText('Add to plan')).toBeNull()
  fireEvent.click(link)
  await waitFor(() =>
    expect(document.activeElement).toHaveAttribute('data-item', item.id),
  )
  expect(plan).not.toHaveBeenCalled()
})

it('keeps a message draft when a thread version changes, then posts a casual reply against the latest version', async () => {
  const { thread, save } = fixture('thread=' + post.id)
  const editor = await screen.findByLabelText('Reply in this thread')
  fireEvent.change(editor, { target: { value: 'One more question' } })
  save.mockReturnValueOnce(
    Response.json({ detail: 'Discussion changed' }, { status: 409 }),
  )
  thread.version = 'v2'
  await click('Reply')
  expect(await screen.findByText('Discussion changed')).toBeVisible()
  expect(editor).toHaveValue('One more question')
  await click('Reply')
  await waitFor(() =>
    expect(save.mock.calls[1][0]).toMatchObject({
      action: 'reply',
      text: 'One more question',
      version: 'v2',
    }),
  )
  expect(save.mock.calls[0][0].id).not.toBe(save.mock.calls[1][0].id)
  expect(await screen.findByRole('button', { name: 'Answer' })).toBeVisible()
})

it('adds a single Plan item from the original message before settling with its exact version', async () => {
  const { save, plan, fetch } = fixture('thread=' + post.id)
  await click('Settle')
  await click('Link or add to Plan')
  await click('Add new')
  fireEvent.change(screen.getByLabelText('Title'), {
    target: { value: 'Check Christmas hours' },
  })
  plan.mockImplementationOnce(() => {
    expect(save).not.toHaveBeenCalled()
    const request = fetch.mock.calls.find(
      ([url, init]) => url.endsWith('/records') && init?.body,
    )
    const change = JSON.parse(String(request?.[1]?.body))
    expect(change.data.title).toBe('Check Christmas hours')
    expect(change.data.status).toContain(post.id)
    return Response.json({
      enabled: true,
      canEdit: true,
      records: [
        {
          kind: 'milestone',
          id: change.id,
          heads: [{ version: 'created', data: change.data }],
        },
      ],
    })
  })
  await click('Add & settle')
  await waitFor(() =>
    expect(save.mock.calls[0][0]).toMatchObject({
      action: 'settle',
      outcome: 'planned',
      planVersion: 'created',
      planId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      threadId: post.id,
    }),
  )
  expect(plan).toHaveBeenCalledTimes(1)
})

it('marks newer designs and inaccessible references and canonicalizes pasted design and Drive URLs', async () => {
  const { thread, save } = fixture('thread=' + post.id)
  const design = {
    id: 'version',
    author: 'nate',
    at: 1500,
    kind: 'design' as const,
    title: 'Review this',
    updatedAt: '2026-12-11T12:00:00Z',
    available: true,
  }
  thread.references.push(
    {
      ...design,
      designId: '123412341234',
      url: '/api/mockups/123412341234/view?project=app',
    },
    {
      ...design,
      id: 'missing',
      title: 'Unavailable',
      designId: '000000000000',
      url: '/api/mockups/000000000000/view?project=app',
    },
  )
  expect(await screen.findByText(/Newer version available/)).toBeVisible()
  expect(
    screen.getByRole('link', { name: /Review this/ }).getAttribute('href'),
  ).toContain('host=peer')
  expect(screen.getByText(/Needs access/)).toBeVisible()
  expect(screen.queryByRole('link', { name: /Unavailable/ })).toBeNull()
  await click('Add reference')
  const field = screen.getByLabelText('Web or Drive link')
  fireEvent.change(field, {
    target: {
      value: 'https://example.org/api/mockups/123412341234/view?project=app',
    },
  })
  await click('Add link')
  fireEvent.change(field, {
    target: { value: 'https://drive.google.com/file/d/abcde/view?usp=sharing' },
  })
  await click('Add link')
  await click('Attach to thread')
  await waitFor(() =>
    expect(save.mock.calls[0][0].references).toEqual([
      expect.objectContaining({
        kind: 'design',
        id: '123412341234',
        title: 'Christmas card',
        updatedAt: '2026-12-12T12:00:00Z',
      }),
      { kind: 'link', url: 'https://drive.google.com/file/d/%61bcde/view' },
    ]),
  )
})

it('offers only safe HTTPS handoffs for a reference unavailable on this hub', async () => {
  const { thread } = fixture('thread=' + post.id)
  const remote = {
    id: 'remote',
    kind: 'file' as const,
    author: 'nate',
    at: 1000,
    title: 'Original file',
    available: false,
  }
  thread.references.push(
    { ...remote, url: 'https://peer.example.org/file' },
    {
      ...remote,
      id: 'insecure',
      title: 'Other',
      url: 'http://peer.example.org/file',
    },
    {
      ...remote,
      id: 'untrusted',
      title: 'Invalid',
      url: 'javascript:alert(0)',
    },
    {
      ...remote,
      id: 'private',
      title: 'Private',
      url: 'https://me@peer.example.org/file',
    },
  )
  const link = await screen.findByRole('link', {
    name: /Original file.*Open on original hub/,
  })
  expect(link).toHaveAttribute('href', 'https://peer.example.org/file')
  expect(
    screen.queryByRole('link', { name: /Other|Invalid|Private/ }),
  ).toBeNull()
  expect(screen.getAllByText(/Needs access/)).toHaveLength(3)
})

it('starts with a file without copying the private file name into Team text', async () => {
  const { save } = fixture()
  await click('Threads 1')
  await click('New thread')
  fireEvent.click(screen.getByText('Add reference'))
  fireEvent.change(await screen.findByLabelText(/Project designs/), {
    target: { value: 'file' },
  })
  fireEvent.click(
    within(screen.getByLabelText('Project threads')).getByRole('button', {
      name: 'Start thread',
    }),
  )
  await waitFor(() =>
    expect(save.mock.calls[0][0]).toMatchObject({
      text: 'Shared a file',
      references: [{ kind: 'file', id: 'file' }],
    }),
  )
  expect(JSON.stringify(save.mock.calls)).not.toContain('Poster.pdf')
})

it('consumes a deep link once, accepts it again and returns a Plan discussion to the same Plan', async () => {
  const { navigate, thread } = fixture()
  thread.planIds = [item.id]
  expect(
    await screen.findByRole('link', { name: 'Back to Needs you' }),
  ).toHaveAttribute('href', '/needs-you')
  const href = teamWindowHref('app', undefined, {
    action: 'thread',
    id: post.id,
  })
  navigate(href)
  await screen.findByLabelText('Reply in this thread')
  expect(location.search).toBe('?project=app')
  await click('Go back')
  navigate(href)
  await screen.findByLabelText('Reply in this thread')
  await click('Back to chat')
  await click('Plan 1')
  const list = await screen.findByLabelText('Project plan')
  await click('Open thread')
  await screen.findByLabelText('Reply in this thread')
  await click('Go back')
  expect(screen.getByLabelText('Project plan')).toBe(list)
  expect(
    screen.getByRole('button', { name: 'Edit Check the map' }),
  ).toBeVisible()
})

it('keeps list preferences, list and thread positions and an unsent agent draft when switching screens', async () => {
  fixture()
  await click('Threads 1')
  await click('Search threads')
  fireEvent.change(screen.getByLabelText('Search discussions and decisions'), {
    target: { value: 'hours' },
  })
  await click('Needs you 1')
  const row = screen.getByRole('button', { name: /Are the hours correct/ })
  row.closest('.' + css.scroll)!.scrollTop = 69
  fireEvent.click(row)
  const discussion = () =>
    screen.getByText('Verify the holiday leaflet.').closest('.' + css.scroll)!
  discussion().scrollTop = 81
  await click('Ask agent')
  await screen.findByRole('option', { name: 'Astra' })
  fireEvent.change(screen.getByLabelText('Agent'), {
    target: { value: 'agent' },
  })
  fireEvent.change(screen.getByLabelText('Instructions'), {
    target: { value: 'Check details' },
  })
  fireEvent.click(screen.getByText('Add reference'))
  fireEvent.change(await screen.findByLabelText(/Project designs/), {
    target: { value: 'file' },
  })
  fireEvent.change(screen.getByLabelText('Web or Drive link'), {
    target: { value: 'https://example.org/later' },
  })
  await click('Go back')
  expect(discussion().scrollTop).toBe(81)
  await click('Back to chat')
  await click('Threads 1')
  expect(screen.getByLabelText('Search discussions and decisions')).toHaveValue(
    'hours',
  )
  expect(screen.getByRole('button', { name: 'Needs you 1' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect(
    screen
      .getByRole('button', { name: /Are the hours correct/ })
      .closest('.' + css.scroll)!.scrollTop,
  ).toBe(69)
  await click(/Are the hours correct/)
  expect(discussion().scrollTop).toBe(81)
  await click('Ask agent')
  expect(screen.getByLabelText('Instructions')).toHaveValue('Check details')
  expect(screen.getByLabelText('Agent')).toHaveValue('agent')
  expect(screen.getByLabelText('Web or Drive link')).toHaveValue(
    'https://example.org/later',
  )
  expect(screen.getByRole('button', { name: /Poster.pdf/ })).toBeVisible()
  await click('Cancel')
  await click('Ask agent')
  expect(screen.getByLabelText('Instructions')).toHaveValue('')
})

it('keeps the newly added work selected across a settlement conflict and sends the chosen answer and summary', async () => {
  const { thread, save, plan } = fixture('thread=' + post.id)
  plan.mockReturnValueOnce(
    Response.json({
      enabled: true,
      canEdit: true,
      records: [
        {
          kind: 'milestone',
          id: 'fresh',
          heads: [
            {
              version: 'created',
              data: {
                ...item,
                title: 'Confirm hours',
                status:
                  'plan:' +
                  JSON.stringify({
                    messageId: post.id,
                    lane: 'next',
                    rank: 1,
                    phase: '',
                  }),
              },
            },
          ],
        },
      ],
    }),
  )
  save.mockReturnValueOnce(
    Response.json({ detail: 'Check the latest reply' }, { status: 409 }),
  )
  await click('Settle')
  await click('Link or add to Plan')
  fireEvent.change(screen.getByLabelText(/Chosen answer/), {
    target: { value: 'reply' },
  })
  fireEvent.change(screen.getByLabelText(/Decision summary/), {
    target: { value: 'Confirm times before publishing' },
  })
  await click('Add new')
  thread.version = 'v2'
  await click('Add & settle')
  expect(await screen.findByText('Check the latest reply')).toBeVisible()
  expect(screen.getByLabelText('Plan item')).toHaveValue('fresh')
  await click('Link & settle')
  await waitFor(() =>
    expect(save.mock.calls[1][0]).toMatchObject({
      action: 'settle',
      outcome: 'planned',
      version: 'v2',
      planId: 'fresh',
      planVersion: 'created',
      answerId: 'reply',
      summary: 'Confirm times before publishing',
    }),
  )
  expect(plan).toHaveBeenCalledTimes(1)
})

it('opens a reference carrier in its original discussion, reveals an offline conflict, and omits read-only recipients', async () => {
  const { thread, snapshot } = fixture()
  thread.filePostIds = ['new']
  thread.conflict = { by: 'nate', at: 1500, outcome: 'noted' }
  snapshot.members.push({ name: 'Read only', id: 'viewer', canRespond: false })
  const message = await screen.findByText('Add service details')
  const row = within(message.closest('article')!)
  fireEvent.click(await row.findByRole('button', { name: '1 reply in thread' }))
  expect(await screen.findByText(/A decision made offline/)).toHaveTextContent(
    'Nate',
  )
  await click('Change request')
  expect(screen.getByRole('checkbox', { name: 'Nate' })).toBeChecked()
  expect(screen.queryByRole('checkbox', { name: 'Read only' })).toBeNull()
})

it('edits the opening message and title with history, preserving the reply draft and plan', async () => {
  const { save, thread, snapshot } = fixture('', true, true)
  thread.planIds = [item.id]
  save.mockImplementationOnce((action) => {
    thread.revisions = [
      { id: 'edit', title: action.title, text: action.text!, at: 3123 },
    ]
    thread.version = 'v2'
    return Response.json({ ...snapshot, threadId: thread.id })
  })
  await click('1 reply in thread')
  const panel = within(screen.getByLabelText('Project threads'))
  fireEvent.change(await panel.findByLabelText('Reply in this thread'), {
    target: { value: 'My draft' },
  })
  await click('Edit thread')
  expect(panel.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  expect(panel.getByLabelText('Opening message')).toHaveValue(post.text)
  fireEvent.change(panel.getByLabelText('Opening message'), {
    target: { value: 'Check Sunday hours.' },
  })
  fireEvent.change(panel.getByLabelText('Thread title (optional)'), {
    target: { value: 'Largo' },
  })
  await click('Save changes')
  expect(await panel.findByText('Largo')).toBeVisible()
  expect(panel.getByText('Check Sunday hours.')).toBeVisible()
  expect(screen.getByText('1 reply in thread · Edited')).toBeInTheDocument()
  expect(panel.getByLabelText('Reply in this thread')).toHaveValue('My draft')
  expect(panel.getByText(reply.text)).toBeVisible()
  expect(panel.getByText(item.title)).toBeVisible()
  fireEvent.click(panel.getByText(/View history/))
  expect(panel.getByText(post.text)).toBeVisible()
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'edit',
      threadId: thread.id,
      version: 'v1',
      title: 'Largo',
      text: 'Check Sunday hours.',
    }),
  )
})

it('hides thread editing for other authors while keeping their discussion open for replies', async () => {
  fixture()
  await click('1 reply in thread')
  expect(await screen.findByLabelText('Reply in this thread')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Edit thread' })).toBeNull()
})

it('preserves a stale edit and waits for explicit review before saving against a new version', async () => {
  const { save, thread } = fixture('', true, true)
  await click('1 reply in thread')
  await click('Edit thread')
  fireEvent.change(screen.getByLabelText('Opening message'), {
    target: { value: 'My correction' },
  })
  thread.version = 'v2'
  thread.revisions = [{ id: 'new', text: 'Concurrent correction', at: 4000 }]
  save.mockReturnValueOnce(
    Response.json({ detail: 'Review the latest changes' }, { status: 409 }),
  )
  await click('Save changes')
  expect(await screen.findByText('Concurrent correction')).toBeVisible()
  expect(screen.getByLabelText('Opening message')).toHaveValue('My correction')
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  await click('Keep my draft')
  await click('Save changes')
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
  expect(save.mock.calls[1][0]).toMatchObject({
    text: 'My correction',
    version: 'v2',
  })
})

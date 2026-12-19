import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {
  Team,
  TeamAction,
  TeamMember,
  TeamMessage,
} from '@/lib/api/project-team'
import { emptyDraft, TeamComposer, type TeamDraft } from './TeamComposer'
import { readReviewText } from './TeamReviewData'

const member = (id: string, name: string): TeamMember => ({
  id,
  name,
  state: 'offline',
  focus: null,
  lastSeen: null,
  sessions: [],
})

const team: Team = {
  roomId: 'current-room',
  revision: 'revision',
  older: false,
  localHistory: false,
  enabled: true,
  canSend: true,
  me: 'me',
  remote: false,
  members: [
    member('me', 'Nadia'),
    member('nate', 'Nate Freeman'),
    member('nia', 'Nia White'),
  ],
  messages: [],
  unread: 0,
  heartbeatMs: 20000,
}

const message: TeamMessage = {
  id: 'message-id',
  author: 'nate',
  name: 'Nate Freeman',
  text: 'Can you review this?\nThe second line is context.',
  attachments: [],
  state: 'local',
  at: 1,
  unread: false,
  notified: false,
  mentions: ['me'],
}

type Send = Extract<TeamAction, { action: 'send' | 'ask-agent' }>

function setup({
  initial = emptyDraft,
  reply = null,
  topic,
  current = team,
  send = vi.fn<(body: Send) => Promise<void>>().mockResolvedValue(undefined),
}: {
  initial?: TeamDraft
  reply?: TeamMessage | null
  topic?: string
  current?: Team
  send?: (body: Send) => Promise<void>
} = {}) {
  const cancel = vi.fn()
  function Harness() {
    const [draft, save] = useState(initial)
    const [quote, setQuote] = useState(reply)
    return (
      <TeamComposer
        project="app"
        team={current}
        draft={draft}
        save={save}
        send={send}
        reply={quote}
        topic={topic}
        onCancelReply={() => {
          setQuote(null)
          cancel()
        }}
      />
    )
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
    </QueryClientProvider>,
  )
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Message the team',
  })
  const enter = () => fireEvent.keyDown(input, { key: 'Enter' })
  const type = (value: string) =>
    fireEvent.change(input, {
      target: {
        value,
        selectionStart: value.length,
        selectionEnd: value.length,
      },
    })
  return { input, enter, type, send, cancel }
}

function agentRoom(members = team.members) {
  const request = vi.fn().mockImplementation(async () =>
    Response.json({
      sessions: [
        { id: 'aabb1234', generation: 'generation', name: 'Release helper' },
        {
          id: 'efefabcd',
          generation: 'new-generation',
          name: 'Research',
          agent: 'Codex D98BB9',
          agentRole: 'coordinator',
        },
      ],
      canStart: true,
    }),
  )
  vi.stubGlobal('fetch', request)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  return {
    request,
    ...setup({
      current: { ...team, members, canAskAgent: true },
      topic: 'Release plan',
    }),
  }
}

it('offers a project agent alongside people and asks only after target selection and submission', async () => {
  const { input, type, enter, send, request } = agentRoom()
  type('@')
  const list = screen.getByRole('listbox')
  expect(within(list).getByRole('option', { name: /@agent/ })).toBeVisible()
  expect(
    within(list).getByRole('option', { name: 'Nate Freeman' }),
  ).toBeVisible()
  type('@Ag')
  expect(screen.getByRole('option', { name: /@agent/ })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  type('@agent')
  expect(request).not.toHaveBeenCalled()
  enter()
  expect(input).toHaveValue('')
  expect(screen.getByText(/earlier messages in this discussion/i)).toBeVisible()
  await screen.findByRole('option', { name: 'Finn · Release helper' })
  expect(
    screen.getByRole('option', {
      name: 'Felix · Coordinator · Codex #D98BB9 — Research',
    }),
  ).toBeInTheDocument()
  const picker = screen.getByRole('combobox', { name: 'Agent' })
  expect(picker).toHaveFocus()
  fireEvent.change(picker, { target: { value: 'aabb1234' } })
  // Native selects fire change on each arrow press. Keep focus for further choices.
  expect(picker).toHaveFocus()
  input.focus()
  type('Check the release')
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Post and ask agent' }))
  await waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'ask-agent',
        target: { kind: 'session', id: 'aabb1234', generation: 'generation' },
        text: '[#Release plan]\nCheck the release',
      }),
    ),
  )
  expect(request).toHaveBeenCalledWith(
    '/api/projects/app/team/agents?roomId=current-room',
    expect.anything(),
  )
})

it('accepts a clicked agent suggestion in a solo room without losing text or posting', async () => {
  const { input, type, send } = agentRoom([team.members[0]])
  type('Check @ag')
  fireEvent.click(screen.getByRole('option', { name: /@agent/ }))
  expect(input).toHaveValue('Check ')
  expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  await screen.findByRole('option', { name: 'Start a new agent' })
  fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), {
    target: { value: 'fresh' },
  })
  expect(
    screen.getByRole('button', { name: 'Post and ask agent' }),
  ).toBeEnabled()
  expect(send).not.toHaveBeenCalled()
})

it('lets the sender keep typing after @agent space and explicitly return to Team only', async () => {
  const { input, type, enter, send } = agentRoom()
  input.focus()
  type('@agent')
  type('@agent ')
  expect(input).toHaveValue('')
  expect(input).toHaveFocus()
  type('Is this live?')
  enter()
  expect(send).not.toHaveBeenCalled()
  const picker = screen.getByRole('combobox', { name: 'Agent' })
  fireEvent.change(picker, { target: { value: '' } })
  expect(screen.queryByRole('combobox')).toBeNull()
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'send',
        text: '[#Release plan]\nIs this live?',
        notify: [],
      }),
    ),
  )
})

it('keeps @agent literal on dismissal and retains the toolbar shortcut', async () => {
  const { input, type, enter, send, request } = agentRoom()
  type('@agent')
  fireEvent.keyDown(input, { key: 'Escape' })
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'send',
        text: '[#Release plan]\n@agent',
      }),
    ),
  )
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(
    screen.getByRole('button', { name: 'Choose a project agent' }),
  )
  expect(
    await screen.findByRole('option', { name: 'Finn · Release helper' }),
  ).toBeVisible()
})

it('suggests only other room members and selects the highlighted notification with the keyboard', async () => {
  const { input, type, enter, send } = setup()
  input.focus()
  type('Please take a look @N')
  const suggestions = screen.getByRole('listbox', {
    name: 'Choose someone to notify',
  })
  expect(
    within(suggestions).queryByRole('option', { name: 'Nadia' }),
  ).toBeNull()
  expect(
    within(suggestions).getByRole('option', { name: 'Nate Freeman' }),
  ).toHaveAttribute('aria-selected', 'true')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(
    within(suggestions).getByRole('option', { name: 'Nia White' }),
  ).toHaveAttribute('aria-selected', 'true')
  enter()
  expect(send).not.toHaveBeenCalled()
  expect(input).toHaveValue('Please take a look @Nia White ')
  expect(input).toHaveFocus()
  expect(
    screen.getByRole('list', { name: 'People to notify' }),
  ).toHaveTextContent('Nia White')
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Please take a look @Nia White',
        roomId: team.roomId,
        notify: ['nia'],
      }),
    ),
  )
  await waitFor(() => expect(input).toHaveValue(''))
})

it('dismisses suggestions without notifying anyone and ignores email addresses', async () => {
  const { input, type, enter, send } = setup()
  type('Write to nate@example.org')
  expect(screen.queryByRole('listbox')).toBeNull()
  type('Thanks @nate')
  expect(screen.getByRole('listbox')).toBeVisible()
  expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false)
  expect(screen.queryByRole('listbox')).toBeNull()
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Thanks @nate',
        notify: [],
      }),
    ),
  )
})

it('lets a user remove an explicit notification without changing their text', async () => {
  const { input, type, enter, send } = setup()
  type('@Nat')
  fireEvent.click(screen.getByRole('option', { name: 'Nate Freeman' }))
  expect(input).toHaveValue('@Nate Freeman ')
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove notification for Nate Freeman',
    }),
  )
  expect(input).toHaveValue('@Nate Freeman ')
  expect(screen.queryByRole('list', { name: 'People to notify' })).toBeNull()
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ notify: [] })),
  )
})

it('lets the separate notification picker add someone without editing the message', async () => {
  const { input, type, enter, send } = setup()
  type('Draft text')
  fireEvent.click(screen.getByRole('button', { name: 'Notify people' }))
  const nate = screen.getByRole('checkbox', { name: 'Nate Freeman' })
  expect(nate).toHaveFocus()
  fireEvent.click(nate)
  expect(input).toHaveValue('Draft text')
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Draft text',
        notify: ['nate'],
      }),
    ),
  )
})

it('focuses a reply without editing the draft and preserves the quote across an exact retry', async () => {
  const send = vi
    .fn<(body: Send) => Promise<void>>()
    .mockRejectedValueOnce(new Error('Disconnected'))
    .mockResolvedValueOnce(undefined)
  const { input, type, enter, cancel } = setup({ reply: message, send })
  expect(input).toHaveFocus()
  expect(input).toHaveValue('')
  expect(screen.getByText('Replying to Nate Freeman')).toBeVisible()
  type('I’ll review it.')
  enter()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Your draft is still here.',
  )
  expect(input).toHaveValue('I’ll review it.')
  expect(screen.getByText('Replying to Nate Freeman')).toBeVisible()
  expect(cancel).not.toHaveBeenCalled()
  const first = send.mock.calls[0][0]
  expect(first).toMatchObject({
    text: '> Nate Freeman: Can you review this? The second line is context.\n\nI’ll review it.',
    notify: [],
  })
  enter()
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  expect(send.mock.calls[1][0]).toEqual(first)
  expect(input).toHaveValue('')
})

it('shows an attached filename in a quote and canceling leaves the draft intact', async () => {
  const { input, enter, send, cancel } = setup({
    initial: { ...emptyDraft, text: 'I have it.' },
    reply: {
      ...message,
      text: '',
      attachments: [
        { id: 'file', name: 'review.pdf', type: 'application/pdf', size: 184 },
      ],
    },
  })
  expect(screen.getByText('review.pdf')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel reply' }))
  expect(input).toHaveValue('I have it.')
  expect(cancel).toHaveBeenCalledOnce()
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'I have it.',
        notify: [],
      }),
    ),
  )
})

it('caps the full quote and gives the draft the rest of the wire length', async () => {
  const { type, input, enter, send } = setup({
    reply: { ...message, text: 'long '.repeat(60) },
  })
  expect(input.maxLength).toBe(3828)
  type('x'.repeat(3828))
  enter()
  await waitFor(() => expect(send).toHaveBeenCalled())
  const submitted = vi.mocked(send).mock.calls[0][0].text
  const [quote, body] = submitted.split('\n\n')
  expect(quote).toHaveLength(170)
  expect(quote).toMatch(/^> Nate Freeman: .+…$/)
  expect(body).toHaveLength(3828)
  expect(submitted).toHaveLength(4000)
})

it('puts the topic before the quote, reserves space for both, and retries the same message', async () => {
  const send = vi
    .fn<(body: Send) => Promise<void>>()
    .mockRejectedValueOnce(new Error('Disconnected'))
    .mockResolvedValueOnce(undefined)
  const { input, type, enter } = setup({
    topic: 'planning',
    reply: message,
    send,
  })
  const prefix =
    '[#planning]\n> Nate Freeman: Can you review this? The second line is context.\n\n'
  expect(input.maxLength).toBe(4000 - prefix.length)
  enter()
  expect(send).not.toHaveBeenCalled()
  type('I have time today.')
  enter()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Your draft is still here.',
  )
  expect(send.mock.calls[0][0]).toMatchObject({
    text: prefix + 'I have time today.',
    notify: [],
  })
  enter()
  await waitFor(() => expect(input).toHaveValue(''))
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0])
})

it('uploads two files at once, collects an in-flight success and retries only missing files in draft order', async () => {
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const uploaded = (id: string) =>
    Response.json({ id, size: 1, name: id, type: 'text/plain' })
  const request = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(uploaded('one'))
    .mockResolvedValueOnce(uploaded('three'))
  vi.stubGlobal('fetch', request)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const { send, enter } = setup()
  const files = ['one', 'two', 'three'].map((name) => new File(['x'], name))
  fireEvent.change(screen.getByLabelText('Choose files'), { target: { files } })
  enter()
  expect(request).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Uploading 0 of 3 files…')).toBeVisible()
  first.resolve(
    Response.json({ detail: 'Upload interrupted.' }, { status: 503 }),
  )
  await first.promise
  expect(screen.getByLabelText('Sending message')).toBeDisabled()
  second.resolve(uploaded('two'))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Upload interrupted.',
  )
  expect(request).toHaveBeenCalledTimes(2)
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByText('On this hub')).toBeVisible()
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: ['one', 'two', 'three'],
      }),
    ),
  )
  const names = request.mock.calls.map(([, init]) => {
    const file = init?.body instanceof FormData && init.body.get('file')
    return file instanceof File ? file.name : null
  })
  expect(names).toEqual(['one', 'two', 'one', 'three'])
})

it('shares pasted Drive links without forwarding account, query, or private access details', async () => {
  const { type, enter, send } = setup()
  const doc = 'https://docs.google.com/document/u/0/d/1project/edit'
  for (const url of [
    `${doc}?resourcekey=private`,
    `${doc}?%72esourcekey=private`,
    `${doc}?token=private`,
    `${doc}?usp=sharing#resourcekey=private`,
    doc.replace('docs.', 'user:pass@docs.'),
    doc.replace('1project', `%67hp_${'x'.repeat(35)}`),
  ]) {
    type(`Review ${url}`)
    enter()
    expect(send).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/Drive/)
  }
  type(
    `Review ${doc}?usp=sharing and https://drive.google.com/drive/mobile/folders/1team?usp=drive_link.`,
  )
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Review https://docs.google.com/document/d/%31project/edit and https://drive.google.com/drive/folders/%31team.',
      }),
    ),
  )
})

it('directs oversized files to Drive before reading or sending them', () => {
  const { send } = setup({ current: { ...team, maxFileBytes: 1 } })
  const file = new File(['xx'], 'design.pdf')
  fireEvent.change(screen.getByLabelText('Choose files'), {
    target: { files: [file] },
  })
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Use Drive for larger files.',
  )
  expect(screen.queryByText('design.pdf')).toBeNull()
  expect(screen.getByLabelText('Send message')).toBeDisabled()
  expect(send).not.toHaveBeenCalled()
})

it('uses the uploaded Team attachment ID in the review and preserves it across a send retry', async () => {
  const uploaded = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
  const key = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
  const digest = 'a1'.repeat(32)
  const send = vi
    .fn<(body: Send) => Promise<void>>()
    .mockRejectedValueOnce(new Error('Disconnected'))
    .mockResolvedValueOnce(undefined)
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        id: uploaded,
        name: 'events.png',
        type: 'image/png',
        size: 3,
      }),
      { headers: { 'Content-Type': 'application/json' } },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  setup({
    send,
    initial: {
      ...emptyDraft,
      files: [
        { key, file: new File(['png'], 'events.png', { type: 'image/png' }) },
      ],
      review: {
        id: 'cccccccc-cccc-4ccc-accc-cccccccccccc',
        width: 390,
        height: 844,
        captures: [
          {
            key,
            digest,
            name: 'Review',
            page: 'https://review.example.org/events',
          },
        ],
      },
    },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await screen.findByRole('alert')
  const first = send.mock.calls[0][0]
  expect(first.attachments).toEqual([uploaded])
  expect(readReviewText(first.text).version?.captures).toMatchObject([
    { file: uploaded, digest },
  ])
  expect(first.text).not.toContain(key)
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[1][0]).toEqual(first)
  expect(
    fetch.mock.calls.filter(([url]) => String(url).includes('/files?')),
  ).toHaveLength(1)
})

it('keeps dictated items in one Team post, including a multiline insertion and an empty last item', async () => {
  const { input, enter, type, send } = setup()
  const list = screen.getByRole('button', { name: 'Numbered list' })
  fireEvent.click(list)
  expect(input.value).toBe('1. ')
  expect(input.selectionStart).toBe(3)
  type('1. Homepage')
  enter()
  expect(input.value).toBe('1. Homepage\n2. ')
  type(input.value + 'Contact page\nSample profile')
  expect(input.value).toBe('1. Homepage\n2. Contact page\n3. Sample profile')
  enter()
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      text: '1. Homepage\n2. Contact page\n3. Sample profile',
    }),
  )
  await waitFor(() => expect(input.value).toBe(''))
  expect(list.getAttribute('aria-pressed')).toBe('false')
})

it('turns an existing draft into a list and restores normal Enter without sending during composition', () => {
  const { input, enter, type, send } = setup()
  type('One\nTwo')
  const list = screen.getByRole('button', { name: 'Numbered list' })
  fireEvent.click(list)
  expect(input.value).toBe('1. One\n2. Two')
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(input.value).toBe('1. One\n2. Two')
  fireEvent.click(list)
  expect(input.value).toBe('One\nTwo')
  enter()
  expect(send).toHaveBeenCalledTimes(1)
})

it('distinguishes asking a shared coordinator from starting a project agent on a chosen VM', async () => {
  const { request, type, enter, send } = agentRoom()
  request.mockImplementation(async () =>
    Response.json({
      sessions: [
        {
          id: 'aabb1133',
          generation: 'g',
          name: 'via owner',
          agent: 'Codex AABBCC',
          agentRole: 'coordinator',
          requestOnly: true,
        },
      ],
      canStart: false,
      startOn: ['collab-app'],
      launchTools: [{ host: 'collab-app', tools: ['codex', 'claude-code'] }],
    }),
  )
  type('Test @agent')
  enter()
  const coordinator = await screen.findByRole('option', {
    name: /via owner · Request only/,
  })
  const picker = screen.getByRole('combobox', { name: 'Agent' })
  fireEvent.change(picker, {
    target: { value: coordinator.getAttribute('value') },
  })
  expect(screen.getByText(/Your session access stays the same/)).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Start a new agent' })).toBeNull()
  const vm = screen.getByRole('option', {
    name: 'Start a new agent on collab-app',
  })
  fireEvent.change(picker, { target: { value: vm.getAttribute('value') } })
  const toolPicker = screen.getByRole('combobox', { name: 'Tool' })
  expect(toolPicker).toHaveValue('codex')
  fireEvent.change(toolPicker, { target: { value: 'claude-code' } })
  enter()
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ask-agent',
        target: { kind: 'fresh', host: 'collab-app', tool: 'claude-code' },
      }),
    ),
  )
})

it('keeps the draft and blocks stale VM requests when a refresh finds no available agents', async () => {
  const { request, type, enter, send, input } = agentRoom()
  request
    .mockImplementationOnce(async () =>
      Response.json({
        sessions: [
          {
            id: 'aabb1133',
            generation: 'g',
            host: 'collab-app',
            name: 'Design',
          },
        ],
        canStart: false,
      }),
    )
    .mockImplementation(async () =>
      Response.json({ sessions: [], canStart: false }),
    )
  type('Test @agent')
  enter()
  await screen.findByRole('option', { name: 'collab-app · Nitro · Design' })
  fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), {
    target: { value: 'aabb1133' },
  })
  const post = screen.getByRole('button', { name: 'Post and ask agent' })
  expect(post).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh agents' }))
  await screen.findByText(/No project agents or machines are available/)
  expect(input).toHaveValue('Test ')
  expect(post).toBeDisabled()
  enter()
  expect(send).not.toHaveBeenCalled()
})

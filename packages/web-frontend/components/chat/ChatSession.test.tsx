import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchCapture, uploadCapture } from '@/lib/api/captures'
import type { ChatView } from '@/lib/chat'
import { setFilesOpener } from '@/lib/files-opener'
import { useShownSessionInput } from '@/lib/frame/session-input'
import { addToDraft, currentDraft } from '@/lib/insert-chat'
import { ChatSession } from './ChatSession'

vi.mock('@/lib/api/captures', async (original) => ({
  ...(await original<typeof import('@/lib/api/captures')>()),
  uploadCapture: vi.fn(),
  fetchCapture: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
class Stream extends EventTarget {
  static current: Stream
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
  constructor() {
    super()
    Stream.current = this
  }
}
const view = (extra: Partial<ChatView> = {}): ChatView => ({
  id: '0123abcd',
  title: 'Check the note merge',
  role: 'implementation',
  cwd: '/scratch/chat',
  state: 'idle',
  updatedAt: 1000,
  startedAt: 1000,
  model: 'first',
  nextModel: 'first',
  firstModel: 'first',
  last: 'Answer',
  draft: '',
  queued: [],
  note: null,
  effort: null,
  partial: null,
  parent: null,
  branchTurn: null,
  questions: [],
  chain: [
    { id: 'first', effort: 'high' },
    { id: 'second', effort: 'high' },
  ],
  handoffs: [],
  tools: [],
  totals: {
    startedAt: 1000,
    tokens: { input: 12, cacheRead: 3, cacheWrite: 0, output: 4 },
    toolCalls: 0,
  },
  outcome: null,
  messages: [
    {
      seq: 0,
      role: 'user',
      model: null,
      turn: 1,
      at: new Date(1000).toISOString(),
      stop_reason: null,
      content: [{ type: 'text', text: 'First question' }],
      meta: {},
      outcome: null,
      input: null,
      cache_read: null,
      cache_write: null,
      output: null,
    },
    {
      seq: 1,
      role: 'assistant',
      model: 'first',
      turn: 1,
      at: new Date(2000).toISOString(),
      stop_reason: 'stop',
      content: [{ type: 'text', text: 'Answer with `code`.' }],
      meta: {},
      outcome: null,
      input: 12,
      cache_read: 3,
      cache_write: 0,
      output: 4,
    },
  ],
  ...extra,
})
function show(chat: ChatView, onImages?: () => void, ownerMenu = false) {
  vi.stubGlobal('EventSource', Stream)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    value: vi.fn(),
    configurable: true,
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(['aico-chat', chat.id], chat)
  const fetcher = vi.fn(
    async (..._args: Parameters<typeof fetch>) =>
      new Response(JSON.stringify(chat), {
        headers: { 'Content-Type': 'application/json' },
      }),
  )
  vi.stubGlobal('fetch', fetcher)
  const rendered = render(
    <QueryClientProvider client={client}>
      <ChatSession
        id={chat.id}
        onImages={onImages}
        reviewing={!!onImages}
        temporaryJoin={chat.temporary_join}
        joinSession={
          ownerMenu
            ? {
                id: chat.id,
                generation: `chat:${chat.startedAt}`,
                name: chat.title,
                publicHost: 'aico.example',
              }
            : undefined
        }
      />
    </QueryClientProvider>,
  )
  return { client, fetcher, rendered }
}
afterEach(() => {
  vi.unstubAllGlobals()
})
describe('desktop chat', () => {
  it('reports a confirmed chat end separately from revoked access', () => {
    const chat = view({ state: 'ended' })
    show(chat)
    const badge = renderHook(() => useShownSessionInput(chat.id)).result
    expect(badge.current).toBe('ended')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it.each([
    [403, 'unavailable'],
    [404, 'unavailable'],
    [502, 'offline'],
    [503, 'offline'],
  ] as const)('reports chat open error %i as %s', async (status, expected) => {
    const chat = view()
    const { client, fetcher } = show(chat)
    const badge = renderHook(() => useShownSessionInput(chat.id)).result
    fetcher.mockResolvedValueOnce(
      Response.json({ error: 'failed' }, { status }),
    )
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['aico-chat', chat.id] })
    })
    await waitFor(() => expect(badge.current).toBe(expected))
  })

  it('shows Allow Join and copies the public URL from a local owner chat', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    show(view(), undefined, true)
    fireEvent.click(screen.getByLabelText('Session menu'))
    expect(screen.getByText('Allow Join')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy session link' }))
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        'https://aico.example/?session=0123abcd',
      ),
    )
  })

  it('starts shared chats in Watch, allows only text after Join and removes the view on revocation', async () => {
    const chat = view({ temporary_join: true, state: 'working' })
    const { fetcher } = show(chat, vi.fn())
    const badge = renderHook(() => useShownSessionInput(chat.id)).result
    expect(badge.current).toBe('join')
    expect(currentDraft()).toBeNull()
    expect(screen.getByText('First question')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByLabelText('Session menu')).toBeNull()
    expect(screen.queryByLabelText('Return to images')).toBeNull()
    expect(screen.queryByText('Branch from here')).toBeNull()
    expect(screen.queryByText('Stop')).toBeNull()
    expect(screen.queryByLabelText('Details: tokens, models, run')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Join' }))
    expect(badge.current).toBe('type')
    const input = screen.getByRole('textbox', { name: 'Message' })
    expect(screen.queryByLabelText('Add photos or files')).toBeNull()
    expect(screen.queryByLabelText('Stop this reply')).toBeNull()
    expect(screen.queryByLabelText('Model')).toBeNull()
    expect(screen.queryByLabelText('Reasoning effort')).toBeNull()
    fireEvent.change(input, { target: { value: 'Try the next design' } })
    fireEvent.blur(input)
    expect(fetcher).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input).toHaveValue(''))
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      `/api/chat/${chat.id}/send`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'Try the next design' }),
      }),
    )
    const stream = Stream.current
    act(() => {
      stream.dispatchEvent(new Event('revoked'))
    })
    expect(stream.close).toHaveBeenCalled()
    expect(badge.current).toBe('unavailable')
    expect(
      screen.getByText('This chat is no longer shared with you'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText('First question')).toBeNull()
  })

  it('stops input on a refused send even if the revoke event has not arrived', async () => {
    const { fetcher } = show(view({ temporary_join: true }))
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 403 }))
    fireEvent.click(screen.getByRole('button', { name: 'Join' }))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Hello' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByText('This chat is no longer shared with you')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('removes the composer if the session list withdraws the grant first', () => {
    const chat = view({ temporary_join: true })
    const { rendered, client } = show(chat)
    fireEvent.click(screen.getByRole('button', { name: 'Join' }))
    rendered.rerender(
      <QueryClientProvider client={client}>
        <ChatSession id={chat.id} temporaryJoin={false} />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText('First question')).toBeNull()
    expect(screen.queryByText('Branch from here')).toBeNull()
    expect(
      screen.getByText('This chat is no longer shared with you'),
    ).toBeInTheDocument()
  })

  it('keeps the working folder in the heading for chats outside a project', () => {
    const chat = view({ cwd: '/scratch/Letters/' })
    show(chat)
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Letters')
    expect(heading).toHaveTextContent(chat.title)
  })

  it('adds a session to a writable draft without a send, and rejects it once disconnected', async () => {
    const chat = view({ draft: 'Check' })
    const { fetcher } = show(chat)
    const draft = currentDraft()
    if (!draft) throw new Error('No active chat draft')
    expect(draft.id).toBe(chat.id)
    await expect(addToDraft(['other tab'], true, draft)).rejects.toThrow(
      /draft changed/,
    )
    await act(async () => {
      await addToDraft(
        ['Aico', 'session', 'a1b2c3d4', 'Fairfax research'],
        false,
        draft,
      )
    })
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Check Aico session a1b2c3d4 "Fairfax research" ',
    )
    act(() => Stream.current.onerror?.())
    expect(currentDraft()).toBeNull()
    await expect(addToDraft(['again'], false, draft)).rejects.toThrow(
      /draft changed/,
    )
    expect(
      fetcher.mock.calls.some(([url]) => String(url).endsWith('/send')),
    ).toBe(false)
  })

  it('appends image references to an existing draft, preserving its attachments without a send', async () => {
    vi.mocked(fetchCapture).mockResolvedValueOnce({
      id: 'abc123def456',
      name: 'already-attached.jpg',
    } as Awaited<ReturnType<typeof fetchCapture>>)
    const chat = view({
      id: 'insertion-test',
      draft: 'Compare',
      draftAttachments: ['abc123def456'],
    })
    const { fetcher } = show(chat)
    await act(async () => {
      await addToDraft(['/x one.png', '/x2.jpg'], false)
    })
    const draft = 'Compare "/x one.png" /x2.jpg '
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(draft)
    expect(fetcher).toHaveBeenCalledWith(
      `/api/chat/${chat.id}/draft`,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ draft, attachments: ['abc123def456'] }),
      }),
    )
    expect(
      fetcher.mock.calls.some(([url]) => String(url).endsWith('/send')),
    ).toBe(false)
  })
  it('opens a stored chat image at its real block number and offers a shortcut back to it', () => {
    const chat = view()
    chat.messages[0].content = [
      { type: 'text', text: 'Check this' },
      { type: 'image', mimeType: 'image/png' },
    ]
    const onImages = vi.fn()
    const open = vi.fn()
    setFilesOpener(open)
    try {
      show(chat, onImages)
      fireEvent.click(screen.getByRole('button', { name: 'View image 1' }))
      expect(open).toHaveBeenCalledWith({
        kind: 'images',
        selected: { chat: chat.id, seq: chat.messages[0].seq, index: 1 },
      })
      fireEvent.click(screen.getByLabelText('Return to images'))
      expect(onImages).toHaveBeenCalledOnce()
    } finally {
      setFilesOpener(null)
    }
  })
  it('explains that an unfinished branch keeps received text and starts from the last complete reply', () => {
    const chat = view()
    chat.messages = chat.messages.map((message) =>
      message.role === 'assistant'
        ? { ...message, stop_reason: 'aborted' }
        : message,
    )
    show(chat)
    fireEvent.click(screen.getByRole('button', { name: 'Branch from here' }))
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'This reply is unfinished.',
    )
    expect(screen.getByRole('dialog')).toHaveTextContent('last complete reply')
  })
  it('keeps the latest draft when Back immediately reopens the cached chat', () => {
    const chat = view({ id: 'cached-draft-test' })
    const { client, rendered } = show(chat)
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Keep this phone draft' },
    })
    fireEvent.blur(screen.getByRole('textbox', { name: 'Message' }))
    rendered.unmount()
    render(
      <QueryClientProvider client={client}>
        <ChatSession id={chat.id} />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Keep this phone draft',
    )
  })
  it('restores the unsent text and file when a streamed attachment preparation fails', async () => {
    vi.mocked(fetchCapture).mockResolvedValue({
      id: '000000000003',
      name: 'photo.heic',
    } as Awaited<ReturnType<typeof fetchCapture>>)
    const chat = view({ id: 'recovery-test', state: 'working' })
    const { client } = show(chat)
    act(() =>
      client.setQueryData(['aico-chat', chat.id], {
        ...chat,
        state: 'failed',
        updatedAt: 3000,
        note: 'Files weren’t sent: This photo is still being prepared.',
        draft: 'Read this photo',
        draftAttachments: ['000000000003'],
      }),
    )
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
        'Read this photo',
      ),
    )
    expect(
      await screen.findByRole('link', { name: 'photo.heic' }),
    ).toBeInTheDocument()
  })
  it('keeps a message unsent until its attachment is uploaded, then sends its capture ref', async () => {
    const { fetcher } = show(view())
    let finish: (value: Awaited<ReturnType<typeof uploadCapture>>) => void =
      () => {}
    vi.mocked(uploadCapture).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add photos or files' }))
    const picker =
      document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(picker).not.toBeNull()
    fireEvent.change(picker as HTMLInputElement, {
      target: {
        files: [new File(['log'], 'sync-log.txt', { type: 'text/plain' })],
      },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Read this log' },
    })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), {
      key: 'Enter',
    })
    expect(
      fetcher.mock.calls.some((args) => String(args[0]).endsWith('/send')),
    ).toBe(false)
    await act(async () =>
      finish({ id: '000000000001', name: 'sync-log.txt' } as Awaited<
        ReturnType<typeof uploadCapture>
      >),
    )
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(
        fetcher.mock.calls.some((args) => String(args[0]).endsWith('/send')),
      ).toBe(true),
    )
    const request = fetcher.mock.calls.find((args) =>
      String(args[0]).endsWith('/send'),
    )
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      message: 'Read this log',
      attachments: ['000000000001'],
    })
  })
  it('shows models and turns, opens Details and a branch dialog without replacing this chat', () => {
    show(view())
    expect(screen.getByText('Turn 1 ·', { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent(
      'first, role’s first choice',
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Details: tokens, models, run' }),
    )
    expect(screen.getByLabelText('Chat details')).toHaveTextContent(
      'From cache3',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Branch from here' }))
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'This chat stays as it is.',
    )
  })
  it('shows the active model while working and keeps inherited usage out of branch totals', () => {
    const chat = view({
      state: 'working',
      model: 'second',
      nextModel: 'first',
      partial: { text: 'Writing', model: 'second', turn: 2 },
      parent: 'source',
      branchTurn: 1,
      totals: {
        startedAt: 1000,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        toolCalls: 0,
      },
    })
    show(chat)
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(
      'second',
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Details: tokens, models, run' }),
    )
    expect(screen.getByLabelText('Chat details')).not.toHaveTextContent('12 in')
  })
  it('keeps stale questions separate from a disconnected conversation', () => {
    show(view({ questionsStatus: 'stale' }))
    expect(screen.getByText(/Questions may be out of date/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })
  it('shows the saved effort and can explicitly return to routing', async () => {
    const { fetcher } = show(view({ effort: 'off' }))
    expect(
      screen.getByRole('combobox', { name: 'Reasoning effort' }),
    ).toHaveValue('off')
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Reasoning effort' }),
      {
        target: { value: '' },
      },
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Use routing' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(fetcher).toHaveBeenCalled())
    const request = fetcher.mock.calls.find((args) =>
      String(args[0]).endsWith('/send'),
    )
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
      effort: null,
    })
  })
  it('keeps an explicit model visible until its first streaming update', async () => {
    const { fetcher } = show(view())
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify(view({ state: 'working' }))),
    )
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'second' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Use the second model' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByRole('button', { name: 'Stop' })
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(
      'second',
    )
  })
  it('keeps Idle quiet and only shows the answer card for an explicit question', async () => {
    const { client } = show(view())
    expect(screen.getByText('Idle', { exact: true })).toBeInTheDocument()
    expect(
      screen.queryByRole('group', { name: 'Question from this chat' }),
    ).toBeNull()
    act(() =>
      client.setQueryData(
        ['aico-chat', '0123abcd'],
        view({
          state: 'needs-you',
          questions: [
            {
              id: 'ask',
              question: 'Keep it?',
              options: ['Keep', 'Replace'],
              recommended: 0,
              body: null,
            },
          ],
        }),
      ),
    )
    expect(
      await screen.findByRole('button', { name: 'Keep (recommended)' }),
    ).toBeInTheDocument()
  })
  it('queues a message without disabled model/effort preferences after an effort choice', async () => {
    const { client, fetcher } = show(view())
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Reasoning effort' }),
      {
        target: { value: 'high' },
      },
    )
    act(() =>
      client.setQueryData(
        ['aico-chat', '0123abcd'],
        view({ state: 'working' }),
      ),
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Next message' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Queue message' }))
    await waitFor(() => expect(fetcher).toHaveBeenCalled())
    const request = fetcher.mock.calls.find((args) =>
      String(args[0]).endsWith('/send'),
    )
    expect(JSON.parse(String((request?.[1] as RequestInit)?.body))).toEqual({
      message: 'Next message',
    })
  })
  it.each([
    ['stopped', 'Finish the reply'],
    ['failed', 'Try again'],
    ['swapped', 'Finish the reply'],
  ] as const)('offers recovery for %s', (state, action) => {
    show(view({ state }))
    expect(screen.getByRole('button', { name: action })).toBeInTheDocument()
    if (state === 'failed')
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Your message is kept',
      )
  })
  it('keeps received text when disconnected and offers Reconnect', () => {
    show(view())
    act(() => Stream.current.onerror?.())
    expect(
      screen.getByText('Answer with', { exact: false }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Reconnect' }),
    ).toBeInTheDocument()
  })
})

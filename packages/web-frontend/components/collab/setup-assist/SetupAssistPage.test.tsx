import { createHash, webcrypto } from 'node:crypto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SetupAction, SetupOverview, SetupThread } from './protocol'
import { SetupAssistPage } from './SetupAssistPage'

const project = 'seeyousunday'
const viewer = 'setup-viewer'
const origin = 'http://127.0.0.1:43127'
const timestamp = 1797444000000
const thread: SetupThread = {
  id: '00000000-0000-4000-8000-000000000000',
  name: 'Nate Freeman',
  mine: true,
  project,
  closed: false,
  updatedAt: timestamp,
  wake: 'idle',
  events: [],
}
const report = {
  id: '00000000-0000-4000-8000-000000000001',
  step: 'lima',
  state: 'blocked',
  detail: 'Lima needs an update.',
} as const
const supportReply = {
  id: '00000000-0000-4000-8000-000000000002',
  step: 'support',
  state: 'reply',
  detail: 'Update Lima and try the same setup step again.',
  at: timestamp + 100,
} as const
const rejectedReport = { ...report, id: '00000000-0000-4000-8000-000000000003' }

function show(
  data: SetupOverview,
  onAction: (action: SetupAction) => SetupThread | Response = () => thread,
  selected = project,
) {
  const download =
    vi.fn<(path: string, init?: RequestInit) => Promise<Response>>()
  const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
    if (
      _input.startsWith('/api/setup-assist/kit?') ||
      _input === '/api/setup-assist/connector'
    )
      return download(_input, init)
    if (init?.method !== 'POST') return Response.json(data)
    const { viewer: expected, ...action } = JSON.parse(
      String(init.body),
    ) as SetupAction & { viewer: string }
    if (expected !== data.viewer)
      return Response.json(
        { detail: 'The signed-in account changed.' },
        { status: 403 },
      )
    if (action.action === 'helper') {
      const match = data.threads.find(
        (entry) =>
          entry.mine &&
          entry.id === action.id &&
          entry.project === action.project,
      )
      return match
        ? Response.json({ thread: match })
        : Response.json({}, { status: 403 })
    }
    const result = onAction(action)
    if (result instanceof Response) return result
    data.threads = [
      result,
      ...data.threads.filter((entry) => entry.id !== result.id),
    ]
    return Response.json({ thread: result })
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <SetupAssistPage
        project={selected}
        invite=""
        port={new URLSearchParams(window.location.search).get('port')}
      />
    </QueryClientProvider>,
  )
  const allPosts = () =>
    fetch.mock.calls.flatMap(([_input, init]) =>
      init?.method === 'POST'
        ? [JSON.parse(String(init.body)) as SetupAction & { viewer: string }]
        : [],
    )
  return {
    client,
    download,
    posts: () => allPosts().filter((item) => item.action !== 'helper'),
    pulses: () => allPosts().filter((item) => item.action === 'helper'),
  }
}

const projectData = {
  id: project,
  name: 'SeeYouSunday',
  assisted: true,
}
const connection = {
  url: '/api/setup-assist/kit?project=seeyousunday&download=connect',
  sha256: 'b'.repeat(64),
}

function helperMessage(
  source: Window,
  {
    from = origin,
    type = 'aico-setup-report',
    forProject = project,
    body = null,
    threadId = body === null ? null : thread.id,
    popupId,
    savedReplyIds,
    connectRequest,
    connector,
  }: {
    from?: string
    type?: string
    forProject?: string
    body?: unknown
    threadId?: string | null
    popupId?: string
    savedReplyIds?: string[]
    connectRequest?: string
    connector?: unknown
  } = {},
) {
  const message = new MessageEvent('message', {
    origin: from,
    data: {
      type,
      project: forProject,
      threadId,
      popupId,
      savedReplyIds,
      connectRequest,
      connector,
      report: body,
    },
  })
  Object.defineProperty(message, 'source', { value: source })
  window.dispatchEvent(message)
}

describe('Setup assistance', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  it('only accepts the opened loopback window and acknowledges saved reports', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}&port=43127`,
    )
    const postMessage = vi.fn()
    const popup = {
      postMessage,
      close: vi.fn(),
      focus: vi.fn(),
      closed: false,
    } as unknown as Window
    const open = vi.spyOn(window, 'open').mockReturnValue(popup)
    let reportAttempts = 0
    const saved = {
      ...thread,
      events: [{ ...report, at: timestamp + 1 }],
      updatedAt: timestamp + 1,
    }
    const data: SetupOverview = {
      viewer,
      owner: false,
      projects: [{ ...projectData, connect: connection }],
      threads: [],
    }
    const { client, posts, pulses } = show(data, (action) => {
      if (action.action !== 'report') return thread
      if (action.report.id === rejectedReport.id)
        return Response.json(
          { detail: 'This validation detail stays on the hub.' },
          { status: 422 },
        )
      if (++reportAttempts === 1)
        return Response.json(
          { detail: 'Try the step update again.' },
          { status: 503 },
        )
      return saved
    })
    const connect = await screen.findByRole('button', { name: 'Connect' })
    helperMessage(popup)
    expect(posts()).toEqual([])
    expect(open).not.toHaveBeenCalled()

    fireEvent.click(connect)
    expect(open).toHaveBeenCalledOnce()
    expect(open.mock.calls[0]?.[0]).toBe(`${origin}/`)
    helperMessage(window)
    helperMessage(popup, { from: 'http://localhost:43127' })
    helperMessage(popup, { forProject: 'another' })
    helperMessage(popup, { body: { ...report, detail: 'x'.repeat(501) } })
    expect(posts()).toEqual([])
    expect(postMessage).not.toHaveBeenCalled()

    helperMessage(popup)
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    expect(posts()).toEqual([{ action: 'start', project, viewer }])
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'aico-setup-update',
        connectorVersion: 1,
        project,
        ack: null,
        thread: { id: thread.id, closed: false, events: [] },
      },
      origin,
    )

    helperMessage(window, { type: 'aico-setup-unavailable' })
    expect(screen.getByText(/Connected. This page/)).toBeVisible()
    helperMessage(popup, { type: 'aico-setup-unavailable' })
    expect(await screen.findByText(/Restart the helper/)).toBeVisible()
    helperMessage(popup, { threadId: thread.id })
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    expect(posts()).toEqual([{ action: 'start', project, viewer }])
    expect(pulses()).toEqual([
      { action: 'helper', project, viewer, id: thread.id },
    ])
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'aico-setup-update',
        connectorVersion: 1,
        project,
        ack: null,
        thread: {
          id: thread.id,
          closed: false,
          events: [],
          connectSha256: connection.sha256,
        },
      },
      origin,
    )

    helperMessage(popup, { body: report })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Try the step update again.',
    )
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ ack: report.id }),
      origin,
    )

    helperMessage(popup, { body: report })
    expect(await screen.findByText(report.detail)).toBeVisible()
    expect(posts().slice(1)).toEqual([
      { action: 'report', id: thread.id, report, viewer },
      { action: 'report', id: thread.id, report, viewer },
    ])
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ ack: report.id }),
      origin,
    )

    helperMessage(popup, { body: rejectedReport })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A setup report was rejected.',
    )
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'aico-setup-update',
        connectorVersion: 1,
        project,
        ack: null,
        rejected: rejectedReport.id,
        thread: { id: thread.id, closed: false, events: [] },
      },
      origin,
    )

    await act(async () => {
      data.threads = [
        {
          ...saved,
          events: [...saved.events, supportReply],
          updatedAt: supportReply.at,
        },
      ]
      await client.invalidateQueries({ queryKey: ['setup-assist', project] })
    })
    expect(await screen.findByText(supportReply.detail)).toBeVisible()
    // The page refresh forwards replies even before the next helper poll.
    await waitFor(() =>
      expect(postMessage).toHaveBeenLastCalledWith(
        {
          type: 'aico-setup-update',
          connectorVersion: 1,
          project,
          ack: null,
          thread: {
            id: thread.id,
            closed: false,
            events: [supportReply],
            connectSha256: connection.sha256,
          },
        },
        origin,
      ),
    )
    helperMessage(popup, {
      threadId: thread.id,
      savedReplyIds: [supportReply.id],
    })
    await waitFor(() =>
      expect(pulses().at(-1)).toMatchObject({
        savedReplyIds: [supportReply.id],
      }),
    )

    await act(async () => {
      data.threads = [
        { ...saved, closed: true, updatedAt: supportReply.at + 1 },
      ]
      await client.invalidateQueries({ queryKey: ['setup-assist', project] })
    })
    helperMessage(popup, { body: report })
    expect(await screen.findByText('Setup session closed.')).toBeVisible()
    postMessage.mockClear()
    helperMessage(popup, { threadId: thread.id })
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        {
          type: 'aico-setup-update',
          connectorVersion: 1,
          project,
          ack: null,
          thread: { id: thread.id, closed: true, events: [] },
        },
        origin,
      ),
    )
    expect(posts()).toHaveLength(4)
  })

  it('uses only the current project’s valid Connect checksum on each authorized pulse', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}&port=43127`,
    )
    const postMessage = vi.fn()
    const popup = {
      postMessage,
      close: vi.fn(),
      closed: false,
    } as unknown as Window
    vi.spyOn(window, 'open').mockReturnValue(popup)
    const data: SetupOverview = {
      viewer,
      owner: false,
      projects: [
        { ...projectData, id: 'other', connect: connection },
        { ...projectData, kit: { url: '/kit', sha256: 'a'.repeat(64) } },
      ],
      threads: [thread],
    }
    const { client } = show(data)
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    const pulse = async (sha256?: string) => {
      data.projects[1].connect = sha256 ? { ...connection, sha256 } : undefined
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['setup-assist', project] })
      })
      postMessage.mockClear()
      helperMessage(popup, { threadId: thread.id })
      await waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
      return postMessage.mock.calls[0][0].thread
    }
    expect(await pulse()).not.toHaveProperty('connectSha256')
    const next = 'c'.repeat(64)
    expect(await pulse(next)).toHaveProperty('connectSha256', next)
    expect(await pulse(next.toUpperCase())).not.toHaveProperty('connectSha256')
    expect(await pulse(next.slice(1))).not.toHaveProperty('connectSha256')
    expect(await pulse()).not.toHaveProperty('connectSha256')
  })

  it('exchanges the connector only for the verified popup and current thread without echoing it in chat', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}&port=43127`,
    )
    const popup = {
      postMessage: vi.fn(),
      close: vi.fn(),
      closed: false,
    } as unknown as Window
    vi.spyOn(window, 'open').mockReturnValue(popup)
    const { download } = show({
      viewer,
      owner: false,
      projects: [projectData],
      threads: [thread],
    })
    download.mockResolvedValue(Response.json({ sealed: 'opaque' }))
    const connector = {
      id: crypto.randomUUID(),
      request: { stage: 'claim', guest: 'collab-mac' },
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    helperMessage(popup, { connector })
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    helperMessage(popup, {
      connector,
      threadId: thread.id,
      from: 'https://other.example',
    })
    expect(download).not.toHaveBeenCalled()
    helperMessage(popup, { connector, threadId: thread.id })
    await waitFor(() =>
      expect(popup.postMessage).toHaveBeenCalledWith(
        {
          type: 'aico-setup-connector',
          project,
          threadId: thread.id,
          id: connector.id,
          result: { sealed: 'opaque' },
        },
        origin,
      ),
    )
    helperMessage(popup, { connector, threadId: thread.id })
    await waitFor(() =>
      expect(download).toHaveBeenCalledExactlyOnceWith(
        '/api/setup-assist/connector',
        expect.objectContaining({
          method: 'POST',
          cache: 'no-store',
          mode: 'same-origin',
          redirect: 'error',
        }),
      ),
    )
    expect(screen.queryByText(/opaque/)).toBeNull()
  })

  it.each(['valid', 'revoked', 'closed', 'altered'])(
    'keeps heartbeats live during a requested package transfer (%s)',
    async (outcome) => {
      vi.stubGlobal('crypto', webcrypto)
      window.history.replaceState(
        null,
        '',
        `/setup-assist?project=${project}&port=43127`,
      )
      const postMessage = vi.fn()
      const popup = {
        postMessage,
        close: vi.fn(),
        closed: false,
      } as unknown as Window
      vi.spyOn(window, 'open').mockReturnValue(popup)
      const sha256 = createHash('sha256').update('package').digest('hex')
      const data: SetupOverview = {
        viewer,
        owner: false,
        projects: [{ ...projectData, connect: { ...connection, sha256 } }],
        threads: [thread],
      }
      const { pulses, download } = show(data)
      const pending = Promise.withResolvers<Response>()
      download.mockReturnValue(pending.promise)
      const request = {
        threadId: thread.id,
        connectRequest: crypto.randomUUID(),
      }
      fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
      helperMessage(popup, { connectRequest: request.connectRequest })
      expect(await screen.findByText(/Connected. This page/)).toBeVisible()
      helperMessage(popup, {
        ...request,
        connectRequest: 'https://other.invalid',
      })
      expect(pulses()).toHaveLength(0)
      expect(download).not.toHaveBeenCalled()
      helperMessage(popup, request)
      await waitFor(() =>
        expect(download).toHaveBeenCalledExactlyOnceWith(
          connection.url,
          expect.objectContaining({
            cache: 'no-store',
            redirect: 'error',
            mode: 'same-origin',
          }),
        ),
      )
      expect(postMessage.mock.calls.at(-1)?.[0].thread.connectSha256).toBe(
        sha256,
      )
      helperMessage(popup, request)
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(3))
      expect(pulses()).toHaveLength(2)
      expect(download).toHaveBeenCalledOnce()

      // The cached overview is still valid, but authorization can change on the hub.
      if (outcome === 'revoked') delete data.projects[0].connect
      if (outcome === 'closed') data.threads = [{ ...thread, closed: true }]
      pending.resolve(
        new Response(outcome === 'altered' ? 'changed' : 'package', {
          headers: { 'Content-Type': 'application/zip' },
        }),
      )
      await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(4))
      const reply = { type: 'aico-setup-package', project, ...request }
      if (outcome === 'valid') {
        const bytes = postMessage.mock.calls.at(-1)?.[0].bytes
        expect(new TextDecoder().decode(bytes)).toBe('package')
        expect(postMessage).toHaveBeenLastCalledWith(
          { ...reply, bytes },
          origin,
          [bytes],
        )
      } else expect(postMessage).toHaveBeenLastCalledWith(reply, origin)
    },
  )

  it('offers the device-specific connection without requiring the live helper or showing a reinstall path', async () => {
    show({
      viewer,
      owner: false,
      projects: [
        {
          ...projectData,
          kit: { url: '/kit', sha256: 'a'.repeat(64) },
          connect: connection,
        },
      ],
      threads: [thread],
    })
    expect(
      await screen.findByRole('link', { name: 'Download Connect.zip' }),
    ).toHaveAttribute('href', connection.url)
    expect(screen.getByText('Connect.command')).toBeVisible()
    expect(screen.queryByText(/isn’t linked to your Mac helper/)).toBeNull()
    expect(screen.queryByText('Download Mac setup kit')).toBeNull()
  })

  it('opens a browser conversation from the project link with no kit or local process', async () => {
    const { posts } = show({
      owner: false,
      viewer,
      projects: [projectData],
      threads: [{ ...thread, events: [supportReply] }],
    })
    expect(await screen.findByText(supportReply.detail)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share update' })).toBeVisible()
    expect(screen.getByLabelText('Status')).toHaveValue('working')
    expect(screen.queryByText(/In the kit folder/)).toBeNull()
    expect(posts()).toEqual([])
    fireEvent.click(
      screen.getByText('Use a local agent without browser access'),
    )
    expect(
      screen.getByRole('link', { name: 'Download Mac helper' }),
    ).toHaveAttribute(
      'href',
      '/api/setup-assist/kit?project=seeyousunday&download=helper',
    )
  })

  it('shares progress manually from a setup page without a helper', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}#port=43127@outside.example`,
    )
    const open = vi.spyOn(window, 'open')
    const { posts } = show(
      {
        viewer,
        owner: false,
        projects: [
          {
            ...projectData,
            kit: {
              url: '/api/setup-assist/kit?project=seeyousunday',
              sha256: 'a'.repeat(64),
            },
          },
        ],
        threads: [],
      },
      (action) =>
        action.action === 'report'
          ? {
              ...thread,
              updatedAt: timestamp + 1,
              events: [
                {
                  ...action.report,
                  detail: action.report.detail ?? '',
                  at: timestamp + 1,
                },
              ],
            }
          : thread,
    )

    expect(
      await screen.findByRole('link', { name: 'Download Mac setup kit' }),
    ).toHaveAttribute('href', '/api/setup-assist/kit?project=seeyousunday')
    expect(
      screen.getByRole('link', { name: 'Use Aico in the browser' }),
    ).toHaveAttribute('href', '/')
    expect(
      screen.queryByRole('button', { name: 'Connect' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share update' })).toBeVisible()
    fireEvent.change(screen.getByLabelText('Status'), {
      target: { value: 'blocked' },
    })
    fireEvent.change(screen.getByLabelText('Setup step'), {
      target: { value: 'lima' },
    })
    fireEvent.change(screen.getByLabelText('What happened? (optional)'), {
      target: { value: report.detail },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Share update' }))
    expect(await screen.findByText('Update shared.')).toBeVisible()
    expect(screen.queryByText(/In the kit folder/)).toBeNull()
    expect(await screen.findByText(report.detail)).toBeVisible()
    expect(posts()).toEqual([
      { action: 'start', project, viewer },
      {
        action: 'report',
        id: thread.id,
        report: { ...report, id: expect.any(String) },
        viewer,
      },
    ])
    expect(open).not.toHaveBeenCalled()
  })

  it('resumes only a previously connected popup in the same tab, project, port and thread', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}&port=43127`,
    )
    const popup = {
      close: vi.fn(),
      postMessage: vi.fn(),
      closed: false,
      opener: window,
    }
    const source = popup as unknown as Window
    const open = vi.spyOn(window, 'open').mockReturnValue(source)
    const data = {
      viewer,
      owner: false,
      projects: [projectData],
      threads: [thread],
    }
    const pulse = {
      threadId: thread.id,
      popupId: crypto.randomUUID(),
      savedReplyIds: [],
    }
    const initial = show(data)
    const connect = await screen.findByRole('button', { name: 'Connect' })
    helperMessage(source, pulse)
    expect(initial.pulses()).toEqual([])
    fireEvent.click(connect)
    helperMessage(source, pulse)
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    cleanup()
    popup.postMessage.mockClear()
    const refreshed = show(data)
    await screen.findByRole('button', { name: 'Connect' })
    helperMessage(source, { ...pulse, popupId: crypto.randomUUID() })
    helperMessage(source, { ...pulse, threadId: crypto.randomUUID() })
    helperMessage({ ...popup, opener: null } as unknown as Window, pulse)
    expect(refreshed.pulses()).toEqual([])
    expect(popup.postMessage).not.toHaveBeenCalled()
    helperMessage(source, pulse)
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    expect(open).toHaveBeenCalledTimes(1)
    expect(refreshed.pulses()).toHaveLength(1)
  })

  it('distinguishes an open thread, a live legacy helper, a receipt and a disconnect', async () => {
    const data: SetupOverview = {
      viewer,
      owner: true,
      projects: [projectData],
      threads: [{ ...thread, mine: false, events: [supportReply] }],
    }
    const { client } = show(data)
    expect(await screen.findByText('No connection confirmed')).toBeVisible()
    expect(
      screen.getByText(/Saved in Aico · Mac delivery unconfirmed/),
    ).toBeVisible()
    async function refresh(helper: SetupThread['helper']) {
      data.threads[0].helper = helper
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['setup-assist', project] })
      })
    }
    data.threads[0].pageChecking = true
    await refresh({ connected: false })
    expect(
      await screen.findByText(/Setup page is checking for replies/),
    ).toBeVisible()
    expect(screen.queryByText('Mac helper connected')).not.toBeInTheDocument()
    expect(screen.getByText(/Mac delivery unconfirmed/)).toBeVisible()
    delete data.threads[0].pageChecking
    await refresh({ connected: false })
    expect(await screen.findByText('No connection confirmed')).toBeVisible()
    await refresh({ connected: true, receipts: false, lastSeenAt: timestamp })
    expect(await screen.findByText('Mac helper connected')).toBeVisible()
    expect(
      screen.getByText('This helper can’t confirm delivery.'),
    ).toBeVisible()
    data.threads[0].events = [
      { ...supportReply, helperSavedAt: timestamp + 200 },
    ]
    await refresh({
      connected: true,
      receipts: true,
      lastSeenAt: timestamp + 200,
    })
    expect(await screen.findByText(/Saved on the Mac/)).toBeVisible()
    data.threads[0].events = [
      {
        ...supportReply,
        helperSavedAt: timestamp + 200,
        helperReturnedAt: timestamp + 250,
      },
    ]
    await refresh({
      connected: true,
      receipts: true,
      lastSeenAt: timestamp + 250,
    })
    expect(
      await screen.findByText(/Returned to a local setup client/),
    ).toBeVisible()
    await refresh({ connected: false, lastSeenAt: timestamp + 200 })
    expect(await screen.findByText('Mac helper disconnected')).toBeVisible()
    expect(screen.getByText(/reopen the helper link/)).toBeVisible()
    expect(screen.getByText(/Returned to a local setup client/)).toBeVisible()
  })

  it('resumes an exact thread and drops its history and popup when the account changes', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}&port=43127`,
    )
    const original = { postMessage: vi.fn(), close: vi.fn(), closed: false }
    const replacement = { postMessage: vi.fn(), close: vi.fn(), closed: false }
    vi.spyOn(window, 'open')
      .mockReturnValueOnce(original as unknown as Window)
      .mockReturnValueOnce(replacement as unknown as Window)
    const data: SetupOverview = {
      viewer,
      owner: false,
      projects: [{ ...projectData, connect: connection }],
      threads: [{ ...thread, events: [supportReply] }],
    }
    const { posts } = show(data)

    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    helperMessage(original as unknown as Window, { threadId: thread.id })
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    expect(original.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        thread: expect.objectContaining({ events: [supportReply] }),
      }),
      origin,
    )
    expect(posts()).toEqual([])

    data.viewer = 'another-viewer'
    data.threads = []
    original.postMessage.mockClear()
    helperMessage(original as unknown as Window, { threadId: thread.id })
    await waitFor(() => expect(original.close).toHaveBeenCalledOnce())
    expect(screen.queryByText(supportReply.detail)).not.toBeInTheDocument()
    expect(original.postMessage).toHaveBeenCalledExactlyOnceWith(
      {
        type: 'aico-setup-refused',
        project,
        reason: 'thread-mismatch',
      },
      origin,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    helperMessage(replacement as unknown as Window, {
      threadId: thread.id,
      body: report,
    })
    await waitFor(() =>
      expect(replacement.postMessage).toHaveBeenCalledExactlyOnceWith(
        {
          type: 'aico-setup-refused',
          project,
          reason: 'thread-mismatch',
        },
        origin,
      ),
    )
    expect(posts()).toEqual([])
  })

  it('disconnects a popup when the legacy port fragment changes', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}#port=43127`,
    )
    const original = { postMessage: vi.fn(), close: vi.fn(), closed: false }
    const replacement = { postMessage: vi.fn(), close: vi.fn(), closed: false }
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValueOnce(original as unknown as Window)
      .mockReturnValueOnce(replacement as unknown as Window)
    const data: SetupOverview = {
      viewer,
      owner: false,
      projects: [projectData],
      threads: [thread],
    }
    const { posts } = show(data)

    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    helperMessage(original as unknown as Window, { threadId: thread.id })
    expect(await screen.findByText(/Connected. This page/)).toBeVisible()
    original.postMessage.mockClear()

    await act(async () => {
      window.history.replaceState(
        null,
        '',
        `/setup-assist?project=${project}#port=43128`,
      )
      helperMessage(original as unknown as Window, { body: report })
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(original.close).toHaveBeenCalledOnce()
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    expect(open.mock.calls[1]?.[0]).toBe('http://127.0.0.1:43128/')
    helperMessage(original as unknown as Window, {
      from: 'http://127.0.0.1:43128',
      body: report,
    })
    expect(original.postMessage).not.toHaveBeenCalled()
    expect(replacement.postMessage).not.toHaveBeenCalled()
    expect(posts()).toEqual([])
  })

  it('keeps a blocked step visible when an independent check passes', async () => {
    const other: SetupThread = {
      ...thread,
      mine: false,
      events: [
        {
          ...report,
          id: 'earlier',
          state: 'working',
          at: timestamp,
          detail: 'Checking Lima.',
        },
        { ...report, at: timestamp + 1 },
        {
          ...report,
          id: 'latest',
          step: 'mac',
          state: 'passed',
          at: timestamp + 2,
          detail: 'Ready.',
        },
      ],
    }
    show(
      { viewer, owner: true, projects: [projectData], threads: [other] },
      () => other,
      project,
    )
    expect(await screen.findByText(report.detail)).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('Blocked')
    expect(screen.getByText('Checking Lima.')).not.toBeVisible()
    expect(screen.queryByText('Set up this Mac')).not.toBeInTheDocument()
  })

  it('lets the owner reply to and close a collaborator’s session', async () => {
    const other = { ...thread, mine: false, wake: 'failed' as const }
    const { posts } = show(
      { viewer, owner: true, projects: [projectData], threads: [other] },
      (action) => ({
        ...other,
        events: [supportReply],
        updatedAt: supportReply.at,
        closed: action.action === 'close',
        wake: 'idle',
      }),
      '',
    )

    expect(
      await screen.findByRole('heading', { name: 'Nate Freeman' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Retry support' }),
    ).not.toBeInTheDocument()
    expect(posts()).toEqual([])
    fireEvent.change(screen.getByLabelText('Reply to Nate Freeman'), {
      target: { value: supportReply.detail },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(await screen.findByText(supportReply.detail)).toBeVisible()
    await waitFor(() =>
      expect(screen.getByLabelText('Reply to Nate Freeman')).toHaveValue(''),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close setup session' }))
    expect(await screen.findByText('Closed')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Send reply' }),
    ).not.toBeInTheDocument()
    expect(posts()).toEqual([
      { action: 'reply', id: thread.id, detail: supportReply.detail, viewer },
      { action: 'close', id: thread.id, viewer },
    ])
  })
})

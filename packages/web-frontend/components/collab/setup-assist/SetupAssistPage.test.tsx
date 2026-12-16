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
  const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json(data)
    const action = JSON.parse(String(init.body)) as SetupAction
    const result = onAction(action)
    return result instanceof Response
      ? result
      : Response.json({ thread: result })
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <SetupAssistPage project={selected} invite="" />
    </QueryClientProvider>,
  )
  const posts = () =>
    fetch.mock.calls.flatMap(([_input, init]) =>
      init?.method === 'POST'
        ? [JSON.parse(String(init.body)) as SetupAction]
        : [],
    )
  return { client, posts }
}

const projectData = {
  id: project,
  name: 'SeeYouSunday',
  assisted: true,
}

function helperMessage(
  source: Window,
  {
    from = origin,
    forProject = project,
    body = null,
  }: { from?: string; forProject?: string; body?: unknown } = {},
) {
  const message = new MessageEvent('message', {
    origin: from,
    data: { type: 'aico-setup-report', project: forProject, report: body },
  })
  Object.defineProperty(message, 'source', { value: source })
  window.dispatchEvent(message)
}

describe('Setup assistance', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.history.replaceState(null, '', '/')
  })

  it('only accepts the opened loopback window and acknowledges saved reports', async () => {
    window.history.replaceState(
      null,
      '',
      `/setup-assist?project=${project}#port=43127`,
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
      owner: false,
      projects: [projectData],
      threads: [],
    }
    const { client, posts } = show(data, (action) => {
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
    expect(posts()).toEqual([{ action: 'start', project }])
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'aico-setup-update',
        project,
        ack: null,
        thread: { id: thread.id, closed: false, events: [] },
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
      { action: 'report', id: thread.id, report },
      { action: 'report', id: thread.id, report },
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
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'aico-setup-update',
        project,
        ack: null,
        thread: { id: thread.id, closed: false, events: [supportReply] },
      },
      origin,
    )

    await act(async () => {
      data.threads = [
        { ...saved, closed: true, updatedAt: supportReply.at + 1 },
      ]
      await client.invalidateQueries({ queryKey: ['setup-assist', project] })
    })
    expect(await screen.findByText('Setup session closed.')).toBeVisible()
    postMessage.mockClear()
    helperMessage(popup)
    helperMessage(popup, { body: report })
    expect(postMessage).not.toHaveBeenCalled()
    expect(posts()).toHaveLength(4)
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
    fireEvent.click(screen.getByText('Share a setup update manually'))
    fireEvent.change(screen.getByLabelText('Setup step'), {
      target: { value: 'lima' },
    })
    fireEvent.change(screen.getByLabelText('What happened? (optional)'), {
      target: { value: report.detail },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Share update' }))
    expect(await screen.findByText('Update shared.')).toBeVisible()
    expect(await screen.findByText(report.detail)).toBeVisible()
    expect(posts()).toEqual([
      { action: 'start', project },
      {
        action: 'report',
        id: thread.id,
        report: { ...report, id: expect.any(String) },
      },
    ])
    expect(open).not.toHaveBeenCalled()
  })

  it('lets the owner reply to and close a collaborator’s session', async () => {
    const other = { ...thread, mine: false, wake: 'failed' as const }
    const { posts } = show(
      { owner: true, projects: [projectData], threads: [other] },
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
      { action: 'reply', id: thread.id, detail: supportReply.detail },
      { action: 'close', id: thread.id },
    ])
  })
})

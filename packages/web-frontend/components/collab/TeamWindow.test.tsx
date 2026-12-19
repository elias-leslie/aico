import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Team, TeamAction, TeamProject } from '@/lib/api/project-team'
import { TeamWindow } from './TeamWindow'
import { extractClipboardFiles, validateIncomingFiles } from './team-clipboard'

vi.mock('@/lib/hooks/use-media-query', () => ({ useMediaQuery: () => false }))

const nav = vi.hoisted(() => ({
  params: new URLSearchParams('project=app'),
  push: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: nav.push }),
}))

const auth = vi.hoisted(() => ({
  status: 'ready' as 'checking' | 'ready' | 'failed',
  role: 'owner' as 'owner' | 'collaborator',
  email: 'owner@example.org' as string | null,
}))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => auth,
  retryAuthSession: vi.fn(),
}))

function createFixture(
  projects: TeamProject[] = [
    {
      id: 'app',
      roomId: 'room-app',
      name: 'Community',
      online: 1,
      unread: 0,
      latestId: null,
    },
    {
      id: 'two',
      roomId: 'room-two',
      name: 'Billing',
      online: 0,
      unread: 2,
      latestId: 'm2',
    },
  ],
) {
  const teams: Record<string, Team> = {
    app: {
      enabled: true,
      canSend: true,
      roomId: 'room-app',
      revision: 'v1',
      older: false,
      localHistory: false,
      remote: false,
      desktopOpen: true,
      maxFileBytes: 1024 * 1024,
      me: 'owner',
      unread: 0,
      heartbeatMs: 5000,
      members: [
        {
          id: 'owner',
          name: 'Owner',
          state: 'online',
          focus: null,
          lastSeen: null,
          sessions: [],
        },
        {
          id: 'nate',
          name: 'Nate',
          state: 'online',
          focus: 'Testing chat',
          lastSeen: null,
          sessions: [{ id: 'sess-1', name: 'Chat polish', state: 'working' }],
        },
      ],
      messages: [
        {
          id: 'm1',
          author: 'nate',
          name: 'Nate',
          text: 'Standalone works!',
          at: 10_000,
          state: 'local',
          unread: false,
          notified: false,
          mentions: [],
          attachments: [
            {
              id: 'img-1',
              name: 'capture.png',
              type: 'image/png',
              size: 420,
              desktop: true,
            },
          ],
        },
      ],
    },
    two: {
      enabled: true,
      canSend: true,
      roomId: 'room-two',
      revision: 'v2',
      older: false,
      localHistory: false,
      remote: false,
      desktopOpen: true,
      maxFileBytes: 1024 * 1024,
      me: 'owner',
      unread: 2,
      heartbeatMs: 5000,
      members: [
        {
          id: 'owner',
          name: 'Owner',
          state: 'online',
          focus: null,
          lastSeen: null,
          sessions: [],
        },
      ],
      messages: [
        {
          id: 'm2',
          author: 'owner',
          name: 'Owner',
          text: 'Billing thread',
          at: 20_000,
          state: 'local',
          unread: false,
          notified: false,
          mentions: [],
          attachments: [],
        },
      ],
    },
  }
  const actions: TeamAction[] = []
  const opened: string[] = []
  const uploads: string[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/team/unread')
      return new Response(JSON.stringify({ projects }))
    if (url.endsWith('/open-in-app')) {
      opened.push(url)
      return new Response(JSON.stringify({ host: 'davion-sidarli' }))
    }
    if (url.includes('/files?roomId=')) {
      const form = init?.body as FormData
      const file = form.get('file') as File
      uploads.push(file.name)
      return new Response(
        JSON.stringify({
          id: 'up-1',
          name: file.name,
          size: file.size,
          type: file.type,
        }),
      )
    }
    const match = /\/api\/projects\/([^/]+)\/team$/.exec(url)
    if (match) {
      const id = decodeURIComponent(match[1])
      const body: TeamAction = JSON.parse(String(init?.body))
      actions.push(body)
      return new Response(JSON.stringify(teams[id]))
    }
    return new Response('{}', { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  const view = () => (
    <QueryClientProvider client={client}>
      <TeamWindow />
    </QueryClientProvider>
  )
  const { rerender } = render(view())
  return {
    actions,
    opened,
    uploads,
    fetch,
    client,
    projects,
    externalProject(project: string) {
      window.history.replaceState(null, '', `/team?project=${project}`)
      nav.params = new URLSearchParams(window.location.search)
      rerender(view())
    },
  }
}

describe('TeamWindow standalone page', () => {
  beforeEach(() => {
    auth.status = 'ready'
    auth.role = 'owner'
    auth.email = 'owner@example.org'
    nav.params = new URLSearchParams('project=app')
    window.history.replaceState(null, '', '/team?project=app')
    nav.push.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders full standalone Team chat for ?project=, updates title, switches projects, and opens attachments in default app', async () => {
    const { opened, uploads, actions } = createFixture()
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Team chat' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Open in new window' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close team chat' })).toBeNull()
    expect(document.title).toBe('Community · Team chat · Aico')

    // Default click on local desktop opens in system default app.
    fireEvent.click(screen.getByRole('button', { name: 'capture.png' }))
    await waitFor(() =>
      expect(opened).toEqual([
        '/api/projects/app/team/files/img-1/open-in-app',
      ]),
    )

    // Paste a screenshot when focus is on document.body (outside textarea) in standalone window.
    const shot = new File(['png-bytes'], 'image.png', { type: 'image/png' })
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
        files: [],
      },
    })
    fireEvent(document.body, pasteEvent)
    expect(
      await screen.findByText(/^screenshot-\d{8}-\d{6}\.png$/),
    ).toBeVisible()
    expect(screen.getAllByText(/^screenshot-\d{8}-\d{6}\.png$/)).toHaveLength(1)
    fireEvent.click(screen.getByLabelText('Send message'))
    await waitFor(() => expect(uploads).toHaveLength(1))
    expect(uploads[0]).toMatch(/^screenshot-\d{8}-\d{6}\.png$/)
    expect(actions.some((a) => a.action === 'send')).toBe(true)

    // Switching projects updates the URL query.
    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), {
      target: { value: 'two' },
    })
    expect(window.location.search).toBe('?project=two')
    expect(await screen.findByText('Billing thread')).toBeVisible()
  })

  it('defaults to the unread project when ?project= is omitted and stays locked after unread counts change', async () => {
    nav.params = new URLSearchParams()
    const { client, projects } = createFixture()
    expect(await screen.findByText('Billing thread')).toBeVisible()
    expect(document.title).toBe('Billing · Team chat · Aico')
    await waitFor(() => expect(window.location.search).toBe('?project=two'))

    // Clearing unread on the active room and receiving unread on another project must not jump rooms.
    projects[1].unread = 0
    projects[0].unread = 3
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['team-projects'] })
    })
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue(
        'two',
      ),
    )
    expect(screen.getByText('Billing thread')).toBeVisible()
  })

  it('hides idle support rooms while keeping links and unread activity reachable', async () => {
    const { client, projects, externalProject } = createFixture()
    const room = projects[1]
    room.supportRepo = true
    room.unread = 0
    await screen.findByText('Standalone works!')
    const refresh = () =>
      act(async () => {
        await client.invalidateQueries({ queryKey: ['team-projects'] })
      })
    await refresh()
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull(),
    )
    room.unread = 1
    await refresh()
    expect(await screen.findByRole('option', { name: /Billing/ })).toBeVisible()
    room.unread = 0
    await refresh()
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull(),
    )
    externalProject(room.id)
    expect(await screen.findByText('Billing thread')).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue(
      room.id,
    )
  })

  it('refuses to silently switch rooms when an unknown ?project= is requested', async () => {
    nav.params = new URLSearchParams('project=revoked')
    createFixture()
    expect(
      await screen.findByText('This project chat isn’t available.'),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Open Community' }))
    expect(window.location.search).toBe('?project=app')
    expect(await screen.findByText('Standalone works!')).toBeVisible()
  })

  it('shows a clean empty state when no team chats are available', async () => {
    nav.params = new URLSearchParams()
    createFixture([])
    expect(
      await screen.findByText('No team chats are available here.'),
    ).toBeVisible()
  })

  it('keeps the original chat and draft when the source Aico window opens a teammate session', async () => {
    const openSpy = vi.fn()
    const focus = vi.fn()
    const dispatchEvent = vi.fn((event: CustomEvent) => {
      expect(event.detail).toEqual({
        source: window,
        project: 'app',
        session: 'sess-1',
      })
      event.preventDefault()
      return !event.defaultPrevented
    })
    vi.stubGlobal('opener', { location: window.location, dispatchEvent, focus })
    vi.stubGlobal('open', openSpy)
    createFixture()
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    fireEvent.change(screen.getByLabelText('Message the team'), {
      target: { value: 'Unsent message' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Chat polish/ }))
    expect(dispatchEvent).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    expect(openSpy).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Message the team')).toHaveValue(
      'Unsent message',
    )
  })

  it('opens a teammate session in a separate tab if there is no source window', async () => {
    const popup = { opener: window, closed: false }
    const openSpy = vi.fn().mockReturnValue(popup)
    vi.stubGlobal('open', openSpy)
    createFixture()
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Chat polish/ }))
    expect(openSpy).toHaveBeenCalledWith('/?session=sess-1', '_blank')
    expect(popup.opener).toBeNull()
    expect(screen.getByText('Standalone works!')).toBeVisible()
  })

  it('keeps the Team window and draft when opening a separate session is blocked', async () => {
    vi.stubGlobal(
      'open',
      vi.fn(() => null),
    )
    createFixture()
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    fireEvent.change(screen.getByLabelText('Message the team'), {
      target: { value: 'Unsent message' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Chat polish/ }))
    expect(
      await screen.findByText('Allow pop-ups to open the session.'),
    ).toBeVisible()
    expect(screen.getByLabelText('Message the team')).toHaveValue(
      'Unsent message',
    )
    expect(nav.push).not.toHaveBeenCalled()
  })

  it('retains each room’s draft and attachments when the named window receives another project', async () => {
    const { externalProject } = createFixture()
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    const message = () => screen.getByLabelText('Message the team')
    fireEvent.change(message(), { target: { value: 'Community draft' } })
    fireEvent.paste(message(), {
      clipboardData: {
        files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })],
      },
    })
    expect(screen.getByText('notes.txt')).toBeVisible()

    externalProject('two')
    expect(await screen.findByText('Billing thread')).toBeVisible()
    expect(message()).toHaveValue('')
    expect(screen.queryByText('notes.txt')).toBeNull()
    fireEvent.change(message(), { target: { value: 'Billing draft' } })

    externalProject('app')
    expect(await screen.findByText('Standalone works!')).toBeVisible()
    expect(message()).toHaveValue('Community draft')
    expect(screen.getByText('notes.txt')).toBeVisible()
    externalProject('two')
    expect(await screen.findByText('Billing thread')).toBeVisible()
    expect(message()).toHaveValue('Billing draft')
  })
})

describe('team-clipboard helpers', () => {
  it('prefers clipboardData.items without duplicating files, names pasted screenshots cleanly, and preserves real filenames', () => {
    const now = new Date(2026, 11, 16, 9, 5, 4)
    const generic = new File(['pixels'], 'image.png', { type: 'image/png' })
    const emptyName = new File(['jpg'], '', { type: 'image/jpeg' })
    const named = new File(['pdf'], 'invoice.pdf', { type: 'application/pdf' })

    const single = extractClipboardFiles(
      {
        items: [
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
          { kind: 'file', type: 'image/png', getAsFile: () => generic },
        ],
        files: [generic],
      } as unknown as DataTransfer,
      now,
    )
    expect(single).toHaveLength(1)
    expect(single[0].name).toBe('screenshot-20261216-090504.png')

    const multi = extractClipboardFiles(
      {
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => generic },
          { kind: 'file', type: 'image/jpeg', getAsFile: () => emptyName },
          { kind: 'file', type: 'application/pdf', getAsFile: () => named },
        ],
        files: [],
      } as unknown as DataTransfer,
      now,
    )
    expect(multi.map((f) => f.name)).toEqual([
      'screenshot-20261216-090504-1.png',
      'screenshot-20261216-090504-2.jpg',
      'invoice.pdf',
    ])

    const textOnly = extractClipboardFiles(
      {
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        files: [],
      } as unknown as DataTransfer,
      now,
    )
    expect(textOnly).toEqual([])

    // Unmapped image types like SVG never get forged into .png; mapped raster types like BMP keep their real extension.
    const svg = new File(['<svg/>'], '', { type: 'image/svg+xml' })
    const bmp = new File(['BM'], 'image.bmp', { type: 'image/bmp' })
    const mixed = extractClipboardFiles(
      {
        items: [
          { kind: 'file', type: 'image/svg+xml', getAsFile: () => svg },
          { kind: 'file', type: 'image/bmp', getAsFile: () => bmp },
        ],
        files: [],
      } as unknown as DataTransfer,
      now,
    )
    expect(mixed.map((f) => f.name)).toEqual([
      'file-20261216-090504-1',
      'screenshot-20261216-090504-2.bmp',
    ])
  })

  it('enforces attachment count, non-empty files, and max file size', () => {
    const ok = new File(['data'], 'note.txt', { type: 'text/plain' })
    const empty = new File([], 'empty.txt', { type: 'text/plain' })
    const big = new File([new Uint8Array(2048)], 'big.png', {
      type: 'image/png',
    })
    expect(validateIncomingFiles(0, [empty], 1024)).toEqual({
      ok: false,
      error: 'Empty files can’t be attached.',
    })
    expect(validateIncomingFiles(0, [big], 1024)).toEqual({
      ok: false,
      error: 'Choose files of 1 KB or less.',
    })
    expect(validateIncomingFiles(7, [ok, ok], 1024)).toEqual({
      ok: false,
      error: 'Choose up to 8 files per message.',
    })
    expect(validateIncomingFiles(7, [ok], 1024)).toEqual({
      ok: true,
      files: [ok],
    })
  })
})

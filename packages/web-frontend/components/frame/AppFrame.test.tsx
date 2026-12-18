import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAuthSessionForTest } from '@/lib/hooks/use-auth-session'
import { AppFrame } from './AppFrame'

const nav = vi.hoisted(() => ({
  pathname: '/',
  params: new URLSearchParams(),
  push: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.params,
  useRouter: () => ({ push: nav.push, replace: vi.fn() }),
}))
const media = vi.hoisted(() => ({ docked: true }))
vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => media.docked,
}))
const asks = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('@/lib/frame/needs-you-request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/frame/needs-you-request')>()),
  openNeedsYou: asks.open,
}))
vi.mock('./OfflineStrip', () => ({
  OfflineStrip: () => <p>Offline strip</p>,
}))
vi.mock('../TerminalTabs', () => ({
  TerminalTabs: ({
    projectId,
    projectPath,
  }: {
    projectId?: string
    projectPath?: string
  }) => (
    <div
      data-testid="terminal-tabs"
      data-project-id={projectId ?? ''}
      data-project-path={projectPath ?? ''}
    />
  ),
}))

const show = (path: string) => {
  const [pathname, query = ''] = path.split('?')
  nav.pathname = pathname ?? '/'
  nav.params = new URLSearchParams(query)
  return render(
    <AppFrame>
      <p>The page</p>
    </AppFrame>,
  )
}

describe('AppFrame', () => {
  beforeEach(() => {
    window.localStorage.clear()
    media.docked = true
    window.history.replaceState(null, '', '/')
    asks.open.mockClear()
    resetAuthSessionForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetAuthSessionForTest()
  })

  it('carries the offline strip over the side and the session', async () => {
    show('/')
    expect(await screen.findByText('Offline strip')).toBeInTheDocument()
  })

  it('opens Needs you on a push link’s question once, then drops it from the address', async () => {
    window.history.replaceState(null, '', '/?ask=0123456789ab&keep=1')
    show('/')
    await waitFor(() => {
      expect(asks.open).toHaveBeenCalledTimes(1)
    })
    expect(asks.open).toHaveBeenCalledWith('0123456789ab')
    expect(window.location.search).toBe('?keep=1')
  })

  it('ignores a push link that is not a question id', async () => {
    window.history.replaceState(null, '', '/?ask=nope')
    show('/')
    await screen.findByTestId('terminal-tabs')
    expect(asks.open).not.toHaveBeenCalled()
  })

  it('keeps a question link until the desktop layout has replaced the initial phone layout', async () => {
    media.docked = false
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    window.history.replaceState(null, '', '/?ask=0123456789ab')
    const view = show('/')
    await screen.findByTestId('terminal-tabs')
    expect(asks.open).not.toHaveBeenCalled()
    media.docked = true
    view.rerender(<AppFrame>The page</AppFrame>)
    await waitFor(() => {
      expect(asks.open).toHaveBeenCalledWith('0123456789ab')
    })
    expect(window.location.search).toBe('')
  })

  it('opens or starts a project session from a home link, first non-empty value', async () => {
    show('/?project=&project=portfolio-ai&dir=&dir=/home/demo/portfolio-ai')
    const tabs = await screen.findByTestId('terminal-tabs')
    expect(tabs).toHaveAttribute('data-project-id', 'portfolio-ai')
    expect(tabs).toHaveAttribute('data-project-path', '/home/demo/portfolio-ai')
  })

  it('leaves a page’s own query to the page (/status?project=)', async () => {
    show('/status?project=aico')
    expect(await screen.findByTestId('terminal-tabs')).toHaveAttribute(
      'data-project-id',
      '',
    )
  })

  it('opens a Settings section as a dialog over the session, which stays mounted', async () => {
    show('/logins')
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    expect(dialog).toHaveTextContent('The page')
    expect(screen.getByTestId('terminal-tabs')).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(screen.getByRole('link', { name: 'Logins' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(nav).toHaveTextContent('Phone app')
  })

  it('Esc and the close button go back to the session', async () => {
    nav.push.mockClear()
    show('/grants')
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' })
    expect(nav.push).toHaveBeenCalledWith('/')
    nav.push.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }))
    expect(nav.push).toHaveBeenCalledWith('/')
  })

  it('shows no Settings dialog on any other page', async () => {
    show('/status')
    await screen.findByTestId('terminal-tabs')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    '/notes?new=note',
    '/invite?id=one',
    '/setup-assist?project=sample',
    '/team?project=sample',
    '/approve-hours?project=sample&id=one',
    '/review-timeline?project=sample&id=one',
    '/projects/window?id=sample&settings=1',
  ])('shows %s without mounting the session frame', (path) => {
    show(path)
    expect(screen.getByText('The page')).toBeInTheDocument()
    expect(screen.queryByTestId('app-frame')).toBeNull()
    expect(screen.queryByTestId('terminal-tabs')).toBeNull()
  })

  it('opens optional Gmail on demand and returns from consent even with the phone sidebar closed', async () => {
    nav.pathname = '/'
    nav.params = new URLSearchParams()
    media.docked = false
    const email = 'teammate@example.com'
    let connected = false
    const api = vi.fn(async (input: string, options?: RequestInit) => {
      if (input === '/api/auth/session')
        return Response.json({ role: 'collaborator', email })
      if (input === '/api/mail/google/me') {
        if (options?.method === 'DELETE') connected = false
        return Response.json({ connected, available: true })
      }
      if (input === '/api/mail/google/me/send')
        return Response.json({ sent: true })
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', api)
    const mount = () =>
      render(
        <QueryClientProvider client={new QueryClient()}>
          <AppFrame>
            <p>The page</p>
          </AppFrame>
        </QueryClientProvider>,
      )
    const frame = mount()
    await screen.findByTestId('terminal-tabs')
    expect(api.mock.calls.some(([url]) => url.includes('/mail/'))).toBe(false)
    window.location.hash = '#gmail'
    expect(
      await screen.findByRole('button', { name: 'Connect Gmail' }),
    ).toBeEnabled()
    expect(screen.queryByText('New email')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(window.location.hash).toBe('')
    frame.unmount()
    window.history.replaceState(null, '', '/#gmail-cancelled')
    const cancelled = mount()
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled')
    cancelled.unmount()
    connected = true
    window.history.replaceState(null, '', '/#gmail-connected')
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'New email' }))
    expect(screen.getByText(email)).toBeVisible()
    const message = {
      to: 'team@example.com',
      subject: 'Review',
      message: 'Please review.',
    }
    for (const [key, value] of Object.entries(message)) {
      fireEvent.change(
        screen.getByLabelText(new RegExp('^' + key + '$', 'i')),
        { target: { value } },
      )
    }
    fireEvent.click(screen.getByRole('button', { name: 'Send email' }))
    expect(await screen.findByText('Email sent.')).toBeVisible()
    const sent = api.mock.calls.filter(([path]) => path.endsWith('/send'))
    expect(sent).toHaveLength(1)
    expect(JSON.parse(String(sent[0]?.[1]?.body))).toEqual({
      ...message,
      sender: email,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(
      await screen.findByRole('button', { name: 'Connect Gmail' }),
    ).toBeVisible()
    expect(screen.queryByText('New email')).toBeNull()
  })

  it('hides the Settings dialog when /api/auth/session returns role collaborator', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/session') {
          return new Response(
            JSON.stringify({
              enabled: true,
              mode: 'cloudflare-access',
              authenticated: true,
              email: 'nate.freeman.npi@gmail.com',
              name: 'Nate Freeman',
              role: 'collaborator',
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }),
    )

    show('/logins')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
    })
  })
})

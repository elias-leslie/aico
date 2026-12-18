import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CloudflareReaders } from './CloudflareReaders'

const logins = { entries: [], assignments: {}, revealSeconds: 30 }
const first = {
  project: 'north',
  label: 'North',
  account: 'a'.repeat(32),
  database: '00000000-1111-2222-3333-444444444444',
  databaseName: 'north-site',
  metadata: false,
  d1: false,
}
const second = {
  ...first,
  project: 'south',
  label: 'South',
  account: 'b'.repeat(32),
  database: '00000000-1111-2222-3333-555555555555',
  databaseName: 'south-site',
  metadata: true,
  d1: true,
}
const readers = [first, second]
const authorize = 'https://mcp.cloudflare.com/authorize?state=fixture'

function serve(post: unknown = { ok: true }) {
  const fetcher = vi.fn(async (_path: string, options?: RequestInit) =>
    Response.json(options?.method === 'POST' ? post : { readers }),
  )
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('only loads with writable Logins and stays hidden with no projects', async () => {
  const fetcher = serve()
  const { rerender, container } = render(<CloudflareReaders logins={null} />)
  rerender(<CloudflareReaders logins={{ ...logins, readOnly: true }} />)
  expect(fetcher).not.toHaveBeenCalled()
  fetcher.mockResolvedValueOnce(Response.json({ readers: [] }))
  await act(async () => rerender(<CloudflareReaders logins={logins} />))
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    '/api/logins/cloudflare/readers',
    { cache: 'no-store' },
  )
  expect(container).toBeEmptyDOMElement()
})

it.each([
  ['https://owner.example/logins', true],
  ['http://owner.example/logins', false],
  ['javascript:void(0)', false],
  ['https://name@owner.example/logins', false],
] as const)(
  'only offers a secure owner hub link for %s',
  async (ownerUrl, allowed) => {
    serve().mockResolvedValueOnce(
      Response.json({ readers: allowed ? [] : readers, ownerUrl }),
    )
    render(<CloudflareReaders logins={logins} />)
    await screen.findByText(/Sign in to the owner hub/)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByText(first.label)).toBeNull()
    const link = screen.queryByRole('link', { name: 'Open owner hub' })
    if (allowed) expect(link).toHaveAttribute('href', ownerUrl)
    else expect(link).toBeNull()
  },
)

it('explains how to reach a verified sign-in if office DNS routes the public URL back here', async () => {
  vi.stubGlobal(
    'location',
    new URL('https://owner.example/logins/?from=desktop'),
  )
  serve().mockResolvedValueOnce(
    Response.json({ ownerUrl: 'https://owner.example/logins', readers: [] }),
  )
  render(<CloudflareReaders logins={logins} />)
  expect(await screen.findByText(/connected locally/)).toHaveTextContent(
    /turn off Wi-Fi on your phone/,
  )
  expect(screen.getByText('owner.example/logins')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
})

it('labels separate project switches and sends only the selected reader and fixed target', async () => {
  const fetcher = serve()
  render(<CloudflareReaders logins={logins} />)
  const north = within(await screen.findByRole('group', { name: first.label }))
  const south = within(screen.getByRole('group', { name: second.label }))
  expect(screen.getByTitle(first.account)).toHaveTextContent('aaaaaa…aaaa')
  expect(screen.getByText(/D1 south-site/)).toBeVisible()
  expect(screen.getByText(second.database)).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(1)
  const metadata = north.getByRole('switch', {
    name: 'Metadata',
    checked: false,
  })
  const d1 = south.getByRole('switch', { name: 'D1', checked: true })
  fetcher
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ readers: [{ ...first, metadata: true }, second] }),
    )
  metadata.focus()
  expect(metadata).toHaveFocus()
  expect(metadata.tabIndex).toBe(0)
  fireEvent.click(metadata)
  expect(d1).toBeDisabled()
  await waitFor(() => {
    expect(metadata).toBeEnabled()
    expect(metadata).toBeChecked()
    expect(metadata).toHaveFocus()
  })
  expect(north.getByRole('switch', { name: 'D1' })).not.toBeChecked()
  fireEvent.click(d1)
  await waitFor(() => expect(d1).toBeEnabled())
  expect(
    fetcher.mock.calls
      .filter(([, options]) => options?.method === 'POST')
      .map(([path, options]) => [path, JSON.parse(String(options?.body))]),
  ).toEqual([
    [
      '/api/logins/cloudflare/readers',
      {
        project: first.project,
        account: first.account,
        database: first.database,
        reader: 'metadata',
        enabled: true,
      },
    ],
    [
      '/api/logins/cloudflare/readers',
      {
        project: second.project,
        account: second.account,
        database: second.database,
        reader: 'd1',
        enabled: false,
      },
    ],
  ])
  // The server still reports D1 on. No optimistic change.
  expect(d1).toBeChecked()
})

it('opens Cloudflare in this window only after choosing to enable D1', async () => {
  const assign = vi.fn()
  vi.stubGlobal('location', { ...window.location, assign })
  const fetcher = serve({ authorize })
  render(<CloudflareReaders logins={logins} />)
  const d1 = await screen.findByRole('switch', { name: 'D1', checked: false })
  expect(assign).not.toHaveBeenCalled()
  fireEvent.click(d1)
  await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(authorize))
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(d1).not.toBeChecked()
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }))
  await waitFor(() => expect(d1).toBeEnabled())
  expect(fetcher).toHaveBeenLastCalledWith('/api/logins/cloudflare/readers', {
    cache: 'no-store',
  })
})

it.each([
  ['D1', false, 'https://mcp.cloudflare.com.example/authorize'],
  ['D1', false, 'https://mcp.cloudflare.com/other'],
  ['D1', false, 'http://mcp.cloudflare.com/authorize'],
  ['D1', false, 'https://name@mcp.cloudflare.com/authorize'],
  ['Metadata', false, authorize],
  ['D1', true, authorize],
] as const)(
  'blocks unexpected %s consent when checked=%s at %s',
  async (name, checked, url) => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    serve({ authorize: url })
    render(<CloudflareReaders logins={logins} />)
    fireEvent.click(await screen.findByRole('switch', { name, checked }))
    expect(await screen.findByRole('alert')).toHaveTextContent('blocked')
    expect(assign).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain(url)
  },
)

it.each([
  ['connected', 'status', 'Cloudflare connected'],
  ['denied', 'alert', 'approval was declined'],
  ['failed', 'alert', 'could not connect'],
])(
  'announces %s once on return without sending another change',
  async (outcome, role, text) => {
    window.history.replaceState(
      null,
      '',
      `/logins?cloudflare=${outcome}&keep=yes#access`,
    )
    const fetcher = serve()
    render(<CloudflareReaders logins={logins} />)
    expect(await screen.findByRole(role)).toHaveTextContent(text)
    expect(window.location.search + window.location.hash).toBe(
      '?keep=yes#access',
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
  },
)

it('does not announce success if D1 is off for every project on return', async () => {
  window.history.replaceState(null, '', '/logins?cloudflare=connected')
  serve().mockResolvedValueOnce(Response.json({ readers: [first] }))
  render(<CloudflareReaders logins={logins} />)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'D1 access is still off',
  )
  expect(screen.getByRole('switch', { name: 'D1' })).not.toBeChecked()
})

it('recovers on Refresh and keeps actual access after a failed save', async () => {
  const fetcher = serve().mockRejectedValueOnce(new Error('offline'))
  const { rerender } = render(<CloudflareReaders logins={logins} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Refresh Logins')
  rerender(<CloudflareReaders logins={{ ...logins }} />)
  const control = await screen.findByRole('switch', {
    name: 'Metadata',
    checked: true,
  })
  fetcher.mockResolvedValueOnce(
    Response.json({ detail: 'private provider response' }, { status: 403 }),
  )
  fireEvent.click(control)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not confirm the change for South',
  )
  expect(document.body.textContent).not.toContain('private provider response')
  await waitFor(() => expect(control).toBeEnabled())
  expect(control).toBeChecked()
})

it('flags a change of target and keeps the stop switch available', async () => {
  serve().mockResolvedValueOnce(
    Response.json({ readers: [{ ...second, changed: true }] }),
  )
  render(<CloudflareReaders logins={logins} />)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'project target changed',
  )
  expect(
    screen.getByRole('switch', { name: 'D1', checked: true }),
  ).toBeEnabled()
})

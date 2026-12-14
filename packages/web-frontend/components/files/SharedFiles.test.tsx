import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharedFiles } from './SharedFiles'

const base = {
  id: 'aaaaaaaaaaa1',
  title: 'Shared item',
  session: null,
  createdAt: '2026-10-27T10:00:00.000Z',
  kind: 'files',
  paths: ['/srv/out/image.png'],
}

function renderShares(
  shows: unknown[],
  sessionName?: (id: string) => string | null,
  highlight?: string,
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ shows }))),
  )
  const client = new QueryClient()
  const open = vi.fn()
  const view = (id?: string) => (
    <QueryClientProvider client={client}>
      <SharedFiles sessionName={sessionName} highlight={id} onOpenPath={open} />
    </QueryClientProvider>
  )
  const { rerender } = render(view(highlight))
  return { open, show: (id?: string) => rerender(view(id)) }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SharedFiles', () => {
  it('opens the requested file after loading, once per explicit visit', async () => {
    const { open, show } = renderShares(
      [base, { ...base, id: 'bbbbbbbbbbb2', paths: ['/tmp/another.txt'] }],
      undefined,
      base.id,
    )
    await waitFor(() => expect(open).toHaveBeenCalledWith(base.paths[0]))
    show(base.id)
    show()
    expect(open).toHaveBeenCalledTimes(1)
    show(base.id)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('opens cached HTML as a page, keeping the new-tab link and explicit source separate', () => {
    const path = '/tmp/Front Page.html'
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    })
    client.setQueryData(['agent-shows', 'all'], [{ ...base, paths: [path] }])
    const open = vi.fn()
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <SharedFiles highlight={base.id} onOpenPath={open} />
        </QueryClientProvider>
      </StrictMode>,
    )
    expect(open.mock.calls).toEqual([[path, 'page']])
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute(
      'href',
      '/api/files/page/tmp/Front%20Page.html',
    )
    expect(link).toHaveAttribute('target', '_blank')
    fireEvent.click(
      screen.getByRole('button', { name: 'View source of Front Page.html' }),
    )
    expect(open).toHaveBeenLastCalledWith(path, 'source')
  })

  it.each([
    { paths: ['/tmp/drafts/'] },
    { paths: ['/tmp/a.txt', '/tmp/b.txt'] },
    { host: 'peer' },
    { kind: 'url', url: 'https://example.org/' },
  ])('keeps the chooser for %o', async (item) => {
    const { open } = renderShares([{ ...base, ...item }], undefined, base.id)
    expect(await screen.findByText(base.title)).toBeVisible()
    expect(open).not.toHaveBeenCalled()
  })

  it('names the session when it is known, and claims no cause when it is not', async () => {
    renderShares(
      [
        { ...base, id: 'aaaaaaaaaaa1', session: 'ab12cd34', title: 'Known' },
        {
          ...base,
          id: 'bbbbbbbbbbb2',
          session: 'zz99zz99',
          title: 'Unmatched',
        },
        { ...base, id: 'ccccccccccc3', session: null, title: 'None' },
      ],
      (id) => (id === 'ab12cd34' ? 'Research' : null),
    )
    const tip = async (title: string) =>
      (await screen.findByText(title)).parentElement?.getAttribute('title')
    expect(await tip('Known')).toMatch(/^Shared by session “Research”,/)
    for (const title of ['Unmatched', 'None']) {
      const text = await tip(title)
      expect(text).toMatch(/^Shared by an agent,/)
      expect(text).not.toMatch(/ended/)
    }
  })
})

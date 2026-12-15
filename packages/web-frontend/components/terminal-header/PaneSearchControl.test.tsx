import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OutputFindBar } from './PaneSearchControl'

describe('OutputFindBar', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('searches only this session, cancels stale reads, and jumps even when no scrollback remains', async () => {
    const onMessage = vi.fn()
    const fetcher = vi.fn(
      async (_url: string, _options: RequestInit) =>
        new Response(
          JSON.stringify({
            items: [
              {
                session: { id: 'codex:old' },
                matches: 1,
                hits: [
                  {
                    at: null,
                    role: 'assistant',
                    offset: 0,
                    part: 1,
                    match: 'Significance',
                    snippet: 'Significance Movement',
                  },
                ],
              },
            ],
          }),
        ),
    )
    fetcher.mockReturnValueOnce(new Promise(() => {}))
    vi.stubGlobal('fetch', fetcher)
    render(
      <OutputFindBar
        isOpen
        isMobile
        conversation={{ session: 'abcd1234', tool: 'codex' }}
        onMessage={onMessage}
        onClose={vi.fn()}
        onSearch={(query) => ({
          query,
          totalMatches: 0,
          activeIndex: -1,
          found: false,
        })}
        onClearSearch={vi.fn()}
      />,
    )
    const input = screen.getByTestId('output-find-input')
    fireEvent.change(input, { target: { value: 'signifig' } })
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: 'signifigance' } })
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true)
    expect((await screen.findByText('Significance')).tagName).toBe('MARK')
    expect(fetcher.mock.calls[1][0]).toBe(
      '/api/history/search/messages?q=signifigance&session=abcd1234&tool=codex',
    )
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onMessage).toHaveBeenCalledWith(
      '/history?session=codex%3Aold&at=0&q=Significance&part=1',
    )
  })
  it('continues from the server cursor, retains earlier hits, and stops if the cursor repeats', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const offset = url.includes('cursor=') ? 45 : 0
      return new Response(
        JSON.stringify({
          stop: 'budget',
          next: '45:codex:old',
          more: true,
          items: [
            {
              session: { id: 'codex:old' },
              matches: 1,
              hits: [
                {
                  offset,
                  role: 'user',
                  at: null,
                  match: 'alpha',
                  snippet: `alpha message ${offset}`,
                },
              ],
            },
          ],
        }),
      )
    })
    vi.stubGlobal('fetch', fetcher)
    render(
      <OutputFindBar
        isOpen
        conversation={{ session: 'abcd1234', tool: 'codex' }}
        onClose={vi.fn()}
        onSearch={() => ({
          query: 'alpha',
          found: false,
          activeIndex: -1,
          totalMatches: 0,
        })}
        onClearSearch={vi.fn()}
      />,
    )
    fireEvent.change(screen.getByTestId('output-find-input'), {
      target: { value: 'alpha' },
    })
    expect(
      await screen.findByText('Some older messages weren’t searched.'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('alpha')).toHaveLength(2)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1][0]).toContain('&cursor=45%3Acodex%3Aold')
  })
  it('opens the 21st matching message and resets the page on a new search', async () => {
    const onMessage = vi.fn()
    const fetcher = vi.fn(async (url: string) => {
      const skip = Number(
        new URL(url, 'http://localhost').searchParams.get('skip'),
      )
      const hits = Array.from({ length: skip ? 1 : 20 }, (_, i) => ({
        offset: i + skip,
        role: 'assistant',
        at: null,
        match: 'alpha',
        snippet: `alpha message ${i + skip + 1}`,
      }))
      return new Response(
        JSON.stringify({
          items: [{ session: { id: 'codex:old' }, matches: 21, hits }],
        }),
      )
    })
    vi.stubGlobal('fetch', fetcher)
    render(
      <OutputFindBar
        isOpen
        conversation={{ session: 'abcd1234', tool: 'codex' }}
        onMessage={onMessage}
        onClose={vi.fn()}
        onSearch={() => ({
          query: 'alpha',
          found: false,
          activeIndex: -1,
          totalMatches: 0,
        })}
        onClearSearch={vi.fn()}
      />,
    )
    const input = screen.getByTestId('output-find-input')
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(
      await screen.findByText('1–20 of 21 matching messages'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByText('Next messages'))
    expect(
      await screen.findByText('21 of 21 matching messages'),
    ).toBeInTheDocument()
    expect(await screen.findByText('Previous messages')).toBeInTheDocument()
    expect(screen.queryByText('Next messages')).toBeNull()
    fireEvent.click(await screen.findByText('alpha'))
    expect(onMessage).toHaveBeenCalledWith(
      '/history?session=codex%3Aold&at=20&q=alpha',
    )
    fireEvent.change(input, { target: { value: 'beta' } })
    expect(await screen.findByText('Next messages')).toBeInTheDocument()
    expect(fetcher.mock.calls[2][0]).not.toContain('skip=')
  })
  it('renders nothing while closed and runs a reset search when opened', () => {
    const onSearch = vi.fn().mockReturnValue({
      query: 'alpha',
      totalMatches: 3,
      activeIndex: 0,
      found: true,
    })

    const { rerender } = render(
      <OutputFindBar
        isOpen={false}
        onClose={vi.fn()}
        onSearch={onSearch}
        onClearSearch={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('output-find-bar')).toBeNull()

    rerender(
      <OutputFindBar
        isOpen
        onClose={vi.fn()}
        onSearch={onSearch}
        onClearSearch={vi.fn()}
      />,
    )
    fireEvent.change(screen.getByTestId('output-find-input'), {
      target: { value: 'alpha' },
    })

    expect(onSearch).toHaveBeenCalledWith('alpha', {
      direction: 'next',
      reset: true,
    })
    expect(screen.getByTestId('output-find-count')).toHaveTextContent('1/3')
  })

  it('steps through matches via Enter/Shift+Enter and clears + closes on Escape', () => {
    const onSearch = vi
      .fn()
      .mockReturnValueOnce({
        query: 'alpha',
        totalMatches: 3,
        activeIndex: 0,
        found: true,
      })
      .mockReturnValueOnce({
        query: 'alpha',
        totalMatches: 3,
        activeIndex: 1,
        found: true,
      })
      .mockReturnValueOnce({
        query: 'alpha',
        totalMatches: 3,
        activeIndex: 0,
        found: true,
      })
    const onClearSearch = vi.fn()
    const onClose = vi.fn()

    render(
      <OutputFindBar
        isOpen
        onClose={onClose}
        onSearch={onSearch}
        onClearSearch={onClearSearch}
      />,
    )

    const input = screen.getByTestId('output-find-input')
    fireEvent.change(input, { target: { value: 'alpha' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearch).toHaveBeenLastCalledWith('alpha', {
      direction: 'next',
      reset: false,
    })

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onSearch).toHaveBeenLastCalledWith('alpha', {
      direction: 'previous',
      reset: false,
    })

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClearSearch).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

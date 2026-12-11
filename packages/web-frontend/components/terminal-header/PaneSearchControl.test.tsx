import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { OutputFindBar } from './PaneSearchControl'

describe('OutputFindBar', () => {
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

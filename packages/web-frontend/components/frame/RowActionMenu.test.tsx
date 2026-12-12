import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type MenuAnchor,
  RowActionButton,
  type RowActionItem,
  RowActionMenu,
  useRowActionTrigger,
} from './RowActionMenu'

vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => false,
}))

function Harness({
  items,
  onRowClick,
}: {
  items: RowActionItem[]
  onRowClick: () => void
}) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null)
  const trigger = useRowActionTrigger((next) => setAnchor(next))
  return (
    <div>
      <button type="button" data-testid="row" onClick={onRowClick} {...trigger}>
        Row item
      </button>
      <RowActionButton
        label="Row actions"
        expanded={anchor !== null}
        onOpen={setAnchor}
      />
      <RowActionMenu
        open={anchor !== null}
        anchor={anchor}
        label="Row actions"
        title="Session row"
        items={items}
        onClose={() => setAnchor(null)}
      />
    </div>
  )
}

describe('RowActionMenu', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('opens on right-click, runs the chosen item, and closes on Escape', () => {
    const onPin = vi.fn()
    const onEnd = vi.fn()
    const onRowClick = vi.fn()
    render(
      <Harness
        onRowClick={onRowClick}
        items={[
          { id: 'pin', label: 'Pin', onSelect: onPin },
          { id: 'end', label: 'End session', danger: true, onSelect: onEnd },
        ]}
      />,
    )

    fireEvent.contextMenu(screen.getByTestId('row'), {
      clientX: 120,
      clientY: 80,
    })
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeVisible()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }))
    expect(onPin).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()

    // Overflow button also opens the exact same menu, and Escape dismisses it.
    fireEvent.click(screen.getByRole('button', { name: 'Row actions' }))
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps a long hold from selecting the row on release and accepts the next tap', () => {
    const onRowClick = vi.fn()
    render(
      <Harness
        onRowClick={onRowClick}
        items={[{ id: 'open', label: 'Open', onSelect: vi.fn() }]}
      />,
    )
    const row = screen.getByTestId('row')
    expect(row).toHaveAttribute('data-no-touch-tip')
    expect(row).toHaveAttribute('data-action-menu')

    const down = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.assign(down, { pointerType: 'touch', clientX: 50, clientY: 60 })
    act(() => {
      row.dispatchEvent(down)
      vi.advanceTimersByTime(460)
    })
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeVisible()

    // Releasing finger after a long-press must not trigger the row's click handler.
    act(() => {
      vi.advanceTimersByTime(1_500)
    })
    fireEvent.pointerUp(row)
    fireEvent.click(row)
    expect(onRowClick).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.pointerDown(row)
    fireEvent.pointerUp(row)
    fireEvent.click(row)
    expect(onRowClick).toHaveBeenCalledOnce()
  })

  it('keeps a phone action sheet open when the keyboard resizes the window', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      render(
        <Harness
          onRowClick={vi.fn()}
          items={[
            { id: 'check-in', label: 'Check in later', onSelect: vi.fn() },
          ]}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Row actions' }))
      fireEvent.resize(window)
      expect(
        screen.getByRole('menuitem', { name: 'Check in later' }),
      ).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

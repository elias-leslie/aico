import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { MilestoneTimeline } from './MilestoneTimeline'

beforeAll(() => {
  window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent
})
afterEach(cleanup)

const launch = {
  id: 'a',
  title: 'Launch',
  target: '2026-12-31',
  confirmed: true,
  done: false,
}
function setup(disabled = false) {
  const onMove = vi.fn()
  render(
    <MilestoneTimeline
      today="2026-12-31"
      milestones={[launch]}
      disabled={disabled}
      onMove={onMove}
    />,
  )
  const marker = screen.getByRole('slider', { name: 'Move Launch' })
  const track = marker.parentElement?.parentElement
  if (!track) throw Error('Missing timeline track')
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 280, 44),
  )
  return { marker, onMove }
}

it('keeps completed dates visible and leaves unscheduled work off the axis', () => {
  const props = { today: '2026-12-30', disabled: false, onMove: vi.fn() }
  const view = render(
    <MilestoneTimeline {...props} milestones={[{ ...launch, target: null }]} />,
  )
  expect(view.container).toBeEmptyDOMElement()
  view.rerender(
    <MilestoneTimeline
      {...props}
      milestones={[
        launch,
        { ...launch, id: 'b', title: 'Test', target: '2026-12-15', done: true },
      ]}
    />,
  )
  expect(screen.getByText('Done · Dec 15, 2026')).toBeVisible()
  expect(screen.getAllByRole('slider')).toHaveLength(1)
  expect(screen.getByRole('slider')).toHaveAttribute(
    'aria-valuetext',
    'Dec 31, 2026 confirmed',
  )
})

it('previews a drag across the year and commits one date only on release', () => {
  const { marker, onMove } = setup()
  fireEvent.pointerDown(marker, { button: 0, clientX: 140, clientY: 10 })
  fireEvent.pointerMove(marker, { clientX: 180, clientY: 12 })
  expect(marker).toHaveAttribute('aria-valuetext', 'Jan 2, 2027 tentative')
  expect(onMove).not.toHaveBeenCalled()
  fireEvent.pointerUp(marker, { clientX: 180, clientY: 12 })
  expect(onMove).toHaveBeenCalledExactlyOnceWith('a', '2027-01-02')
})
it('ignores a scroll and cancels an interrupted move', () => {
  const { marker, onMove } = setup()
  for (const reason of ['scroll', 'cancel', 'escape']) {
    fireEvent.pointerDown(marker, { button: 0, clientX: 140, clientY: 10 })
    fireEvent.pointerMove(marker, {
      clientX: 170,
      clientY: reason === 'scroll' ? 100 : 15,
    })
    if (reason === 'cancel') fireEvent.pointerCancel(marker)
    if (reason === 'escape') fireEvent.keyDown(marker, { key: 'Escape' })
    fireEvent.pointerUp(marker, { clientX: 170, clientY: 15 })
  }
  expect(onMove).not.toHaveBeenCalled()
  expect(marker).toHaveAttribute('aria-valuetext', 'Dec 31, 2026 confirmed')
})
it('supports native range changes and prevents edits during save', () => {
  const { marker, onMove } = setup()
  fireEvent.change(marker, {
    target: { value: String(Number(marker.getAttribute('max')) - 6) },
  })
  expect(onMove).toHaveBeenCalledExactlyOnceWith('a', '2027-01-01')
  cleanup()
  const locked = setup(true)
  expect(locked.marker).toBeDisabled()
  fireEvent.pointerDown(locked.marker, { button: 0, clientX: 140 })
  fireEvent.pointerUp(locked.marker, { clientX: 210 })
  expect(locked.onMove).not.toHaveBeenCalled()
})

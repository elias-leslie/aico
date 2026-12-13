import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useMediaQuery } from './use-media-query'

it('preserves the invoice preview when print media changes the desktop breakpoint and still responds to screen resizes', () => {
  const desktop = new EventTarget()
  let printing = false
  vi.stubGlobal('matchMedia', (query: string) =>
    query === 'print'
      ? { matches: printing }
      : Object.assign(desktop, { matches: true }),
  )
  const change = () =>
    act(() => {
      desktop.dispatchEvent(
        Object.assign(new Event('change'), { matches: false }),
      )
    })
  try {
    const { result, unmount } = renderHook(() =>
      useMediaQuery('(min-width: 1024px)'),
    )
    expect(result.current).toBe(true)
    printing = true
    change()
    expect(result.current).toBe(true)
    printing = false
    change()
    expect(result.current).toBe(false)
    unmount()
  } finally {
    vi.unstubAllGlobals()
  }
})

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useWorkActivity } from './use-work-activity'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function observe(webdriver: boolean, userAgent: string) {
  vi.stubGlobal('navigator', { webdriver, userAgent })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const current = document.createElement('div')
  const listeners = vi.spyOn(current, 'addEventListener')
  const signal = vi.fn()
  renderHook(() => useWorkActivity(true, signal, { current }))
  // Browser automation can produce trusted events. DOM dispatch in jsdom cannot.
  const fire = (type: string, isTrusted = true, target: Element = current) => {
    const handler = listeners.mock.calls.find(([name]) => name === type)?.[1]
    if (typeof handler === 'function')
      handler.call(current, { type, isTrusted, target } as unknown as Event)
  }
  return { signal, fire }
}

it.each([
  [true, 'Chrome/130.0'],
  [false, 'HeadlessChrome/130.0'],
] as const)(
  'ignores driven browser interactions (%s, %s)',
  (webdriver, agent) => {
    const { signal, fire } = observe(webdriver, agent)
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove'])
      fire(type)
    expect(signal).not.toHaveBeenCalled()
  },
)

it('keeps trusted interactions in a focused human view and ignores focus alone', () => {
  const { signal, fire } = observe(false, 'Chrome/130.0')
  fire('focus')
  fire('pointerdown', false)
  expect(signal).not.toHaveBeenCalled()
  fire('keydown')
  expect(signal).toHaveBeenCalledOnce()
})

it('ignores navigating to administration without suppressing the next project interaction', () => {
  const { signal, fire } = observe(false, 'Chrome/130.0')
  const button = document.createElement('button')
  button.dataset.skipWorkActivity = ''
  const icon = button.appendChild(document.createElement('span'))
  fire('pointerdown', true, icon)
  fire('keydown', true, button)
  expect(signal).not.toHaveBeenCalled()
  fire('pointerdown')
  expect(signal).toHaveBeenCalledOnce()
})

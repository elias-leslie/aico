import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DictationButton } from './DictationButton'

const label = 'Dictate work note'
const fallback = 'Use the microphone on your keyboard.'
const button = (name = label) => screen.getByRole('button', { name })

function installRecognition() {
  const engine = {
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    onresult: vi.fn(),
    onerror: vi.fn(),
    onend: vi.fn(),
  }
  vi.stubGlobal('SpeechRecognition', function SpeechRecognition() {
    return engine
  })
  return engine
}

afterEach(() => vi.unstubAllGlobals())

describe('DictationButton', () => {
  it('only shows the optional keyboard suggestion when recognition is unsupported', () => {
    vi.stubGlobal('SpeechRecognition', undefined)
    vi.stubGlobal('webkitSpeechRecognition', undefined)
    const { rerender, container } = render(
      <DictationButton label={label} onText={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
    rerender(
      <DictationButton label={label} onText={vi.fn()} fallback={fallback} />,
    )
    expect(screen.getByRole('status')).toHaveTextContent(fallback)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('appends only new final results to the latest callback and finishes once on natural end', () => {
    const engine = installRecognition()
    const onListeningChange = vi.fn()
    const initial = vi.fn()
    const updated = vi.fn()
    const props = { label, onListeningChange }
    const { rerender } = render(
      <DictationButton {...props} onText={initial} disabled />,
    )
    fireEvent.click(button())
    expect(engine.start).not.toHaveBeenCalled()
    rerender(<DictationButton {...props} onText={initial} />)
    fireEvent.click(button())
    expect(button('Stop dictating')).toHaveAttribute('aria-pressed', 'true')
    rerender(<DictationButton {...props} onText={updated} />)
    const onresult = engine.onresult
    const onend = engine.onend
    const first = [{ transcript: '  Reviewed  ' }]
    const interim = Object.assign([{ transcript: 'unconfirmed' }], {
      isFinal: false,
    })
    act(() => {
      onresult({ results: [first, interim] })
      onresult({
        results: [first, [{ transcript: 'site' }], [{ transcript: 'status' }]],
      })
      onend()
      onresult({ results: [first, first, first, first] })
      onend()
    })
    expect(initial).not.toHaveBeenCalled()
    expect(updated.mock.calls).toEqual([['Reviewed'], ['site status']])
    expect(onListeningChange.mock.calls).toEqual([[true], [false]])
    expect(button()).toBeEnabled()
  })

  it('explains denied permission, ignores late callbacks and allows another attempt', () => {
    const engine = installRecognition()
    const onListeningChange = vi.fn()
    const onText = vi.fn()
    render(
      <DictationButton
        label={label}
        onText={onText}
        onListeningChange={onListeningChange}
        fallback={fallback}
      />,
    )
    fireEvent.click(button())
    const late = engine.onresult
    act(() => engine.onerror({ error: 'not-allowed' }))
    expect(screen.getByRole('status')).toHaveTextContent(
      'Microphone access was denied.',
    )
    expect(screen.getByRole('status')).toHaveTextContent(fallback)
    const next = installRecognition()
    fireEvent.click(button())
    expect(screen.getByRole('status')).toHaveTextContent('Listening…')
    act(() => {
      late({ results: [[{ transcript: 'old' }]] })
      next.onend()
    })
    expect(onText).not.toHaveBeenCalled()
    expect(onListeningChange.mock.calls).toEqual([
      [true],
      [false],
      [true],
      [false],
    ])
  })

  it('allows canceling a delayed stop and aborts on unmount', () => {
    const engine = installRecognition()
    const onText = vi.fn()
    const onListeningChange = vi.fn()
    const { unmount } = render(
      <DictationButton
        label={label}
        onText={onText}
        onListeningChange={onListeningChange}
      />,
    )
    fireEvent.click(button())
    fireEvent.click(button('Stop dictating'))
    expect(engine.stop).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toHaveTextContent('Finishing dictation…')
    expect(onListeningChange.mock.calls).toEqual([[true]])
    fireEvent.click(button('Cancel dictation'))
    expect(engine.abort).toHaveBeenCalledOnce()
    const next = installRecognition()
    fireEvent.click(button())
    const late = next.onresult
    unmount()
    expect(next.abort).toHaveBeenCalledOnce()
    expect(next.onresult).toBeNull()
    late({ results: [[{ transcript: 'do not append' }]] })
    expect(onText).not.toHaveBeenCalled()
    expect(onListeningChange.mock.calls).toEqual([
      [true],
      [false],
      [true],
      [false],
    ])
  })

  it.each(['start', 'stop'] as const)(
    'unlocks the form when %s throws',
    (method) => {
      const engine = installRecognition()
      engine[method].mockImplementation(() => {
        throw new Error('unavailable')
      })
      const onListeningChange = vi.fn()
      render(
        <DictationButton
          label={label}
          onText={vi.fn()}
          onListeningChange={onListeningChange}
        />,
      )
      fireEvent.click(button())
      if (method === 'stop') fireEvent.click(button('Stop dictating'))
      expect(screen.getByRole('status')).toHaveTextContent('keyboard')
      expect(button()).toBeEnabled()
      expect(onListeningChange.mock.calls).toEqual([[true], [false]])
    },
  )
})

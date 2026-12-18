import { describe, expect, it, vi } from 'vitest'
import {
  allowTerminalKey,
  forwardClipboardPaste,
  setupFocusAndPasteTracking,
} from './terminal-instance-utils'

function dispatchPaste(
  textarea: HTMLTextAreaElement,
  clipboardData: Partial<DataTransfer>,
) {
  const event = new Event('paste', {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    value: clipboardData,
  })
  const stopImmediatePropagation = vi.spyOn(event, 'stopImmediatePropagation')

  textarea.dispatchEvent(event)

  return { event, stopImmediatePropagation }
}

describe('setupFocusAndPasteTracking', () => {
  it('offers a trusted clipboard image to the TUI exactly once, with an upload fallback', () => {
    const image = new File(['png'], 'image.png', { type: 'image/png' })
    const file = new File(['text'], 'note.txt', { type: 'text/plain' })
    const upload = vi.fn()
    const text = vi.fn()
    const native = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const paste = (files: File[], isTrusted = true, types = ['Files']) =>
      forwardClipboardPaste(
        {
          isTrusted,
          preventDefault: vi.fn(),
          stopImmediatePropagation: vi.fn(),
          clipboardData: { files, types },
        } as unknown as ClipboardEvent,
        text,
        upload,
        native,
      )
    expect(paste([image])).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    paste([image])
    paste([image], false)
    paste([file])
    paste([image, file])
    paste([image], true, ['Files', 'text/uri-list'])
    expect(native).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls).toEqual([
      [image],
      [image],
      [file],
      [[image, file]],
      [image],
    ])
    expect(text).not.toHaveBeenCalled()
  })

  it('leaves Ctrl+V, Cmd+V and paste as plain text to the browser, including after Join', () => {
    for (const options of [
      { key: 'v', ctrlKey: true },
      { key: 'v', metaKey: true },
      { key: 'V', ctrlKey: true, shiftKey: true },
      { code: 'KeyV', ctrlKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', {
        ...options,
        cancelable: true,
      })
      expect(allowTerminalKey(event)).toBe(false)
      expect(event.defaultPrevented).toBe(false)
    }
    for (const options of [
      { key: 'v' },
      { key: 'c', ctrlKey: true },
      { key: 'k', code: 'KeyV', ctrlKey: true },
    ])
      expect(allowTerminalKey(new KeyboardEvent('keydown', options))).toBe(true)
    expect(
      allowTerminalKey(
        new KeyboardEvent('keydown', { key: 'v', ctrlKey: true }),
        true,
      ),
    ).toBe(true)
  })

  it('captures copied files once and ignores the file manager text representation', () => {
    const textarea = document.createElement('textarea')
    const onPaste = vi.fn()
    const onFilePaste = vi.fn()
    const files = [
      new File(['data'], 'notes.txt', { type: 'text/plain' }),
      new File(['data'], 'doc.pdf', { type: 'application/pdf' }),
    ]
    const cleanup = setupFocusAndPasteTracking(
      textarea,
      { current: true },
      onPaste,
      onFilePaste,
    )
    const { event } = dispatchPaste(textarea, {
      items: files.map((file) => ({
        kind: 'file',
        getAsFile: () => file,
      })) as unknown as DataTransferItemList,
      files: files as unknown as FileList,
      getData: () => 'simulated clipboard path',
    })
    expect(event.defaultPrevented).toBe(true)
    expect(onFilePaste).toHaveBeenCalledExactlyOnceWith(files)
    expect(onPaste).not.toHaveBeenCalled()
    cleanup.focusCleanup()
    cleanup.pasteCleanup()
  })

  it('captures clipboard images before they fall through to terminal input', () => {
    const textarea = document.createElement('textarea')
    const isFocusedRef = { current: false }
    const onPaste = vi.fn()
    const onFilePaste = vi.fn()
    const image = new File(['image'], 'pasted.png', { type: 'image/png' })

    const cleanup = setupFocusAndPasteTracking(
      textarea,
      isFocusedRef,
      onPaste,
      onFilePaste,
    )
    const { event, stopImmediatePropagation } = dispatchPaste(textarea, {
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => image,
        },
      ] as unknown as DataTransferItemList,
      files: [] as unknown as FileList,
      getData: vi.fn(),
    })

    expect(event.defaultPrevented).toBe(true)
    expect(stopImmediatePropagation).toHaveBeenCalledTimes(1)
    expect(onFilePaste).toHaveBeenCalledWith(image)
    expect(onPaste).not.toHaveBeenCalled()

    cleanup.focusCleanup()
    cleanup.pasteCleanup()
  })

  it('keeps text paste on the bracketed paste path', () => {
    const textarea = document.createElement('textarea')
    const isFocusedRef = { current: false }
    const onPaste = vi.fn()
    const onFilePaste = vi.fn()

    const cleanup = setupFocusAndPasteTracking(
      textarea,
      isFocusedRef,
      onPaste,
      onFilePaste,
    )
    const getData = vi.fn((type: string) => (type === 'text' ? 'hello' : ''))
    const { event, stopImmediatePropagation } = dispatchPaste(textarea, {
      items: [] as unknown as DataTransferItemList,
      files: [] as unknown as FileList,
      getData,
    })

    expect(event.defaultPrevented).toBe(true)
    expect(stopImmediatePropagation).toHaveBeenCalledTimes(1)
    expect(onPaste).toHaveBeenCalledWith('hello')
    expect(onFilePaste).not.toHaveBeenCalled()

    cleanup.focusCleanup()
    cleanup.pasteCleanup()
  })
})

import { act, render, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markCreatedHere } from '../lib/created-here'
import {
  serverAnswers,
  TerminalComponent,
  type TerminalHandle,
} from './Terminal'

type TerminalHookOptions = Parameters<
  typeof import('../lib/hooks/use-terminal-websocket')['useTerminalWebSocket']
>[0]

const websocketState: {
  options: TerminalHookOptions | null
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  sendInput: ReturnType<typeof vi.fn>
  wsRefCurrent: { readyState: number; send: ReturnType<typeof vi.fn> } | null
  connectCalls: number
  disconnectCalls: number
} = {
  options: null,
  connect: vi.fn(() => {
    websocketState.connectCalls += 1
  }),
  disconnect: vi.fn(() => {
    websocketState.disconnectCalls += 1
  }),
  sendInput: vi.fn(),
  wsRefCurrent: null,
  connectCalls: 0,
  disconnectCalls: 0,
}

const fakeFitAddon = {
  proposeDimensions: vi.fn(() => ({ cols: 80, rows: 24 })),
}

const operationCallbacks: Array<() => void> = []
let terminalInstanceOptions:
  | Parameters<
      typeof import('../lib/hooks/use-terminal-instance')['useTerminalInstance']
    >[0]
  | null = null
let terminalInstanceReady = true
const resizeHandle = vi.fn()
let resizeHookOptions:
  | Parameters<
      typeof import('../lib/hooks/use-terminal-resize')['useTerminalResize']
    >[0]
  | null = null

const fakeTerminal = {
  rows: 24,
  buffer: {
    active: {
      baseY: 100,
      viewportY: 100,
      cursorY: 0,
      type: 'normal' as 'normal' | 'alternate',
      getLine: vi.fn((): { translateToString: () => string } => ({
        translateToString: () => 'user@host:~$ ',
      })),
    },
  },
  parser: {
    registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
    registerDcsHandler: vi.fn(() => ({ dispose: vi.fn() })),
    registerEscHandler: vi.fn(() => ({ dispose: vi.fn() })),
    registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })),
  },
  options: { scrollback: 0 },
  reset: vi.fn(),
  onScroll: vi.fn(() => ({ dispose: vi.fn() })),
  onResize: vi.fn(() => ({ dispose: vi.fn() })),
  registerMarker: vi.fn(() => ({ line: 0, dispose: vi.fn() })),
  onWriteParsed: vi.fn(() => ({ dispose: vi.fn() })),
  cols: 80,
  scrollToLine: vi.fn(),
  write: vi.fn((_data: string, callback?: () => void) => {
    if (callback) {
      operationCallbacks.push(callback)
    }
  }),
  dispose: vi.fn(),
}

vi.mock('../lib/hooks/use-terminal-websocket', () => ({
  useTerminalWebSocket: (options: TerminalHookOptions) => {
    websocketState.options = options
    return {
      status: 'connected',
      wsRef: { current: websocketState.wsRefCurrent },
      reconnect: vi.fn(),
      sendInput: websocketState.sendInput,
      connect: websocketState.connect,
      disconnect: websocketState.disconnect,
    }
  },
}))

vi.mock('../lib/hooks/use-terminal-instance', () => ({
  useTerminalInstance: (
    options: unknown,
    refs: {
      terminalRef: { current: typeof fakeTerminal | null }
      fitAddonRef: { current: typeof fakeFitAddon | null }
      isFocusedRef: { current: boolean }
    },
  ) => {
    terminalInstanceOptions = options as Parameters<
      typeof import('../lib/hooks/use-terminal-instance')['useTerminalInstance']
    >[0]
    refs.terminalRef.current = fakeTerminal
    refs.fitAddonRef.current = fakeFitAddon
    refs.isFocusedRef.current = true
    return { isReady: terminalInstanceReady }
  },
}))

vi.mock('../lib/hooks/use-terminal-resize', () => ({
  useTerminalResize: vi.fn((options: unknown) => {
    resizeHookOptions = options as Parameters<
      typeof import('../lib/hooks/use-terminal-resize')['useTerminalResize']
    >[0]
    return { handleResize: resizeHandle }
  }),
}))

vi.mock('../lib/hooks/use-terminal-scrolling', () => ({
  useTerminalScrolling: () => ({
    setupScrolling: () => ({
      wheelCleanup: vi.fn(),
      touchCleanup: vi.fn(),
    }),
  }),
}))

vi.mock('../lib/utils/device', () => ({
  isMobileDevice: () => false,
}))

vi.mock('./ScrollToBottomPill', () => ({
  ScrollToBottomPill: () => null,
}))

describe('TerminalComponent', () => {
  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    websocketState.options = null
    websocketState.connect.mockClear()
    websocketState.disconnect.mockClear()
    websocketState.sendInput.mockClear()
    websocketState.wsRefCurrent = null
    websocketState.connectCalls = 0
    websocketState.disconnectCalls = 0
    operationCallbacks.length = 0
    terminalInstanceOptions = null
    terminalInstanceReady = true
    resizeHandle.mockClear()
    resizeHookOptions = null
    fakeFitAddon.proposeDimensions.mockClear()
    fakeTerminal.reset.mockClear()
    fakeTerminal.scrollToLine.mockClear()
    fakeTerminal.write.mockClear()
    fakeTerminal.buffer.active.baseY = 100
    fakeTerminal.buffer.active.viewportY = 100
    fakeTerminal.buffer.active.cursorY = 0
    fakeTerminal.buffer.active.type = 'normal'
    fakeTerminal.rows = 24
    fakeTerminal.buffer.active.getLine.mockReturnValue({
      translateToString: () => 'user@host:~$ ',
    })
    window.history.replaceState({}, '', '/')
  })

  it('reports another device holding the size after a moment, and this view at once', () => {
    vi.useFakeTimers()
    const onSizeHolderChange = vi.fn()
    render(
      <TerminalComponent
        sessionId="session-size"
        onSizeHolderChange={onSizeHolderChange}
      />,
    )
    onSizeHolderChange.mockClear()

    act(() => {
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'Chrome on Android' },
        size: null,
        sameBrowser: false,
      })
    })
    expect(onSizeHolderChange).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(onSizeHolderChange).toHaveBeenLastCalledWith('Chrome on Android')

    act(() => {
      websocketState.options?.onSizeHolder?.({
        here: true,
        viewer: null,
        size: null,
        sameBrowser: false,
      })
    })
    expect(onSizeHolderChange).toHaveBeenLastCalledWith(null)
    vi.useRealTimers()
  })

  it('an observer sends no size and never claims, even when typing', () => {
    window.history.replaceState({}, '', '/?observer=1')
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }

    render(<TerminalComponent sessionId="session-observer" isVisible />)
    act(() => terminalInstanceOptions?.onData('x'))

    expect(websocketState.options?.sendInitialResize).toBe(false)
    expect(websocketState.options?.getDimensions?.()).toBeNull()
    expect(resizeHookOptions?.canClaim).toBe(false)
    expect(resizeHandle).not.toHaveBeenCalled()
  })

  it('opening, focusing or showing a session claims nothing; it offers its size unclaimed', () => {
    render(<TerminalComponent sessionId="session-look" isVisible />)
    act(() => window.dispatchEvent(new Event('blur')))
    act(() => window.dispatchEvent(new Event('focus')))
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    expect(resizeHandle).not.toHaveBeenCalled()
    expect(resizeHookOptions?.holdsSize).toBe(false)
    expect(websocketState.options?.sendInitialResize).toBe(true)
    expect(websocketState.options?.getDimensions?.()).toEqual({
      cols: 80,
      rows: 24,
    })
  })

  it("shows the session at the holder's size until this view takes it", () => {
    render(<TerminalComponent sessionId="session-view" isVisible />)
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'box' },
        size: { cols: 200, rows: 60 },
        sameBrowser: false,
      }),
    )
    expect(resizeHookOptions?.viewSize).toEqual({ cols: 200, rows: 60 })
    expect(resizeHookOptions?.holdsSize).toBe(false)

    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: true,
        viewer: null,
        size: null,
        sameBrowser: false,
      }),
    )
    expect(resizeHookOptions?.viewSize).toBeNull()
    expect(resizeHookOptions?.holdsSize).toBe(true)
  })

  it.each([true, false])(
    'prepares for history without claiming, with resize applied: %s',
    (applied) => {
      const send = vi.fn()
      websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send }
      render(<TerminalComponent sessionId="session-history" isVisible />)
      const grid = { cols: 80, rows: 32 }
      act(() =>
        websocketState.options?.onHistory?.({ lines: 0, total: 4000, grid }),
      )
      expect(resizeHookOptions?.viewSize).toEqual(grid)
      expect(resizeHandle).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      if (applied) fakeTerminal.rows = grid.rows
      act(() =>
        websocketState.options?.onHistory?.({ lines: 4000, total: 4000 }),
      )
      act(() =>
        websocketState.options?.onSizeHolder?.({
          here: false,
          viewer: null,
          size: grid,
          sameBrowser: false,
        }),
      )
      expect(send).toHaveBeenCalledWith(
        JSON.stringify({ __ctrl: true, refresh: applied ? 'screen' : true }),
      )
      act(() =>
        websocketState.options?.onSizeHolder?.({
          here: true,
          viewer: null,
          size: null,
          sameBrowser: false,
        }),
      )
      expect(resizeHookOptions?.viewSize).toBeNull()
    },
  )

  it('keeps the other grid and blocks input until the server confirms Join', async () => {
    const send = vi.fn()
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send }
    const onFilePaste = vi.fn()
    const ref = createRef<TerminalHandle>()
    render(
      <TerminalComponent
        ref={ref}
        sessionId="shared"
        sessionMode="codex"
        onFilePaste={onFilePaste}
      />,
    )
    const initialInput = terminalInstanceOptions
    const size = { cols: 200, rows: 60 }
    act(() => {
      websocketState.options?.onAccessMode?.({
        mode: 'watch',
        canJoin: true,
        owner: null,
      })
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: null,
        size,
        sameBrowser: true,
      })
    })
    expect(resizeHookOptions?.canClaim).toBe(false)
    send.mockClear()
    await act(async () => {
      ref.current?.setInteractive?.(true)
      initialInput?.onData('key')
      initialInput?.onPaste('paste')
      initialInput?.onFilePaste?.(new File(['a'], 'a.txt'))
      ref.current?.sendInput('key')
      await ref.current?.pasteInput('text')
      ref.current?.claimSize()
      window.dispatchEvent(new Event('focus'))
    })
    expect(send.mock.calls).toEqual([
      [JSON.stringify({ __ctrl: true, interactive: true })],
    ])
    expect(onFilePaste).not.toHaveBeenCalled()
    expect(websocketState.sendInput).not.toHaveBeenCalled()
    expect(resizeHandle).not.toHaveBeenCalled()
    expect(resizeHookOptions?.viewSize).toEqual(size)
    expect(await ref.current?.inputArrived()).toBe(false)
    expect(ref.current?.uploadAccess?.()).toBeNull()
    act(() =>
      websocketState.options?.onAccessMode?.({
        mode: 'interactive',
        canJoin: true,
        owner: null,
      }),
    )
    act(() => initialInput?.onData('\x16'))
    expect(websocketState.sendInput).not.toHaveBeenCalled()
    act(() => initialInput?.onData('x'))
    expect(websocketState.sendInput).toHaveBeenCalledWith('x')
    expect(resizeHandle).toHaveBeenCalledOnce()
    const access = ref.current?.uploadAccess?.()
    expect(access).toBeTruthy()
    const file = new File(['sample'], 'sample.txt')
    act(() => {
      initialInput?.onPaste('sample\r\ntext')
      initialInput?.onFilePaste?.(file)
      websocketState.options?.onAccessMode?.({
        mode: 'watch',
        canJoin: false,
        owner: null,
      })
      initialInput?.onFilePaste?.(file)
      initialInput?.onPaste('blocked')
    })
    expect(onFilePaste).toHaveBeenCalledExactlyOnceWith(file, 'shared')
    expect(send).toHaveBeenLastCalledWith(
      JSON.stringify({ __ctrl: true, paste: 'sample\ntext' }),
    )
    expect(ref.current?.uploadAccess?.()).toBeNull()
  })

  it('the first input claims the size, spaced out, and not once this view holds it', () => {
    vi.useFakeTimers()
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }
    const ref = createRef<TerminalHandle>()
    render(<TerminalComponent ref={ref} sessionId="session-use" isVisible />)
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: null,
        size: { cols: 200, rows: 60 },
        sameBrowser: false,
      }),
    )

    act(() => terminalInstanceOptions?.onData('l'))
    act(() => terminalInstanceOptions?.onData('s'))
    expect(websocketState.sendInput.mock.calls).toEqual([['l'], ['s']])
    expect(resizeHandle).toHaveBeenCalledTimes(1)
    expect(resizeHookOptions?.viewSize).toBeNull()

    // Toolbar keys and compose go through the handle; a paste too.
    act(() => vi.advanceTimersByTime(1600))
    act(() => ref.current?.sendInput('\r'))
    expect(resizeHandle).toHaveBeenCalledTimes(2)

    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: true,
        viewer: null,
        size: null,
        sameBrowser: false,
      }),
    )
    act(() => vi.advanceTimersByTime(1600))
    act(() => terminalInstanceOptions?.onData('x'))
    void ref.current?.pasteInput('y')
    expect(resizeHandle).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('a session this browser just started takes the size nobody holds, with no notice', () => {
    markCreatedHere(['session-new'])
    const onSizeHolderChange = vi.fn()
    render(
      <TerminalComponent
        sessionId="session-new"
        isVisible
        onSizeHolderChange={onSizeHolderChange}
      />,
    )
    onSizeHolderChange.mockClear()
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: null,
        size: { cols: 80, rows: 24 },
        sameBrowser: false,
      }),
    )
    expect(resizeHandle).toHaveBeenCalledTimes(1)
    expect(onSizeHolderChange).not.toHaveBeenCalled()
    expect(resizeHookOptions?.viewSize).toBeNull()
  })

  it("takes the size back from the owner's other tab on opening, with no notice", () => {
    vi.useFakeTimers()
    const onSizeHolderChange = vi.fn()
    render(
      <TerminalComponent
        sessionId="session-mine"
        isVisible
        onSizeHolderChange={onSizeHolderChange}
      />,
    )
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'Chrome on Linux' },
        size: { cols: 120, rows: 40 },
        sameBrowser: true,
      }),
    )
    act(() => vi.advanceTimersByTime(1000))
    expect(resizeHandle).toHaveBeenCalledTimes(1)
    expect(resizeHookOptions?.viewSize).toBeNull()
    expect(onSizeHolderChange).not.toHaveBeenCalledWith('Chrome on Linux')
    vi.useRealTimers()
  })

  it('a background window leaves the size with the tab in front until it gains focus', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    render(<TerminalComponent sessionId="session-behind" isVisible />)
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'Chrome on Linux' },
        size: { cols: 120, rows: 40 },
        sameBrowser: true,
      }),
    )
    expect(resizeHandle).not.toHaveBeenCalled()
    expect(resizeHookOptions?.viewSize).toEqual({ cols: 120, rows: 40 })

    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    act(() => window.dispatchEvent(new Event('focus')))
    expect(resizeHandle).toHaveBeenCalledTimes(1)
  })

  it("another device's hold is left alone on focus, and so is the owner's other tab taking it later", () => {
    render(<TerminalComponent sessionId="session-shared" isVisible />)
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'Chrome on Android' },
        size: { cols: 46, rows: 37 },
        sameBrowser: false,
      }),
    )
    act(() => window.dispatchEvent(new Event('focus')))
    expect(resizeHandle).not.toHaveBeenCalled()

    // The owner typed in their other tab: this one does not snatch it back
    // from the notice alone (two windows would trade it forever).
    act(() =>
      websocketState.options?.onSizeHolder?.({
        here: false,
        viewer: { app: 'web', device: 'Chrome on Linux' },
        size: { cols: 120, rows: 40 },
        sameBrowser: true,
      }),
    )
    expect(resizeHandle).not.toHaveBeenCalled()
  })

  it('Use here claims at once', () => {
    const ref = createRef<TerminalHandle>()
    render(
      <TerminalComponent ref={ref} sessionId="session-use-here" isVisible />,
    )
    act(() => ref.current?.claimSize())
    expect(resizeHandle).toHaveBeenCalledTimes(1)
  })

  it('drops in-flight write side effects after resetting before reconnect sync', async () => {
    render(<TerminalComponent sessionId="session-reset" />)

    websocketState.options?.onMessage?.('stale output')
    await Promise.resolve()

    expect(fakeTerminal.write).toHaveBeenCalledTimes(1)
    expect(fakeTerminal.write).toHaveBeenNthCalledWith(
      1,
      'stale output',
      expect.any(Function),
    )

    websocketState.options?.onBeforeReconnectData?.()
    websocketState.options?.onMessage?.('fresh output')
    await Promise.resolve()

    expect(fakeTerminal.reset).toHaveBeenCalledTimes(1)
    expect(fakeTerminal.write).toHaveBeenCalledTimes(1)

    operationCallbacks.shift()?.()
    await waitFor(() => {
      expect(fakeTerminal.write).toHaveBeenCalledTimes(2)
    })
    expect(fakeTerminal.write).toHaveBeenNthCalledWith(
      2,
      'fresh output',
      expect.any(Function),
    )

    operationCallbacks.shift()?.()
    await Promise.resolve()

    expect(fakeTerminal.scrollToLine).not.toHaveBeenCalled()
  })

  it('leaves viewport following to xterm when a live write finishes', async () => {
    fakeTerminal.buffer.active.baseY = 120
    fakeTerminal.buffer.active.viewportY = 90

    render(<TerminalComponent sessionId="session-scroll" />)

    websocketState.options?.onMessage?.('live output')
    await Promise.resolve()

    expect(fakeTerminal.write).toHaveBeenCalledTimes(1)

    fakeTerminal.buffer.active.baseY = 140

    operationCallbacks.shift()?.()
    await Promise.resolve()

    expect(fakeTerminal.scrollToLine).not.toHaveBeenCalled()
    expect(fakeTerminal.buffer.active.viewportY).toBe(90)
  })

  it('keeps large live writes intact instead of splitting escape sequences', async () => {
    render(<TerminalComponent sessionId="session-paste" />)

    websocketState.options?.onMessage?.('x'.repeat(9_000))
    await Promise.resolve()

    expect(fakeTerminal.write).toHaveBeenCalledTimes(1)
    expect(fakeTerminal.write.mock.calls[0]?.[0]).toHaveLength(9_000)

    operationCallbacks.shift()?.()
    await Promise.resolve()

    expect(fakeTerminal.write).toHaveBeenCalledTimes(1)
  })

  it('uses a single native image keystroke only on the advertised socket, until watch or reconnect', () => {
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }
    const renderTerminal = () => (
      <TerminalComponent sessionId="local" sessionMode="codex" />
    )
    const { rerender } = render(renderTerminal())
    const paste = () => terminalInstanceOptions?.onNativeImagePaste?.()
    const enable = () =>
      websocketState.options?.onAccessMode?.({
        mode: 'interactive',
        canJoin: true,
        owner: null,
        nativeImagePaste: true,
      })
    expect(paste()).toBe(false)
    act(enable)
    expect(paste()).toBe(true)
    expect(websocketState.sendInput).toHaveBeenCalledExactlyOnceWith('\x16')
    act(() =>
      websocketState.options?.onAccessMode?.({
        mode: 'watch',
        canJoin: true,
        owner: null,
      }),
    )
    expect(paste()).toBe(false)
    act(enable)
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }
    rerender(renderTerminal())
    expect(paste()).toBe(false)
    expect(websocketState.sendInput).toHaveBeenCalledOnce()
  })

  it('routes a terminal image paste without desktop access to the session file handler', () => {
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }
    const onFilePaste = vi.fn()
    const image = new File(['image'], 'pasted.png', { type: 'image/png' })

    render(
      <TerminalComponent
        sessionId="session-native-image-paste"
        onFilePaste={onFilePaste}
      />,
    )

    act(() => {
      terminalInstanceOptions?.onFilePaste?.(image)
    })

    expect(onFilePaste).toHaveBeenCalledWith(
      image,
      'session-native-image-paste',
    )
    expect(websocketState.sendInput).not.toHaveBeenCalled()
  })

  it('forwards focused terminal input to the session', () => {
    websocketState.wsRefCurrent = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
    }

    render(<TerminalComponent sessionId="session-input" />)

    act(() => {
      terminalInstanceOptions?.onData('pwd')
    })

    expect(websocketState.sendInput).toHaveBeenCalledWith('pwd')
  })

  it('waits for terminal init before connecting visible sessions', () => {
    terminalInstanceReady = false

    const { rerender } = render(
      <TerminalComponent sessionId="session-ready" isVisible />,
    )

    expect(websocketState.connectCalls).toBe(0)

    terminalInstanceReady = true
    rerender(<TerminalComponent sessionId="session-ready" isVisible />)

    expect(websocketState.connectCalls).toBeGreaterThanOrEqual(1)
  })

  it('disconnects hidden terminals and reconnects them when visible again', () => {
    const { rerender } = render(
      <TerminalComponent sessionId="session-3" isVisible={false} />,
    )

    expect(websocketState.connectCalls).toBe(0)
    expect(websocketState.disconnectCalls).toBeGreaterThanOrEqual(1)

    rerender(<TerminalComponent sessionId="session-3" isVisible />)

    expect(websocketState.connectCalls).toBeGreaterThanOrEqual(1)
  })

  it('does not reconnect or disconnect a visible terminal during ordinary rerenders', () => {
    const { rerender } = render(
      <TerminalComponent sessionId="session-4" isVisible />,
    )

    const connectCallsBeforeRerender = websocketState.connectCalls
    const disconnectCallsBeforeRerender = websocketState.disconnectCalls

    rerender(
      <TerminalComponent
        sessionId="session-4"
        isVisible
        className="terminal-rerender"
      />,
    )

    expect(websocketState.connectCalls).toBe(connectCallsBeforeRerender)
    expect(websocketState.disconnectCalls).toBe(disconnectCallsBeforeRerender)
  })
})

describe('TerminalComponent in control mode', () => {
  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    websocketState.wsRefCurrent = { readyState: WebSocket.OPEN, send: vi.fn() }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    websocketState.options = null
    websocketState.wsRefCurrent = null
    websocketState.sendInput.mockClear()
    terminalInstanceOptions = null
  })

  it('keeps the pane history in xterm', () => {
    render(
      <TerminalComponent sessionId="session-control" sessionMode="claude" />,
    )

    expect(fakeTerminal.parser.registerCsiHandler).toHaveBeenCalled()
  })

  it('holds as much history as the server says its seed carries', () => {
    render(
      <TerminalComponent
        sessionId="session-control-history"
        sessionMode="claude"
      />,
    )
    // The default until the server has said.
    expect(terminalInstanceOptions?.scrollback).toBe(10_000)

    act(() => {
      websocketState.options?.onHistoryLines?.(1234)
    })

    expect(terminalInstanceOptions?.scrollback).toBe(1234)
    expect(fakeTerminal.options.scrollback).toBe(1234)
  })

  it('pastes through tmux as one control message', async () => {
    render(<TerminalComponent sessionId="session-control-paste" />)

    await act(async () => {
      await terminalInstanceOptions?.onPaste('a\r\nb')
    })

    expect(websocketState.sendInput).not.toHaveBeenCalled()
    expect(websocketState.wsRefCurrent?.send).toHaveBeenCalledWith(
      JSON.stringify({ __ctrl: true, paste: 'a\nb' }),
    )
  })
})

describe('serverAnswers', () => {
  function socket() {
    const target = new EventTarget() as EventTarget & {
      readyState: number
      send: ReturnType<typeof vi.fn>
    }
    target.readyState = WebSocket.OPEN
    target.send = vi.fn()
    return target
  }
  const frame = (text: string) =>
    new Uint8Array([0x02, ...new TextEncoder().encode(text)])
      .buffer as ArrayBuffer

  it('says the input arrived once the server answers the probe', async () => {
    const ws = socket()
    const reconnect = vi.fn()
    const answer = serverAnswers(ws as unknown as WebSocket, reconnect)
    ws.dispatchEvent(
      new MessageEvent('message', { data: frame('{"__ctrl":true,"other":1}') }),
    )
    ws.dispatchEvent(
      new MessageEvent('message', { data: frame('{"pong":true}') }),
    )
    await expect(answer).resolves.toBe(true)
    expect(reconnect).not.toHaveBeenCalled()
  })

  it('says it did not arrive when the server has no link to the session', async () => {
    const ws = socket()
    const answer = serverAnswers(ws as unknown as WebSocket, vi.fn())
    ws.dispatchEvent(
      new MessageEvent('message', {
        data: frame('{"pong":true,"live":false}'),
      }),
    )
    await expect(answer).resolves.toBe(false)
  })

  it('says it may not have arrived and reconnects when nothing answers', async () => {
    vi.useFakeTimers()
    try {
      const ws = socket()
      const reconnect = vi.fn()
      const answer = serverAnswers(ws as unknown as WebSocket, reconnect)
      await vi.advanceTimersByTimeAsync(5000)
      await expect(answer).resolves.toBe(false)
      expect(reconnect).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

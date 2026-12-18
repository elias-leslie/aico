import type { FitAddon } from '@xterm/addon-fit'
import type { WebglAddon } from '@xterm/addon-webgl'
import {
  LANTERN_TERMINAL_THEME,
  TERMINAL_FONT_FAMILY,
} from '../constants/terminal'
import { registerPathLinks, terminalLinkHandler } from '../terminal-path-links'
import { isMobileDevice } from '../utils/device'
import { applyMobileTerminalTouchStyles } from '../utils/mobile-terminal-touch'
import { shouldUseWebglRenderer } from '../utils/webgl-renderer'

type XtermTerminalConstructor = typeof import('@xterm/xterm').Terminal
type XtermTerminal = InstanceType<XtermTerminalConstructor>

// ---------------------------------------------------------------------------
// Dynamic xterm module loading
// ---------------------------------------------------------------------------

export interface XtermModules {
  XtermTerminal: XtermTerminalConstructor
  FitAddon: typeof FitAddon
  WebLinksAddon: typeof import('@xterm/addon-web-links').WebLinksAddon
  ClipboardAddon: typeof import('@xterm/addon-clipboard').ClipboardAddon
  WebglAddon: typeof WebglAddon
}

export interface TerminalRendererStatus {
  renderer: 'webgl' | 'dom'
  webglContextAvailable: boolean
  webgl2ContextAvailable: boolean
  webglAddonLoaded: boolean
  canvasCount: number
  termClassName: string
  userAgent: string
}

export async function loadXtermModules(): Promise<XtermModules> {
  const [xtermModule, fitModule, webLinksModule, clipboardModule, webglModule] =
    await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/addon-web-links'),
      import('@xterm/addon-clipboard'),
      import('@xterm/addon-webgl'),
    ])
  return {
    XtermTerminal: xtermModule.Terminal,
    FitAddon: fitModule.FitAddon,
    WebLinksAddon: webLinksModule.WebLinksAddon,
    ClipboardAddon: clipboardModule.ClipboardAddon,
    WebglAddon: webglModule.WebglAddon,
  }
}

/**
 * Load the WebGL renderer after term.open(). Must be called after the canvas
 * is mounted. Returns a cleanup function on success, or null when the renderer
 * is disabled or unavailable (caller stays on the DOM renderer). The addon also
 * self-disposes on context loss so xterm transparently falls back.
 */
export function loadWebglRenderer(
  term: XtermTerminal,
  modules: Pick<XtermModules, 'WebglAddon'>,
): (() => void) | null {
  if (!shouldUseWebglRenderer()) return null
  try {
    const addon = new modules.WebglAddon()
    addon.onContextLoss(() => addon.dispose())
    term.loadAddon(addon)
    return () => addon.dispose()
  } catch (error) {
    console.warn('WebGL renderer unavailable, falling back to DOM:', error)
    return null
  }
}

export function collectTerminalRendererStatus(
  term: XtermTerminal,
  webglAddonLoaded: boolean,
): TerminalRendererStatus {
  const canvas = document.createElement('canvas')
  const webglContextAvailable = !!canvas.getContext('webgl')
  const webgl2ContextAvailable = !!canvas.getContext('webgl2')
  const canvasCount = term.element?.querySelectorAll('canvas').length ?? 0

  return {
    renderer: canvasCount > 0 ? 'webgl' : 'dom',
    webglContextAvailable,
    webgl2ContextAvailable,
    webglAddonLoaded,
    canvasCount,
    termClassName: term.element?.className ?? '',
    userAgent: navigator.userAgent,
  }
}

// ---------------------------------------------------------------------------
// Terminal creation with addons
// ---------------------------------------------------------------------------

// Returning false leaves the browser's default paste intact. Otherwise xterm
// sends Ctrl+V (0x16) to the TUI, which tries to read the VM's clipboard.
export function allowTerminalKey(event: KeyboardEvent): boolean {
  return !(
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    (event.key.toLowerCase() === 'v' || event.code === 'KeyV')
  )
}

export function createTerminalWithAddons(
  modules: XtermModules,
  opts: TerminalInstanceOptions,
): {
  term: XtermTerminal
  fitAddon: InstanceType<typeof FitAddon>
} {
  const term = new modules.XtermTerminal({
    // Static, as on the desktop: nothing moves at rest.
    cursorBlink: false,
    cursorStyle: 'block',
    fontSize: opts.fontSize,
    fontFamily: TERMINAL_FONT_FAMILY,
    scrollback: opts.scrollback,
    allowProposedApi: true,
    linkHandler: terminalLinkHandler,
    rightClickSelectsWord: true,
    macOptionClickForcesSelection: true,
    altClickMovesCursor: false,
    theme: LANTERN_TERMINAL_THEME,
  })

  term.attachCustomKeyEventHandler(allowTerminalKey)
  const fitAddon = new modules.FitAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(new modules.WebLinksAddon())
  term.loadAddon(new modules.ClipboardAddon())
  registerPathLinks(term)

  return { term, fitAddon }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TerminalInstanceOptions {
  /** The session's tool slug: Claude Code and shells run their own drag. */
  sessionMode?: string
  fontSize: number
  /** Keep another viewer's grid when font or scrollback settings change. */
  fixedSize?: boolean
  scrollback: number
  onData: (data: string) => void
  onPaste: (data: string) => void
  onFilePaste?: (file: File | File[]) => void
  onNativeImagePaste?: () => boolean
  onRendererStatus?: (status: TerminalRendererStatus) => void
  setupScrolling: (container: HTMLElement) => {
    wheelCleanup: () => void
    touchCleanup: () => void
  }
}

export interface TerminalInstanceRefs {
  terminalRef: React.MutableRefObject<XtermTerminal | null>
  fitAddonRef: React.MutableRefObject<InstanceType<typeof FitAddon> | null>
  containerRef: React.RefObject<HTMLDivElement | null>
  isFocusedRef: React.MutableRefObject<boolean>
}

// ---------------------------------------------------------------------------
// Bootstrap wheel blocker
// ---------------------------------------------------------------------------

export function installBootstrapWheelBlocker(
  container: HTMLElement,
): () => void {
  const blockWheel = (event: WheelEvent) => {
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
  }

  container.addEventListener('wheel', blockWheel, {
    passive: false,
    capture: true,
  })

  return () => {
    container.removeEventListener('wheel', blockWheel, {
      capture: true,
    })
  }
}

// ---------------------------------------------------------------------------
// Scrolling handler replacement
// ---------------------------------------------------------------------------

export function replaceScrollingHandlers(
  container: HTMLElement,
  setupScrolling: TerminalInstanceOptions['setupScrolling'],
  currentCleanup: {
    wheelCleanup: () => void
    touchCleanup: () => void
  } | null,
): {
  wheelCleanup: () => void
  touchCleanup: () => void
} {
  if (currentCleanup) {
    currentCleanup.wheelCleanup()
    currentCleanup.touchCleanup()
  }

  return setupScrolling(container)
}

// ---------------------------------------------------------------------------
// Scrollbar auto-hide setup
// ---------------------------------------------------------------------------

export function setupScrollbarAutoHide(
  container: HTMLElement,
): (() => void) | null {
  const viewport = container.querySelector<HTMLElement>('.xterm-viewport')
  let scrollTimer: ReturnType<typeof setTimeout> | null = null

  if (!viewport || isMobileDevice()) return null

  const onScroll = () => {
    viewport.classList.add('scrolling')
    if (scrollTimer) clearTimeout(scrollTimer)
    scrollTimer = setTimeout(() => {
      viewport.classList.remove('scrolling')
    }, 1500)
  }
  viewport.addEventListener('scroll', onScroll, { passive: true })

  return () => {
    viewport.removeEventListener('scroll', onScroll)
    if (scrollTimer) clearTimeout(scrollTimer)
    viewport.classList.remove('scrolling')
  }
}

// ---------------------------------------------------------------------------
// Mobile terminal setup
// ---------------------------------------------------------------------------

export function setupMobileTerminal(container: HTMLElement): void {
  if (!isMobileDevice()) return

  const textarea = container.querySelector<HTMLTextAreaElement>(
    '.xterm-helper-textarea',
  )
  if (textarea) {
    textarea.inputMode = 'none'
    textarea.readOnly = true
  }

  applyMobileTerminalTouchStyles(container)
}

// ---------------------------------------------------------------------------
// Focus & paste tracking setup
// ---------------------------------------------------------------------------

export interface FocusPasteCleanup {
  focusCleanup: () => void
  pasteCleanup: () => void
}

/**
 * Let an eligible TUI read a single clipboard image. Other files go to
 * the session host, text goes through bracketed paste. Returns whether the
 * event was consumed; unconsumed events are left to the browser.
 */
export function forwardClipboardPaste(
  event: ClipboardEvent,
  onPaste: (data: string) => void,
  onFilePaste?: (file: File | File[]) => void,
  onNativeImagePaste?: () => boolean,
): boolean {
  const data = event.clipboardData
  if (!data) return false
  // Some browsers supply both representations. Never type a file manager's
  // local path into the terminal when a clipboard file is present.
  const files = Array.from(data.files ?? [])
  const items = Array.from(data.items ?? []).filter(
    (item) => item.kind === 'file',
  )
  if (files.length || items.length) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!files.length) {
      for (const item of items) {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (
      event.isTrusted &&
      files.length === 1 &&
      files[0].type.startsWith('image/') &&
      !data.types.includes('text/uri-list') &&
      onNativeImagePaste?.()
    )
      return true
    if (files.length) onFilePaste?.(files.length === 1 ? files[0] : files)
    return true
  }

  const pastedText = data.getData('text/plain') || data.getData('text')
  if (!pastedText) return false
  event.preventDefault()
  event.stopImmediatePropagation()
  onPaste(pastedText)
  return true
}

export function setupFocusAndPasteTracking(
  textarea: HTMLTextAreaElement,
  isFocusedRef: React.MutableRefObject<boolean>,
  onPaste: (data: string) => void,
  onFilePaste?: (file: File | File[]) => void,
  onNativeImagePaste?: () => boolean,
): FocusPasteCleanup {
  const handleFocus = () => {
    isFocusedRef.current = true
  }
  const handleBlur = () => {
    isFocusedRef.current = false
  }
  const handlePaste = (event: ClipboardEvent) => {
    forwardClipboardPaste(event, onPaste, onFilePaste, onNativeImagePaste)
  }

  textarea.addEventListener('focus', handleFocus)
  textarea.addEventListener('blur', handleBlur)
  textarea.addEventListener('paste', handlePaste, true)

  return {
    focusCleanup: () => {
      textarea.removeEventListener('focus', handleFocus)
      textarea.removeEventListener('blur', handleBlur)
    },
    pasteCleanup: () => {
      textarea.removeEventListener('paste', handlePaste, true)
    },
  }
}

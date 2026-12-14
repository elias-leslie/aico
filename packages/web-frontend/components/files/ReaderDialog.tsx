'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ChevronDown, Ellipsis, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'

// Wait for the history entry to be removed before opening anything else.
// A delayed Back must never close the next file or undo a folder navigation.
export function leaveReader(after?: () => void) {
  if (!history.state?.aicoReader) {
    after?.()
    return
  }
  if (after) window.addEventListener('popstate', after, { once: true })
  history.back()
}

/** Keep the opener mounted. A file takes the whole viewport, even in a narrow
 * dock. Back, Escape and Close all return to the same conversation or list. */
export function ReaderDialog({
  name,
  path,
  onClose,
  children,
  pending,
  standalone,
  backLabel,
  toolbar,
}: {
  name: string
  path: string
  onClose: () => void
  children: (actions: boolean) => ReactNode
  pending?: boolean
  standalone?: boolean
  backLabel?: string
  toolbar?: ReactNode
}) {
  const [actions, setActions] = useState(false)
  const [opener] = useState(() => document.activeElement)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    if (standalone) return
    // No filename in the address or a new page load. Next keeps its own
    // router state when pushState is used alongside it.
    if (!history.state?.aicoReader) history.pushState({ aicoReader: true }, '')
    const back = () => close.current()
    window.addEventListener('popstate', back)
    return () => window.removeEventListener('popstate', back)
  }, [standalone])

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (open) return
        if (!standalone && history.state?.aicoReader) leaveReader()
        else onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (opener instanceof HTMLElement && opener.isConnected) {
              event.preventDefault()
              opener.focus({ preventScroll: true })
            }
          }}
          onEscapeKeyDown={(event) => {
            event.stopPropagation()
            if (!actions) return
            event.preventDefault()
            setActions(false)
          }}
          className="fixed inset-0 z-[10010] flex h-dvh min-w-0 flex-col overflow-hidden bg-[var(--ink)] text-[var(--bone)] outline-none"
          style={{
            padding:
              'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)',
          }}
        >
          <header className="flex shrink-0 items-center gap-1 border-b border-[var(--frame-edge)] bg-[var(--rim)] pr-1 pl-4">
            {backLabel && (
              <Dialog.Close
                className="lantern-btn ghost -ml-3 h-11!"
                title="Return to chat"
              >
                <ChevronDown className="size-4" />
                {backLabel}
              </Dialog.Close>
            )}
            <Dialog.Title
              className="m-0 min-w-0 flex-1 truncate text-sm font-medium"
              title={path}
              dir="auto"
            >
              {name}
            </Dialog.Title>
            {toolbar}
            {!pending && (
              <button
                type="button"
                className="lantern-icon-btn size-11!"
                aria-label="File options"
                title="File options"
                aria-expanded={actions}
                onClick={() => setActions(!actions)}
              >
                <Ellipsis className="size-5" />
              </button>
            )}
            {!backLabel && (
              <Dialog.Close
                className="lantern-icon-btn size-11!"
                aria-label="Close file"
                title="Close file · Esc"
              >
                <X className="size-5" strokeWidth={1.7} />
              </Dialog.Close>
            )}
          </header>
          {children(actions)}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

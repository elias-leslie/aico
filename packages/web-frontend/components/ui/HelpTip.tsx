'use client'

import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import styles from './HelpTip.module.css'

/** Inline help stays inside the enclosing dialog and its focus order. */
export function HelpTip({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed')
  const open = mode !== 'closed'
  const close = useCallback(() => {
    trigger.current?.focus()
    setMode('closed')
  }, [])
  const preview = () =>
    setMode((current) => (current === 'pinned' ? current : 'preview'))
  useEffect(() => {
    if (!open) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onEscape, true)
    return () => document.removeEventListener('keydown', onEscape, true)
  }, [open, close])

  return (
    <span
      className={styles.help}
      onPointerLeave={(event) => {
        if (
          mode === 'preview' &&
          !event.currentTarget.contains(document.activeElement)
        )
          setMode('closed')
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setMode('closed')
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={styles.trigger}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-describedby={open ? id : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') preview()
        }}
        onFocus={preview}
        onClick={() => (mode === 'pinned' ? close() : setMode('pinned'))}
      >
        ?
      </button>
      {open && (
        <span className={styles.explanation}>
          <span id={id}>{children}</span>
          <button className="lantern-btn small" type="button" onClick={close}>
            Close
          </button>
        </span>
      )}
    </span>
  )
}

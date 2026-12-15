'use client'

import { Expand, Shrink } from 'lucide-react'
import {
  createContext,
  type ReactNode,
  useContext,
  useRef,
  useState,
} from 'react'
import css from './WorkflowWorkspace.module.css'

const Workspace = createContext<{
  expanded: boolean
  toggle: () => void
} | null>(null)

export function WorkflowSizeButton() {
  const workspace = useContext(Workspace)
  if (!workspace || workspace.expanded) return null
  return (
    <button
      type="button"
      className="lantern-btn small"
      onClick={workspace.toggle}
    >
      <Expand size={16} aria-hidden /> Expand
    </button>
  )
}

// Keep the same editor, draft and walkthrough in the DOM. Switching the dialog
// from inline to modal lets the browser handle focus containment and Escape.
export function WorkflowWorkspace({
  name,
  children,
}: {
  name: string
  children: ReactNode
}) {
  const panel = useRef<HTMLDialogElement>(null)
  const [expanded, setExpanded] = useState(false)
  const toggle = () => {
    const el = panel.current
    if (!el) return
    el.close()
    if (expanded) el.show()
    else el.showModal()
    setExpanded(!expanded)
    requestAnimationFrame(() => {
      const target = el.querySelector<HTMLElement>(
        expanded
          ? '[aria-label="Workflow view"] button[aria-pressed="true"]'
          : '[data-return]',
      )
      target?.focus({ preventScroll: true })
      el.querySelector('[aria-label="Workflow view"]')?.scrollIntoView?.({
        block: 'start',
      })
    })
  }
  return (
    <dialog
      className={css.panel}
      ref={panel}
      open
      aria-label={`${name} workflows`}
      onCancel={(event) => {
        event.preventDefault()
        if (expanded) toggle()
      }}
    >
      {expanded && (
        <div className={css.header}>
          <strong>{name} · Workflows</strong>
          <button
            type="button"
            data-return
            className="lantern-btn small"
            onClick={toggle}
          >
            <Shrink size={16} aria-hidden /> Return to project
          </button>
        </div>
      )}
      <Workspace.Provider value={{ expanded, toggle }}>
        {children}
      </Workspace.Provider>
    </dialog>
  )
}

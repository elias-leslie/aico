'use client'

import { ChevronDown, Loader2 } from 'lucide-react'
import { useState } from 'react'
import type { AgentTool } from '@/lib/hooks/use-agent-tools'
import type { ActiveSession, ModeChoice } from '@/lib/utils/slot'
import { AgentIcon, getAgentColor } from './AgentIcon'
import { ModePicker } from './ModePicker'

interface ModeToggleProps {
  session: ActiveSession
  onChange: (choice: ModeChoice) => void | Promise<void>
  isLoading?: boolean
  agentTools: AgentTool[]
  toolsLoading?: boolean
  toolsFailed?: boolean
  /** The phone opens the picker from the session menu. Its mark is passive. */
  phone?: { open: boolean; close: () => void }
}

export function ModeToggle({
  session,
  onChange,
  isLoading,
  agentTools,
  toolsLoading,
  toolsFailed,
  phone,
}: ModeToggleProps) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const busy = isLoading || pending
  const active = agentTools.find((tool) => tool.slug === session.mode)
  const label =
    active?.name ?? (session.mode === 'shell' ? 'Shell' : session.mode)
  const color = getAgentColor(session.mode, active?.color)
  const mark = busy ? (
    <Loader2 size={16} className="lantern-spin" style={{ color }} />
  ) : (
    <AgentIcon slug={session.mode} size={16} color={color} />
  )
  const visible = phone ? phone.open : open
  const close = () => (phone ? phone.close() : setOpen(false))
  const select = async (choice: ModeChoice) => {
    if (busy) return
    close()
    setPending(true)
    try {
      await onChange(choice)
    } finally {
      setPending(false)
    }
  }
  const text = busy ? 'Switching what runs here…' : `Runs ${label}`
  return (
    <>
      {phone || !session.paneId ? (
        <span role="img" aria-label={text} title={text} className="flex-none">
          {mark}
        </span>
      ) : (
        <button
          type="button"
          data-testid="mode-toggle"
          onClick={() => setOpen(true)}
          disabled={busy}
          className="lantern-mode flex-none"
          title={text}
          aria-label={busy ? text : `${text}. Change what runs here.`}
          aria-busy={!!busy}
          aria-haspopup="dialog"
          aria-expanded={visible}
        >
          {mark}
          <span className="k">Runs</span>
          <span className="v">{label}</span>
          <ChevronDown
            className="h-3.5 w-3.5 flex-none"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        </button>
      )}
      {visible && !busy && session.paneId && (
        <ModePicker
          session={session}
          agentTools={agentTools}
          toolsLoading={toolsLoading}
          toolsFailed={toolsFailed}
          onClose={close}
          onSelect={select}
        />
      )}
    </>
  )
}

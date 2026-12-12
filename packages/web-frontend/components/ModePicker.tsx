'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ArrowRight, Check, X } from 'lucide-react'
import { useState } from 'react'
import type { AgentTool } from '@/lib/hooks/use-agent-tools'
import type { ActiveSession, ModeChoice } from '@/lib/utils/slot'
import { AgentIcon, getAgentColor } from './AgentIcon'
import { ConfirmationDialog } from './ConfirmationDialog'

interface ModePickerProps {
  session: ActiveSession
  agentTools: AgentTool[]
  toolsLoading?: boolean
  toolsFailed?: boolean
  onClose: () => void
  onSelect: (choice: ModeChoice) => void
}

/** Navigation is immediate. Choosing a new agent only selects it. */
export function ModePicker({
  session,
  agentTools,
  toolsLoading,
  toolsFailed,
  onClose,
  onSelect,
}: ModePickerProps) {
  const [opener] = useState(() => document.activeElement)
  const [selection, setSelection] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const agent = session.paneAgent
  const current = agentTools.find((tool) => tool.slug === agent?.mode)
  const name = current?.name ?? agent?.mode
  const shell = session.mode === 'shell'
  const other = shell ? agent?.mode : 'shell'
  const options = agentTools.filter((tool) => tool.slug !== agent?.mode)
  const selected = options.find((tool) => tool.slug === selection)
  const canReplace = agent?.can_respawn && !!agent.generation
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[9998]"
          style={{ backgroundColor: 'var(--scrim)' }}
        />
        <Dialog.Content
          className="lantern-sheet fixed inset-x-0 bottom-0 z-[9999] max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-xl p-3 outline-none md:inset-x-auto md:top-1/2 md:left-1/2 md:bottom-auto md:w-[360px] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl"
          style={{
            color: 'var(--bone)',
            paddingBottom: 'max(12px, env(safe-area-inset-bottom))',
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener instanceof HTMLElement) opener.focus()
          }}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <div className="flex items-center justify-between pl-2">
            <Dialog.Title style={{ font: '500 18px/1.25 var(--font-display)' }}>
              Shell and agents
            </Dialog.Title>
            <Dialog.Close aria-label="Close" className="lantern-icon-btn">
              <X size={18} />
            </Dialog.Close>
          </div>
          <Dialog.Description
            className="px-2 pb-2 text-[13px]"
            style={{ color: 'var(--mist)' }}
          >
            {shell
              ? agent
                ? `Shell is open. ${name} is running alongside it.`
                : 'Shell stays open when you start an agent.'
              : `Opening Shell keeps ${name} running.`}
          </Dialog.Description>
          {other && (
            <button
              type="button"
              className="lantern-menu-item"
              style={{ minHeight: 44, background: 'var(--paper)' }}
              onClick={() => onSelect(other)}
            >
              <AgentIcon
                slug={other}
                size={18}
                color={getAgentColor(other, shell ? current?.color : undefined)}
              />
              {shell ? `Return to ${name}` : 'Open Shell'}
              <ArrowRight size={16} className="ml-auto" />
            </button>
          )}
          <fieldset className="mt-3 min-w-0">
            <legend
              className="px-2 pb-1 text-xs font-semibold"
              style={{ color: 'var(--mist)' }}
            >
              {agent ? 'Other agents' : 'Start an agent'}
            </legend>
            {toolsLoading || toolsFailed || !options.length ? (
              <p role="status" className="px-2 py-2 text-[13px]">
                {toolsLoading
                  ? 'Loading agents…'
                  : toolsFailed
                    ? 'Couldn’t load agents.'
                    : agent
                      ? 'No other agents are available.'
                      : 'No agents are available.'}
              </p>
            ) : (
              options.map((tool) => (
                <button
                  key={tool.slug}
                  type="button"
                  className="lantern-menu-item"
                  style={{
                    minHeight: 44,
                    background:
                      selected === tool
                        ? 'rgb(var(--lantern-rgb) / 0.1)'
                        : undefined,
                  }}
                  aria-pressed={selected === tool}
                  onClick={() => setSelection(tool.slug)}
                >
                  <AgentIcon
                    slug={tool.slug}
                    size={18}
                    color={getAgentColor(tool.slug, tool.color)}
                  />
                  <span className="break-words">{tool.name}</span>
                  {selected === tool && (
                    <Check
                      size={18}
                      className="ml-auto"
                      style={{ color: 'var(--lantern)' }}
                    />
                  )}
                </button>
              ))
            )}
          </fieldset>
          {!!options.length && !toolsFailed && !toolsLoading && (
            <div
              className="mt-2 grid grid-cols-1 gap-2 border-t pt-3"
              style={{ borderColor: 'var(--paper-veil)' }}
            >
              <button
                type="button"
                className="lantern-btn primary"
                style={{ whiteSpace: 'normal', height: 'auto', minHeight: 44 }}
                disabled={!selected}
                onClick={() =>
                  selected &&
                  onSelect(
                    agent
                      ? { action: 'new', mode: selected.slug }
                      : selected.slug,
                  )
                }
              >
                {agent
                  ? `Start ${selected?.name ?? 'agent'} in a new session`
                  : `Start ${selected?.name ?? 'agent'}`}
              </button>
              {canReplace && (
                <>
                  <button
                    type="button"
                    className="lantern-btn ghost"
                    style={{
                      whiteSpace: 'normal',
                      height: 'auto',
                      minHeight: 44,
                    }}
                    disabled={!selected}
                    onClick={() => setConfirm(true)}
                  >
                    Replace {name} here…
                  </button>
                  {selected && (
                    <ConfirmationDialog
                      isOpen={confirm}
                      title={`Stop ${name} and start ${selected.name}?`}
                      message={`This stops the work ${name} is doing in “${session.title}”. ${selected.name} starts without that conversation. To keep both, cancel and start a new session.`}
                      confirmText={`Stop ${name} and start ${selected.name}`}
                      onCancel={() => setConfirm(false)}
                      onConfirm={() =>
                        onSelect({ action: 'replace', mode: selected.slug })
                      }
                    />
                  )}
                </>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

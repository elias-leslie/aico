'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import {
  type ConnectionStatus,
  TerminalComponent,
  type TerminalHandle,
} from '@/components/Terminal'
import { ConnectionNotice } from '@/components/TerminalNotice'
import type { TerminalFontSize } from '@/lib/hooks/use-terminal-settings'
import { sessionHostLabel } from '@/lib/machines'
import type { ActiveSession } from '@/lib/utils/slot'
import { HelpTip } from '../ui/HelpTip'

export interface ShellTabProps {
  /** Active session when mounted inside the docked Workbench. */
  session?: ActiveSession | null
  fontSize?: TerminalFontSize
  /** Incremented when ModeToggle or tab selection focuses the Shell tab. */
  focusNonce?: number
  /** Switch the main view to a companion agent if the shell is already shown there. */
  onSwitchMainMode?: (mode: string) => void
}

const STATUS_DOT: Record<ConnectionStatus, string> = {
  connected: 'var(--jade)',
  connecting: 'var(--mist)',
  disconnected: 'var(--ember)',
  error: 'var(--ember)',
  access_denied: 'var(--mist)',
  session_dead: 'var(--mist)',
  timeout: 'var(--ember)',
}

/**
 * The Workbench's Shell tab: mounts the active session's companion shell
 * (`ActiveSession.companions`). Never mounts a second view of the same session
 * already visible in the main area (SizeHolder safety).
 */
export function ShellTab({
  session,
  fontSize = 14,
  focusNonce = 0,
  onSwitchMainMode,
}: ShellTabProps) {
  const params = useSearchParams()
  const standaloneShellId = !session ? params.get('shell') : null
  const containerRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<TerminalHandle | null>(null)
  const [status, setStatus] = useState<ConnectionStatus>('connecting')
  const [focusedPulse, setFocusedPulse] = useState(false)

  const mainIsShell = session?.mode === 'shell'
  const companionShell =
    session && !mainIsShell
      ? session.companions.find((companion) => companion.mode === 'shell')
      : undefined
  const companionAgent =
    session && mainIsShell
      ? session.companions.find((companion) => companion.mode !== 'shell')
      : undefined
  const shellSessionId = companionShell?.sessionId ?? standaloneShellId ?? null

  // Focus xterm and claim its size when directed here (e.g. ModeToggle focus rule).
  useEffect(() => {
    if (focusNonce <= 0 || !shellSessionId) return
    const frame = window.requestAnimationFrame(() => {
      const textarea = containerRef.current?.querySelector<HTMLTextAreaElement>(
        '.xterm-helper-textarea',
      )
      if (textarea) textarea.focus()
      else containerRef.current?.focus()
      handleRef.current?.claimSize()
    })
    setFocusedPulse(true)
    const timer = window.setTimeout(() => setFocusedPulse(false), 240)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [focusNonce, shellSessionId])

  if (mainIsShell && session) {
    return (
      <div className="files-state" data-testid="workbench-shell-in-main">
        <p>This session’s shell is already open in the main view.</p>
        {companionAgent && onSwitchMainMode && (
          <button
            type="button"
            className="lantern-btn small mt-3"
            onClick={() => onSwitchMainMode(companionAgent.mode)}
          >
            Show agent in main view
          </button>
        )}
      </div>
    )
  }

  if (!shellSessionId) {
    return (
      <div className="files-state" data-testid="workbench-shell-empty">
        <p>
          {session
            ? session.canSwitchMode
              ? 'No companion shell is running for this session yet.'
              : 'This session has no companion shell.'
            : 'Open a session to use its shell here.'}
        </p>
      </div>
    )
  }

  const hostLabel = session ? sessionHostLabel(session.host ?? null) : null
  const disconnected =
    status === 'disconnected' || status === 'error' || status === 'timeout'

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      data-testid="workbench-shell-live"
      data-shell-session-id={shellSessionId}
      className="flex h-full min-h-0 flex-col outline-none"
      style={{
        backgroundColor: 'var(--ink)',
        boxShadow: focusedPulse
          ? 'inset 0 0 0 1px var(--lantern)'
          : 'inset 0 0 0 1px transparent',
        transition: 'box-shadow 0.2s var(--ease-arrival)',
      }}
    >
      <div
        className="flex flex-none flex-wrap items-center gap-2 px-3 py-1.5 text-xs"
        style={{
          backgroundColor: 'var(--rim)',
          borderBottom: '1px solid rgb(var(--glass-rgb) / 0.06)',
          color: 'var(--mist)',
          fontFamily: 'var(--font-mono)',
        }}
      >
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 flex-none rounded-full"
          style={{ backgroundColor: STATUS_DOT[status] }}
        />
        <span className="min-w-0 flex-1 truncate">
          {[hostLabel, session?.workingDir].filter(Boolean).join(' · ') ||
            'Shell'}
        </span>
        <HelpTip label="About Shell">Use this session’s command line.</HelpTip>
        {disconnected && (
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => handleRef.current?.reconnect()}
          >
            Reconnect
          </button>
        )}
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <TerminalComponent
          key={shellSessionId}
          ref={handleRef}
          sessionId={shellSessionId}
          sessionMode="shell"
          workingDir={session?.workingDir || undefined}
          fontSize={fontSize}
          className="h-full"
          onStatusChange={setStatus}
        />
        {status === 'access_denied' && (
          <ConnectionNotice
            status={status}
            hasConnected={false}
            onReconnect={() => handleRef.current?.reconnect()}
          />
        )}
      </div>
    </div>
  )
}

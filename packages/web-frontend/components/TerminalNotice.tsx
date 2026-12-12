'use client'

import { hostNoticeCopy } from '@aico/ui-kit/host-notice'
import { SIZE_HOLDER_HINT } from '@aico/ui-kit/size-holder-copy'
import { useEffect, useState } from 'react'
import type { ConnectionStatus, HostAway } from '@/components/terminal.types'
import type { SessionModelSwitch } from '@/lib/hooks/use-terminal-sessions'
import { sessionHostLabel } from '@/lib/machines'
import { modelSwitchCopy } from '@/lib/model-switch-copy'

const LOST: Partial<Record<ConnectionStatus, string>> = {
  access_denied: 'No access to this session',
  disconnected: 'Disconnected',
  error: 'Connection error',
  timeout: 'Timed out',
}

interface ConnectionNoticeProps {
  status?: ConnectionStatus
  /** The view has shown this session's output before. A first connect gets
   * a word on the empty terminal; a reconnect keeps the output in view and
   * leaves the state to the session bar. */
  hasConnected: boolean
  onReconnect?: () => void
  onNewSession?: () => void
}

/** What the terminal area says when it is not live: connecting, lost with
 * Reconnect, or ended. */
export function ConnectionNotice({
  status,
  hasConnected,
  onReconnect,
  onNewSession,
}: ConnectionNoticeProps) {
  if (status === 'connecting') {
    if (hasConnected) return null
    return (
      <div className="lantern-term-notice quiet" data-testid="terminal-notice">
        <p className="d">Connecting to the session</p>
      </div>
    )
  }

  const lost = status ? LOST[status] : undefined
  if (lost) {
    return (
      <div
        className="lantern-term-notice"
        role="status"
        aria-live="polite"
        data-testid="terminal-notice"
      >
        <p className="t">{lost}</p>
        <p className="d">
          {status === 'access_denied'
            ? 'Reconnect to check your access again.'
            : hasConnected
              ? 'This view stopped updating. The session keeps running.'
              : 'Couldn’t reach the session.'}
        </p>
        {onReconnect && (
          <button
            type="button"
            className="lantern-btn primary"
            onClick={onReconnect}
          >
            Reconnect
          </button>
        )}
      </div>
    )
  }

  if (status === 'session_dead') {
    return (
      <div
        className="lantern-term-notice"
        role="status"
        aria-live="polite"
        data-testid="terminal-notice"
      >
        <p className="t">Session ended</p>
        <p className="d">Its process has stopped.</p>
        {onNewSession && (
          <button
            type="button"
            className="lantern-btn primary"
            onClick={onNewSession}
          >
            New session
          </button>
        )}
      </div>
    )
  }

  return null
}

interface SizeHolderNoticeProps {
  /** The device holding the shared terminal size, as it names itself. */
  holder: string
  onUseHere: () => void
  isMobile?: boolean
}

/** Another device holds the one shared terminal size: the session shows at
 * that size, under a slim bar naming the device, with a way to take the size.
 * Looking never takes it; typing here or Use here does. The bar is docked
 * above the session so it never covers its output or prompt. */
export function SizeHolderNotice({
  holder,
  onUseHere,
  isMobile = false,
}: SizeHolderNoticeProps) {
  return (
    <div
      className="lantern-size-bar"
      role="status"
      aria-live="polite"
      data-testid="size-holder-notice"
    >
      <p>
        Sized for {holder}
        {!isMobile && <span className="d">{SIZE_HOLDER_HINT}</span>}
      </p>
      <button
        type="button"
        className="lantern-btn small primary"
        onClick={onUseHere}
      >
        Use here
      </button>
    </div>
  )
}

interface WatchModeNoticeProps {
  ownerName: string | null
  onJoin?: () => void
  isMobile?: boolean
}

/** Only offer Join when this socket can switch to typing. */
export function WatchModeNotice({
  ownerName,
  onJoin,
  isMobile = false,
}: WatchModeNoticeProps) {
  return (
    <div
      className="lantern-size-bar"
      role="status"
      aria-live="polite"
      data-testid="watch-mode-notice"
    >
      <p>
        {ownerName ? `Watching ${ownerName}` : 'Watching'}
        {onJoin ? (
          !isMobile && <span className="d">. Join to type.</span>
        ) : (
          <span className="d"> · Read only</span>
        )}
      </p>
      {onJoin && (
        <button
          type="button"
          className="lantern-btn small primary"
          onClick={onJoin}
        >
          Join
        </button>
      )}
    </div>
  )
}

interface SizeClaimedNoticeProps {
  onDismiss: () => void
  isMobile?: boolean
}

/** What Use here changed, in the bar's own place: this view sets the size
 * now, and other devices show the session at it until they use it. Goes by
 * itself, or with Got it. */
export function SizeClaimedNotice({
  onDismiss,
  isMobile = false,
}: SizeClaimedNoticeProps) {
  return (
    <div
      className="lantern-size-bar"
      role="status"
      aria-live="polite"
      data-testid="size-claimed-notice"
    >
      <p>
        Now sized for {isMobile ? 'this phone' : 'this window'}
        {!isMobile && (
          <span className="d">
            . Other devices show it at this size until they use it.
          </span>
        )}
      </p>
      <button
        type="button"
        className="lantern-btn small ghost"
        onClick={onDismiss}
      >
        Got it
      </button>
    </div>
  )
}

interface HostNoticeProps {
  away: HostAway
  onReconnect: () => void
  /** Power the host on (it is off); rejects with the reason it didn't. */
  onPowerOn?: () => Promise<unknown>
}

/** A remote session's host can't be reached: say which host and why, keep
 * the session's last output covered, and offer Reconnect where it helps, or
 * Power on when the host is off. */
export function HostNotice({ away, onReconnect, onPowerOn }: HostNoticeProps) {
  const copy = hostNoticeCopy(sessionHostLabel(away.host), away.state)
  const [powering, setPowering] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // The host moved on (connecting, back, or off again): the button is fresh.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a state change
  useEffect(() => {
    setPowering(false)
  }, [away.state])
  if (!copy) return null
  const powerOn = () => {
    if (!onPowerOn) return
    setPowering(true)
    setFailure(null)
    onPowerOn().catch((error: unknown) => {
      setPowering(false)
      setFailure(
        error instanceof Error && error.message
          ? error.message
          : `Couldn’t power on ${sessionHostLabel(away.host)}.`,
      )
    })
  }
  return (
    <div
      className="lantern-term-notice"
      role="status"
      aria-live="polite"
      data-testid="host-notice"
    >
      <p className="t">{copy.title}</p>
      <p className="d">{copy.detail}</p>
      {copy.reconnect && (
        <button
          type="button"
          className="lantern-btn primary"
          onClick={onReconnect}
        >
          Reconnect
        </button>
      )}
      {copy.powerOn && onPowerOn && (
        <button
          type="button"
          className="lantern-btn primary"
          disabled={powering}
          onClick={powerOn}
        >
          {powering ? 'Powering on…' : 'Power on'}
        </button>
      )}
      {failure && (
        <p className="d" role="alert">
          {failure}
        </p>
      )}
    </div>
  )
}

/** The agent's model changed under it, or a refusal paused it: one line
 * docked above the session (never over its output), with the facts behind
 * a refusal one tap away. It goes when Tether clears the switch. */
export function ModelSwitchNotice({ change }: { change: SessionModelSwitch }) {
  const copy = modelSwitchCopy(change)
  const line = (
    <>
      <span aria-hidden="true" className="dot" />
      <span className="t" title={copy.text}>
        {copy.text}
      </span>
    </>
  )
  return (
    <div
      className={`lantern-model-bar ${copy.tone}`}
      role="status"
      aria-live="polite"
      data-testid="model-switch-notice"
      data-kind={change.kind}
    >
      {copy.detail ? (
        <details>
          <summary className="line">
            {line}
            <span className="more">Details</span>
          </summary>
          <p className="d">{copy.detail}</p>
        </details>
      ) : (
        <p className="line">{line}</p>
      )}
    </div>
  )
}

/** The sign-in page a tool printed in its sign-in session, as one link to tap
 * or copy (the terminal shows it wrapped across lines, which breaks it). */
export function SignInLinkNotice({ url, tool }: { url: string; tool: string }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied('yes')
    } catch {
      setCopied('failed')
    }
  }
  return (
    <div
      className="lantern-model-bar"
      role="status"
      aria-live="polite"
      data-testid="sign-in-link-notice"
    >
      <p className="line">
        <span aria-hidden="true" className="dot" />
        <a
          className="t"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: 'var(--bone)', textDecoration: 'underline' }}
        >
          Open the {tool} sign-in page
        </a>
        <button
          type="button"
          className="lantern-btn small ghost more"
          onClick={() => void copy()}
        >
          {copied === 'yes'
            ? 'Copied'
            : copied === 'failed'
              ? 'Couldn’t copy'
              : 'Copy link'}
        </button>
      </p>
    </div>
  )
}

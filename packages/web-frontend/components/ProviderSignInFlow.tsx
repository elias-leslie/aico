'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import {
  fetchSignInFlow,
  type SignInFlowState,
  sendSignInInput,
} from '@/lib/hooks/use-host-admin'
import styles from './ProviderSignIn.module.css'

export interface ActiveSignIn {
  host: string
  tool: string
  provider?: string
  sessionId: string
  label: string
}

export function ActiveSignInBox({
  flow,
  hostLabel,
  onFinished,
  onDismiss,
}: {
  flow: ActiveSignIn
  hostLabel: string
  onFinished: () => void
  onDismiss: () => void
}) {
  const [state, setState] = useState<SignInFlowState | null>(null)
  const [copiedLink, setCopiedLink] = useState<'yes' | 'failed' | null>(null)
  const [copiedCode, setCopiedCode] = useState<'yes' | 'failed' | null>(null)
  const [callbackValue, setCallbackValue] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [sentNote, setSentNote] = useState<string | null>(null)
  const finishedRef = useRef(false)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  useEffect(() => {
    let active = true
    const poll = async () => {
      try {
        const next = await fetchSignInFlow(flow.sessionId)
        if (!active || !next) return
        setState(next)
        if (!next.alive && !finishedRef.current) {
          finishedRef.current = true
          onFinishedRef.current()
        }
      } catch {
        // Keep polling while the session starts.
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [flow.sessionId])

  const copyText = async (
    value: string,
    setter: (v: 'yes' | 'failed' | null) => void,
  ) => {
    try {
      await navigator.clipboard.writeText(value)
      setter('yes')
    } catch {
      setter('failed')
    }
  }

  const submitCallback = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = callbackValue.trim()
    if (!trimmed) return
    setSending(true)
    setSendError(null)
    setSentNote(null)
    try {
      await sendSignInInput(flow.sessionId, trimmed)
      setCallbackValue('')
      setSentNote('Sent to the sign-in session. Checking status…')
    } catch (failure) {
      setSendError(
        failure instanceof Error && failure.message
          ? failure.message
          : 'Couldn’t send that code to the sign-in session.',
      )
    } finally {
      setSending(false)
    }
  }

  const showCallbackForm =
    state?.acceptsCallback === true ||
    flow.tool === 'agy' ||
    flow.tool === 'claude-code' ||
    flow.tool === 'pi'

  const isRemoteHost = flow.host !== 'local'

  return (
    <div
      className={styles.flowBox}
      data-testid="active-signin-flow"
      role="region"
      aria-label={`${flow.label} sign-in`}
    >
      <p className={styles.flowStatus} role="status" aria-live="polite">
        {state?.url
          ? isRemoteHost && showCallbackForm && flow.tool !== 'claude-code'
            ? `Open the sign-in link in your browser. Because ${hostLabel} is a remote machine, the browser will redirect to a 127.0.0.1 “can’t be reached” error after you approve — that’s expected. Copy that tab’s full address bar URL and paste it below.`
            : `Open the sign-in link in your browser to finish signing in to ${flow.label} on ${hostLabel}.`
          : `Waiting for ${flow.label} to print its sign-in link on ${hostLabel}…`}
      </p>

      <div className={styles.flowRow}>
        {state?.url && (
          <>
            <a
              href={state.url}
              target="_blank"
              rel="noopener noreferrer"
              className="lantern-btn small primary"
            >
              Open sign-in page
            </a>
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void copyText(state.url as string, setCopiedLink)}
            >
              {copiedLink === 'yes'
                ? 'Copied link'
                : copiedLink === 'failed'
                  ? 'Couldn’t copy'
                  : 'Copy link'}
            </button>
          </>
        )}
        <Link
          href={`/?session=${encodeURIComponent(flow.sessionId)}`}
          className="lantern-btn small"
        >
          Open session
        </Link>
        <button type="button" className="lantern-btn small" onClick={onDismiss}>
          Done
        </button>
      </div>

      {state?.deviceCode && (
        <div className={styles.flowRow}>
          <span className={styles.subDetail}>One-time code:</span>
          <code className={styles.codeBadge} data-testid="signin-device-code">
            {state.deviceCode}
          </code>
          <button
            type="button"
            className="lantern-btn small"
            onClick={() =>
              void copyText(state.deviceCode as string, setCopiedCode)
            }
          >
            {copiedCode === 'yes'
              ? 'Copied code'
              : copiedCode === 'failed'
                ? 'Couldn’t copy'
                : 'Copy code'}
          </button>
        </div>
      )}

      {showCallbackForm && (
        <form className={styles.callbackForm} onSubmit={submitCallback}>
          <label className={styles.callbackField}>
            {flow.tool === 'claude-code'
              ? 'Paste the authorization code from claude.ai'
              : isRemoteHost
                ? 'Paste the full 127.0.0.1 redirect URL from that browser tab (or authorization code)'
                : 'If the browser redirects to a localhost page or shows a code, paste it here'}
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                flow.tool === 'claude-code'
                  ? 'Authorization code'
                  : 'http://127.0.0.1:…/oauth2callback?code=… or authorization code'
              }
              value={callbackValue}
              disabled={sending}
              onChange={(e) => setCallbackValue(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="lantern-btn small primary"
            disabled={sending || !callbackValue.trim()}
          >
            {sending ? 'Sending…' : 'Finish sign-in'}
          </button>
        </form>
      )}

      {sentNote && (
        <p className={styles.subDetail} role="status">
          {sentNote}
        </p>
      )}
      {sendError && (
        <p className={styles.subDetail} role="alert">
          {sendError}
        </p>
      )}
    </div>
  )
}

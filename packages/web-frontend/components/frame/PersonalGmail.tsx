'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { SheetHandle, SheetTitleBar } from '../SheetChrome'
import styles from './UpdateConfirmSheet.module.css'

const endpoint = '/api/mail/google/me'
const unconfirmed =
  'Delivery unconfirmed. Check Sent in Gmail before trying again.'

function connectionProblem(outcome: string) {
  switch (outcome) {
    case '':
    case 'connected':
      return ''
    case 'cancelled':
      return 'Google sign-in was cancelled. Your settings haven’t changed.'
    case 'identity':
    case 'account':
      return 'Choose the same Google account you use to sign in to Aico.'
    case 'offline':
    case 'missing':
      return 'Connect again and allow Google to send email on your behalf.'
    default:
      return 'Aico couldn’t connect Gmail. You can keep working without it.'
  }
}

export default function PersonalGmail({
  email,
  publicHost,
  outcome,
  onClose,
}: {
  email: string
  publicHost?: string
  outcome: string
  onClose: () => void
}) {
  const away = publicHost && window.location.host !== publicHost
  const { data, error, refetch } = useQuery({
    queryKey: ['personal-gmail', email],
    queryFn: ({ signal }) =>
      apiFetch<{ available: boolean; connected: boolean; reconnect?: boolean }>(
        endpoint,
        { signal, cache: 'no-store' },
        'Couldn’t check your Gmail connection.',
      ),
    enabled: !away,
    retry: false,
    gcTime: 0,
  })
  const [problem, setProblem] = useState(() => connectionProblem(outcome))
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [writing, setWriting] = useState(false)
  async function act(
    action: 'connect' | 'disconnect' | 'send',
    form?: FormData,
  ) {
    if (busy) return
    setBusy(true)
    setNotice('')
    setProblem('')
    try {
      if (action === 'connect') {
        const { url } = await apiFetch<{ url: string }>(
          '/api/mail/google/start',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          },
          'Couldn’t start Google sign-in.',
        )
        window.location.assign(url)
      } else if (action === 'disconnect') {
        await apiFetch(
          endpoint,
          { method: 'DELETE' },
          'Couldn’t disconnect Gmail.',
        )
        await refetch()
        setNotice('Gmail disconnected from Aico.')
      } else if (form) {
        await apiFetch(
          endpoint + '/send',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...Object.fromEntries(form),
              sender: email.toLowerCase(),
            }),
          },
          unconfirmed,
        )
        setWriting(false)
        setNotice('Email sent.')
      }
    } catch (err) {
      setProblem(
        err instanceof ApiError
          ? err.message
          : action === 'send'
            ? unconfirmed
            : 'Couldn’t reach Aico.',
      )
    } finally {
      setBusy(false)
    }
  }
  const connected = data?.connected
  const linked = connected || data?.reconnect
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={`lantern-sheet lantern-enter ${styles.sheet}`}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <SheetHandle />
          <SheetTitleBar title={writing ? 'New email' : 'Gmail'} />
          <div className={styles.body}>
            <div className={styles.row}>
              <div className={styles.rowMain}>
                <span className={styles.quiet}>
                  {writing
                    ? 'From'
                    : connected
                      ? 'Connected'
                      : 'Your Aico account'}
                </span>
                <strong className="text-sm break-all">{email}</strong>
              </div>
            </div>
            {away ? (
              <a
                className="lantern-btn"
                href={'https://' + publicHost + '/#gmail'}
              >
                Open Gmail settings on Aico
              </a>
            ) : error ? (
              <p role="alert" className={styles.errorBanner}>
                {error.message}
              </p>
            ) : !data ? (
              <p role="status" className={styles.quiet}>
                Checking Gmail…
              </p>
            ) : writing && connected ? (
              <form
                id="personal-email"
                className="flex flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  void act('send', new FormData(event.currentTarget))
                }}
              >
                <label className="lantern-field">
                  To
                  <input type="email" name="to" required multiple />
                </label>
                <label className="lantern-field">
                  Subject
                  <input name="subject" required />
                </label>
                <label className="flex flex-col gap-1">
                  Message
                  <span className="lantern-field area">
                    <textarea name="message" rows={5} required />
                  </span>
                </label>
              </form>
            ) : (
              <p className={styles.quiet}>
                {connected
                  ? 'Aico can send email from this address. It can’t read your inbox.'
                  : data.reconnect && data.available
                    ? 'Gmail settings changed. Reconnect to send email from Aico.'
                    : data.available
                      ? 'Gmail is optional. Connect to send email from Aico. Aico won’t have access to your inbox.'
                      : 'Gmail isn’t set up on this hub. You can keep using Aico without it.'}
              </p>
            )}
            {problem && (
              <p className={styles.errorBanner} role="alert">
                {problem}
              </p>
            )}
            {notice && (
              <p role="status" className={styles.quiet}>
                {notice}
              </p>
            )}
          </div>
          {!away && (data?.available || linked) && (
            <div className={styles.footer}>
              {writing && connected ? (
                <>
                  <button
                    className="lantern-btn"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setWriting(false)
                      setProblem('')
                    }}
                  >
                    Cancel
                  </button>
                  <span className={styles.spacer} />
                  <button
                    className="lantern-btn primary"
                    type="submit"
                    form="personal-email"
                    disabled={busy}
                  >
                    {busy ? 'Sending…' : 'Send email'}
                  </button>
                </>
              ) : (
                <>
                  {linked && (
                    <button
                      className="lantern-btn small ghost"
                      type="button"
                      disabled={busy}
                      onClick={() => void act('disconnect')}
                    >
                      Disconnect
                    </button>
                  )}
                  <span className={styles.spacer} />
                  {data?.available && (
                    <button
                      className={
                        connected ? 'lantern-btn small' : 'lantern-btn primary'
                      }
                      type="button"
                      disabled={busy}
                      onClick={() => void act('connect')}
                    >
                      {linked ? 'Reconnect' : 'Connect Gmail'}
                    </button>
                  )}
                  {connected && (
                    <button
                      className="lantern-btn primary"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setNotice('')
                        setProblem('')
                        setWriting(true)
                      }}
                    >
                      New email
                    </button>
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

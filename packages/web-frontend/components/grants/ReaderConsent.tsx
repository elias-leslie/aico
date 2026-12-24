'use client'

import { useEffect, useRef, useState } from 'react'
import type { GrantRequest } from '@/lib/grants'
import { api } from '@/lib/logins'
import { Notice } from '../settings/kit'

const outcomes = new Map([
  [
    'connected',
    'Cloudflare connected. Aico will verify the backup separately.',
  ],
  ['denied', 'Cloudflare authorization declined. No changes saved.'],
  [
    'failed-browser',
    'The request expired or the original browser session changed.',
  ],
  ['failed-exchange', 'Cloudflare did not complete the sign-in exchange.'],
  [
    'failed-permissions',
    'Cloudflare returned unexpected permissions. No changes saved.',
  ],
  [
    'failed-account',
    'Aico could not verify access to just the selected account.',
  ],
  ['failed-target', 'The request or backup target changed. No changes saved.'],
  ['failed-save', 'Aico could not save the project login. No changes saved.'],
])

// Only the browser that opened this request (or approved it here) should
// continue to the provider. Viewing unrelated requests never starts consent.
export function ReaderConsent({
  request,
}: {
  request?: Pick<GrantRequest, 'id' | 'state' | 'grant'>
}) {
  const claimed = useRef<string | null>(null)
  const [notice, setNotice] = useState<{ failed: boolean; text: string }>()
  useEffect(() => {
    const url = new URL(window.location.href)
    const outcome = url.searchParams.get('cloudflare')
    if (!outcome) return
    url.searchParams.delete('cloudflare')
    window.history.replaceState(window.history.state, '', url)
    const text = outcomes.get(outcome)
    if (text) setNotice({ text, failed: outcome !== 'connected' })
  }, [])
  useEffect(() => {
    if (
      request?.grant !== 'cloudflare-backups' ||
      request.state !== 'signed' ||
      claimed.current === request.id
    )
      return
    claimed.current = request.id
    setNotice({ text: 'Finishing your approval…', failed: false })
    void api<{ ok?: boolean; authorize?: string }>(
      '/api/logins/cloudflare/readers/confirm',
      { id: request.id },
    )
      .then((reply) => {
        if (reply.ok === true) {
          setNotice({ text: 'Backup access updated.', failed: false })
          return
        }
        const next = reply.authorize && URL.parse(reply.authorize)
        if (
          !next ||
          next.origin !== 'https://mcp.cloudflare.com' ||
          next.pathname !== '/authorize' ||
          next.username ||
          next.password
        )
          throw new Error()
        window.location.assign(next.href)
      })
      .catch(() =>
        setNotice({
          failed: true,
          text: 'Aico could not finish this approval. Check its status in the requesting session.',
        }),
      )
  }, [request])
  return notice ? <Notice failed={notice.failed}>{notice.text}</Notice> : null
}

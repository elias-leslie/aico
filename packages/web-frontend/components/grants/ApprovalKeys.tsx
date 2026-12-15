'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import {
  type ApprovalKeys,
  type BrowserKey,
  decideInBrowser,
  enrollBrowser,
  type GrantPrompt,
  requestApproval,
} from '@/lib/approval-keys'

import { SESSION_REFRESH_MS } from '@/lib/hooks/use-terminal-sessions'

const keysQuery = ['grant-keys']
function useKeys(enabled: boolean) {
  return useQuery({
    queryKey: keysQuery,
    enabled,
    queryFn: () =>
      apiFetch<ApprovalKeys>('/api/grants/keys', { cache: 'no-store' }),
    retry: false,
  })
}

function failure(e: unknown) {
  if (e instanceof Error && e.name === 'NotAllowedError')
    return 'Key check canceled or timed out. Nothing was approved.'
  if (e instanceof Error && e.name === 'InvalidStateError')
    return 'This security key is already registered.'
  return e instanceof Error ? e.message : 'Could not complete the key check.'
}

type Request = Partial<GrantPrompt> & { mobile_approval?: boolean }

export function GrantDecision({ request }: { request: Request }) {
  const query = useKeys(request.mobile_approval === true)
  const client = useQueryClient()
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [decisionPending, setBusy] = useState<'approve' | 'deny' | null>(null)
  const busy = decisionPending !== null
  const browser = query.data?.browser
  const keys = browser?.keys ?? []
  const key = keys.find((k) => k.credential_id === selected) ?? keys[0]
  const { id, minutes, title, grant, agent, reason, expires } = request
  if (
    !request.mobile_approval ||
    !id ||
    !minutes ||
    !title ||
    !grant ||
    agent === undefined ||
    reason === undefined ||
    !expires
  )
    return null
  if (query.isLoading) return <span role="status">Checking security keys…</span>
  if (
    !key ||
    !browser ||
    location.hostname !== browser.rp ||
    location.protocol !== 'https:'
  )
    return (
      <a
        className="lantern-btn small"
        href={
          browser
            ? `https://${browser.rp}/grants#approval-keys`
            : '/grants#approval-keys'
        }
      >
        {query.isError
          ? 'Check approval keys'
          : key
            ? 'Open secure Aico'
            : 'Set up a security key'}
      </a>
    )
  const prompt = { id, minutes, title, grant, agent, reason, expires }
  async function sign(
    decision: 'approve' | 'deny',
    chosen: BrowserKey,
    rp: string,
  ) {
    setError('')
    setBusy(decision)
    try {
      await decideInBrowser(rp, chosen, prompt, decision)
    } catch (e) {
      setError(failure(e))
    } finally {
      await Promise.all(
        [['grants'], ['owner-approvals'], keysQuery].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      )
      setBusy(null)
    }
  }
  return (
    <>
      {keys.length > 1 && (
        <select
          aria-label="Security key"
          disabled={busy}
          value={key.credential_id}
          onChange={(e) => setSelected(e.target.value)}
        >
          {keys.map((k) => (
            <option key={k.credential_id} value={k.credential_id}>
              Key · {k.fingerprint.slice(-6)}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="lantern-btn primary small"
        disabled={busy}
        onClick={() => void sign('approve', key, browser.rp)}
      >
        {decisionPending === 'approve' ? 'Checking key…' : 'Approve with key'}
      </button>
      <button
        type="button"
        className="lantern-btn small"
        disabled={busy}
        onClick={() => void sign('deny', key, browser.rp)}
      >
        {decisionPending === 'deny' ? 'Checking key…' : 'Deny'}
      </button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

export function ApprovalKeySettings() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    function followLink() {
      if (location.hash === '#approval-keys') setOpen(true)
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [])
  const [pending, setPending] = useState<BrowserKey | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const client = useQueryClient()
  const query = useKeys(open)
  const data = query.data
  const active = data?.browser?.keys ?? []
  const phones = data?.phones?.keys ?? []
  const current =
    pending &&
    active.some(
      (k) =>
        k.credential_id === pending.credential_id &&
        k.public_key === pending.public_key,
    )
  const status = useQuery({
    queryKey: ['key-enrollment', pending?.credential_id],
    enabled: open && !!pending && !current,
    queryFn: () =>
      requestApproval<{ state: string }>('browser/status', pending!),
    refetchInterval: (q) =>
      q.state.data?.state === 'pending' ? SESSION_REFRESH_MS : false,
    retry: false,
  })
  useEffect(() => {
    if (current || !pending) return
    if (status.data?.state === 'registered') {
      void client.invalidateQueries({ queryKey: keysQuery })
      void client.invalidateQueries({ queryKey: ['grants'] })
    } else if (status.data?.state === 'unregistered') {
      setPending(null)
      setError('Enrollment closed. No key was added.')
    }
  }, [status.data, current, pending, client])
  async function run(action: () => Promise<void>) {
    setError('')
    setBusy(true)
    try {
      await action()
    } catch (e) {
      setError(failure(e))
    } finally {
      await Promise.all(
        [keysQuery, ['grants'], ['owner-approvals']].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      )
      setBusy(false)
    }
  }
  function remove(fingerprint: string, action: () => Promise<unknown>) {
    if (
      window.confirm(
        'Remove ' +
          fingerprint +
          ' from Aico approvals? This also ends access approved with this key.',
      )
    )
      void run(async () => {
        await action()
        if (pending?.fingerprint === fingerprint) setPending(null)
      })
  }
  return (
    <details
      id="approval-keys"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="my-3 rounded-xl border p-3"
      style={{ borderColor: 'var(--line)' }}
    >
      <summary className="cursor-pointer font-semibold">
        Approval keys and phones
      </summary>
      <p className="my-2">
        Use a travel security key on any computer signed in to Aico. To add a
        phone, open This phone in the Android app. Each new key needs one
        confirmation in the desktop tray.
      </p>
      {query.isError && (
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => void query.refetch()}
        >
          Retry loading keys
        </button>
      )}
      {data?.browser &&
        (location.protocol === 'https:' &&
        location.hostname === data.browser.rp ? (
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={() =>
              void run(async () => setPending(await enrollBrowser(data)))
            }
          >
            Add a security key
          </button>
        ) : (
          <a
            className="lantern-btn small"
            href={`https://${data.browser.rp}/grants#approval-keys`}
          >
            Open secure Aico to add a key
          </a>
        ))}
      {pending && (
        <div className="mt-3" role="status">
          {current ? (
            'Key ready.'
          ) : (
            <>
              Match <strong>{pending.fingerprint}</strong> in the desktop tray
              before approving.
              <button
                type="button"
                className="lantern-btn small"
                disabled={busy}
                onClick={() => void status.refetch()}
              >
                Check enrollment
              </button>
            </>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {(active.length > 0 || phones.length > 0) && (
        <p className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            className="lantern-btn small"
            onClick={() =>
              void run(async () => {
                await requestApproval('test', {})
                document
                  .querySelector('[aria-label="Agent access requests"]')
                  ?.scrollIntoView?.()
              })
            }
          >
            Test an approval
          </button>
          Try your phone or key. This request gives no access.
        </p>
      )}
      {active.map((k) => (
        <div
          key={k.credential_id}
          className="mt-2 flex flex-wrap items-center justify-between gap-2"
        >
          Security key · {k.fingerprint}
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={() =>
              remove(k.fingerprint, () => requestApproval('browser/revoke', k))
            }
          >
            Remove key
          </button>
        </div>
      ))}
      {phones.map((k) => (
        <div
          key={k.phone}
          className="mt-2 flex flex-wrap items-center justify-between gap-2"
        >
          Phone · {k.fingerprint}
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={() =>
              remove(k.fingerprint, () =>
                requestApproval('phones/revoke', { phone: k.phone }),
              )
            }
          >
            Remove phone approval
          </button>
        </div>
      ))}
    </details>
  )
}

'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import {
  type ApprovalKey,
  type ApprovalKeys,
  type BrowserKey,
  decideInBrowser,
  enrollBrowser,
  type GrantPrompt,
  requestApproval,
} from '@/lib/approval-keys'
import { allowsPhoneApproval, type GrantRequest } from '@/lib/grants'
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

function failure(e: unknown, adding = false) {
  if (e instanceof Error && e.name === 'NotAllowedError')
    return adding
      ? 'Setup was canceled or timed out. Try again or check the keys listed below.'
      : 'Key check canceled or timed out. Nothing was approved.'
  if (e instanceof Error && e.name === 'InvalidStateError')
    return 'Already registered. You can use this key in your phone browser.'
  return e instanceof Error ? e.message : 'Could not complete the key check.'
}

type Request = Partial<GrantPrompt> &
  Pick<GrantRequest, 'mobile_approval' | 'approval_tier'>

function shortLabel(key: ApprovalKey, fallback = 'Key') {
  return `${key.name || fallback} · ${key.fingerprint.slice(-6)}`
}

export function GrantDecision({
  request,
  onDecision,
}: {
  request: Request
  onDecision?: (decision: 'approve' | 'deny') => void
}) {
  const hardware = request.approval_tier === 'hardware_key'
  const mobile = allowsPhoneApproval(request)
  const query = useKeys(mobile || hardware)
  const client = useQueryClient()
  const [error, setError] = useState('')
  const [decisionPending, setBusy] = useState<'approve' | 'deny' | null>(null)
  const busy = decisionPending !== null
  const browser = query.data?.browser
  const keys = (browser?.keys ?? []).filter((k) => !hardware || k.hardware)
  const { id, minutes, title, grant, agent, reason, expires } = request
  if (
    (!mobile && !hardware) ||
    !id ||
    !minutes ||
    !title ||
    !grant ||
    agent === undefined ||
    reason === undefined ||
    !expires
  )
    return null
  if (query.isLoading)
    return <span role="status">Checking approval options…</span>
  const phone = mobile && (query.data?.phones?.keys.length ?? 0) > 0
  const instructions = phone && (
    <div className="w-full min-w-0 text-sm">
      <strong className="block" style={{ color: 'var(--lantern)' }}>
        Open Aico Alerts on your phone.
      </strong>
      Find this request under <b>Needs you</b> and tap <b>Approve</b>. A
      security key is optional.
    </div>
  )
  if (
    !keys.length ||
    !browser ||
    location.hostname !== browser.rp ||
    location.protocol !== 'https:'
  )
    return (
      <>
        {instructions}
        <a
          className="lantern-btn small"
          href={
            browser
              ? `https://${browser.rp}/grants${keys.length ? `?request=${id}` : '#approval-keys'}`
              : '/grants#approval-keys'
          }
        >
          {query.isError
            ? 'Check approval keys'
            : keys.length
              ? 'Open secure Aico'
              : hardware
                ? 'Set up a YubiKey for GitHub admin'
                : 'Set up a security key'}
        </a>
      </>
    )
  const prompt = { id, minutes, title, grant, agent, reason, expires, hardware }
  async function sign(decision: 'approve' | 'deny', rp: string) {
    setError('')
    setBusy(decision)
    try {
      await decideInBrowser(rp, keys, prompt, decision)
      onDecision?.(decision)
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
      {instructions}
      {hardware && (
        <span className="self-center">
          Use your verified YubiKey via NFC or USB-C.
        </span>
      )}
      <button
        type="button"
        className={phone ? 'lantern-btn small' : 'lantern-btn primary small'}
        disabled={busy}
        onClick={() => void sign('approve', browser.rp)}
      >
        {decisionPending === 'approve'
          ? 'Checking key…'
          : hardware
            ? 'Approve with YubiKey'
            : grant === 'login-action'
              ? 'Allow with key'
              : 'Approve with key'}
      </button>
      <button
        type="button"
        className="lantern-btn small"
        disabled={busy}
        onClick={() => void sign('deny', browser.rp)}
      >
        {decisionPending === 'deny' ? 'Checking key…' : 'Deny'}
      </button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

type Device = BrowserKey | ApprovalKeys['phones']['keys'][number]

function KeyRow({
  device,
  busy,
  remove,
}: {
  device: Device
  busy: boolean
  remove: (device: Device) => void
}) {
  const client = useQueryClient()
  const [draft, setDraft] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const renameButton = useRef<HTMLButtonElement>(null)
  const editing = draft !== null
  const wasEditing = useRef(false)
  const phone = 'phone' in device
  const kind = phone ? 'Phone' : 'Security key'
  const label = shortLabel(device, kind)
  const rename = useMutation({
    mutationFn: async (value: string) => {
      if (value.length > 40 || /\p{Cc}/u.test(value))
        throw new Error('Use up to 40 characters without control characters.')
      const result = await requestApproval<{ ok: boolean }>('keys/name', {
        fingerprint: device.fingerprint,
        name: value.trim(),
      })
      if (!result?.ok) throw new Error('Could not save this name.')
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: keysQuery })
      setDraft(null)
    },
  })
  useEffect(() => {
    if (editing) {
      input.current?.focus()
      input.current?.select()
    } else if (wasEditing.current) renameButton.current?.focus()
    wasEditing.current = editing
  }, [editing])
  return (
    <div
      className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3"
      style={{ borderColor: 'var(--line)' }}
    >
      <div className="min-w-0">
        <strong className="break-all">{device.name || kind}</strong>
        <div className="text-sm" style={{ color: 'var(--mist)' }}>
          {device.name && `${kind} · `}
          <code className="break-all">{device.fingerprint}</code>
          <div>
            {!phone && device.hardware
              ? 'Routine approvals and GitHub admin · Browser and desktop tray'
              : 'Routine approvals'}
          </div>
        </div>
      </div>
      {editing ? (
        <form
          className="flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy && !rename.isPending) rename.mutate(draft)
          }}
        >
          <div className="lantern-field min-w-0 flex-auto">
            <input
              ref={input}
              aria-label={`Name for ${label}`}
              placeholder={phone ? 'Phone name' : 'Desktop or keychain'}
              maxLength={40}
              value={draft}
              disabled={busy || rename.isPending}
              onChange={(e) => {
                setDraft(e.target.value)
                if (rename.isError) rename.reset()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  setDraft(null)
                }
              }}
            />
          </div>
          <button
            type="submit"
            className="lantern-btn primary small"
            disabled={busy || rename.isPending}
          >
            {rename.isPending
              ? 'Saving…'
              : device.name && !draft.trim()
                ? 'Clear name'
                : 'Save'}
          </button>
          <button
            type="button"
            className="lantern-btn small"
            disabled={rename.isPending}
            onClick={() => setDraft(null)}
          >
            Cancel
          </button>
          {rename.isError && (
            <p className="w-full" role="alert">
              {rename.error.message}
            </p>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            ref={renameButton}
            type="button"
            className="lantern-btn small"
            aria-label={`Rename ${label}`}
            disabled={busy}
            onClick={() => {
              rename.reset()
              setDraft(device.name ?? '')
            }}
          >
            Rename
          </button>
          <button
            type="button"
            className="lantern-btn small"
            aria-label={`Remove ${phone ? 'phone approval' : 'key'} for ${label}`}
            disabled={busy}
            onClick={() => remove(device)}
          >
            {phone ? 'Remove phone approval' : 'Remove key'}
          </button>
        </div>
      )}
    </div>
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
  const [adding, setAdding] = useState<string | null>(null)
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
  async function run(action: () => Promise<void>, mode?: string) {
    setAdding(mode ?? null)
    setError('')
    setBusy(true)
    try {
      await action()
    } catch (e) {
      setError(failure(e, !!mode))
    } finally {
      setAdding(null)
      await Promise.all(
        [keysQuery, ['grants'], ['owner-approvals']].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      )
      setBusy(false)
    }
  }
  function remove(device: Device) {
    const { fingerprint } = device
    if (
      window.confirm(
        `Remove ${shortLabel(device, 'phone' in device ? 'Phone' : 'Security key')} from Aico approvals? This also ends access approved with this device.\n\nFingerprint ${fingerprint}`,
      )
    )
      void run(async () => {
        if ('phone' in device)
          await requestApproval('phones/revoke', { phone: device.phone })
        else
          await requestApproval('browser/revoke', {
            credential_id: device.credential_id,
            public_key: device.public_key,
            fingerprint,
          })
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
        Registered keys work in your phone browser. For fingerprint or face
        approval, open This phone in the Android app. Confirm each new key once
        in the desktop tray.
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
          <>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ['passkey', 'Add a passkey'],
                  ['key', 'Add a security key'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className="lantern-btn small"
                  disabled={busy || !!(pending && !current)}
                  onClick={() =>
                    void run(
                      async () => setPending(await enrollBrowser(data, mode)),
                      mode,
                    )
                  }
                >
                  {adding === mode ? 'Waiting for your browser…' : label}
                </button>
              ))}
            </div>
            <p className="my-2">
              GitHub admin needs a verified YubiKey. Even if your key is listed
              below, register it here once for admin access. Allow the browser
              to verify the key.
            </p>
            <button
              type="button"
              className="lantern-btn small"
              disabled={busy || !!(pending && !current)}
              onClick={() =>
                void run(
                  async () => setPending(await enrollBrowser(data, 'hardware')),
                  'hardware',
                )
              }
            >
              {adding === 'hardware'
                ? 'Waiting for your YubiKey…'
                : 'Register YubiKey for GitHub admin'}
            </button>
          </>
        ) : (
          <>
            {!active.some((key) => key.hardware) && (
              <p className="my-2">
                For GitHub admin, register your YubiKey once in secure Aico,
                even if it’s listed here for routine approvals.
              </p>
            )}
            <a
              className="lantern-btn small"
              href={`https://${data.browser.rp}/grants#approval-keys`}
            >
              Open secure Aico to add a key
            </a>
          </>
        ))}
      {error && (
        <p className="my-2 font-semibold" role="alert">
          {error}
        </p>
      )}
      {pending && (
        <div className="mt-3" role="status">
          {current ? (
            'Key ready.'
          ) : (
            <>
              Match <strong>{pending.fingerprint}</strong> in the desktop tray.
              Approve with a key the tray already trusts. With one USB port,
              swap keys now and leave this page open.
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
      {(active.length > 0 || phones.length > 0) && (
        <p className="mt-3 flex flex-wrap items-center gap-2">
          {(['test', 'test-yubikey'] as const).map((kind) => {
            if (kind === 'test-yubikey' && !active.some((key) => key.hardware))
              return null
            return (
              <button
                key={kind}
                type="button"
                disabled={busy}
                className="lantern-btn small"
                onClick={() =>
                  void run(async () => {
                    await requestApproval(kind, {})
                    document
                      .querySelector('[aria-label="Agent access requests"]')
                      ?.scrollIntoView?.()
                  })
                }
              >
                {kind === 'test'
                  ? 'Test an approval'
                  : 'Test a verified YubiKey'}
              </button>
            )
          })}
          Tests give no access.
        </p>
      )}
      {[...active, ...phones].map((device) => (
        <KeyRow
          key={device.fingerprint}
          device={device}
          busy={busy}
          remove={remove}
        />
      ))}
    </details>
  )
}

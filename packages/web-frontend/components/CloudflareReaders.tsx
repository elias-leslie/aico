'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { GrantPrompt } from '@/lib/approval-keys'
import { SESSION_REFRESH_MS } from '@/lib/hooks/use-terminal-sessions'
import { api, type Data } from '@/lib/logins'
import { GrantDecision } from './grants/ApprovalKeys'
import { Notice, Quiet, Switch } from './settings/kit'
import kit from './settings/kit.module.css'

const path = '/api/logins/cloudflare/readers'

interface Project {
  project: string
  label: string
  account: string
  database: string
  databaseName: string
  changed?: boolean
  metadata: boolean
  d1: boolean
}
interface Readers {
  readers: Project[]
  ownerUrl?: string
  localApproval?: boolean
}

type Approval = GrantPrompt & { mobile_approval: boolean }
type Choice = 'metadata' | 'd1' | 'both'
type Change = { target: Project; reader: Choice; enabled: boolean }
type Reply =
  | { ok: true }
  | { authorize: string }
  | { approval: Approval }
  | { pending: true }
  | { canceled: true }
function httpsUrl(value: string) {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password
    ? url
    : null
}

function consentResult(readers: Project[]) {
  const url = new URL(window.location.href)
  const outcome = url.searchParams.get('cloudflare')
  if (!outcome) return
  url.searchParams.delete('cloudflare')
  window.history.replaceState(window.history.state, '', url)
  switch (outcome) {
    case 'connected':
      return readers.some((target) => target.d1)
        ? { text: 'Cloudflare connected. Check D1 access below.' }
        : {
            text: 'D1 access is still off. Try turning it on again.',
            failed: true,
          }
    case 'denied':
      return { text: 'Cloudflare approval was declined.', failed: true }
    case 'failed':
      return {
        text: 'Cloudflare could not connect. Check D1 access and try again.',
        failed: true,
      }
  }
}

export function CloudflareReaders({ logins }: { logins: Data | null }) {
  const [data, setData] = useState<Readers | null>(null)
  const [notice, setNotice] = useState<ReturnType<typeof consentResult>>()
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const focused = useRef<HTMLElement | null>(null)
  const [waiting, setWaiting] = useState<
    (Change & { approval: Approval }) | null
  >(null)
  const checking = useRef(false)
  const cancelRequested = useRef(false)
  const section = useRef<HTMLElement>(null)
  const linked = useRef(false)
  useEffect(() => {
    if (
      data &&
      !linked.current &&
      (window.location.hash === '#cloudflare-backups' || notice)
    ) {
      linked.current = true
      section.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [data, notice])

  // Disabling a switch drops keyboard focus. Restore it unless the owner moved on.
  useEffect(() => {
    if (saving || loading) return
    if (document.activeElement === document.body) focused.current?.focus()
    focused.current = null
  }, [saving, loading])

  // Refresh with Logins and after each change. Only the server sets the switch positions.
  useEffect(() => {
    if (!logins || logins.readOnly || saving) return
    let current = true
    setLoading(true)
    api<Readers>(path)
      .then((result) => {
        if (!current) return
        setData(result)
        if (result.readers?.length) {
          const consent = consentResult(result.readers)
          if (consent) setNotice(consent)
        }
      })
      .catch(() => {
        if (current) setData(null)
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [logins, saving])

  const finish = useCallback((change: Change, result?: Reply) => {
    if (result && 'pending' in result) return
    if (result && 'approval' in result) {
      setWaiting({ ...change, approval: result.approval })
      return
    }
    setWaiting(null)
    if (result && 'authorize' in result) {
      const url = httpsUrl(result.authorize)
      if (
        change.reader !== 'metadata' &&
        change.enabled &&
        url?.origin === 'https://mcp.cloudflare.com' &&
        url.pathname === '/authorize'
      ) {
        window.addEventListener('pageshow', () => setSaving(false), {
          once: true,
        })
        window.location.assign(url.href)
        return
      }
      setNotice({
        text: 'Aico blocked an unexpected Cloudflare approval link.',
        failed: true,
      })
    } else if (result && 'canceled' in result) {
      setNotice({ text: 'Approval request canceled.' })
    } else if (!result || !('ok' in result) || !result.ok) {
      setNotice({
        text: `Could not confirm the change for ${change.target.label}. Check the saved switches and try again.`,
        failed: true,
      })
    }
    setLoading(true)
    setSaving(false)
  }, [])

  async function change(target: Project, reader: Choice, enabled: boolean) {
    const { project, account, database } = target
    if (document.activeElement instanceof HTMLElement)
      focused.current = document.activeElement
    setSaving(true)
    setNotice(undefined)
    const result = await api<Reply>(path, {
      project,
      account,
      database,
      reader,
      enabled,
    }).catch(() => undefined)
    finish({ target, reader, enabled }, result)
  }

  // A decision can arrive from a different device. Only the initiating tab
  // continues into Cloudflare, with the cookie set for this request.
  const check = useCallback(
    async (cancel = false) => {
      if (!waiting) return
      if (checking.current) {
        if (cancel) cancelRequested.current = true
        return
      }
      checking.current = true
      const confirm = (stop: boolean) =>
        api<Reply>(path + '/confirm', {
          id: waiting.approval.id,
          ...(stop ? { cancel: true } : {}),
        })
      try {
        const result = await confirm(cancel)
        // A click can arrive while a visibility or timer check is in flight.
        const stop = cancelRequested.current && 'pending' in result
        finish(waiting, stop ? await confirm(true) : result)
      } catch {
        setWaiting(null)
        setNotice({
          text: 'Approval was declined, expired or could not be verified. Check the switches before trying again.',
          failed: true,
        })
        setLoading(true)
        setSaving(false)
      } finally {
        cancelRequested.current = false
        checking.current = false
      }
    },
    [finish, waiting],
  )
  useEffect(() => {
    if (!waiting) return
    const refresh = () => {
      if (!document.hidden) void check()
    }
    const timer = window.setInterval(refresh, SESSION_REFRESH_MS)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [check, waiting])

  if (!logins || logins.readOnly) return null
  if (!data)
    return loading ? null : (
      <Notice failed>
        Cloudflare backup settings could not load. Refresh Logins to try again.
      </Notice>
    )
  // The unverified view receives the owner link without any project details.
  if (data.ownerUrl === undefined && !data.readers?.length) return null
  const owner = data.ownerUrl ? httpsUrl(data.ownerUrl) : null
  const localRoute = owner && owner.origin === window.location.origin
  return (
    <section
      ref={section}
      id="cloudflare-backups"
      className={kit.group}
      aria-label="Cloudflare backups"
    >
      <h3 className="lantern-sec">Cloudflare backups</h3>
      {data.ownerUrl !== undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {localRoute ? (
            <Quiet>
              Refresh Logins to check whether this hub can request owner
              approval.
            </Quiet>
          ) : (
            <Quiet>
              Sign in to the owner hub to manage Cloudflare backup access.
            </Quiet>
          )}
          {owner && !localRoute && (
            <a href={owner.href} className="lantern-btn small">
              Open owner hub
            </a>
          )}
        </div>
      ) : (
        <>
          {notice && <Notice failed={notice.failed}>{notice.text}</Notice>}
          <Quiet>
            Scheduled backups can read DNS, access rules and Worker settings.
            Database access lets scheduled backups and verified local project
            agents read the D1 database shown. Both permissions stay on until
            you switch them off.
          </Quiet>
          {data.localApproval && !waiting && (
            <Quiet>
              Confirm changes here with an enrolled key, in the Aico tray or on
              your paired phone.
            </Quiet>
          )}
          {waiting && (
            <div className="flex flex-col gap-2 px-1.5 py-2">
              <strong role="status">Waiting for owner approval</strong>
              <span className={kit.name}>{waiting.approval.reason}</span>
              <Quiet>
                Use your key here, the desktop tray or your paired phone. Keep
                this tab open to finish.
              </Quiet>
              <div className="flex flex-wrap gap-2">
                <GrantDecision
                  request={waiting.approval}
                  onDecision={() => void check()}
                />
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => void check(true)}
                >
                  Cancel request
                </button>
              </div>
            </div>
          )}
          <ul className={kit.rows}>
            {data.readers.map((target) => (
              <li key={target.project} className={kit.row}>
                <div className="flex flex-wrap items-center justify-between gap-x-4 px-1.5 py-2">
                  <div className="flex min-w-0 flex-col">
                    <span className={kit.name}>{target.label}</span>
                    <span className={kit.meta}>
                      Account{' '}
                      <span title={target.account} aria-hidden="true">
                        {target.account.slice(0, 6)}…{target.account.slice(-4)}
                      </span>
                      <span className={kit.srOnly}>{target.account}</span>
                      {' · D1 '}
                      {target.databaseName}
                    </span>
                    <details className={kit.meta}>
                      <summary className="cursor-pointer">
                        Account and database IDs
                      </summary>
                      <div>{target.account}</div>
                      <div>{target.database}</div>
                    </details>
                    {target.changed && (
                      <Notice failed>
                        The project target changed. Switch off the previous
                        access before connecting the new target.
                      </Notice>
                    )}
                  </div>
                  <fieldset
                    aria-label={target.label}
                    className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2"
                  >
                    <Switch
                      showLabel
                      label="Site settings"
                      checked={target.metadata}
                      busy={saving || loading}
                      onChange={(on) => void change(target, 'metadata', on)}
                    />
                    <Switch
                      showLabel
                      label="Database (D1)"
                      checked={target.d1}
                      busy={saving || loading}
                      onChange={(on) => void change(target, 'd1', on)}
                    />
                    {!target.metadata && !target.d1 && !target.changed && (
                      <button
                        className="lantern-btn small primary"
                        type="button"
                        disabled={saving || loading}
                        onClick={() => void change(target, 'both', true)}
                      >
                        Connect both
                      </button>
                    )}
                  </fieldset>
                  {!target.d1 && !waiting && (
                    <Quiet>
                      Cloudflare may ask for approval. Select only the project
                      account and allow account read, D1 read and offline
                      access.
                    </Quiet>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

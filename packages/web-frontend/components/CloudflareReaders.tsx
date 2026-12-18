'use client'

import { useEffect, useRef, useState } from 'react'
import { api, type Data } from '@/lib/logins'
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
}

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
  const focused = useRef<HTMLInputElement | null>(null)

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

  async function change(
    target: Project,
    reader: 'metadata' | 'd1',
    enabled: boolean,
  ) {
    const { project, account, database } = target
    if (document.activeElement instanceof HTMLInputElement)
      focused.current = document.activeElement
    setSaving(true)
    setNotice(undefined)
    try {
      const result = await api<{ ok: true } | { authorize: string }>(path, {
        project,
        account,
        database,
        reader,
        enabled,
      })
      if ('authorize' in result) {
        const url = httpsUrl(result.authorize)
        if (
          reader === 'd1' &&
          enabled &&
          url?.origin === 'https://mcp.cloudflare.com' &&
          url.pathname === '/authorize'
        ) {
          window.location.assign(url.href)
          // Back from the consent page may restore this document from the browser cache.
          window.addEventListener('pageshow', () => setSaving(false), {
            once: true,
          })
          return
        }
        setNotice({
          text: 'Aico blocked an unexpected Cloudflare approval link.',
          failed: true,
        })
      } else if (result.ok !== true) throw new Error()
    } catch {
      setNotice({
        text: `Could not confirm the change for ${target.label}. Check the saved project login and account before trying again.`,
        failed: true,
      })
    }
    setLoading(true)
    setSaving(false)
  }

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
  // On the office network the public name can resolve to the local hub.
  // Retrying the same origin never reaches Cloudflare Access.
  const localRoute = owner && owner.origin === window.location.origin
  return (
    <section className={kit.group} aria-label="Cloudflare backups">
      <h3 className="lantern-sec">Cloudflare backups</h3>
      {data.ownerUrl !== undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {localRoute ? (
            <Quiet>
              This browser connected locally. To verify your owner sign-in, turn
              off Wi-Fi on your phone and open{' '}
              <strong className="break-all">{owner.host}/logins</strong> in your
              phone browser. Choose Cloudflare backups.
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
            Metadata lets scheduled backups on this hub read site settings. D1
            lets backups and your verified local project agents run SELECT
            queries only on the database shown. Cloudflare may ask you to
            approve D1.
          </Quiet>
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
                    <span className={kit.meta}>{target.database}</span>
                    {target.changed && (
                      <Notice failed>
                        The project target changed. Switch off the previous
                        access before connecting the new target.
                      </Notice>
                    )}
                  </div>
                  <fieldset
                    aria-label={target.label}
                    className="flex flex-wrap gap-x-4"
                  >
                    <Switch
                      showLabel
                      label="Metadata"
                      checked={target.metadata}
                      busy={saving || loading}
                      onChange={(on) => void change(target, 'metadata', on)}
                    />
                    <Switch
                      showLabel
                      label="D1"
                      checked={target.d1}
                      busy={saving || loading}
                      onChange={(on) => void change(target, 'd1', on)}
                    />
                  </fieldset>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

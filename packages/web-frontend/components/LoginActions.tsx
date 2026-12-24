'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '@/lib/logins'
import { Notice } from './settings/kit'
import kit from './settings/kit.module.css'

type Action = {
  id: string
  reason: string
  scope: 'once' | 'session'
  active: boolean
  name: string
}
type Job = {
  project: string
  job: string
  account: string
  database: string
  databaseName: string
  machine: string
  enabled: boolean
  changed: boolean
}
const actionsPath = '/api/logins/actions'
const jobsPath = '/api/logins/cloudflare/readers'
const actions = async () =>
  (await api<{ actions: Action[] }>(actionsPath)).actions ?? []

export function LoginScope({ id }: { id: string }) {
  const client = useQueryClient()
  const [scope, setScope] = useState<Action['scope']>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void actions()
      .then((rows) => {
        if (live) setScope(rows.find((r) => r.id === id && !r.active)?.scope)
      })
      .catch(() => {
        if (live)
          setError('Could not check the session. Refresh before approving.')
      })
    return () => {
      live = false
    }
  }, [id])
  async function change() {
    setBusy(true)
    try {
      await api(actionsPath + '/scope', {
        id,
        scope: scope === 'once' ? 'session' : 'once',
      })
      await Promise.all(
        [['owner-approvals'], ['grants']].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      )
    } catch {
      setError('The request changed. Refresh to see the current duration.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {scope && (
        <button
          type="button"
          className="lantern-btn small"
          disabled={busy}
          onClick={() => void change()}
        >
          {busy
            ? 'Updating request…'
            : scope === 'once'
              ? 'Change to this session'
              : 'Change to one check'}
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </>
  )
}

// One view of the live action controller and the registered backup readers.
// Never infer job access from key roles or create another persistent grant list.
export function LoginActions() {
  const [rows, setRows] = useState<Action[]>([])
  const [jobs, setJobs] = useState<Job[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const latest = useRef(0)
  const load = useCallback(() => {
    const generation = ++latest.current
    const live = () => generation === latest.current
    setError('')
    const failed = () => {
      if (live())
        setError(
          'Some access details could not load. Refresh to check what is active.',
        )
    }
    void actions()
      .then((items) => {
        if (live()) setRows(items)
      })
      .catch(failed)
    void api<{ jobs?: Job[] }>(jobsPath)
      .then((result) => {
        if (live())
          setJobs((result.jobs ?? []).filter((j) => j.enabled || j.changed))
      })
      .catch(failed)
  }, [])
  useEffect(() => {
    load()
    const focus = load
    window.addEventListener('focus', focus)
    return () => {
      latest.current++
      window.removeEventListener('focus', focus)
    }
  }, [load])
  async function stop(row: Job | Action) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if ('id' in row) await api('/api/grants/revoke', { id: row.id })
      else {
        const { project, account, database, job: reader } = row
        const reply = await api<{ ok?: boolean; approval?: { id: string } }>(
          jobsPath,
          { project, account, database, reader, enabled: false },
        )
        if (reply.approval) {
          window.location.assign(
            '/grants?request=' + encodeURIComponent(reply.approval.id),
          )
          return
        }
        if (!reply.ok) throw new Error()
      }
      setMessage('Access stopped.')
      load()
    } catch {
      setError(
        'Could not confirm the change. Check active access before continuing.',
      )
    } finally {
      setBusy(false)
    }
  }
  if (!rows.length && !jobs.length && !error && !message) return null
  return (
    <section className={kit.group} aria-label="Actions and jobs">
      <h3 className="lantern-sec">Actions and jobs</h3>
      {error && <Notice failed>{error}</Notice>}
      {message && <Notice>{message}</Notice>}
      {[...rows, ...jobs].map((row) => (
        <div
          key={'id' in row ? row.id : row.job}
          className="flex flex-wrap items-center justify-between gap-2 py-2"
        >
          <div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
            {'id' in row ? (
              <>
                <strong>
                  {row.active
                    ? row.scope === 'once'
                      ? 'One check ready'
                      : 'Session access'
                    : 'Waiting for approval'}
                </strong>
                <p>{row.reason}</p>
              </>
            ) : (
              <>
                <strong>{row.job}</strong>
                <p>
                  {row.changed
                    ? 'Target changed. Check backup settings.'
                    : 'Read-only backups until stopped.'}{' '}
                  {row.databaseName} · {row.project} · {row.machine}
                </p>
              </>
            )}
          </div>
          {'id' in row && !row.active && (
            <a className="lantern-btn small" href="/needs-you">
              Review
            </a>
          )}
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={() => void stop(row)}
          >
            {'id' in row && !row.active ? 'Withdraw' : 'Stop access'}
          </button>
        </div>
      ))}
    </section>
  )
}

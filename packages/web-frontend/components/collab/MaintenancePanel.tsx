'use client'

import { localTime } from '@aico/shared/time'
import { useCallback, useEffect, useId, useState } from 'react'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { Actions, Notice, Quiet } from '../settings/kit'
import styles from './MaintenancePanel.module.css'

const endpoint = '/api/collab/maintenance'

type Action = 'status' | 'tools' | 'check' | 'install'
type Mode = 'off' | 'approve' | 'standing'
type Scope = 'status' | 'tools' | 'updates'

interface Manager {
  hub: string
  email: string
  project: string
  fingerprint: string
  mode: Mode
  scopes: Scope[]
  eligible: boolean
}

interface Maintenance {
  host: string
  guest: boolean
  configurationError?: string
  manager: Manager | null
  pending: {
    id: string
    action: Action
    digest?: string
    expiresAt: number
  } | null
  history: { at: number; action: string; state: string; by: string }[]
  targets: { host: string; project: string; origin: string }[]
}

interface GuestStatus {
  installed: string | null
  available: string | null
  digest: string | null
  pinned: boolean
  busy: number
  tools: string[]
  cpus: number
  memoryGB: number
  freeGB: number
}

interface RunResult {
  state: 'pending' | 'started' | 'completed' | 'denied' | 'failed'
  id: string
  status?: GuestStatus
}

type Receipts = Record<string, { id: string; action: Action }>

const actions: Record<Action, string> = {
  status: 'Read guest status',
  tools: 'Install Codex, Pi, and Gemini',
  check: 'Check for Aico updates',
  install: 'Install signed Aico release',
}
const guestActions = ['status', 'tools', 'check'] as const
const scopes: Record<Scope, string> = {
  status: 'Read guest status',
  tools: 'Install Codex, Pi, and Gemini',
  updates: 'Check for and install signed Aico releases',
}
const modes: Record<Mode, string> = {
  off: 'Off',
  approve: 'Ask every time',
  standing: 'Allow until turned off',
}
const toolNames: Record<string, string> = {
  codex: 'Codex',
  pi: 'Pi',
  gemini: 'Gemini',
}

function post<T>(path: string, body: object, fallback: string) {
  return apiFetch<T>(
    `${endpoint}/${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    fallback,
  )
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}

function actionLabel(action: string) {
  return Object.hasOwn(actions, action) ? actions[action as Action] : action
}

function GrantForm({
  manager,
  busy,
  save,
}: {
  manager: Manager
  busy: boolean
  save: (mode: Mode, selected: Scope[]) => void
}) {
  const [mode, setMode] = useState(manager.mode)
  const [selected, setSelected] = useState(manager.scopes)
  const modeId = useId()
  const blocked = mode !== 'off' && (!manager.eligible || selected.length === 0)
  const changed =
    mode !== manager.mode ||
    (mode !== 'off' &&
      (selected.length !== manager.scopes.length ||
        selected.some((scope) => !manager.scopes.includes(scope))))
  return (
    <form
      className={styles.card}
      onSubmit={(event) => {
        event.preventDefault()
        save(mode, mode === 'off' ? [] : selected)
      }}
    >
      <h4>Maintenance access</h4>
      <Quiet>
        {manager.email} on {manager.hub} · {manager.project} · fingerprint{' '}
        {manager.fingerprint}
      </Quiet>
      <Quiet>
        These permissions cover the whole Ubuntu guest. Installing tools or
        updating Aico affects everyone using it.
      </Quiet>
      {!manager.eligible && (
        <Quiet>This hub can’t receive new maintenance permissions.</Quiet>
      )}
      <label className={styles.field} htmlFor={modeId}>
        <span>Access mode</span>
        <select
          id={modeId}
          value={mode}
          disabled={busy}
          onChange={(event) => setMode(event.target.value as Mode)}
        >
          {(Object.entries(modes) as [Mode, string][]).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {mode !== 'off' && (
        <fieldset
          className={styles.scopes}
          disabled={busy || !manager.eligible}
        >
          <legend>Actions</legend>
          {(Object.entries(scopes) as [Scope, string][]).map(
            ([scope, label]) => (
              <label key={scope}>
                <input
                  type="checkbox"
                  checked={selected.includes(scope)}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked
                        ? [...selected, scope]
                        : selected.filter((value) => value !== scope),
                    )
                  }
                />
                {label}
              </label>
            ),
          )}
        </fieldset>
      )}
      <Actions>
        <button
          type="submit"
          className="lantern-btn small primary"
          disabled={busy || blocked || !changed}
        >
          {mode === 'off' && manager.mode !== 'off'
            ? 'Turn off access'
            : 'Save maintenance access'}
        </button>
      </Actions>
    </form>
  )
}

function GuestActions({
  host,
  project,
  status,
  busy,
  onRun,
  onCheckReceipt,
  notice,
}: {
  host: string
  project?: string
  status?: GuestStatus
  busy: boolean
  onRun: (action: Action, digest?: string) => void
  onCheckReceipt?: () => void
  notice?: { message: string; failed?: boolean }
}) {
  const heading = useId()
  const canInstall = Boolean(
    status?.available && status.digest && !status.pinned && !status.busy,
  )
  const requestPending = Boolean(onCheckReceipt)
  return (
    <section className={styles.card} aria-labelledby={heading}>
      <h4 id={heading}>
        {host}
        {project ? ` · ${project}` : ' · This guest'}
      </h4>
      {status && (
        <dl className={styles.details}>
          <div>
            <dt>Aico installed</dt>
            <dd>{status.installed ?? 'No signed release installed'}</dd>
          </div>
          <div>
            <dt>Verified update</dt>
            <dd>{status.digest ? status.available : 'None'}</dd>
          </div>
          <div>
            <dt>Agent tools</dt>
            <dd>
              {status.tools.map((tool) => toolNames[tool] ?? tool).join(', ') ||
                'None installed'}
            </dd>
          </div>
          <div>
            <dt>Resources</dt>
            <dd>
              {status.cpus} CPUs · {status.memoryGB} GiB memory ·{' '}
              {status.freeGB} GiB free
            </dd>
          </div>
        </dl>
      )}
      {status?.pinned && <Quiet>Aico updates are pinned on this guest.</Quiet>}
      {Boolean(status?.busy) && (
        <Quiet>
          Finish {status?.busy} active{' '}
          {status?.busy === 1 ? 'session' : 'sessions'} before installing an
          update.
        </Quiet>
      )}
      <Actions>
        {guestActions.map((action) => (
          <button
            key={action}
            type="button"
            className="lantern-btn small"
            disabled={busy || requestPending}
            onClick={() => onRun(action)}
          >
            {actions[action]}
          </button>
        ))}
        {status?.available && status.digest && (
          <button
            type="button"
            className="lantern-btn small primary"
            disabled={busy || !canInstall || requestPending}
            onClick={() => onRun('install', status.digest ?? undefined)}
          >
            Install {status.available}
          </button>
        )}
        {onCheckReceipt && (
          <button
            type="button"
            className="lantern-btn small"
            disabled={busy}
            onClick={onCheckReceipt}
          >
            Check request
          </button>
        )}
      </Actions>
      {notice && <Notice failed={notice.failed}>{notice.message}</Notice>}
      {requestPending && !notice && (
        <Notice>A maintenance request is still open.</Notice>
      )}
    </section>
  )
}

export function MaintenancePanel() {
  const [data, setData] = useState<Maintenance>()
  const [unsupported, setUnsupported] = useState(false)
  const [loading, setLoading] = useState(true)
  const [problem, setProblem] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [statuses, setStatuses] = useState<Record<string, GuestStatus>>({})
  const [receiptStore, setReceiptStore] = useState<{
    hub: string
    receipts: Receipts
  }>()
  const [notices, setNotices] = useState<
    Record<string, { message: string; failed?: boolean }>
  >({})
  const id = useId()
  const hub = data?.host
  const storageKey = hub ? `maintenance-receipts:${hub}` : undefined
  const receipts =
    receiptStore?.hub === hub ? receiptStore?.receipts : undefined

  useEffect(() => {
    if (!hub || !storageKey) return
    let saved: Receipts = {}
    try {
      saved = JSON.parse(sessionStorage.getItem(storageKey) ?? '{}') ?? {}
    } catch {
      // Tab storage can be unavailable. Receipt checks still work until the page closes.
    }
    setReceiptStore({ hub, receipts: saved })
  }, [hub, storageKey])

  useEffect(() => {
    if (!storageKey || !receipts) return
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(receipts))
    } catch {
      // Keep the receipt in memory when tab storage is unavailable.
    }
  }, [receipts, storageKey])

  const saveReceipt = (host: string, receipt?: Receipts[string]) => {
    if (!hub) return
    setReceiptStore((previous) => {
      const next = { ...(previous?.hub === hub ? previous.receipts : {}) }
      if (receipt) next[host] = receipt
      else delete next[host]
      return { hub, receipts: next }
    })
  }

  const refresh = useCallback(async () => {
    setLoading(true)
    setProblem('')
    try {
      const response = await apiFetch<Maintenance>(
        endpoint,
        { cache: 'no-store' },
        'Couldn’t load Ubuntu maintenance.',
      )
      if (
        !response ||
        !Array.isArray(response.targets) ||
        !Array.isArray(response.history)
      ) {
        throw new Error('Aico returned an invalid maintenance status.')
      }
      setData(response)
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 403 || error.status === 404)
      ) {
        setUnsupported(true)
      } else {
        setProblem(errorText(error, 'Couldn’t load Ubuntu maintenance.'))
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const run = async (
    host: string,
    action: Action,
    digest?: string,
    receipt?: string,
  ) => {
    setBusy(true)
    setNotices((previous) => ({
      ...previous,
      [host]: { message: 'Sending request…' },
    }))
    try {
      const result = receipt
        ? await post<RunResult>(
            'receipt',
            { host, id: receipt },
            'Couldn’t check the maintenance request.',
          )
        : await post<RunResult>(
            'run',
            { host, action, digest },
            'Couldn’t run maintenance.',
          )
      const status = result.status
      if (status) {
        setStatuses((previous) => ({ ...previous, [host]: status }))
      } else if (
        (action === 'install' || action === 'check') &&
        result.state === 'started'
      ) {
        setStatuses((previous) =>
          previous[host]
            ? {
                ...previous,
                [host]: { ...previous[host], available: null, digest: null },
              }
            : previous,
        )
      }
      const stillPending =
        result.state === 'pending' ||
        (receipt &&
          result.state === 'started' &&
          (action === 'status' || action === 'tools'))
      saveReceipt(host, stillPending ? { id: result.id, action } : undefined)
      const started = {
        status: 'Reading guest status…',
        tools: 'Installing guest tools…',
        check: 'Checking signed releases. Read guest status for the result.',
        install: 'Aico update started.',
      }
      const completed = {
        status: 'Guest status updated.',
        tools: 'Guest tools installed.',
        check: 'Update check complete.',
        install: 'Aico update complete.',
      }
      const feedback = {
        pending: 'Waiting for the guest owner to approve this request.',
        started: started[action],
        completed: completed[action],
        denied: 'The guest owner denied this request.',
        failed: 'The maintenance request failed.',
      }[result.state]
      setNotices((previous) => ({
        ...previous,
        [host]: { message: feedback, failed: result.state === 'failed' },
      }))
      if (action !== 'install' || result.state !== 'started') await refresh()
    } catch (error) {
      if (
        receipt &&
        error instanceof ApiError &&
        [403, 404, 409].includes(error.status)
      ) {
        saveReceipt(host)
      }
      setNotices((previous) => ({
        ...previous,
        [host]: {
          message: errorText(error, 'Couldn’t run maintenance.'),
          failed: true,
        },
      }))
    } finally {
      setBusy(false)
    }
  }

  const edit = async (
    path: 'grant' | 'decision',
    body: object,
    feedback: string,
  ) => {
    setBusy(true)
    setProblem('')
    setMessage('')
    try {
      setData(
        await post<Maintenance>(
          path,
          body,
          'Couldn’t save maintenance access.',
        ),
      )
      setMessage(feedback)
    } catch (error) {
      setProblem(errorText(error, 'Couldn’t save maintenance access.'))
    } finally {
      setBusy(false)
    }
  }

  if (unsupported) return null
  const disabled = loading || busy
  const manager = data?.manager
  const pending = data?.pending

  return (
    <section className={styles.panel} aria-labelledby={id}>
      <header className={styles.head}>
        <h3 className="lantern-sec" id={id}>
          Ubuntu maintenance
        </h3>
        <button
          type="button"
          className="lantern-btn small"
          disabled={disabled}
          onClick={() => void refresh()}
        >
          Refresh maintenance
        </button>
      </header>
      {loading && !data && <Quiet>Loading Ubuntu maintenance…</Quiet>}
      {data?.configurationError && (
        <Notice failed>{data.configurationError}</Notice>
      )}
      {problem && <Notice failed>{problem}</Notice>}
      {message && <Notice>{message}</Notice>}
      {data && (
        <>
          {!data.guest &&
            data.targets.length === 0 &&
            !data.configurationError && (
              <Quiet>
                Maintenance for independent Ubuntu guests appears here when a
                guest is connected.
              </Quiet>
            )}
          {data.guest && (
            <GuestActions
              host={data.host}
              busy={disabled}
              status={statuses[data.host]}
              notice={notices[data.host]}
              onRun={(action, digest) => void run(data.host, action, digest)}
            />
          )}
          {data.targets.map(({ host, project }) => {
            const receipt = receipts?.[host]
            return (
              <GuestActions
                key={host}
                host={host}
                project={project}
                busy={disabled}
                status={statuses[host]}
                notice={notices[host]}
                onRun={(action, digest) => void run(host, action, digest)}
                onCheckReceipt={
                  receipt
                    ? () =>
                        void run(host, receipt.action, undefined, receipt.id)
                    : undefined
                }
              />
            )
          })}
          {data.guest && manager && (
            <GrantForm
              key={`${manager.hub}/${manager.mode}/${manager.scopes.join(',')}`}
              manager={manager}
              busy={disabled}
              save={(mode, selected) =>
                void edit(
                  'grant',
                  { mode, scopes: selected },
                  mode === 'off'
                    ? 'Maintenance access is off.'
                    : 'Maintenance access saved.',
                )
              }
            />
          )}
          {data.guest && !manager && (
            <Quiet>
              No hub is configured to request maintenance on this guest.
            </Quiet>
          )}
          {data.guest && pending && (
            <div className={styles.card}>
              <h4>Request waiting for your approval</h4>
              <Quiet>
                {actionLabel(pending.action)} · Expires{' '}
                {localTime(pending.expiresAt)}
              </Quiet>
              {pending.digest && (
                <Quiet>
                  Signed release fingerprint <code>{pending.digest}</code>
                </Quiet>
              )}
              <Actions>
                <button
                  type="button"
                  className="lantern-btn small primary"
                  disabled={disabled}
                  onClick={() =>
                    void edit(
                      'decision',
                      { id: pending.id, approve: true },
                      'Request approved.',
                    )
                  }
                >
                  Allow once
                </button>
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={disabled}
                  onClick={() =>
                    void edit(
                      'decision',
                      { id: pending.id, approve: false },
                      'Request denied.',
                    )
                  }
                >
                  Deny
                </button>
              </Actions>
            </div>
          )}
          {data.history.length > 0 && (
            <details className={styles.history}>
              <summary>Recent maintenance</summary>
              <ul>
                {data.history.map((row) => (
                  <li key={`${row.at}/${row.action}/${row.state}/${row.by}`}>
                    {actionLabel(row.action)} · {row.state} · {row.by} ·{' '}
                    {localTime(row.at)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  )
}

'use client'

import {
  type Monitor,
  type MonitorConfig,
  newMonitor,
} from '@aico/shared/monitors'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  ChartNoAxesCombined,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { ConfirmationDialog } from '@/components/ConfirmationDialog'
import page from '@/components/pages/FullPage.module.css'
import { useClock } from '@/lib/hooks/use-clock'
import { at } from '@/lib/status'
import { MonitorEditor } from './MonitorEditor'
import { MonitorHistory } from './MonitorHistory'
import styles from './Monitoring.module.css'
import { configuration, type ListAction, request } from './monitors'

const key = ['monitors']
const words = {
  ok: 'Passed',
  warn: 'Warning',
  failed: 'Failed',
  unknown: 'Unconfirmed',
}
const kind = { web: 'Website', tcp: 'TCP', tls: 'TLS' }

function MonitorRow({
  item,
  now,
  edit,
  remove,
  change,
  busy,
  checking,
}: {
  item: Monitor
  now: number
  edit: () => void
  remove: () => void
  change: (action: ListAction) => void
  busy: boolean
  checking: boolean
}) {
  const [history, showHistory] = useState(false)
  const { id, title, latest, next, enabled } = item
  const state = enabled ? (latest?.state ?? 'unknown') : 'off'
  const caption = !enabled ? 'Paused' : latest ? words[latest.state] : 'Waiting'
  return (
    <li className={styles.row}>
      <div className={styles.top}>
        <h2>{title}</h2>
        <span className={`status-chip ${state}`}>{caption}</span>
        {item.project && item.project !== title && (
          <span className={styles.meta}>{item.project}</span>
        )}
      </div>
      <p className={page.line}>
        {kind[item.kind]} · {item.target}
        {item.port && ` · port ${item.port}`}
        {item.private && ' · Private'}
      </p>
      <div className={styles.summary}>
        {latest ? (
          <>
            <span>{latest.detail}</span>
            {latest.ms !== null && <strong>{latest.ms} ms</strong>}
            <span>Checked {at(latest.at * 1000, now)}</span>
            {latest.days !== null && latest.state === 'ok' && (
              <span>
                {latest.days === 0
                  ? 'Certificate expires today'
                  : `Certificate expires in ${latest.days} ${latest.days === 1 ? 'day' : 'days'}`}
              </span>
            )}
          </>
        ) : (
          <span>No results yet</span>
        )}
        {enabled && next !== null && (
          <span>
            {next * 1000 < now ? 'Due' : 'Next'} {at(next * 1000, now)}
          </span>
        )}
      </div>
      <div className={styles.meta}>
        {enabled && (
          <>
            Home every {item.homeMin} min · Phone fallback{' '}
            {item.phoneMin ? `every ${item.phoneMin} min` : 'off'} ·{' '}
          </>
        )}
        Phone alerts {item.alerts ? 'on' : 'off'}
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className="lantern-btn"
          aria-expanded={history}
          onClick={() => showHistory(!history)}
        >
          <ChartNoAxesCombined
            className={styles.historyIcon}
            size={15}
            aria-hidden="true"
          />{' '}
          History
        </button>
        <button
          type="button"
          className="lantern-btn"
          disabled={busy}
          onClick={() => change({ op: 'check', id })}
        >
          {checking ? 'Checking…' : 'Check now'}
        </button>
        <button
          type="button"
          className="lantern-btn ghost"
          disabled={busy}
          onClick={edit}
        >
          Edit
        </button>
        <button
          type="button"
          className="lantern-btn ghost"
          disabled={busy}
          onClick={() =>
            change({
              op: 'save',
              monitor: { ...configuration(item), enabled: !enabled },
            })
          }
        >
          {enabled ? 'Pause' : 'Resume'}
        </button>
        <button
          type="button"
          className="lantern-btn danger"
          aria-label="Remove"
          title="Remove monitor"
          disabled={busy}
          onClick={remove}
        >
          <Trash2 className={styles.removeIcon} size={16} aria-hidden="true" />
          <span className={styles.removeText}>Remove</span>
        </button>
      </div>
      {history && <MonitorHistory id={id} latestAt={latest?.at} now={now} />}
    </li>
  )
}

export function MonitoringPage() {
  const client = useQueryClient()
  const now = useClock()
  const [editing, edit] = useState<MonitorConfig | null>(null)
  const [deleting, remove] = useState<Monitor | null>(null)
  const action = useMutation({
    mutationFn: (op: ListAction) => request(op),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (result) => {
      client.setQueryData(key, result)
      edit(null)
      remove(null)
    },
  })
  const busy = action.isPending
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => request({ op: 'list' }, signal),
    refetchInterval: 60_000,
    enabled: !busy && !editing && !deleting,
    staleTime: 60_000,
    retry: false,
  })
  const error = action.error?.message
  const rows = data?.monitors
  return (
    <main className={page.page}>
      <div className={page.inner}>
        <header className={`${page.head} ${styles.head}`}>
          <Link
            href="/status"
            className="lantern-icon-btn"
            aria-label="Back to Status"
          >
            <ArrowLeft size={18} />
          </Link>
          <h1>Monitoring</h1>
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Refresh monitors"
            title="Refresh monitors"
            disabled={busy || isFetching}
            onClick={() => void refetch()}
          >
            <RefreshCw size={17} />
          </button>
          <button
            type="button"
            className="lantern-btn primary"
            aria-label="Add monitor"
            disabled={busy}
            onClick={() => {
              action.reset()
              edit(newMonitor)
            }}
          >
            <Plus size={16} aria-hidden="true" />{' '}
            <span>
              Add<span className={styles.longLabel}> monitor</span>
            </span>
          </button>
        </header>
        <p className={page.sum}>
          Manage website, port and certificate checks here.{' '}
          <Link href="/status" className={styles.link}>
            View built-in checks in Status
          </Link>
        </p>
        {isError && (
          <div className={`${page.notice} ${page.bad}`} role="alert">
            <p>
              {rows
                ? 'Couldn’t refresh. Showing the last results.'
                : 'Couldn’t load your monitors.'}
            </p>
            <button
              type="button"
              className="lantern-btn"
              onClick={() => void refetch()}
            >
              Try again
            </button>
          </div>
        )}
        {error && !editing && !deleting && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        {!rows && !isError && <p role="status">Loading monitors…</p>}
        {rows?.length === 0 && (
          <div className={page.empty}>
            <h2>No custom monitors yet</h2>
            <p>
              Add a domain, URL or IP address. Choose how often to check from
              home and when your phone should take over.
            </p>
          </div>
        )}
        {rows && rows.length > 0 && (
          <ul className={page.list} aria-label="Your monitors">
            {rows.map((item) => (
              <MonitorRow
                key={item.id}
                item={item}
                now={now}
                edit={() => {
                  action.reset()
                  edit(configuration(item))
                }}
                remove={() => {
                  action.reset()
                  remove(item)
                }}
                change={action.mutate}
                busy={busy}
                checking={
                  busy &&
                  action.variables.op === 'check' &&
                  action.variables.id === item.id
                }
              />
            ))}
          </ul>
        )}
        {editing && (
          <MonitorEditor
            initial={editing}
            pending={busy}
            error={error}
            close={() => {
              action.reset()
              edit(null)
            }}
            save={(monitor) => action.mutate({ op: 'save', monitor })}
          />
        )}
        {deleting && (
          <ConfirmationDialog
            isOpen
            title={`Remove ${deleting.title}?`}
            message="Aico will stop checking this monitor and remove its history."
            confirmText="Remove monitor"
            pendingText="Removing…"
            isPending={busy}
            onConfirm={() => action.mutate({ op: 'delete', id: deleting.id })}
            onCancel={() => {
              action.reset()
              remove(null)
            }}
            error={error}
          />
        )}
      </div>
    </main>
  )
}

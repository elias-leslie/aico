'use client'

import { type Monitor, newMonitor } from '@aico/shared/monitors'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  ChartNoAxesCombined,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useId, useRef, useState } from 'react'
import { ConfirmationDialog } from '@/components/ConfirmationDialog'
import page from '@/components/pages/FullPage.module.css'
import { ApiError } from '@/lib/api-fetch'
import { useClock } from '@/lib/hooks/use-clock'
import { at } from '@/lib/status'
import { MonitorEditor } from './MonitorEditor'
import { MonitorHistory } from './MonitorHistory'
import styles from './Monitoring.module.css'
import { checkLabel, configuration, type ListAction, request } from './monitors'

const key = ['monitors']
const words = {
  ok: 'Passed',
  warn: 'Warning',
  failed: 'Failed',
  unknown: 'Unconfirmed',
}

const paused = (item: Monitor) => !item.enabled || !!item.builtin?.paused
const attention = (item: Monitor) =>
  !paused(item) && item.latest !== null && item.latest.state !== 'ok'

const filters = {
  All: () => true,
  Attention: attention,
  Paused: paused,
}
type Filter = keyof typeof filters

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
  edit: (button: HTMLButtonElement) => void
  remove: (button: HTMLButtonElement) => void
  change: (button: HTMLButtonElement, action: ListAction) => void
  busy: boolean
  checking: boolean
}) {
  const [history, showHistory] = useState(false)
  const heading = useId()
  const { id, title, latest, next, enabled, builtin } = item
  const state = paused(item) ? 'off' : (latest?.state ?? 'unknown')
  const caption = builtin?.paused
    ? 'Source paused'
    : !enabled
      ? 'Paused'
      : latest
        ? words[latest.state]
        : 'Waiting'
  return (
    <li className={styles.row} aria-labelledby={heading}>
      <div className={styles.overview}>
        <div>
          <div className={styles.top}>
            <h2 id={heading}>{title}</h2>
            <span className={`status-chip ${state}`}>{caption}</span>
            {item.project && item.project !== title && (
              <span className={styles.meta}>{item.project}</span>
            )}
          </div>
          <p className={page.line}>
            {checkLabel(item)}
            {item.target !== title && ` · ${item.target}`}
            {item.port && ` · port ${item.port}`}
            {item.private && ' · Private'}
            {builtin && ' · Built-in'}
          </p>
        </div>
        <div className={styles.tools}>
          <div className={styles.actions}>
            <button
              type="button"
              className="lantern-btn"
              disabled={busy}
              onClick={(event) => edit(event.currentTarget)}
            >
              Edit
            </button>
            <button
              type="button"
              className="lantern-btn ghost"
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
            {!builtin && (
              <button
                type="button"
                className="lantern-btn ghost"
                aria-label={checking ? 'Checking…' : 'Check now'}
                title="Check now"
                disabled={busy}
                onClick={(event) =>
                  change(event.currentTarget, { op: 'check', id })
                }
              >
                <Play
                  className={styles.checkIcon}
                  size={15}
                  aria-hidden="true"
                />
                <span className={styles.checkLabel}>
                  {checking ? 'Checking…' : 'Check now'}
                </span>
              </button>
            )}
            <button
              type="button"
              className="lantern-btn ghost"
              disabled={busy}
              onClick={(event) =>
                change(event.currentTarget, {
                  op: 'save',
                  previous: configuration(item),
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
              title={`Remove ${title}`}
              disabled={busy}
              onClick={(event) => remove(event.currentTarget)}
            >
              <Trash2 size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className={styles.result}>
          <div className={styles.summary}>
            {latest ? (
              <>
                <span>{latest.detail}</span>
                {latest.ms !== null && <strong>{latest.ms} ms</strong>}
                <span>
                  {paused(item) ? 'Last check' : 'Checked'}{' '}
                  {at(latest.at * 1000, now)}
                </span>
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
            {enabled && next !== null && !builtin && (
              <span>
                {next * 1000 < now ? 'Due' : 'Next'} {at(next * 1000, now)}
              </span>
            )}
          </div>
          <div className={styles.meta}>
            {!paused(item) && (
              <>
                {builtin ? 'History' : 'Home'} every {item.homeMin} min ·{' '}
                {(builtin
                  ? builtin.phone
                  : !item.private && !/^http:\/\//i.test(item.target)) &&
                  `Phone fallback ${item.phoneMin ? `every ${item.phoneMin} min` : 'off'} · `}
              </>
            )}
            {builtin?.paused
              ? enabled
                ? 'Tracking resumes with the Status check.'
                : 'Tracking is also paused.'
              : enabled
                ? `Phone alerts ${item.alerts ? 'on' : 'off'}`
                : builtin
                  ? 'Tracking paused. The Status check continues.'
                  : 'Scheduled checks paused.'}
          </div>
        </div>
      </div>
      {history && (
        <MonitorHistory
          id={id}
          source={builtin?.source}
          latestAt={latest?.at}
          interval={item.homeMin}
          now={now}
        />
      )}
    </li>
  )
}

export function MonitoringPage() {
  const client = useQueryClient()
  const now = useClock()
  const [editing, edit] = useState<Monitor | null>(null)
  const [deleting, remove] = useState<Monitor | null>(null)
  const [filter, setFilter] = useState<Filter>('All')
  const [query, setQuery] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const clearFilters = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  function resetFilters() {
    setFilter('All')
    setQuery('')
  }
  const action = useMutation({
    mutationFn: (op: ListAction) => request(op),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onError: (error) => {
      // Leave a rejected draft intact. Refresh the list as soon as its sheet closes.
      if (error instanceof ApiError && error.status === 409)
        void client.invalidateQueries({ queryKey: key })
    },
    onSuccess: (result, action) => {
      client.setQueryData(key, result)
      if (action.op === 'restore' || (action.op === 'save' && editing))
        resetFilters()
      if (action.op === 'restore' || action.op === 'delete')
        returnFocus.current = heading.current
      edit(null)
      remove(null)
    },
  })
  const busy = action.isPending
  // Wait for a dialog to close and its opener to be enabled. A row can
  // disappear from the active filter after a pause, resume or check.
  useEffect(() => {
    if (editing || deleting || busy || !returnFocus.current) return
    const opener = returnFocus.current
    returnFocus.current = null
    if (opener.isConnected) opener.focus()
    else (clearFilters.current ?? heading.current)?.focus()
  })
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => request({ op: 'list' }, signal),
    refetchInterval: 60_000,
    enabled: !busy && !editing && !deleting,
    staleTime: 60_000,
    retry: false,
  })
  const error = action.error?.message
  const rows = data && [...data.monitors, ...(data.builtins ?? [])]
  const removed = data?.removedBuiltins ?? []
  const term = query.trim().toLowerCase()
  const matches = rows?.filter(
    (item) =>
      !term ||
      [
        item.title,
        item.target,
        item.project,
        checkLabel(item),
        item.builtin?.description,
      ].some((text) => text?.toLowerCase().includes(term)),
  )
  const visible = matches?.filter(filters[filter])
  return (
    <main className={page.page}>
      <div className={styles.content}>
        <header className={`${page.head} ${styles.head}`}>
          <Link
            href="/status"
            className="lantern-icon-btn"
            aria-label="Back to Status"
          >
            <ArrowLeft size={18} />
          </Link>
          <h1 tabIndex={-1} ref={heading}>
            Monitoring
          </h1>
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Refresh monitors"
            title="Refresh monitors"
            disabled={busy || isFetching}
            onClick={() => {
              action.reset()
              void refetch()
            }}
          >
            <RefreshCw size={17} />
          </button>
          <button
            type="button"
            className="lantern-btn primary"
            aria-label="Add monitor"
            disabled={busy}
            onClick={(event) => {
              returnFocus.current = event.currentTarget
              action.reset()
              edit({ ...newMonitor, latest: null, next: null })
            }}
          >
            <Plus size={16} aria-hidden="true" />{' '}
            <span>
              Add<span className={styles.longLabel}> monitor</span>
            </span>
          </button>
        </header>
        {matches && !!rows?.length && (
          <div className={styles.toolbar}>
            <label className={styles.search}>
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="Find a monitor"
                placeholder="Find a monitor or project"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div
              className={styles.filters}
              role="group"
              aria-label="Filter monitors"
            >
              {(Object.keys(filters) as Filter[]).map((name) => (
                <button
                  key={name}
                  type="button"
                  className="lantern-btn ghost"
                  aria-pressed={filter === name}
                  onClick={() => setFilter(name)}
                >
                  {name} {matches.filter(filters[name]).length}
                </button>
              ))}
            </div>
          </div>
        )}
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
            <h2>No monitors yet</h2>
            <p>
              Add a domain, URL or IP address. Choose how often to check from
              home and when your phone should take over.
            </p>
          </div>
        )}
        {visible?.length === 0 && !!rows?.length && (
          <div className={page.empty}>
            <p role="status">No monitors match these filters.</p>
            <button
              type="button"
              className="lantern-btn"
              ref={clearFilters}
              onClick={resetFilters}
            >
              Clear filters
            </button>
          </div>
        )}
        {visible && visible.length > 0 && (
          <ul className={page.list} aria-label="Your monitors">
            {visible.map((item) => (
              <MonitorRow
                key={item.id}
                item={item}
                now={now}
                edit={(button) => {
                  returnFocus.current = button
                  action.reset()
                  edit(item)
                }}
                remove={(button) => {
                  returnFocus.current = button
                  action.reset()
                  remove(item)
                }}
                change={(button, operation) => {
                  returnFocus.current = button
                  action.mutate(operation)
                }}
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
        {removed.length > 0 && (
          <details className={styles.restorable}>
            <summary>Removed built-ins ({removed.length})</summary>
            <p className={styles.hint}>
              Restoring starts a new history with default settings and phone
              alerts off.
            </p>
            <ul>
              {removed.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.title}</strong>
                    <p className={styles.meta}>
                      {checkLabel(item)}
                      {item.target !== item.title && ` · ${item.target}`}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="lantern-btn"
                    disabled={busy}
                    onClick={() =>
                      action.mutate({ op: 'restore', id: item.id })
                    }
                  >
                    {busy &&
                    action.variables.op === 'restore' &&
                    action.variables.id === item.id
                      ? 'Restoring…'
                      : 'Restore'}
                  </button>
                </li>
              ))}
            </ul>
          </details>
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
            save={(monitor) =>
              action.mutate({
                op: 'save',
                monitor,
                previous: editing.id ? configuration(editing) : undefined,
              })
            }
          />
        )}
        {deleting && (
          <ConfirmationDialog
            isOpen
            title={`Remove ${deleting.title}?`}
            message={
              deleting.builtin
                ? `Aico will turn off alerts and delete this monitor’s history. Its Status check will ${deleting.builtin.paused ? 'stay paused' : 'continue'}. You can restore the monitor later with default settings.`
                : 'Aico will stop checking this monitor and delete its history.'
            }
            confirmText="Remove monitor"
            pendingText="Removing…"
            isPending={busy}
            onConfirm={() =>
              action.mutate({
                op: 'delete',
                id: deleting.id,
                previous: configuration(deleting),
              })
            }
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

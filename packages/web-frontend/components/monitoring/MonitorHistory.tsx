'use client'

import type {
  BuiltinSource,
  MonitorHistory as History,
} from '@aico/shared/monitors'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { at, plural } from '@/lib/status'
import styles from './Monitoring.module.css'
import { request } from './monitors'

type Point = History['points'][number]
type Days = 1 | 7
const severity = { ok: 0, unknown: 1, warn: 2, failed: 3 }
const label = {
  ok: 'Passed',
  unknown: 'Unconfirmed',
  warn: 'Warning',
  failed: 'Failed',
}

// Keep the server's time boundaries even when the browser clock differs.
// Older servers didn't send bounds, so group their points as before.
function chart(history: History, days: Days, now: number) {
  const { points } = history
  const span = days * 86400
  const slots = history.columns ?? (days === 1 ? 48 : 56)
  const start =
    history.start ??
    Math.max(...points.map((p) => p.at), Math.floor(now / 1000)) - span
  const step = span / slots
  const bars = Array<Point | null>(slots).fill(null)
  for (const point of points) {
    if (point.at < start || point.at > start + span) continue
    const index = Math.min(
      Math.floor(((point.at - start) * slots) / span),
      slots - 1,
    )
    const last = bars[index]
    const state =
      last && severity[last.state] > severity[point.state]
        ? last.state
        : point.state
    const ms =
      last?.ms != null && (point.ms == null || point.ms < last.ms)
        ? last.ms
        : point.ms
    bars[index] = { at: start + step * index, state, ms }
  }
  return bars.map((point, index) => ({ slot: start + index * step, point }))
}

function CheckSummary({
  history,
  source,
  now,
}: {
  history: History
  source?: BuiltinSource['source']
  now: number
}) {
  const { uptime, count, diagnostics } = history
  const scheduled = count + (diagnostics?.unknown ?? 0)
  return (
    <>
      <div className={styles.summary}>
        {uptime !== null && (
          <strong>{Number(uptime.toFixed(2))}% uptime</strong>
        )}
        <span>{plural(scheduled, 'scheduled check')}</span>
        {!!diagnostics?.failed && (
          <span>{plural(diagnostics.failed, 'failure')}</span>
        )}
        {!!diagnostics?.warnings && (
          <span>{plural(diagnostics.warnings, 'warning')}</span>
        )}
        {!!diagnostics?.unknown && (
          <span>{diagnostics.unknown} unconfirmed (excluded from uptime)</span>
        )}
      </div>
      {!!diagnostics?.timed && (
        <div className={styles.summary}>
          <span className={styles.meta}>
            {source === 'launch' && 'Public homepage · '}
            {plural(diagnostics.timed, 'timed check')}
          </span>
          {diagnostics.timed > 1 && diagnostics.medianMs != null && (
            <span title="Median response time">
              Typical {diagnostics.medianMs} ms
            </span>
          )}
          {diagnostics.timed > 1 && diagnostics.p95Ms != null && (
            <span>95% within {diagnostics.p95Ms} ms</span>
          )}
          {diagnostics.peakMs != null && (
            <span>
              Scheduled peak {diagnostics.peakMs} ms
              {diagnostics.peakAt != null &&
                ` · ${at(diagnostics.peakAt * 1000, now)}`}
            </span>
          )}
        </div>
      )}
    </>
  )
}

function ResponseChart({
  history,
  days,
  now,
}: {
  history: History
  days: Days
  now: number
}) {
  const { diagnostics, points } = history
  const bars = chart(history, days, now)
  const minutes = (days * 1440) / bars.length
  const interval = minutes % 60 ? `${minutes} min` : `${minutes / 60} hr`
  const peak = Math.max(0, ...bars.map(({ point }) => point?.ms ?? 0))
  const hasTimings = points.some((point) => point.ms !== null)
  const chartLabel = hasTimings ? 'Response times' : 'Check results'
  const [selected, select] = useState<number | null>(null)
  const bar = selected === null ? null : bars[selected]
  const reading = bar
    ? [
        `${interval} from ${at(bar.slot * 1000, now)}`,
        bar.point ? label[bar.point.state] : 'No data',
        bar.point?.ms != null ? `${bar.point.ms} ms peak` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  return (
    <>
      {hasTimings && peak !== diagnostics?.peakMs && (
        <p className={styles.meta}>
          {diagnostics ? 'Chart peak across all checks' : 'Peak'} {peak} ms
        </p>
      )}
      {points.length > 0 && (
        <figure className={hasTimings ? undefined : styles.states}>
          <div className={styles.chart}>
            <div
              className={styles.plot}
              style={{
                gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))`,
                gap: `clamp(0px, ${100 / bars.length}% - 2px, 2px)`,
              }}
              role="img"
              aria-label={`${chartLabel} over ${days === 1 ? '24 hours' : '7 days'}. ${hasTimings ? `Peak ${peak} ms.` : 'No timings recorded.'}`}
            >
              {bars.map(({ slot, point }, i) => (
                <span
                  key={slot}
                  data-selected={selected === i || undefined}
                  data-state={point?.state}
                  style={{
                    height: point
                      ? !hasTimings
                        ? '100%'
                        : Math.max(
                            5,
                            ((point.ms ?? 0) * 100) / Math.max(1, peak),
                          ) + '%'
                      : undefined,
                  }}
                />
              ))}
            </div>
            <input
              aria-label={
                hasTimings ? 'Explore response times' : 'Explore check results'
              }
              type="range"
              min={0}
              max={bars.length - 1}
              value={selected ?? bars.length - 1}
              onFocus={() => select(selected ?? bars.length - 1)}
              onBlur={() => select(null)}
              onChange={(e) => select(Number(e.target.value))}
              onPointerMove={(e) => {
                if (e.pointerType === 'mouse') {
                  const { left, width } =
                    e.currentTarget.getBoundingClientRect()
                  const index = Math.floor(
                    ((e.clientX - left) * bars.length) / width,
                  )
                  select(Math.min(bars.length - 1, Math.max(0, index)))
                }
              }}
              onPointerLeave={(e) => {
                if (
                  e.pointerType === 'mouse' &&
                  !e.currentTarget.matches(':focus-visible')
                )
                  select(null)
              }}
              aria-valuetext={reading || undefined}
            />
          </div>
          <figcaption className={styles.caption}>
            <span>{days === 1 ? '24h ago' : '7d ago'}</span>
            {bar ? (
              <span className={styles.reading}>{reading}</span>
            ) : (
              <span>
                {hasTimings ? 'Response time' : 'Check results'} · {interval}{' '}
                {hasTimings ? 'peaks' : 'intervals'}
              </span>
            )}
            <span>Now</span>
          </figcaption>
        </figure>
      )}
    </>
  )
}

export function MonitorHistory({
  id,
  source,
  latestAt,
  interval,
  now,
}: {
  id: string
  source?: BuiltinSource['source']
  latestAt?: number
  interval?: number
  now: number
}) {
  const [days, setDays] = useState<Days>(1)
  const { data, isError, refetch } = useQuery({
    queryKey: ['monitor-history', id, days, latestAt, interval],
    queryFn: ({ signal }) => request({ op: 'history', id, days }, signal),
    retry: false,
    gcTime: 0,
  })
  return (
    <section aria-label="Check history" className={styles.history}>
      <div className={styles.top}>
        <h3>Home checks</h3>
        <div className={styles.ranges}>
          {([1, 7] as const).map((option) => (
            <button
              key={option}
              type="button"
              className="lantern-btn ghost"
              aria-pressed={days === option}
              onClick={() => setDays(option)}
            >
              {option === 1 ? '24 hours' : '7 days'}
            </button>
          ))}
        </div>
      </div>
      {isError ? (
        <p role="alert">
          Couldn’t load history.{' '}
          <button
            type="button"
            className="lantern-btn"
            onClick={() => void refetch()}
          >
            Try again
          </button>
        </p>
      ) : !data ? (
        <p role="status">Loading history…</p>
      ) : (
        <>
          {data.count || data.points.length || data.diagnostics?.unknown ? (
            <>
              <CheckSummary history={data} source={source} now={now} />
              <ResponseChart history={data} days={days} now={now} />
            </>
          ) : (
            <p>No checks in this period.</p>
          )}
          {!!data.diagnostics?.recent.length && (
            <>
              <h3>Recent issues</h3>
              <ul className={styles.incidents} aria-label="Recent issues">
                {data.diagnostics.recent.map((issue) => (
                  <li key={issue.at}>
                    <span>
                      {at(issue.at * 1000, now)} · {label[issue.state]}
                      {issue.ms != null &&
                        !issue.detail.includes(`${issue.ms} ms`) &&
                        ` · ${issue.ms} ms`}
                    </span>
                    <span>{issue.detail}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {data.incidents.length ? (
            <>
              <h3>Incidents</h3>
              <ul className={styles.incidents} aria-label="Incidents">
                {data.incidents.map(({ start, end, detail }) => (
                  <li key={start}>
                    <span>
                      {at(start * 1000, now)} –{' '}
                      {end === null ? 'Open' : at(end * 1000, now)}
                    </span>
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className={styles.noIncidents}>
              No incidents recorded in this period.
            </p>
          )}
        </>
      )}
    </section>
  )
}

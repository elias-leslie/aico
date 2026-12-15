'use client'

import type { MonitorHistory as History } from '@aico/shared/monitors'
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

function ResponseChart({
  history,
  days,
  now,
}: {
  history: History
  days: Days
  now: number
}) {
  const { uptime, count, points } = history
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
        at(bar.slot * 1000, now),
        bar.point ? label[bar.point.state] : 'No data',
        bar.point?.ms != null ? `${bar.point.ms} ms` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  return (
    <>
      <div className={styles.summary}>
        {uptime !== null && (
          <strong>{Number(uptime.toFixed(2))}% uptime</strong>
        )}
        <span>{plural(count, 'scheduled check')}</span>
        {peak > 0 && <span>Peak {peak} ms</span>}
      </div>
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
              <span>{reading}</span>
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
  latestAt,
  interval,
  now,
}: {
  id: string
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
          {data.count || data.points.length ? (
            <ResponseChart history={data} days={days} now={now} />
          ) : (
            <p>No checks in this period.</p>
          )}
          <h3>Incidents</h3>
          {data.incidents.length ? (
            <ul className={styles.incidents}>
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
          ) : (
            <p>No incidents recorded in this period.</p>
          )}
        </>
      )}
    </section>
  )
}

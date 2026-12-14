'use client'

import Link from 'next/link'
import { useMemo } from 'react'
import { formatDuration, formatTimeSpan } from '@/lib/api/time'
import {
  digestParts,
  digestStart,
  sinceText,
  spendText,
  useDigest,
  useLastLook,
} from '@/lib/frame/digest'
import { askCounts, useOwnerAsks } from '@/lib/hooks/use-asks'
import { useClock } from '@/lib/hooks/use-clock'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { useTodayTime } from '@/lib/hooks/use-time'
import { formatWorkRange } from '@/lib/work-range'
import { TodayTimeline } from '../today/TodayTimeline'

const DAY_MS = 86_400_000

/** Today's summary ("While you were away") and 24-hour session timeline at the top of History. */
export function HistoryToday() {
  const lastLook = useLastLook()
  const compact = useMediaQuery('(max-width: 767px), (pointer: coarse)')
  const now = useClock(60_000)
  const start = useMemo(() => digestStart(lastLook, Date.now()), [lastLook])
  const { digest, loading, failed, refetch } = useDigest(start)
  const { asks, isLoading: asksLoading, isError: asksFailed } = useOwnerAsks()
  const { data: todayTime } = useTodayTime()
  // Range totals have no position on a 24-hour clock. Keep them separate
  // from the timed hours for today, even when their posted date is today.
  const items = todayTime?.items ?? []
  const billableBlocks = items.filter((block) => !block.work_range)
  const timedMinutes = billableBlocks.reduce(
    (sum, block) => sum + block.effective_minutes,
    0,
  )
  const billableDayStart =
    todayTime?.day_start ||
    (() => {
      const d = new Date(now)
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
    })()
  const billablePct = (iso: string) => {
    const ms = Date.parse(iso)
    if (Number.isNaN(ms)) return 0
    return Math.min(100, Math.max(0, ((ms - billableDayStart) / DAY_MS) * 100))
  }
  const kinds = asksLoading || asksFailed ? undefined : askCounts(asks)
  const parts = digest ? digestParts(digest, kinds?.questions, kinds) : null
  const spend = digest ? spendText(digest) : null

  return (
    <section
      aria-label="Today"
      data-testid="history-today"
      className="mb-5 flex flex-col gap-3"
    >
      <div className="status-rows" style={{ padding: 12 }}>
        <h2 className="lantern-sec mb-1">Today</h2>
        {loading ? (
          <p className="status-muted">Checking what happened…</p>
        ) : failed || !digest || !parts ? (
          <p className="status-muted" role="alert">
            Couldn’t read today’s summary.{' '}
            <button
              type="button"
              className="underline"
              onClick={() => void refetch()}
            >
              Try again
            </button>
          </p>
        ) : (
          <p style={{ fontSize: 13.5 }}>
            <span style={{ color: 'var(--mist)', marginRight: 8 }}>
              {sinceText(start, now, lastLook === null)}
            </span>
            {parts.failedPhrase ? (
              <>
                {parts.finishedLead}{' '}
                <Link href="/history?standing=failed" className="underline">
                  {parts.failedPhrase}
                </Link>
              </>
            ) : (
              parts.finished
            )}
            {parts.rest.length > 0 && `, ${parts.rest.join(', ')}`}
            {digest.problems.count > 0 &&
              `, ${digest.problems.count} ${digest.problems.count === 1 ? 'problem' : 'problems'}`}
            {spend && ` · ${spend}`}
            {parts.unread && (
              <span style={{ display: 'block', color: 'var(--mist)' }}>
                {parts.unread}
              </span>
            )}
          </p>
        )}
      </div>
      <details className="status-rows px-3 open:pb-3" open={!compact}>
        <summary className="cursor-pointer py-3 text-[13px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--lantern)]">
          Today’s timeline
        </summary>
        <TodayTimeline />
        {billableBlocks.length > 0 && (
          <div
            data-testid="history-billable-overlay"
            aria-label="Billable blocks today"
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid rgb(var(--glass-rgb) / 0.07)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 12,
                color: 'var(--mist)',
              }}
            >
              <span style={{ width: 100, flex: 'none' }}>Billable</span>
              <div
                style={{
                  position: 'relative',
                  flex: 1,
                  height: 18,
                  borderRadius: 4,
                  background: 'var(--paper)',
                }}
              >
                {billableBlocks.map((block) => {
                  const left = billablePct(block.started_at)
                  const right = billablePct(block.ended_at)
                  const width = Math.max(1.5, right - left)
                  return (
                    <Link
                      key={block.id}
                      href={`/projects?id=${encodeURIComponent(block.project_id)}&tab=time`}
                      title={`${block.project_name} · ${formatDuration(block.effective_minutes)} (${formatTimeSpan(block.started_at, block.ended_at)}) · ${block.status}${block.note ? ` · ${block.note}` : ''}`}
                      style={{
                        position: 'absolute',
                        left: `${left}%`,
                        width: `max(6px, ${width}%)`,
                        top: 3,
                        height: 12,
                        borderRadius: 3,
                        background:
                          block.status === 'approved' ||
                          block.status === 'invoiced'
                            ? 'var(--jade)'
                            : 'var(--lantern)',
                        opacity: 0.85,
                      }}
                    />
                  )
                })}
              </div>
              <span
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: 11.5,
                  color: 'var(--bone)',
                  flex: 'none',
                }}
              >
                {formatDuration(timedMinutes)}
              </span>
            </div>
          </div>
        )}
        {items.map(
          (item) =>
            item.work_range && (
              <Link
                key={item.id}
                className="mt-2 block text-[13px] underline"
                href={`/projects?id=${encodeURIComponent(item.project_id)}&tab=time`}
              >
                {item.project_name} · {formatWorkRange(item.work_range)} ·{' '}
                {formatDuration(item.effective_minutes)} total
              </Link>
            ),
        )}
      </details>
    </section>
  )
}

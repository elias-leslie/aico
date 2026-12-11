'use client'

import Link from 'next/link'
import { useMemo } from 'react'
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
import { TodayTimeline } from '../today/TodayTimeline'

/** Today's summary ("While you were away") and 24-hour session timeline at the top of History. */
export function HistoryToday() {
  const lastLook = useLastLook()
  const now = useClock(60_000)
  const start = useMemo(() => digestStart(lastLook, Date.now()), [lastLook])
  const { digest, loading, failed, refetch } = useDigest(start)
  const { asks, isLoading: asksLoading, isError: asksFailed } = useOwnerAsks()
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
      <div className="status-rows" style={{ padding: 12 }}>
        <TodayTimeline />
      </div>
    </section>
  )
}

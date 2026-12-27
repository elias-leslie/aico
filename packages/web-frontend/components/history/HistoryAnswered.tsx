'use client'

import { answeredAsks, useOwnerAsks } from '@/lib/hooks/use-asks'
import { useClock } from '@/lib/hooks/use-clock'
import { AnsweredCard } from '../asks/AnsweredCard'

/** Answered asks moved out of Needs you into History. */
export function HistoryAnswered() {
  const { asks, isLoading, isError, refetch } = useOwnerAsks('history')
  const now = useClock(60_000)
  const answered = answeredAsks(asks, now)

  return (
    <section
      aria-label="Answered questions & notices"
      data-testid="history-answered"
    >
      <h2 className="lantern-sec">Answered questions &amp; notices</h2>
      {isLoading ? (
        <p className="status-muted" role="status">
          Loading answered questions and notices…
        </p>
      ) : isError ? (
        <div className="status-notice bad" role="alert">
          <p>Couldn’t load answered questions and notices.</p>
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void refetch()}
          >
            Try again
          </button>
        </div>
      ) : answered.length === 0 ? (
        <div className="status-rows">
          <div className="status-empty">
            <h3>Nothing answered in the last day</h3>
            Answered questions and resolved notices appear here.
          </div>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5" aria-label="Answered">
          {answered.map((ask) => (
            <AnsweredCard key={ask.id} ask={ask} now={now} />
          ))}
        </ul>
      )}
    </section>
  )
}

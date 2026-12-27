'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { answeredAsks, useOwnerAsks } from '@/lib/hooks/use-asks'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClock } from '@/lib/hooks/use-clock'
import { HistoryAnswered } from './HistoryAnswered'
import { HistoryList } from './HistoryList'
import styles from './HistoryPage.module.css'
import { HistoryToday } from './HistoryToday'
import { HistoryTranscript } from './HistoryTranscript'

type HistoryTab = 'sessions' | 'answered'

function OwnerHistoryTabs({
  tab,
  onSelect,
}: {
  tab: HistoryTab
  onSelect: (tab: HistoryTab) => void
}) {
  const { asks } = useOwnerAsks('history')
  const now = useClock(60_000)
  const answeredCount = answeredAsks(asks, now).length
  return (
    <div
      role="tablist"
      aria-label="History sections"
      className={`lantern-seg ${styles.tabs}`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'sessions'}
        aria-pressed={tab === 'sessions'}
        onClick={() => onSelect('sessions')}
      >
        Sessions
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'answered'}
        aria-pressed={tab === 'answered'}
        onClick={() => onSelect('answered')}
      >
        Answered{answeredCount > 0 ? ` ${answeredCount}` : ''}
      </button>
    </div>
  )
}

/** History: day timeline (Today) + past sessions, plus Answered asks moved out of Needs you;
 * or one session's transcript when `session` names it. */
export function HistoryPage({
  session = '',
  at = null,
  part = null,
  search = '',
  failedOnly = false,
  initialTab = 'sessions',
}: {
  session?: string
  /** A search hit's byte offset: the transcript opens on that message. */
  at?: number | null
  part?: number | null
  /** Text to search for when the list opens; on a session, the text marked in the message at `at`. */
  search?: string
  failedOnly?: boolean
  initialTab?: HistoryTab
}) {
  const { isCollaborator, status } = useAuthSession()
  const [tab, setTab] = useState<HistoryTab>(initialTab)
  useEffect(() => setTab(initialTab), [initialTab])

  if (status !== 'ready' || isCollaborator) {
    return (
      <main className="status-page history-page">
        <div className="status">
          <h1>History</h1>
          <p role="status">
            {status === 'checking'
              ? 'Checking access…'
              : status === 'failed'
                ? 'Couldn’t check access. Reload to try again.'
                : 'Only the workspace owner can read session history.'}
          </p>
          {isCollaborator && <Link href="/">Open shared sessions</Link>}
        </div>
      </main>
    )
  }

  if (session) {
    return (
      <main className="status-page history-page">
        <div className="status">
          <HistoryTranscript id={session} at={at} part={part} mark={search} />
        </div>
      </main>
    )
  }

  return (
    <main className="status-page history-page">
      <div className="status">
        <header className="status-head">
          <h1>History</h1>
          <OwnerHistoryTabs tab={tab} onSelect={setTab} />
        </header>
        {tab === 'answered' ? (
          <HistoryAnswered />
        ) : (
          <>
            {!failedOnly && !search && <HistoryToday />}
            <HistoryList failedOnly={failedOnly} search={search} embedded />
          </>
        )}
      </div>
    </main>
  )
}

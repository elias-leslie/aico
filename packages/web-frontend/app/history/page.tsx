'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { HistoryPage } from '@/components/history/HistoryPage'

/** /history shows today's timeline + recent sessions (and Answered asks via ?tab=answered);
 * /history?session=<id> shows one session's transcript;
 * /history?standing=failed lists only failed sessions;
 * /history?q=text opens with that text searched. */
function offsetOf(value: string | null): number | null {
  const at = value === null || value === '' ? Number.NaN : Number(value)
  return Number.isSafeInteger(at) && at >= 0 ? at : null
}

function History() {
  const params = useSearchParams()
  const tab = params.get('tab') === 'answered' ? 'answered' : 'sessions'
  return (
    <HistoryPage
      session={params.get('session') ?? ''}
      at={offsetOf(params.get('at'))}
      part={offsetOf(params.get('part'))}
      search={params.get('q') ?? ''}
      failedOnly={params.get('standing') === 'failed'}
      initialTab={tab}
    />
  )
}

export default function HistoryRoute() {
  return (
    <div
      className="status-shell"
      style={{
        backgroundColor: 'var(--term-bg-deep)',
        height: 'var(--terminal-viewport-height, 100dvh)',
      }}
    >
      <Suspense fallback={null}>
        <History />
      </Suspense>
    </div>
  )
}

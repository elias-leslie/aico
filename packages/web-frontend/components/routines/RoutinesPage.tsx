'use client'

import { RefreshCw } from 'lucide-react'
import Link from 'next/link'
import styles from '@/components/pages/FullPage.module.css'
import { useRoutines } from '@/lib/hooks/use-routines'
import { RoutinesBody, useRoutinesHead } from './Routines'

/** /routines: every scheduled routine grouped by machine, with schedule editing and removal for registered ones. */
export function RoutinesPage() {
  const { refetch, refreshing } = useRoutines()
  const head = useRoutinesHead()

  return (
    <main className={styles.page} aria-label="Routines">
      <div className={styles.inner}>
        <div className={styles.head}>
          <h1>Routines</h1>
          <Link href="/status" className="lantern-btn ghost small">
            Status
          </Link>
          <button
            type="button"
            className="lantern-btn small"
            disabled={refreshing}
            onClick={() => void refetch()}
          >
            <RefreshCw
              className="h-3.5 w-3.5"
              strokeWidth={1.7}
              aria-hidden="true"
            />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {head.value && <p className={styles.sum}>{head.value}</p>}
        <RoutinesBody showRefresh={false} />
      </div>
    </main>
  )
}

'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'

/** /today merged into /history; redirect cleanly so old bookmarks never 404. */
export default function TodayRedirectRoute() {
  const router = useRouter()
  useEffect(() => {
    router.replace('/history')
  }, [router])
  return (
    <main className="status-page">
      <div className="status">
        <p className="status-muted" role="status">
          Today is now part of{' '}
          <Link href="/history" className="underline">
            History
          </Link>
          .
        </p>
      </div>
    </main>
  )
}

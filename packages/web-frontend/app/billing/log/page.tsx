'use client'

import { LogTimePage } from '@/components/projects/LogTime'
import { retryAuthSession, useAuthSession } from '@/lib/hooks/use-auth-session'

export default function QuickEntry() {
  const { status, role } = useAuthSession()
  if (status === 'checking') return <p role="status">Checking access…</p>
  if (status === 'failed')
    return (
      <button type="button" className="lantern-btn" onClick={retryAuthSession}>
        Retry access check
      </button>
    )
  if (role !== 'owner')
    return <p>Open your project’s Time tab to log your own time.</p>
  return <LogTimePage />
}

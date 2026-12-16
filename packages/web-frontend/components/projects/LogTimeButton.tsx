'use client'

import { QueryClientContext } from '@tanstack/react-query'
import { ClockPlus } from 'lucide-react'
import { lazy, Suspense, useContext, useState } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useProjectOverview } from '@/lib/hooks/use-projects'

const LazyTimeEntrySheet = lazy(() =>
  import('./LogTime').then((mod) => ({ default: mod.TimeEntrySheet })),
)

function Launcher({ compact }: { compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  // Share the sidebar's existing list. No extra polling or client financial data.
  const overview = useProjectOverview(false)
  const projects =
    overview.data?.filter((p) => p.billingEnabled && !p.archived) ?? []
  if (!projects.length && !open && !mounted) return null
  return (
    <>
      {projects.length > 0 && (
        <button
          type="button"
          aria-label="Log time"
          title="Log time"
          className={
            compact ? 'lantern-icon-btn compact' : 'lantern-btn ghost small'
          }
          onClick={() => {
            setMounted(true)
            setOpen(true)
          }}
        >
          <ClockPlus size={18} strokeWidth={1.7} aria-hidden="true" />
          {!compact && 'Log time'}
        </button>
      )}
      {mounted && (
        <Suspense fallback={null}>
          <LazyTimeEntrySheet
            owner
            projects={projects}
            open={open}
            close={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  )
}

export function LogTimeButton({ compact }: { compact?: boolean }) {
  const auth = useAuthSession()
  const client = useContext(QueryClientContext)
  return client && auth.status === 'ready' && auth.role === 'owner' ? (
    <Launcher compact={compact} />
  ) : null
}

'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { MachinesPage } from '@/components/machines/MachinesPage'
import { MonitoringPage } from '@/components/monitoring/MonitoringPage'
import { QuotaPage } from '@/components/quota/QuotaPage'
import {
  OwnerStatusOverview,
  StatusMessage,
  StatusOverview,
} from '@/components/status/StatusOverview'
import { retryAuthSession, useAuthSession } from '@/lib/hooks/use-auth-session'

/** /status, a project's page at /status?project=<id>, and opening filters
 * (?q=usage opens Quota, ?kind=machine opens Machines). Keyed on the query so
 * another link opens fresh. */
function Status() {
  const params = useSearchParams()
  const auth = useAuthSession()
  if (auth.status === 'checking')
    return <StatusMessage>Checking access…</StatusMessage>
  if (auth.status === 'failed')
    return (
      <StatusMessage error onRetry={retryAuthSession}>
        Couldn’t check your access.
      </StatusMessage>
    )
  const project = params.get('project')?.trim() ?? ''
  const search = params.get('q') ?? ''
  const kind = params.get('kind') ?? ''
  const owner = auth.role === 'owner'
  const view = params.get('view')
  const tools =
    search === 'usage' || kind === 'machine' || view === 'monitoring'
  if (!owner && (!project || tools))
    return <StatusMessage>Open Status from your project.</StatusMessage>
  if (owner && search === 'usage') return <QuotaPage />
  if (owner && kind === 'machine') return <MachinesPage />
  if (owner && view === 'monitoring') return <MonitoringPage />

  const Contents = owner ? OwnerStatusOverview : StatusOverview
  return (
    <Contents
      key={`${auth.role}:${auth.email ?? ''}:${params.toString()}`}
      actor={auth.email ?? auth.role}
      project={project}
      search={search}
      kind={kind}
      tab={params.get('tab')}
      selected={params.get('asset') ?? ''}
      issues={params.get('issues') === '1'}
    />
  )
}

export default function StatusRoute() {
  return (
    <div
      className="status-shell"
      style={{ height: 'var(--terminal-viewport-height, 100dvh)' }}
    >
      <Suspense fallback={null}>
        <Status />
      </Suspense>
    </div>
  )
}

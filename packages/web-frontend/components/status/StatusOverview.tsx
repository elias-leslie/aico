'use client'

import type { StatusAssets } from '@aico/shared/status-assets'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronRight,
  Database,
  Grid2X2,
  List,
  Radio,
  Workflow,
} from 'lucide-react'
import Link from 'next/link'
import type { ReactNode } from 'react'
import { ApiError, apiFetch, isPermanentRefusal } from '@/lib/api-fetch'
import { useStatus } from '@/lib/hooks/use-status'
import { isCounted } from '@/lib/status'
import { StatusConnections } from './StatusConnections'
import { projectChecks, StatusInventory } from './StatusInventory'
import styles from './StatusOverview.module.css'
import { StatusChecks } from './StatusPage'
import { StatusRecovery } from './StatusRecovery'
import {
  isAssetIssue,
  projectLabel,
  retryStatus,
  Signal,
  STATUS_REFRESH_MS,
  type StatusTab,
  StatusTime,
  statusHref,
} from './status-overview'

const tabs = [
  { id: 'connections', label: 'Connections', Icon: Workflow },
  { id: 'assets', label: 'Assets', Icon: Grid2X2 },
  { id: 'recovery', label: 'Recovery', Icon: Database },
  { id: 'checks', label: 'All checks', Icon: List },
] as const

interface StatusProps {
  actor: string
  project: string
  search: string
  kind: string
  tab: string | null
  selected: string
  issues: boolean
}

export function StatusMessage({
  children,
  error = false,
  onRetry,
}: {
  children: ReactNode
  error?: boolean
  onRetry?: () => void
}) {
  return (
    <div className={styles.message} role={error ? 'alert' : 'status'}>
      <p>{children}</p>
      {onRetry && (
        <button type="button" className="lantern-btn small" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  )
}

export function OwnerStatusOverview(props: StatusProps) {
  const status = useStatus()
  return <StatusOverview {...props} ownerStatus={status} />
}

export function StatusOverview({
  actor,
  project,
  search,
  kind,
  tab,
  selected,
  issues,
  ownerStatus,
}: StatusProps & { ownerStatus?: ReturnType<typeof useStatus> }) {
  const owner = Boolean(ownerStatus)
  const activeTab: StatusTab =
    tabs.find(({ id }) => id === tab)?.id ??
    (kind || search || issues ? 'checks' : 'connections')
  const query = useQuery({
    queryKey: ['status-assets', owner, actor, project],
    enabled: !owner || activeTab !== 'checks',
    queryFn: async ({ signal }) => {
      const path = project
        ? `/api/status/assets?${new URLSearchParams({ project })}`
        : '/api/status/assets'
      const result = await apiFetch<StatusAssets>(
        path,
        { signal },
        'Couldn’t load asset status',
      )
      if (!owner && (result.scope !== 'project' || result.project !== project))
        throw new ApiError('This project’s status isn’t available', 403)
      return result
    },
    refetchInterval: (query) =>
      isPermanentRefusal(query.state.error) ? false : STATUS_REFRESH_MS,
    staleTime: STATUS_REFRESH_MS,
    refetchOnWindowFocus: true,
    retry: retryStatus,
  })
  const refused = isPermanentRefusal(query.error)
  const data = refused ? undefined : query.data
  const assets = data?.assets ?? []
  const ownerRows = ownerStatus?.view?.rows.filter(
    (row) => !project || row.project === project,
  )
  const checks = owner ? [] : projectChecks(assets)
  const checkCount = owner ? ownerRows?.length : data && checks.length
  const issueCount = owner
    ? (ownerRows?.filter(isCounted).length ?? 0)
    : checks.filter(isAssetIssue).length
  const projectName = projectLabel(project, assets)

  let body: ReactNode
  if (ownerStatus && activeTab === 'checks') {
    body = (
      <StatusChecks
        status={ownerStatus}
        project={project}
        search={search}
        kind={kind}
        issues={issues}
        embedded
      />
    )
  } else if (!data) {
    body = query.isPending ? (
      <StatusMessage>Loading status…</StatusMessage>
    ) : (
      <StatusMessage
        error
        onRetry={refused ? undefined : () => void query.refetch()}
      >
        {refused
          ? 'This project’s status isn’t available.'
          : 'Couldn’t load asset status.'}
      </StatusMessage>
    )
  } else if (activeTab === 'connections') {
    body = (
      <StatusConnections
        actor={actor}
        data={data}
        owner={owner}
        project={project}
        selected={selected}
        stale={query.isError}
      />
    )
  } else if (activeTab === 'recovery') {
    body = (
      <StatusRecovery assets={assets} project={project} selected={selected} />
    )
  } else {
    body = (
      <StatusInventory
        assets={assets}
        project={project}
        selected={selected}
        initialKind={kind}
        initialSearch={search}
        initialIssues={issues}
        checks={activeTab === 'checks'}
      />
    )
  }

  return (
    <main className={styles.page}>
      <header className={styles.heading}>
        <h1>Status</h1>
        <div className={styles.headingMeta}>
          {projectName && <span>{projectName}</span>}
          {data && (
            <span>
              Updated <StatusTime value={data.generatedAt} />
            </span>
          )}
        </div>
        {owner && (
          <Link className={styles.textLink} href="/status?view=monitoring">
            <Radio size={15} aria-hidden="true" /> Monitoring
          </Link>
        )}
      </header>
      <nav className={styles.navigation} aria-label="Status views">
        <div className={styles.tabs}>
          {tabs.map(({ id, label, Icon }) => (
            <Link
              key={id}
              href={statusHref(project, id)}
              aria-current={activeTab === id ? 'page' : undefined}
            >
              <Icon size={16} aria-hidden="true" />
              {label}
              {id === 'checks' && checkCount !== undefined && (
                <span className={styles.tabCount}>{checkCount}</span>
              )}
            </Link>
          ))}
        </div>
        {issueCount > 0 && (
          <Link
            className={styles.issue}
            href={statusHref(project, 'checks', { issues: '1' })}
          >
            <Signal state="warn" label={`${issueCount} to check`} />
            <ChevronRight size={14} aria-hidden="true" />
          </Link>
        )}
      </nav>
      {data && query.isError && (!owner || activeTab !== 'checks') && (
        <StatusMessage onRetry={() => void query.refetch()}>
          Couldn’t refresh. Showing the last report.
        </StatusMessage>
      )}
      {body}
    </main>
  )
}

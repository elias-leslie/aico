'use client'

import { useState } from 'react'
import type { ServiceEntry } from '@/lib/api/services'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useProjectServices, useServices } from '@/lib/hooks/use-services'
import type { ProjectDetail } from '@/lib/projects'
import { ServiceRow, states, tiers } from './ServiceRow'
import styles from './ServicesDirectory.module.css'

function matches(row: ServiceEntry, search: string) {
  return [
    row.projectId,
    row.projectName,
    row.tier,
    row.environmentName,
    row.environmentId,
    row.address?.url,
    row.machine?.label,
    row.machine?.id,
    row.summary,
    ...row.components.flatMap((c) => [
      c.label,
      c.kind,
      c.unit,
      c.machine,
      c.stateDetail,
    ]),
  ]
    .join(' ')
    .toLowerCase()
    .includes(search)
}

function Results({
  query,
  all = false,
  tier = '',
  state = '',
  search = '',
  onEdit,
  scoped = false,
}: {
  query: ReturnType<typeof useServices>
  all?: boolean
  tier?: string
  state?: string
  search?: string
  scoped?: boolean
  onEdit?: () => void
}) {
  const { data, isError, refresh, isFetching } = query
  const auth = useAuthSession()
  const owner = auth.status === 'ready' && !auth.isCollaborator
  if (!data)
    return isError ? (
      <div role="alert" className={styles.bar}>
        Couldn’t load services.
        <button type="button" className="lantern-btn" onClick={refresh}>
          Retry
        </button>
      </div>
    ) : (
      <p role="status">Loading services…</p>
    )
  const rows = data.projects.filter(
    (row) =>
      (all ||
        row.state !== 'none' ||
        row.components.length ||
        row.environmentId ||
        row.address) &&
      (!tier || row.tier === tier) &&
      (!state || row.state === state) &&
      matches(row, search.trim().toLowerCase()),
  )
  const count = new Set(rows.map((r) => r.projectId)).size
  const stamp = new Date(data.updatedAt)
  return (
    <>
      {isError && (
        <p role="alert">Couldn’t refresh services. Showing the last reading.</p>
      )}
      {!scoped && rows.length > 0 && (
        <p className={styles.count} role="status">
          {count} {count === 1 ? 'project' : 'projects'}
        </p>
      )}
      {rows.length ? (
        <div className={styles.list}>
          {rows.map((row) => (
            <ServiceRow
              key={row.id}
              row={row}
              owner={owner}
              scoped={scoped}
              onEdit={onEdit}
              canControl={owner && !isError && data.canControl}
            />
          ))}
        </div>
      ) : (
        <p className={styles.empty} role="status">
          {search.trim() || tier || state
            ? 'No projects match these filters.'
            : scoped
              ? 'No environments or managed services.'
              : all
                ? 'No projects yet.'
                : 'No services or environments configured.'}
        </p>
      )}
      {(!scoped || rows.length > 0 || isError) && (
        <footer className={styles.footer}>
          {!scoped && <span>Machine off means service health is unknown.</span>}
          <span>
            {(data.stale || isError) && 'Stale · '}Updated{' '}
            <time dateTime={data.updatedAt}>
              {stamp.toLocaleString(undefined, {
                dateStyle: 'short',
                timeStyle: 'short',
              })}
            </time>
          </span>
          {scoped && (
            <button
              type="button"
              disabled={isFetching}
              className="lantern-btn ghost small"
              onClick={refresh}
            >
              Refresh
            </button>
          )}
        </footer>
      )}
    </>
  )
}

export function ProjectServices({
  project,
  onEdit,
}: {
  project: ProjectDetail
  onEdit?: () => void
}) {
  const query = useProjectServices(project.id, project.archived)
  return (
    <section
      id="environments"
      aria-label="Environments"
      className={styles.scoped}
    >
      <div className={styles.bar}>
        <h2>Environments</h2>
        {onEdit && (
          <button type="button" className="lantern-btn small" onClick={onEdit}>
            Edit environments
          </button>
        )}
      </div>
      <Results query={query} scoped onEdit={onEdit} />
    </section>
  )
}

export function ServicesDirectory() {
  const [search, setSearch] = useState('')
  const [tier, setTier] = useState('')
  const [state, setState] = useState('')
  const [all, setAll] = useState(false)
  const query = useServices(all)
  return (
    <main className={styles.directory}>
      <div className={styles.inner}>
        <h1>Projects</h1>
        <div className={styles.tools}>
          <input
            type="search"
            placeholder="Find a project, address or service"
            aria-label="Find a project, address or service"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Environment"
            value={tier}
            onChange={(e) => setTier(e.target.value)}
          >
            <option value="">All environments</option>
            {Object.entries(tiers).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Service state"
            value={state}
            onChange={(e) => setState(e.target.value)}
          >
            <option value="">All states</option>
            {Object.entries(states)
              .filter(([value]) => value !== 'none' || all)
              .map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
          </select>
          <label>
            <input
              type="checkbox"
              checked={all}
              onChange={(e) => {
                setAll(e.target.checked)
                if (state === 'none') setState('')
              }}
            />
            Show all projects
          </label>
          <button
            type="button"
            className="lantern-btn"
            disabled={query.isFetching}
            onClick={query.refresh}
          >
            {query.isFetching && query.data ? 'Refreshing…' : 'Refresh'}
          </button>
          {(search || tier || state) && (
            <button
              type="button"
              className="lantern-btn"
              onClick={() => {
                setTier('')
                setState('')
                setSearch('')
              }}
            >
              Clear filters
            </button>
          )}
        </div>
        <Results
          query={query}
          all={all}
          search={search}
          tier={tier}
          state={state}
        />
      </div>
    </main>
  )
}

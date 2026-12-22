'use client'

import { clsx } from 'clsx'
import {
  Activity,
  Database,
  Folder,
  FolderOpen,
  Gauge,
  GitCompare,
  History,
  PanelsTopLeft,
  Receipt,
  RefreshCw,
  Server,
  StickyNote,
} from 'lucide-react'
import Link from 'next/link'
import type { ComponentType } from 'react'
import { shownProject } from '@/lib/frame/shown-project'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { useProjectOverview } from '@/lib/hooks/use-projects'
import { useStatus } from '@/lib/hooks/use-status'
import { plural } from '@/lib/status'
import { openFilesWindow, openNotes, workbenchTip } from '@/lib/workbench'
import styles from './Frame.module.css'

const MACHINES_HREF = '/machines'

interface Place {
  label: string
  href: string
  icon: ComponentType<{ className?: string; strokeWidth?: number }>
  /** Which address opens it as current (path, plus a query that sets it apart). */
  match: (path: string, query: URLSearchParams) => boolean
}

const onlyPath = (path: string) => (at: string, query: URLSearchParams) =>
  at === path && !query.get('q') && !query.get('kind')

/** Full-tier places mirroring the footer + System's children (Today + Recent merged into History). */
const PLACES: readonly (readonly Place[])[] = [
  [
    {
      label: 'Projects',
      href: '/projects',
      icon: Folder,
      match: (path) => path === '/projects',
    },
    {
      label: 'Billing',
      href: '/billing',
      icon: Receipt,
      match: onlyPath('/billing'),
    },
    {
      label: 'Changes',
      href: '/changes',
      icon: GitCompare,
      match: (path) => path === '/changes',
    },
    {
      label: 'History',
      href: '/history',
      icon: History,
      match: (path) => path === '/history' || path === '/today',
    },
    {
      label: 'Usage & limits',
      href: '/quota',
      icon: Gauge,
      // The old address (/status?q=usage) still opens it.
      match: (path, query) =>
        path === '/quota' || (path === '/status' && query.get('q') === 'usage'),
    },
  ],
  [
    {
      label: 'Status',
      href: '/status',
      icon: Activity,
      match: onlyPath('/status'),
    },
    {
      label: 'Backups',
      href: '/backups',
      icon: Database,
      match: (path) => path.startsWith('/backups'),
    },
    {
      label: 'Machines',
      href: MACHINES_HREF,
      icon: Server,
      match: (path, query) =>
        path === '/machines' ||
        (path === '/status' && query.get('kind') === 'machine'),
    },
    {
      label: 'Routines',
      href: '/routines',
      icon: RefreshCw,
      match: (path) => path === '/routines',
    },
  ],
]

const COLLABORATOR_PLACES: readonly Place[] = [
  {
    label: 'Projects',
    href: '/projects',
    icon: Folder,
    match: (path) => path === '/projects',
  },
  {
    label: 'Changes',
    href: '/changes',
    icon: GitCompare,
    match: (path) => path === '/changes',
  },
  {
    label: 'Workbench',
    href: '/workbench',
    icon: PanelsTopLeft,
    match: (path) => path === '/workbench',
  },
]

function CollaboratorSideList({
  statusProjects,
  viewChanges,
  pathname,
  query,
}: {
  pathname: string
  query: URLSearchParams
  viewChanges: boolean
  statusProjects?: string[]
}) {
  return (
    <nav
      className={styles.sideList}
      aria-label="Workspace"
      data-testid="frame-side-list"
    >
      <div className={styles.sideGroup}>
        {statusProjects?.map((project) => (
          <Link
            key={project}
            href={`/status?project=${encodeURIComponent(project)}`}
            className={styles.sideItem}
            aria-current={
              pathname === '/status' && query.get('project') === project
                ? 'page'
                : undefined
            }
          >
            <Activity className="h-4 w-4" strokeWidth={1.7} />
            {statusProjects.length === 1 ? 'Status' : `Status · ${project}`}
          </Link>
        ))}
        {COLLABORATOR_PLACES.map((place) => {
          if (place.href === '/changes' && !viewChanges) return null
          const Icon = place.icon
          const current = place.match(pathname, query)
          return (
            <Link
              key={place.label}
              href={place.href}
              className={clsx(styles.sideItem)}
              aria-current={current ? 'page' : undefined}
            >
              <Icon className="h-4 w-4" strokeWidth={1.7} />
              {place.label}
            </Link>
          )
        })}
      </div>
    </nav>
  )
}

function OwnerSideList({
  pathname,
  query,
}: {
  pathname: string
  query: URLSearchParams
}) {
  const { view } = useStatus()
  const billingEnabled = useProjectOverview().data?.some(
    (p) => p.billingEnabled,
  )
  // Files opens in a window beside Aico; a phone has none, and Files is in its session bar.
  const sideWindows = useMediaQuery('(pointer: fine)')
  const problems = view?.summary.problems
  const glance: Record<string, string | undefined> = {
    Status:
      problems === undefined
        ? undefined
        : problems
          ? plural(problems, 'problem')
          : 'all healthy',
  }
  return (
    <nav
      className={styles.sideList}
      aria-label="Everything else"
      data-testid="frame-side-list"
    >
      {PLACES.map((group, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed groups
        <div key={index} className={styles.sideGroup}>
          {group.map((place) => {
            if (place.href === '/billing' && !billingEnabled) return null
            const Icon = place.icon
            const current = place.match(pathname, query)
            return (
              <Link
                key={place.label}
                href={place.href}
                className={clsx(styles.sideItem)}
                aria-current={current ? 'page' : undefined}
              >
                <Icon className="h-4 w-4" strokeWidth={1.7} />
                {place.label}
                {glance[place.label] && (
                  <span className={styles.sideGlance}>
                    {glance[place.label]}
                  </span>
                )}
              </Link>
            )
          })}
        </div>
      ))}
      <div className={styles.sideGroup}>
        <button
          type="button"
          className={styles.sideItem}
          onClick={() => openNotes()}
          title={workbenchTip()}
        >
          <StickyNote className="h-4 w-4" strokeWidth={1.7} />
          Notes
        </button>
        {sideWindows && (
          <button
            type="button"
            className={styles.sideItem}
            onClick={() => openFilesWindow({ project: shownProject() })}
            title={workbenchTip()}
          >
            <FolderOpen className="h-4 w-4" strokeWidth={1.7} />
            Files
          </button>
        )}
      </div>
    </nav>
  )
}

/** Full's side list: mirrors the footer + System's children (Status, Backups, Machines,
 * Routines, Projects, Changes, History, Usage, Notes, Files). Collaborators see their scoped places. */
export function SideList({
  pathname,
  query,
}: {
  pathname: string
  query: URLSearchParams
}) {
  const { status, isCollaborator, permissions, statusProjects } =
    useAuthSession()
  if (status !== 'ready') return null
  if (isCollaborator) {
    return (
      <CollaboratorSideList
        statusProjects={statusProjects}
        viewChanges={permissions?.viewChanges === true}
        pathname={pathname}
        query={query}
      />
    )
  }
  return <OwnerSideList pathname={pathname} query={query} />
}

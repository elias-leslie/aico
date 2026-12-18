'use client'

import { useQuery } from '@tanstack/react-query'
import { CalendarDays } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useProjectTimeline } from '@/lib/hooks/use-projects'
import { clip, joinDays, type ProjectDetail, timelineDay } from '@/lib/projects'
import { Milestones } from './Milestones'
import { Plan, type PlanRequest } from './Plan'
import styles from './ProjectsPage.module.css'
import { Reconcile } from './Reconcile'
import { Roadmap } from './Roadmap'

/** Git activity stays separate from the plan and its completed items. */
export function Timeline({
  project,
  now,
  canEdit = false,
}: {
  project: ProjectDetail
  now: number
  canEdit?: boolean
}) {
  const timeline = useProjectTimeline(project.id)
  const sentinel = useRef<HTMLLIElement>(null)
  const {
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = timeline
  const idle = hasNextPage && !isFetchingNextPage && !isFetchNextPageError

  useEffect(() => {
    const target = sentinel.current
    if (!idle || !target || typeof IntersectionObserver === 'undefined') return
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage()
    })
    watcher.observe(target)
    return () => watcher.disconnect()
  }, [idle, fetchNextPage])

  const days = joinDays(timeline.data?.pages ?? [])
  const oldest = days.at(-1)?.date

  return (
    <>
      {project.sharedPlan && !project.archived ? (
        <SharedPlan key={project.id} project={project} owner={canEdit} />
      ) : (
        <>
          {canEdit && <Milestones key={project.id} project={project.id} />}
          <Roadmap project={project} canEdit={canEdit} />
        </>
      )}
      {!canEdit && !project.archived && (
        <TimelineInvitation key={project.id} project={project.id} />
      )}
      <h2 className={styles.laneHead}>Git history</h2>
      <ul className={styles.tl} aria-label="Commits, newest first">
        {days.map((day) => (
          <DayBlock key={day.date} day={day} now={now} />
        ))}
        {timeline.isPending && (
          <li
            className={styles.more}
            role="status"
            aria-label="Loading history"
          >
            <span className={styles.spin} aria-hidden="true" />
            Loading history
          </li>
        )}
        {timeline.isError && !timeline.data && (
          <li className={`${styles.more} ${styles.problem}`}>
            Couldn’t load history
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void timeline.refetch()}
            >
              Retry
            </button>
          </li>
        )}
        {isFetchingNextPage && (
          <li className={styles.more} role="status">
            <span className={styles.spin} aria-hidden="true" />
            Loading earlier
          </li>
        )}
        {isFetchNextPageError && (
          <li className={`${styles.more} ${styles.problem}`}>
            Couldn’t load earlier changes
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void fetchNextPage()}
            >
              Retry
            </button>
          </li>
        )}
        {idle && (
          <li ref={sentinel} className={styles.more}>
            <button
              type="button"
              className="lantern-btn ghost small"
              onClick={() => void fetchNextPage()}
            >
              Load earlier
            </button>
          </li>
        )}
        {timeline.data && !hasNextPage && (
          <li className={styles.more}>
            {timeline.data.pages[0]?.available === false
              ? 'No git history for this project'
              : days.length === 0
                ? 'No commits yet'
                : `Start of history${oldest ? ` · ${timelineDay(oldest, now).replace(/^[A-Za-z]+ · /, '')}` : ''}`}
          </li>
        )}
      </ul>
    </>
  )
}

function SharedPlan({
  project,
  owner,
}: {
  project: ProjectDetail
  owner: boolean
}) {
  const [request, setRequest] = useState<PlanRequest>()
  return (
    <>
      <Plan project={project.id} request={request} />
      {owner && (
        <Milestones
          project={project.id}
          compare={(privateItems) => (
            <Reconcile
              project={project}
              privateItems={privateItems}
              draft={setRequest}
            />
          )}
        />
      )}
    </>
  )
}

function TimelineInvitation({ project }: { project: string }) {
  const auth = useAuthSession()
  const collaborator = auth.status === 'ready' && auth.isCollaborator
  const id = encodeURIComponent(project)
  const invitation = useQuery({
    queryKey: ['projects', 'timeline-invitation', project, auth.email],
    enabled: collaborator,
    queryFn: ({ signal }) =>
      apiFetch<{ id: string | null }>(
        '/api/projects/' + id + '/milestones/invitation',
        { signal, cache: 'no-store' },
      ),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
  if (!collaborator || !invitation.isSuccess || !invitation.data.id) return null
  return (
    <div className={styles.lane}>
      <Link
        className="lantern-btn ghost"
        href={
          '/review-timeline?project=' +
          id +
          '&id=' +
          encodeURIComponent(invitation.data.id)
        }
        prefetch={false}
      >
        <CalendarDays size={17} aria-hidden="true" />
        Review timeline snapshot
      </Link>
    </div>
  )
}

function DayBlock({
  day,
  now,
}: {
  day: {
    date: string
    commits: { sha: string; subject: string; release?: string }[]
  }
  now: number
}) {
  return (
    <>
      <li className={styles.dayLabel}>{timelineDay(day.date, now)}</li>
      {day.commits.map((commit) => (
        <li key={commit.sha} className={styles.done}>
          <span className={styles.dot} aria-hidden="true" />
          <span className={styles.tx} title={commit.subject}>
            {clip(commit.subject)}
          </span>
          <span className={styles.meta}>
            {commit.release && (
              <span
                className={styles.release}
                title={`Release ${commit.release}`}
              >
                {commit.release}
              </span>
            )}
          </span>
        </li>
      ))}
    </>
  )
}

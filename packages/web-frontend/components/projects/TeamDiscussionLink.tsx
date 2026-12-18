import Link from 'next/link'
import type { ReactNode } from 'react'
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { canOpenSideWindow } from '@/lib/utils/device'
import { openTeamWindow, teamWindowHref } from '../collab/use-team'

/** Keep an exact link for phones, blocked windows and open-in-new-tab. */
export function TeamDiscussionLink({
  project,
  discussion,
  children,
  className,
  title,
  onVisit,
}: {
  project: string
  discussion: PlanDiscussion
  children: ReactNode
  className?: string
  title?: string
  onVisit?: () => void
}) {
  return (
    <Link
      prefetch={false}
      href={teamWindowHref(project, undefined, discussion)}
      className={className}
      title={title}
      onClick={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return
        if (
          canOpenSideWindow() &&
          openTeamWindow(project, undefined, discussion)
        )
          event.preventDefault()
        onVisit?.()
      }}
    >
      {children}
    </Link>
  )
}

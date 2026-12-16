'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isPermanentRefusal } from '@/lib/api-fetch'
import { retryAuthSession, useAuthSession } from '@/lib/hooks/use-auth-session'
import styles from './Team.module.css'
import { TeamView } from './TeamDialog'
import {
  teamWindowHref,
  useProjectPresence,
  useTeamProjects,
  useVisible,
} from './use-team'

export function TeamWindow() {
  const params = useSearchParams()
  const router = useRouter()
  const requested = params.get('project')?.trim() || null
  const auth = useAuthSession()
  const actor = auth.email ?? auth.role
  const visible = useVisible()
  const [selected, setSelected] = useState<string | null>(requested)
  const prevRequested = useRef<string | null>(requested)
  const { summary, projects } = useTeamProjects(
    actor,
    auth.status === 'ready',
    visible,
  )

  useEffect(() => {
    if (requested !== prevRequested.current) {
      prevRequested.current = requested
      setSelected(requested)
    }
  }, [requested])

  // Auto-pick a project once when no specific ?project= was requested, then lock it
  // so subsequent unread changes never yank the user into a different room.
  useEffect(() => {
    if (requested || selected || !projects.length) return
    const initial = projects.find((p) => p.unread > 0) ?? projects[0]
    if (!initial) return
    setSelected(initial.id)
    router.replace(teamWindowHref(initial.id))
  }, [requested, selected, projects, router])

  const defaultProject =
    !requested && !selected
      ? (projects.find((p) => p.unread > 0) ?? projects[0])
      : undefined
  const activeProject = selected
    ? projects.find((p) => p.id === selected)
    : defaultProject

  const unavailableRequested = Boolean(
    selected &&
      auth.status === 'ready' &&
      !summary.isPending &&
      !summary.isError &&
      !activeProject,
  )

  const { query, act } = useProjectPresence(
    activeProject?.id ?? '',
    actor,
    visible,
  )
  const team =
    query.isError || query.isPaused || !query.data?.enabled ? null : query.data

  const selectProject = useCallback(
    (id: string) => {
      setSelected(id)
      router.replace(teamWindowHref(id))
    },
    [router],
  )

  useEffect(() => {
    document.title = activeProject
      ? `${activeProject.name} · Team chat · Aico`
      : 'Team chat · Aico'
  }, [activeProject])

  const openSession = useCallback(
    (sessionId: string) => {
      const href = `/?session=${encodeURIComponent(sessionId)}`
      const opened = window.open(href, '_blank', 'noopener')
      if (!opened) router.push(href)
    },
    [router],
  )

  if (
    auth.status === 'checking' ||
    (auth.status === 'ready' && summary.isPending && !summary.isError)
  ) {
    return (
      <main className={styles.standalone}>
        <p className={styles.empty} role="status">
          Loading team chat…
        </p>
      </main>
    )
  }

  if (auth.status === 'failed') {
    return (
      <main className={styles.standalone}>
        <div className={styles.empty} role="alert">
          Couldn’t check your session.{' '}
          <button
            className="lantern-btn small"
            type="button"
            onClick={retryAuthSession}
          >
            Retry
          </button>
        </div>
      </main>
    )
  }

  if (summary.isError) {
    return (
      <main className={styles.standalone}>
        <div className={styles.empty} role="alert">
          Couldn’t load team chat.{' '}
          {!isPermanentRefusal(summary.error) && (
            <button
              className="lantern-btn small"
              type="button"
              onClick={() => void summary.refetch()}
            >
              Retry
            </button>
          )}
        </div>
      </main>
    )
  }

  if (!projects.length) {
    return (
      <main className={styles.standalone}>
        <p className={styles.empty}>No team chats are available here.</p>
      </main>
    )
  }

  if (unavailableRequested || !activeProject) {
    return (
      <main className={styles.standalone}>
        <div className={styles.empty}>
          <p role="alert">This project chat isn’t available.</p>
          <div className={styles.projectChoices}>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className="lantern-btn small"
                onClick={() => selectProject(p.id)}
              >
                Open {p.name}
              </button>
            ))}
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className={styles.standalone}>
      <TeamView
        key={actor}
        standalone
        projects={projects}
        project={activeProject}
        team={team}
        visible={visible}
        error={query.isError || query.isPaused}
        retry={() => void query.refetch()}
        act={act}
        select={(id) => {
          if (id) selectProject(id)
        }}
        onSession={openSession}
      />
    </main>
  )
}

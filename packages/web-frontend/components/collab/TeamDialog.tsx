'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, SquareArrowOutUpRight, Users, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Team, TeamProject } from '@/lib/api/project-team'
import { shortWhen } from '@/lib/short-when'
import { canOpenSideWindow } from '@/lib/utils/device'
import styles from './Team.module.css'
import {
  emptyDraft,
  TeamComposer,
  type TeamComposerHandle,
  type TeamDraft,
} from './TeamComposer'
import { TeamMessages } from './TeamMessages'
import { extractClipboardFiles } from './team-clipboard'
import { openTeamWindow, type TeamAct } from './use-team'

function Members({
  team,
  act,
  onSession,
}: {
  team: Team
  act: TeamAct
  onSession: (id: string) => void
}) {
  const [focus, setFocus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const me = team.members.find((m) => m.id === team.me)
  const apply = async () => {
    if (focus === null || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await act({ action: 'focus', focus: focus.trim(), roomId: team.roomId })
      setFocus(null)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <aside className={styles.people} aria-label="Project activity">
      <h3 className="lantern-sec">Project activity</h3>
      {team.members.map((member) => (
        <section key={member.id}>
          <strong>
            <span data-state={member.state} aria-hidden />
            {member.name}
            {member.id === team.me ? ' · You' : ''}
          </strong>
          <small>
            {member.state === 'online'
              ? 'Online'
              : member.state === 'away'
                ? 'Away'
                : 'Offline'}
            {member.state !== 'online' && member.lastSeen
              ? ` · ${shortWhen(member.lastSeen)}`
              : ''}
          </small>
          {member.focus && <p>{member.focus}</p>}
          {member.sessions.map((session) => (
            <button
              type="button"
              className={styles.session}
              key={session.id}
              onClick={() => onSession(session.id)}
            >
              <ArrowUpRight size={14} aria-hidden />
              <span>
                {session.name}
                <small>
                  {' '}
                  · {session.state === 'blocked' ? 'Waiting' : 'Working'}
                </small>
              </span>
            </button>
          ))}
          {member.id === team.me &&
            (focus === null ? (
              <button
                type="button"
                className={styles.share}
                onClick={() => setFocus(me?.focus ?? '')}
              >
                {me?.focus ? 'Edit status' : 'Share what you’re working on'}
              </button>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void apply()
                }}
              >
                <label>
                  Visible to this project
                  <input
                    type="text"
                    maxLength={160}
                    value={focus}
                    onChange={(event) => setFocus(event.currentTarget.value)}
                    disabled={busy}
                  />
                </label>
                <button
                  className="lantern-btn small"
                  type="submit"
                  disabled={busy}
                >
                  {focus.trim() ? 'Share' : 'Clear'}
                </button>
                <button
                  className="lantern-btn small ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setFocus(null)
                    setFailed(false)
                  }}
                >
                  Cancel
                </button>
                {failed && (
                  <p role="alert">Couldn’t share your status. Try again.</p>
                )}
              </form>
            ))}
        </section>
      ))}
    </aside>
  )
}

export interface TeamViewProps {
  project: TeamProject
  projects: TeamProject[]
  select: (id: string | null) => void
  team: Team | null
  visible: boolean
  error: boolean
  retry: () => void
  act: TeamAct
  onSession: (id: string) => void
  standalone?: boolean
  onPopOut?: () => void
  popOutBlocked?: boolean
}

/** Shared Team chat surface rendered identically inside the in-app dialog and
 * the standalone `/team` window. */
export function TeamView({
  project,
  projects,
  select,
  team,
  visible,
  error,
  retry,
  act,
  onSession,
  standalone = false,
  onPopOut,
  popOutBlocked = false,
}: TeamViewProps) {
  const [people, setPeople] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, TeamDraft>>({})
  const composerRef = useRef<TeamComposerHandle | null>(null)
  const roomId = team?.roomId ?? ''
  const [archive, setArchive] = useState<string | null>(null)
  const local = !!team?.localHistory && archive === roomId
  const read = useCallback(
    (ids: string[]) => act({ action: 'read', ids, roomId }),
    [act, roomId],
  )
  const draftKey = JSON.stringify([project.id, roomId])
  const draft = drafts[draftKey] ?? emptyDraft
  const save = (next: TeamDraft) =>
    setDrafts((current) => ({ ...current, [draftKey]: next }))
  const online = team?.members
    .filter((m) => m.state === 'online' && m.id !== team.me)
    .map((m) => m.name)
  const showPopOut = !standalone && !!onPopOut && canOpenSideWindow()
  const canPaste = !local && Boolean(team?.canSend)

  useEffect(() => {
    if (!canPaste) return
    const onPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return
      const pasted = extractClipboardFiles(event.clipboardData)
      if (!pasted.length) return
      event.preventDefault()
      composerRef.current?.addFiles(pasted)
      composerRef.current?.focus()
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [canPaste])

  return (
    <div className={styles.surface}>
      <header className={styles.top}>
        {standalone ? (
          <h1>Team chat</h1>
        ) : (
          <Dialog.Title>Team chat</Dialog.Title>
        )}
        {projects.length > 1 ? (
          <select
            aria-label="Project"
            value={project.id}
            onChange={(event) => select(event.target.value)}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.unread ? ` · ${p.unread} unread` : ''}
                {p.online && p.id !== project.id ? ` · ${p.online} online` : ''}
              </option>
            ))}
          </select>
        ) : (
          <strong title={project.name}>{project.name}</strong>
        )}
        {showPopOut && (
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Open in new window"
            title="Open in new window"
            onClick={onPopOut}
          >
            <SquareArrowOutUpRight size={17} aria-hidden />
          </button>
        )}
        {!standalone && (
          <Dialog.Close
            className="lantern-icon-btn"
            aria-label="Close team chat"
          >
            <X size={18} aria-hidden />
          </Dialog.Close>
        )}
      </header>
      {popOutBlocked && (
        <p className={styles.popOutAlert} role="alert">
          Allow pop-ups for Aico to open Team chat in a separate window.
        </p>
      )}
      {error ? (
        <div className={styles.empty} role="alert">
          Couldn’t reach this project.{' '}
          <button className="lantern-btn small" type="button" onClick={retry}>
            Retry
          </button>
        </div>
      ) : !team ? (
        <p className={styles.empty} role="status">
          Loading team…
        </p>
      ) : (
        <>
          <button
            type="button"
            className={styles.mobilePeople}
            aria-expanded={people}
            onClick={() => setPeople(!people)}
          >
            <Users size={16} aria-hidden />
            <span>
              {online?.length
                ? `${online.join(', ')} online`
                : 'Project activity'}
            </span>
            <b>{people ? 'Back to chat' : 'People'}</b>
          </button>
          <div className={styles.body} key={draftKey} data-people={people}>
            <Members team={team} act={act} onSession={onSession} />
            <section
              className={styles.chat}
              aria-label={`${project.name} chat`}
            >
              {team.localHistory && (
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  onClick={() => setArchive(local ? null : roomId)}
                >
                  {local ? 'Back to team chat' : 'Earlier messages on this hub'}
                </button>
              )}
              <TeamMessages
                key={local ? 'local' : 'current'}
                local={local}
                team={team}
                project={project.id}
                visible={visible}
                read={read}
              />
              {local ? (
                <p className={styles.empty}>
                  Only the original participants can read this history.
                </p>
              ) : team.canSend ? (
                <TeamComposer
                  project={project.id}
                  team={team}
                  draft={draft}
                  save={save}
                  send={act}
                  composerRef={composerRef}
                />
              ) : (
                <p className={styles.empty}>This chat is read-only for you.</p>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}

export function TeamDialog({
  project,
  projects,
  select,
  team,
  visible,
  error,
  retry,
  act,
  onSession,
}: {
  project?: TeamProject
  projects: TeamProject[]
  select: (id: string | null) => void
  team: Team | null
  visible: boolean
  error: boolean
  retry: () => void
  act: TeamAct
  onSession: (id: string) => void
}) {
  const [popOutBlocked, setPopOutBlocked] = useState(false)
  const opener = useRef<HTMLElement | null>(null)
  if (!project) return null

  const popOut = () => {
    if (openTeamWindow(project.id)) {
      setPopOutBlocked(false)
      select(null)
    } else {
      setPopOutBlocked(true)
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) {
          setPopOutBlocked(false)
          select(null)
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={`lantern-sheet ${styles.sheet}`}
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement as HTMLElement
          }}
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault()
              opener.current.focus()
            }
          }}
        >
          <TeamView
            project={project}
            projects={projects}
            select={(id) => {
              setPopOutBlocked(false)
              select(id)
            }}
            team={team}
            visible={visible}
            error={error}
            retry={retry}
            act={act}
            onSession={onSession}
            onPopOut={popOut}
            popOutBlocked={popOutBlocked}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

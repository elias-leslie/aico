'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useMutation } from '@tanstack/react-query'
import {
  ArrowUpRight,
  ChevronLeft,
  ClipboardList,
  Maximize,
  MessageCircle,
  MessagesSquare,
  Minimize,
  Search,
  SquareArrowOutUpRight,
  Users,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ConfirmationDialog } from '@/components/ConfirmationDialog'
import type { Team, TeamMessage, TeamProject } from '@/lib/api/project-team'
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { shortWhen } from '@/lib/short-when'
import { canOpenSideWindow } from '@/lib/utils/device'
import { Plan, type PlanRequest } from '../projects/Plan'
import { usePlanRecords } from '../projects/use-plan'
import styles from './Team.module.css'
import {
  emptyDraft,
  TeamComposer,
  type TeamComposerHandle,
  type TeamDraft,
} from './TeamComposer'
import { TeamAvatar } from './TeamConversation'
import { TeamMessages } from './TeamMessages'
import { TeamReview } from './TeamReview'
import type { ReviewVersion } from './TeamReviewData'
import { TeamThreads, type ThreadEntry, type ThreadMemory } from './TeamThreads'
import { splitTopic, TeamTopics, validTopic } from './TeamTopics'
import { activeWork, TeamWork } from './TeamWork'
import { extractClipboardFiles } from './team-clipboard'
import { openTeamWindow, type TeamAct } from './use-team'
import { useTeamThreads } from './use-team-threads'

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
  const rank = { online: 0, away: 1, offline: 2 }
  const members = [...team.members].sort(
    (a, b) =>
      Number(b.id === team.me) - Number(a.id === team.me) ||
      rank[a.state] - rank[b.state] ||
      a.name.localeCompare(b.name),
  )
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
      <h3 className="lantern-sec">
        People <span>{members.length}</span>
      </h3>
      {team.remote ? (
        <p className={styles.syncStatus}>
          {team.relay === 'connected'
            ? 'Live updates connected'
            : team.relay === 'fallback'
              ? 'Relay unavailable · periodic sync'
              : 'Periodic sync'}
          <br />
          {team.lastSyncAt
            ? 'Last sync ' + shortWhen(team.lastSyncAt)
            : 'Waiting for first sync'}
        </p>
      ) : members.length === 1 ? (
        <p className={styles.syncStatus}>Only you on this Aico</p>
      ) : null}
      {members.map((member) => (
        <section key={member.id}>
          <TeamAvatar
            name={member.name}
            id={member.id}
            mine={member.id === team.me}
            state={member.state}
          />
          <div className={styles.memberDetail}>
            <strong>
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
          </div>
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
  destination?: PlanDiscussion
  selectedTopic?: string
  selectTopic?: (name: string) => void
  standalone?: boolean
  onPopOut?: (topic: string) => void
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
  destination,
  selectedTopic,
  selectTopic,
  standalone = false,
  onPopOut,
  popOutBlocked = false,
}: TeamViewProps) {
  const [people, setPeople] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, TeamDraft>>({})
  const composerRef = useRef<TeamComposerHandle | null>(null)
  const roomId = team?.roomId ?? ''
  const [removal, setRemoval] = useState<{ roomId: string; id: string }>()
  const withdrawal = useMutation({
    mutationFn: (post: { roomId: string; id: string }) =>
      act({ action: 'retract', ...post }),
    networkMode: 'always',
    retry: false,
    onSuccess: () => setRemoval(undefined),
  })
  function retract(id: string) {
    withdrawal.reset()
    setRemoval({ roomId, id })
  }
  const [archive, setArchive] = useState<string | null>(null)
  const local = !!team?.localHistory && archive === roomId
  const read = useCallback(
    (ids: string[]) => act({ action: 'read', ids, roomId }),
    [act, roomId],
  )
  const [localTopic, setLocalTopic] = useState<{ key: string; name: string }>()
  const key = JSON.stringify([project.id, roomId])
  const requested =
    selectedTopic ?? (localTopic?.key === key ? localTopic.name : '')
  const topic = validTopic(requested) ? requested : ''
  const choose = (name: string) => {
    if (selectTopic) selectTopic(name)
    else setLocalTopic({ key, name })
    setArchive(null)
    setSearching(false)
  }
  const draftKey = JSON.stringify([project.id, roomId, topic])
  const [replies, setReplies] = useState<Record<string, TeamMessage | null>>({})
  const [threadDrafts, setThreadDrafts] = useState<Record<string, string>>({})
  const reply = replies[draftKey]
  const [searching, setSearching] = useState(false)
  const [hidePeople, setHidePeople] = useState(false)
  const threadMemory = useMemo<ThreadMemory>(
    () => ({ room: key, scroll: new Map(), forms: new Map() }),
    [key],
  )
  const hasDraft =
    threadMemory.forms.size > 0 ||
    Object.values(drafts).some(
      (d) =>
        d.text || d.files.length || d.notify.length || d.sending || d.reviewPin,
    ) ||
    Object.values(replies).some(Boolean) ||
    Object.values(threadDrafts).some(Boolean)
  const draft = drafts[draftKey] ?? emptyDraft
  const [revising, setRevising] = useState<{
    key: string
    version: ReviewVersion
  }>()
  const save = (next: TeamDraft) =>
    setDrafts((current) => ({ ...current, [draftKey]: next }))
  const online = team?.members
    .filter((m) => m.state === 'online' && m.id !== team.me)
    .map((m) => m.name)
  const showPopOut = !standalone && !!onPopOut && canOpenSideWindow()
  const canPaste = !local && Boolean(team?.canSend)
  const remote = team?.remote && !local && !error
  const records = usePlanRecords(
    remote ? project.id : undefined,
    team?.heartbeatMs,
  )
  const canPlan = remote && records.snapshot?.enabled !== false
  const linked = useMemo(
    () =>
      new Set(
        records.items.flatMap((item) =>
          item.messageId ? [item.messageId] : [],
        ),
      ),
    [records.items],
  )
  const threads = useTeamThreads(canPlan ? project.id : undefined)
  const snapshot =
    threads.snapshot?.roomId === roomId && threads.snapshot?.me === team?.me
      ? threads.snapshot
      : undefined
  const discussionByMessage = useMemo(() => {
    const byMessage = new Map<
      string,
      NonNullable<typeof snapshot>['threads'][number]
    >()
    for (const thread of snapshot?.threads ?? []) {
      for (const post of [thread.root, ...thread.replies])
        byMessage.set(post.id, thread)
      for (const id of thread.filePostIds ?? []) byMessage.set(id, thread)
    }
    return byMessage
  }, [snapshot])
  const nextEntry = useRef(0)
  const [panel, setPanel] = useState<{
    key: string
    expanded: boolean
    request?: PlanRequest
    entry?: ThreadEntry
    entryId?: number
    focusItem?: string
    retainPlan?: boolean
    fromPlan?: boolean
  }>()
  const narrow = useMediaQuery('(max-width: 780px)', true)
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const threadTrigger = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const consumed = useRef<PlanDiscussion>(undefined)
  const incoming =
    destination && destination !== consumed.current && canPlan
      ? destination
      : undefined
  const current = canPlan && panel?.key === key ? panel : undefined
  const openPlan = (request?: PlanRequest, focusItem?: string) => {
    setPeople(false)
    setPanel({ key, expanded: current?.expanded ?? false, request, focusItem })
  }
  function discuss(entry: ThreadEntry, fromPlan = false) {
    if (entry.action === 'plan') return openPlan(undefined, entry.plan)
    setPeople(false)
    threads.update.reset()
    setPanel({
      key,
      expanded: current?.expanded ?? false,
      entry,
      entryId: ++nextEntry.current,
      fromPlan,
      retainPlan: !!current && (!current.entry || current.retainPlan),
    })
  }
  useLayoutEffect(() => {
    if (!incoming || incoming === consumed.current) return
    consumed.current = incoming
    // A second click on the same Needs you entry must navigate this window again.
    if (standalone) selectTopic?.(topic)
    setPeople(false)
    setPanel({
      key,
      expanded: false,
      ...(incoming.action === 'plan'
        ? { focusItem: incoming.plan }
        : { entry: incoming, entryId: ++nextEntry.current }),
    })
  }, [incoming, key, selectTopic, topic, standalone])
  const opened = !!current
  const covered = !!(current || incoming) && (narrow || !!current?.expanded)
  const plan = current?.entry ? undefined : current
  const work = plan ? activeWork(records.snapshot?.records ?? []) : []
  const closePanel = () => {
    setPanel(undefined)
  }
  const kind = current?.entry ? 'threads' : plan ? 'plan' : undefined
  const previous = useRef<typeof kind>(undefined)
  useLayoutEffect(() => {
    if (kind) back.current?.focus({ preventScroll: true })
    else if (previous.current)
      (previous.current === 'threads' ? threadTrigger : trigger).current?.focus(
        { preventScroll: true },
      )
    previous.current = kind
  }, [kind])
  const panelHeader = (name: string, goBack?: () => void) =>
    current && (
      <header className={styles.top}>
        {goBack && (
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Go back"
            onClick={goBack}
          >
            <ChevronLeft size={19} aria-hidden />
          </button>
        )}
        <h2>{name}</h2>
        <strong title={project.name}>{project.name}</strong>
        {!narrow && (
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label={
              current.expanded ? 'Show chat beside ' + kind : 'Expand ' + kind
            }
            title={
              current.expanded ? 'Show chat beside ' + kind : 'Expand ' + kind
            }
            onClick={() =>
              setPanel({ ...current, expanded: !current.expanded })
            }
          >
            {current.expanded ? <Minimize size={17} /> : <Maximize size={17} />}
          </button>
        )}
        <button
          ref={back}
          type="button"
          className={narrow && !goBack ? styles.back : 'lantern-icon-btn'}
          aria-label="Back to chat"
          title="Back to chat"
          onClick={closePanel}
        >
          {narrow && !goBack ? (
            <>
              <ChevronLeft size={18} aria-hidden /> Chat
            </>
          ) : (
            <X size={18} aria-hidden />
          )}
        </button>
      </header>
    )

  useEffect(() => {
    if (!canPaste || covered) return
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
  }, [canPaste, covered])

  const conversation = (
    <div className={styles.surface} inert={covered}>
      <header className={styles.top}>
        {standalone && narrow && (
          <a
            href="/needs-you"
            className={styles.back}
            aria-label="Back to Needs you"
          >
            <ChevronLeft size={18} aria-hidden />
            Needs you
          </a>
        )}
        <MessageCircle className={styles.chatIcon} size={20} aria-hidden />
        {standalone ? (
          <h1>Team chat</h1>
        ) : (
          <Dialog.Title>Team chat</Dialog.Title>
        )}
        {projects.length > 1 ? (
          <select
            aria-label="Project"
            value={project.id}
            onChange={(event) => {
              closePanel()
              select(event.target.value)
            }}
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
        {team && !error && (
          <>
            <button
              type="button"
              title="Find in conversation"
              aria-label="Find in conversation"
              aria-pressed={searching}
              className="lantern-icon-btn"
              onClick={() => {
                setSearching(!searching)
                setPeople(false)
              }}
            >
              <Search size={17} />
            </button>
            <button
              type="button"
              title={hidePeople ? 'Show people' : 'Hide people'}
              aria-label={hidePeople ? 'Show people' : 'Hide people'}
              aria-expanded={!hidePeople}
              className={styles.showPeople}
              onClick={() => setHidePeople(!hidePeople)}
            >
              <Users size={16} />
              <span>{team.members.length}</span>
            </button>
          </>
        )}
        {showPopOut && !opened && (
          <button
            type="button"
            className="lantern-icon-btn"
            aria-label="Open in new window"
            title={
              hasDraft
                ? 'Send or clear your drafts before opening a new window'
                : 'Open in new window'
            }
            disabled={hasDraft}
            onClick={() => onPopOut?.(topic)}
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
                ? `${online.length > 2 ? online.length : online.join(', ')} online`
                : 'Project activity'}
            </span>
            <b>{people ? 'Back to chat' : 'People'}</b>
          </button>
          <div
            className={styles.body}
            key={draftKey}
            data-people={people}
            data-collapsed={hidePeople || opened}
          >
            <Members team={team} act={act} onSession={onSession} />
            <section
              className={styles.chat}
              aria-label={`${project.name} chat`}
            >
              {!local && (
                <div className={styles.toolbar}>
                  <TeamTopics
                    team={team}
                    project={project.id}
                    topic={topic}
                    select={choose}
                  />
                  {team.canSend && !draft.sending && (
                    <TeamReview
                      project={project.id}
                      roomId={team.roomId}
                      revise={
                        revising?.key === draftKey
                          ? revising.version
                          : undefined
                      }
                      clearRevision={() => setRevising(undefined)}
                      attachmentCount={draft.files.length}
                      maxFileBytes={team.maxFileBytes}
                      addReview={
                        !draft.review
                          ? (review, files) => {
                              save({
                                ...draft,
                                review,
                                files: [
                                  ...draft.files,
                                  ...files.map((file, index) => ({
                                    file,
                                    key: review.captures[index].key,
                                  })),
                                ],
                                attempt: undefined,
                                error: undefined,
                              })
                              composerRef.current?.focus()
                            }
                          : undefined
                      }
                      add={(text) => {
                        save({
                          ...draft,
                          text: [draft.text.trimEnd(), text]
                            .filter(Boolean)
                            .join('\n'),
                          attempt: undefined,
                          error: undefined,
                        })
                        composerRef.current?.focus()
                      }}
                    />
                  )}
                  {canPlan && (
                    <button
                      type="button"
                      ref={threadTrigger}
                      className={styles.planTrigger}
                      aria-expanded={!!current?.entry}
                      aria-controls={current?.entry ? panelId : undefined}
                      onClick={() =>
                        current?.entry
                          ? closePanel()
                          : discuss({ action: 'list' })
                      }
                    >
                      <MessagesSquare size={16} aria-hidden /> Threads
                      {snapshot && (
                        <b>
                          {snapshot.threads.filter((t) => !t.settled).length}
                        </b>
                      )}
                    </button>
                  )}
                  {canPlan && (
                    <button
                      type="button"
                      ref={trigger}
                      className={styles.planTrigger}
                      aria-expanded={!!plan}
                      aria-controls={plan ? panelId : undefined}
                      onClick={() => (plan ? closePanel() : openPlan())}
                    >
                      <ClipboardList size={16} aria-hidden />
                      Plan
                      {records.snapshot && <b>{records.openCount}</b>}
                    </button>
                  )}
                </div>
              )}
              {team.localHistory && !topic && (
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  onClick={() => {
                    closePanel()
                    setArchive(local ? null : roomId)
                  }}
                >
                  {local ? 'Back to team chat' : 'Earlier messages on this hub'}
                </button>
              )}
              <TeamMessages
                projectName={project.name}
                compact={narrow}
                key={local ? 'local' : roomId + ':' + (team.retractions ?? 0)}
                retract={retract}
                local={local}
                team={team}
                project={project.id}
                visible={visible && !covered}
                threads={
                  snapshot && canPlan
                    ? {
                        byMessage: discussionByMessage,
                        canStart: team.canSend && snapshot.canSend,
                        open: discuss,
                      }
                    : undefined
                }
                plan={
                  canPlan && records.snapshot
                    ? {
                        open: openPlan,
                        canAdd: records.snapshot.canEdit && team.canSend,
                        linked,
                      }
                    : undefined
                }
                read={read}
                topic={topic}
                choose={choose}
                searching={searching}
                closeSearch={() => setSearching(false)}
                reviewDraft={(subject) => {
                  const target =
                    drafts[JSON.stringify([project.id, roomId, subject])]
                  return {
                    capture: !target?.sending && !target?.review,
                    pin: !target?.sending && !target?.reviewPin,
                  }
                }}
                revise={
                  canPaste
                    ? (version, subject) => {
                        setRevising({
                          key: JSON.stringify([project.id, roomId, subject]),
                          version,
                        })
                        if (subject !== topic) choose(subject)
                      }
                    : undefined
                }
                addPin={
                  canPaste
                    ? (pin, comment, subject) => {
                        const target = JSON.stringify([
                          project.id,
                          roomId,
                          subject,
                        ])
                        setDrafts((old) => {
                          const previous = old[target] ?? emptyDraft
                          if (previous.sending || previous.reviewPin) return old
                          return {
                            ...old,
                            [target]: {
                              ...previous,
                              text: [previous.text.trimEnd(), comment.trim()]
                                .filter(Boolean)
                                .join('\n\n'),
                              reviewPin: pin,
                              attempt: undefined,
                              error: undefined,
                            },
                          }
                        })
                        if (subject !== topic) choose(subject)
                        else composerRef.current?.focus()
                      }
                    : undefined
                }
                reply={
                  team.canSend && !local
                    ? (target) => {
                        const from = splitTopic(target.text)
                        if (!topic && from.topic) {
                          const targetKey = JSON.stringify([
                            project.id,
                            roomId,
                            from.topic,
                          ])
                          setReplies((old) => ({
                            ...old,
                            [targetKey]: { ...target, text: from.text },
                          }))
                          choose(from.topic)
                          return
                        }
                        setReplies((old) => ({
                          ...old,
                          [draftKey]: { ...target, text: from.text },
                        }))
                        composerRef.current?.focus()
                      }
                    : undefined
                }
              />
              {!local && !team.remote && team.members.length > 1 && (
                <p role="status" className={styles.localScope}>
                  Messages stay on this Aico only.
                </p>
              )}
              {local ? (
                <p className={styles.empty}>
                  Only the original participants can read this history.
                </p>
              ) : team.canSend ? (
                <TeamComposer
                  projectName={project.name}
                  project={project.id}
                  team={team}
                  draft={draft}
                  topic={topic}
                  save={save}
                  send={act}
                  composerRef={composerRef}
                  reply={reply}
                  onCancelReply={() =>
                    setReplies((old) =>
                      old[draftKey] === reply
                        ? { ...old, [draftKey]: null }
                        : old,
                    )
                  }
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
  return (
    <div
      className={styles.room}
      data-team-plan-open={opened}
      onKeyDown={(event) => {
        if (
          current &&
          event.key === 'Escape' &&
          !event.nativeEvent.isComposing &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.stopPropagation()
          closePanel()
        }
      }}
    >
      {conversation}
      {removal && removal.roomId === roomId && (
        <ConfirmationDialog
          isOpen
          title="Retract this message?"
          message="This removes it from Team for everyone after sync. Signed history, copies and delivered notifications stay."
          confirmText="Retract"
          pendingText="Retracting…"
          isPending={withdrawal.isPending}
          error={withdrawal.error?.message}
          onConfirm={() => withdrawal.mutate(removal)}
          onCancel={() => setRemoval(undefined)}
        />
      )}
      {current && team && (
        <aside
          className={styles.planPane}
          id={panelId}
          aria-label={plan ? 'Project plan' : 'Project threads'}
          onPaste={(event) => event.stopPropagation()}
        >
          {current.entry && (
            <TeamThreads
              key={current.entryId}
              team={team}
              entry={current.entry}
              threads={threads}
              retract={retract}
              records={records}
              header={panelHeader}
              memory={threadMemory}
              fromPlan={current.fromPlan}
              openPlan={(id) => openPlan(undefined, id)}
              drafts={threadDrafts}
              saveDraft={(id, text) =>
                setThreadDrafts((existing) => ({ ...existing, [id]: text }))
              }
            />
          )}
          {plan && panelHeader('Plan')}
          {(plan || current.retainPlan) && (
            <div hidden={!plan} className={styles.panelBody}>
              <Plan
                project={project.id}
                request={current.request}
                focusItem={current.focusItem}
                onDiscuss={(entry) => discuss(entry, true)}
                discussionSnapshot={snapshot ?? null}
                activity={{
                  count: work.length,
                  content: (
                    <TeamWork
                      key={draftKey}
                      project={project.id}
                      topic={topic}
                      records={records}
                      work={work}
                    />
                  ),
                }}
              />
            </div>
          )}
        </aside>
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

  const popOut = (topic: string) => {
    if (openTeamWindow(project.id, topic)) {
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
          onEscapeKeyDown={(event) => {
            if (
              event.target instanceof HTMLElement &&
              (event.target.closest(
                '[data-team-plan-open="true"], details[name="team-message-actions"][open]',
              ) ||
                event.target.dataset.teamMentionOpen === 'true' ||
                event.target.dataset.teamSearch === 'true')
            )
              event.preventDefault()
          }}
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

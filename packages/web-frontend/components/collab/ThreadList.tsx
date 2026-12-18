import type {
  TeamThread,
  ThreadPost,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { threadList, threadSubject } from '@aico/shared/team-threads'
import { Bot, Check, ChevronRight, Plus, Search, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import styles from './Team.module.css'
import { SentAt, TeamAvatar, teamDayLabel } from './TeamConversation'
import css from './TeamThreads.module.css'
import { splitTopic } from './TeamTopics'

export function byline(post: ThreadPost, me: string) {
  return post.agent
    ? post.agent + ' · Agent for ' + post.name
    : post.name + (post.author === me ? ' · You' : '')
}

export function face(post: ThreadPost, me: string) {
  return post.agent ? (
    <span className={styles.avatar} data-tone="agent" aria-hidden>
      <Bot size={19} />
    </span>
  ) : (
    <TeamAvatar name={post.name} id={post.author} mine={me === post.author} />
  )
}

export function timestamp(at: number) {
  const day = teamDayLabel(at)
  return (
    <>
      {day !== 'Today' && day + ' · '}
      <SentAt at={at} />
    </>
  )
}

export function title(post: ThreadPost) {
  return splitTopic(post.text).text || 'Shared files'
}

export function replyCount(total: number) {
  return total === 0
    ? 'No replies'
    : total + (total === 1 ? ' reply' : ' replies')
}

export function RequestStatus({
  thread,
  snapshot,
}: {
  thread: TeamThread
  snapshot: ThreadSnapshot
}) {
  if (!thread.requested.length || thread.settled) return null
  const waiting = thread.requested.filter((id) => id !== snapshot.me)
  return (
    <>
      {thread.requested.includes(snapshot.me) && (
        <b className={css.needs}>Needs you</b>
      )}
      {!!waiting.length && (
        <small>
          Waiting on{' '}
          {waiting
            .map((id) => snapshot.members.find((p) => p.id === id)?.name ?? id)
            .join(', ')}
        </small>
      )}
    </>
  )
}

export function useThreadScroll(
  positions: Map<string, number> | undefined,
  key: string,
) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !positions) return
    node.scrollTop = positions.get(key) ?? 0
    return () => {
      positions.set(key, node.scrollTop)
    }
  }, [positions, key])
  return ref
}
export type ThreadListMemory = {
  scroll: Map<string, number>
  list?: { search: string | null; mine: boolean; expanded: boolean }
}

export function ThreadList({
  snapshot,
  show,
  start,
  link,
  memory,
}: {
  memory?: ThreadListMemory
  snapshot: ThreadSnapshot
  show: (thread: TeamThread) => void
  start?: () => void
  link?: { id: string; title: string }
}) {
  const [filter, setFilter] = useState(memory?.list?.search ?? '')
  const [mine, setMine] = useState(memory?.list?.mine ?? false)
  const [searching, setSearching] = useState(memory?.list?.search != null)
  const [expanded, setExpanded] = useState(memory?.list?.expanded ?? false)
  const scroll = useThreadScroll(memory?.scroll, 'list')
  useLayoutEffect(() => {
    if (memory)
      memory.list = { search: searching ? filter : null, mine, expanded }
  }, [memory, searching, filter, mine, expanded])
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (searching) input.current?.focus()
  }, [searching])
  const query = filter.toLocaleLowerCase().trim()
  const matches = threadList(snapshot, query).filter(
    (t) => !link || (!t.settled && !t.planIds.includes(link.id)),
  )
  const open = matches.filter((t) => !t.settled)
  const yours = open.filter((t) => t.requested.includes(snapshot.me))
  const settled = matches.filter((t) => t.settled)
  const rows = mine ? yours : open
  function row(t: TeamThread) {
    return (
      <button
        className={css.row}
        type="button"
        key={t.id}
        onClick={() => show(t)}
      >
        {face(t.root, snapshot.me)}
        <span className={css.body}>
          <span className={css.meta}>
            <strong>{byline(t.root, snapshot.me)}</strong>
            <RequestStatus thread={t} snapshot={snapshot} />
          </span>
          <strong className={css.title}>{threadSubject(t)}</strong>
          <small>
            {replyCount(t.replies.length)} · {timestamp(t.updatedAt)}
          </small>
        </span>
        <ChevronRight size={15} aria-hidden />
      </button>
    )
  }
  return (
    <>
      {link && (
        <div className={css.context}>
          Choose a thread to link to <strong>{link.title}</strong>.
        </div>
      )}
      <div className={css.tabs}>
        <button
          type="button"
          aria-pressed={!mine}
          onClick={() => setMine(false)}
        >
          Open <b>{open.length}</b>
        </button>
        <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>
          Needs you <b>{yours.length}</b>
        </button>
        <button
          type="button"
          aria-label={searching ? 'Close thread search' : 'Search threads'}
          onClick={() => {
            setSearching(!searching)
            setFilter('')
            if (!searching) setMine(false)
          }}
        >
          {searching ? <X size={19} /> : <Search size={19} />}
        </button>
      </div>
      {searching && (
        <div className={css.search}>
          <input
            type="search"
            placeholder="Search discussions and decisions"
            aria-label="Search discussions and decisions"
            value={filter}
            ref={input}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      )}
      <div ref={scroll} className={css.scroll}>
        {rows.map(row)}
        {!rows.length && (mine || !query || !settled.length) && (
          <p className={css.empty}>
            {query
              ? 'No matching threads.'
              : mine
                ? 'No requests for you.'
                : 'No open threads.'}
          </p>
        )}
        {!mine && !!settled.length && (
          <details
            className={css.settled}
            open={expanded || !!query}
            onToggle={(e) => {
              if (!query) setExpanded(e.currentTarget.open)
            }}
          >
            <summary>
              Settled · {settled.length} <Check size={16} aria-hidden />
            </summary>
            {settled.map(row)}
          </details>
        )}
      </div>
      {start && (
        <div className={css.footer}>
          <button type="button" className={css.primary} onClick={start}>
            <Plus size={18} /> New thread
          </button>
        </div>
      )}
    </>
  )
}

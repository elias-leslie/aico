'use client'

import { useInfiniteQuery } from '@tanstack/react-query'
import { Download, ExternalLink, FileText } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  type Team,
  type TeamFile,
  type TeamMessage,
  teamFileUrl,
  teamHistory,
} from '@/lib/api/project-team'
import { shortWhen } from '@/lib/short-when'
import styles from './Team.module.css'

const delivery = {
  saved: 'Saved here',
  published: 'Published',
  applied: 'Received',
  local: 'Sent',
}

function FileTile({ item, project }: { item: TeamFile; project: string }) {
  const url = teamFileUrl(project, item.id)
  const [failed, setFailed] = useState(false)
  const image = /^image\/(png|gif|webp|jpeg)$/i.test(item.type)
  return (
    <div className={styles.file}>
      <a target="_blank" rel="noreferrer" href={url}>
        {image && !failed ? (
          <img
            loading="lazy"
            src={url}
            alt={item.name}
            onError={() => setFailed(true)}
          />
        ) : (
          <FileText size={18} aria-hidden />
        )}
        <span>
          {item.name}
          <small>
            {failed
              ? 'Preview unavailable'
              : item.size < 1024
                ? `${item.size} B`
                : `${Math.ceil(item.size / 1024)} KB`}
          </small>
        </span>
      </a>
      <a
        className="lantern-icon-btn compact"
        href={`${url}?download=1`}
        aria-label={`Download ${item.name}`}
        download
      >
        <Download size={16} aria-hidden />
      </a>
    </div>
  )
}

function RemoteFiles({
  files,
}: {
  files: NonNullable<TeamMessage['remoteFiles']>
}) {
  const urls = files.urls.filter(
    (url) => URL.canParse(url) && new URL(url).protocol === 'https:',
  )
  return (
    <div className={styles.remote}>
      Open the original hub for {files.count}{' '}
      {files.count === 1 ? 'file' : 'files'}.
      {urls.map((url, i) => (
        <a key={url} href={url} target="_blank" rel="noreferrer">
          Open file {i + 1} <ExternalLink size={12} aria-hidden />
        </a>
      ))}
    </div>
  )
}

/** Only acknowledge visible messages. A background tab or a reader looking
 * at an older message must not clear other people's new messages. */
export function TeamMessages({
  project,
  local,
  team,
  visible,
  read,
}: {
  project: string
  local: boolean
  team: Team
  visible: boolean
  read: (ids: string[]) => Promise<void>
}) {
  const log = useRef<HTMLDivElement>(null)
  const nearEnd = useRef(true)
  const initialized = useRef(false)
  const [failed, setFailed] = useState(false)
  // Keep the page boundary fixed only while reading older pages. If the
  // entire visible window rotated offline, start from the latest page again.
  const [scrollback, setScrollback] = useState<TeamMessage[]>([])
  const overlap = scrollback.findIndex(
    (message) => message.id === team.messages[0]?.id,
  )
  const recent =
    overlap > 0
      ? [...scrollback.slice(0, overlap), ...team.messages]
      : team.messages
  const first = recent[0]?.id
  const pages = useInfiniteQuery({
    queryKey: ['team-history', project, team.me, team.roomId, local, first],
    queryFn: ({ pageParam }) =>
      teamHistory(project, team.roomId, local, pageParam),
    initialPageParam: local ? undefined : first,
    getNextPageParam: (page) => (page.older ? page.messages[0]?.id : undefined),
    enabled: local,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  })
  const [acknowledged, setAcknowledged] = useState<Set<string>>(() => new Set())
  const older =
    pages.data?.pages
      .slice()
      .reverse()
      .flatMap((page) => page.messages) ?? []
  const messages = local ? older : [...older, ...recent]
  useEffect(() => {
    if (!local && pages.data && team.messages.length) {
      setScrollback((previous) => {
        const index = previous.findIndex(
          (message) => message.id === team.messages[0].id,
        )
        if (index === 0 && previous.at(-1)?.id === team.messages.at(-1)?.id)
          return previous
        return index > 0
          ? [...previous.slice(0, index), ...team.messages]
          : team.messages
      })
    } else setScrollback((previous) => (previous.length ? [] : previous))
  }, [pages.data, team.messages, local])
  const hasEarlier = pages.data ? pages.hasNextPage : !local && team.older
  const latest = messages.at(-1)
  const latestId = latest?.id
  const latestMine = latest?.author === team.me
  const anchor = useRef<{ height: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const view = log.current
    if (!view || !anchor.current || pages.isFetching) return
    view.scrollTop =
      anchor.current.top + view.scrollHeight - anchor.current.height
    anchor.current = null
  }, [pages.isFetching])
  useLayoutEffect(() => {
    const view = log.current
    if (!view || !latestId) return
    const firstUnread = view.querySelector<HTMLElement>('[data-unread]')
    if (!initialized.current && firstUnread) {
      view.scrollTop = firstUnread.offsetTop
    } else if (nearEnd.current || latestMine) {
      view.scrollTop = view.scrollHeight
    }
    initialized.current = true
  }, [latestId, latestMine])
  const unread = messages
    .filter((message) => message.unread && !acknowledged.has(message.id))
    .map((message) => message.id)
    .join(' ')
  useEffect(() => {
    const view = log.current
    if (
      !view ||
      !visible ||
      !unread ||
      failed ||
      !('IntersectionObserver' in window)
    )
      return
    const observer = new IntersectionObserver(
      (entries) => {
        const ids: string[] = []
        for (const entry of entries) {
          if (!entry.isIntersecting || document.hidden) continue
          const id = entry.target.getAttribute('data-unread')
          if (id) ids.push(id)
          observer.unobserve(entry.target)
        }
        if (ids.length)
          void read(ids)
            .then(() => {
              if (older.length)
                setAcknowledged((previous) => new Set([...previous, ...ids]))
            })
            .catch(() => setFailed(true))
      },
      { root: view },
    )
    for (const node of view.querySelectorAll('[data-unread]'))
      observer.observe(node)
    return () => observer.disconnect()
  }, [visible, read, unread, failed, older.length])

  return (
    <>
      <div
        ref={log}
        className={styles.thread}
        role="log"
        aria-label="Team messages"
        aria-live="polite"
        onScroll={(event) => {
          const view = event.currentTarget
          nearEnd.current =
            view.scrollHeight - view.scrollTop - view.clientHeight < 32
        }}
      >
        {(hasEarlier || pages.isError) && (
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={pages.isFetching}
            onClick={() => {
              const view = log.current
              if (view)
                anchor.current = {
                  height: view.scrollHeight,
                  top: view.scrollTop,
                }
              void pages.fetchNextPage()
            }}
          >
            {pages.isFetching
              ? 'Loading…'
              : pages.isError
                ? 'Retry earlier messages'
                : 'Load earlier messages'}
          </button>
        )}
        {local && pages.isLoading && (
          <p role="status">Loading earlier messages…</p>
        )}
        {!messages.length && !pages.isFetching && !pages.isError && (
          <p className={styles.empty}>
            No messages yet. This chat is shared with the project team.
          </p>
        )}
        {messages.map((message) => {
          const mine = message.author === team.me
          return (
            <article
              key={message.id}
              data-unread={
                message.unread && !acknowledged.has(message.id)
                  ? message.id
                  : undefined
              }
            >
              <header>
                <strong data-mine={mine}>
                  {message.name}
                  {mine ? ' · You' : ''}
                </strong>
                <time dateTime={new Date(message.at).toISOString()}>
                  {shortWhen(message.at)}
                </time>
                {mine && <small>{delivery[message.state]}</small>}
                {message.notified && <b>Mentioned you</b>}
              </header>
              {message.text && <p>{message.text}</p>}
              {mine && message.mentions?.length > 0 && (
                <small>
                  Notified{' '}
                  {team.members
                    .filter((m) => message.mentions.includes(m.id))
                    .map((m) => m.name)
                    .join(', ')}
                </small>
              )}
              {message.attachments.map((item) => (
                <FileTile key={item.id} item={item} project={project} />
              ))}
              {message.remoteFiles && message.remoteFiles.count > 0 && (
                <RemoteFiles files={message.remoteFiles} />
              )}
            </article>
          )
        })}
      </div>
      {failed && (
        <div role="alert">
          Couldn’t mark messages as read.{' '}
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => {
              setFailed(false)
            }}
          >
            Retry
          </button>
        </div>
      )}
    </>
  )
}

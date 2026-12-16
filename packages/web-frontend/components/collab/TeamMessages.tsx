'use client'

import { Download, ExternalLink, FileText } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  type Team,
  type TeamFile,
  type TeamMessage,
  teamFileUrl,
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
  team,
  visible,
  read,
}: {
  project: string
  team: Team
  visible: boolean
  read: (ids: string[]) => Promise<void>
}) {
  const log = useRef<HTMLDivElement>(null)
  const nearEnd = useRef(true)
  const initialized = useRef(false)
  const [failed, setFailed] = useState(false)
  const messages = team.messages
  const latest = messages.at(-1)
  useLayoutEffect(() => {
    const view = log.current
    if (!view || !latest) return
    const firstUnread = view.querySelector<HTMLElement>('[data-unread]')
    if (!initialized.current && firstUnread) {
      view.scrollTop = firstUnread.offsetTop
    } else if (nearEnd.current || latest.author === team.me) {
      view.scrollTop = view.scrollHeight
    }
    initialized.current = true
  }, [latest, team.me])
  const unread = messages
    .filter((message) => message.unread)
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
        if (ids.length) void read(ids).catch(() => setFailed(true))
      },
      { root: view },
    )
    for (const node of view.querySelectorAll('[data-unread]'))
      observer.observe(node)
    return () => observer.disconnect()
  }, [visible, read, unread, failed])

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
        {!messages.length && (
          <p className={styles.empty}>
            No messages yet. This chat is shared with the project team.
          </p>
        )}
        {messages.map((message) => {
          const mine = message.author === team.me
          return (
            <article
              key={message.id}
              data-unread={message.unread ? message.id : undefined}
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

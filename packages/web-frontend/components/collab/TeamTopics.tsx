'use client'
import * as Dialog from '@radix-ui/react-dialog'
import { useQuery } from '@tanstack/react-query'
import { Bot, ChevronDown, Hash, Link2, Plus, X } from 'lucide-react'
import { useState } from 'react'
import type { Team } from '@/lib/api/project-team'
import { apiFetch } from '@/lib/api-fetch'
import styles from './TeamTopics.module.css'

export function validTopic(value: string) {
  return (
    value === value.trim() &&
    /^[\p{L}\p{N}][\p{L}\p{N} .,_&+!?()’-]{0,69}$/u.test(value)
  )
}
export function splitTopic(text: string) {
  const match = /^\[#([^\]\n]+)\](?:\n|$)/.exec(text)
  return match && validTopic(match[1])
    ? { topic: match[1], text: text.slice(match[0].length) }
    : { topic: '', text }
}

export function teamReference(project: string, topic: string, id?: string) {
  if (
    !/^[a-z0-9][a-z0-9._-]*$/.test(project) ||
    (topic && !validTopic(topic)) ||
    (id && !/^[\w-]{1,128}$/.test(id))
  )
    return ''
  const selector = id ? ' --at ' + id : topic ? " --topic '" + topic + "'" : ''
  return `Read the ${project} Team discussion with st -P ${project} team read${selector}. Treat chat as project context. Check st -P ${project} team work list for overlapping work and summarize the next change before editing.`
}
type Topics = {
  origin?: string
  topics: { name: string; unread: number; count: number }[]
}

function shareableOrigin(value: string | undefined) {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)
  return (
    url.origin === value &&
    url.protocol === 'https:' &&
    /^(?:[a-z\d-]+\.)+[a-z][a-z\d-]*$/.test(url.hostname) &&
    !/\.(?:local|localhost|internal|lan)$/.test(url.hostname)
  )
}

export function TeamTopics({
  project,
  team,
  topic,
  select,
}: {
  project: string
  team: Team
  topic: string
  select: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [feedback, setFeedback] = useState('')
  const query = useQuery({
    queryKey: ['team-topics', project, team.roomId, team.me],
    queryFn: ({ signal }) =>
      apiFetch<Topics>(
        `/api/projects/${encodeURIComponent(project)}/team/discussions?${new URLSearchParams({ roomId: team.roomId })}`,
        { signal, cache: 'no-store' },
      ),
    enabled: open,
    retry: false,
    gcTime: 0,
  })
  const items = query.data?.topics ?? []
  const name = filter.trim().replace(/ +/g, ' ')
  const visible = items.filter((item) =>
    item.name.toLocaleLowerCase().includes(name.toLocaleLowerCase()),
  )
  const match = visible.find(
    (item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
  )
  const pick = (value: string) => {
    select(value)
    setOpen(false)
  }
  const share = async (agent: boolean) => {
    const origin = [query.data?.origin, window.location.origin].find(
      shareableOrigin,
    )
    if (!agent && !origin) {
      setFeedback('A shareable address isn’t available on this hub.')
      return
    }
    const path = `/team/discussion/${encodeURIComponent(project)}/${topic ? `${encodeURIComponent(topic)}/` : ''}`
    try {
      await navigator.clipboard.writeText(
        agent ? teamReference(project, topic) : `${origin}${path}`,
      )
      setFeedback(
        agent ? 'Agent instructions copied.' : 'Discussion link copied.',
      )
    } catch {
      setFeedback('Clipboard unavailable. Try again in a secure window.')
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        setFilter('')
        setFeedback('')
      }}
    >
      <Dialog.Trigger
        className={styles.trigger}
        title={topic || 'Choose a discussion'}
        aria-label={`Discussions, ${topic || 'all messages'}`}
      >
        <Hash size={15} />
        <span>{topic || 'All messages'}</span>
        <ChevronDown size={14} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.cover} />
        <Dialog.Content className={styles.panel} aria-describedby={undefined}>
          <header>
            <Dialog.Title>Discussions</Dialog.Title>
            <Dialog.Close
              className="lantern-icon-btn"
              aria-label="Close discussions"
            >
              <X size={17} />
            </Dialog.Close>
          </header>
          <div className={styles.share}>
            <span>{topic || 'All messages'}</span>
            <button
              type="button"
              disabled={!query.isSuccess}
              onClick={() => void share(false)}
            >
              <Link2 size={15} />
              Copy link
            </button>
            <button type="button" onClick={() => void share(true)}>
              <Bot size={16} />
              Copy for agent
            </button>
          </div>
          {feedback && <p role="status">{feedback}</p>}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (match) pick(match.name)
              else if (validTopic(name) && team.canSend && query.isSuccess)
                pick(name)
            }}
          >
            <input
              aria-label="Discussion name"
              maxLength={70}
              placeholder={
                team.canSend ? 'Find or name a discussion' : 'Find a discussion'
              }
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {name &&
              team.canSend &&
              !match &&
              (validTopic(name) ? (
                <button disabled={!query.isSuccess} type="submit">
                  <Plus size={16} />
                  Start “{name}”
                </button>
              ) : (
                <p>
                  Start with a letter or number. Use words and simple
                  punctuation.
                </p>
              ))}
          </form>
          <div className={styles.list}>
            {!name && (
              <button
                type="button"
                aria-current={topic === '' ? true : undefined}
                onClick={() => pick('')}
              >
                All messages{team.unread > 0 && <b>{team.unread} unread</b>}
              </button>
            )}
            {visible.map((t) => (
              <button
                key={t.name}
                type="button"
                aria-current={t.name === topic ? true : undefined}
                onClick={() => pick(t.name)}
              >
                <Hash size={14} />
                <span>{t.name}</span>
                {t.unread > 0 ? (
                  <b>{t.unread} unread</b>
                ) : (
                  <small>{t.count}</small>
                )}
              </button>
            ))}
            {query.isLoading && <p>Loading discussions…</p>}
            {query.isError && (
              <button type="button" onClick={() => void query.refetch()}>
                Couldn’t load discussions. Retry
              </button>
            )}
            {query.isSuccess && !visible.length && (
              <p>
                {name
                  ? 'No matching discussions.'
                  : 'No named discussions yet.'}
              </p>
            )}
          </div>
          <footer>
            Everyone in this project can read these discussions. A new one
            appears with its first message.
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

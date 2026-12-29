'use client'

import { agentName } from '@aico/shared/agent-name'
import type { TeamThread } from '@aico/shared/team-threads'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import {
  ArrowDown,
  Bot,
  ClipboardList,
  Download,
  ExternalLink,
  FileText,
  Maximize2,
  MessagesSquare,
  Search,
  X,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AgentName } from '@/components/AgentName'
import {
  openTeamFileInApp,
  type Team,
  type TeamFile,
  type TeamMessage,
  teamFileUrl,
  teamHistory,
} from '@/lib/api/project-team'
import { canOpenSideWindow } from '@/lib/utils/device'
import type { PlanRequest } from '../projects/Plan'
import styles from './Team.module.css'
import {
  agentByline,
  dayStamp,
  MessageActions,
  MessageText,
  planTitle,
  SentAt,
  senderName,
  TeamAvatar,
  teamDayLabel,
  useTeamAgents,
} from './TeamConversation'
import { TeamDrive } from './TeamDrive'
import { driveLinks, driveText } from './TeamDriveLinks'
import { type LightboxImage, TeamImageLightbox } from './TeamImageLightbox'
import {
  type ReviewPin,
  type ReviewVersion,
  readReviewText,
  type SharedPin,
  type SharedReview,
} from './TeamReviewData'
import { TeamReviewCard } from './TeamReviewViewer'
import type { ThreadEntry } from './TeamThreads'
import { splitTopic } from './TeamTopics'
import { replyCount } from './ThreadList'
import { formatFileSize, isPreviewableImageType } from './team-clipboard'

const delivery = {
  saved: 'Saved here',
  published: 'Published',
  applied: 'Received',
  local: 'Sent',
}

function AgentDelivery({
  message,
  recipient,
  nickname,
}: {
  nickname?: string
  message: TeamMessage
  recipient?: string
}) {
  const state = message.agentDelivery
  if (!state) return null
  const labels = {
    queued: 'Queued for agent',
    delivered: 'Delivered to session',
    read: 'Read by agent',
    dropped: 'Agent delivery interrupted',
    unknown: 'Agent delivery unconfirmed',
  }
  const detail = {
    queued:
      message.agentWaiting === 'busy'
        ? 'Waiting for the agent to finish its current turn.'
        : message.agentWaiting === 'input'
          ? 'Waiting for a clear prompt so the request won’t interrupt typing.'
          : 'Waiting for the session to accept input.',
    delivered:
      'The request reached the session. The agent hasn’t confirmed a read.',
    read: 'The agent opened this request or replied through Team.',
    dropped: 'The session stopped accepting the request before delivery.',
    unknown: 'Aico couldn’t confirm whether this request reached the session.',
  }
  return (
    <div className={styles.agentRequest}>
      <Bot size={17} aria-hidden />
      <div>
        <strong>
          To{' '}
          {nickname && (
            <>
              <AgentName name={nickname} /> ·{' '}
            </>
          )}
          {recipient || 'agent'}
        </strong>
        <small
          className={styles.agentDelivery}
          data-state={state}
          title={detail[state]}
        >
          {labels[state]}
        </small>
      </div>
    </div>
  )
}

function AgentAuthor({
  message,
  projectName,
  nickname,
}: {
  nickname?: string
  message: TeamMessage
  projectName?: string
}) {
  if (!message.agent) return null
  const { title, suffix } = agentByline(
    message.agent,
    message.agentRole,
    projectName,
  )
  return (
    <>
      <strong className={styles.agentName}>
        {nickname && (
          <>
            <AgentName name={nickname} /> ·{' '}
          </>
        )}
        {title}
        {suffix && <span className={styles.agentTag}> {suffix}</span>}
      </strong>
      <small>via {message.name}</small>
    </>
  )
}

function FileTile({
  item,
  project,
  desktopOpen,
  onPreview,
}: {
  item: TeamFile
  project: string
  desktopOpen: boolean
  onPreview: (image: LightboxImage) => void
}) {
  const url = teamFileUrl(project, item.id)
  const downloadHref = `${url}?download=1`
  const [failed, setFailed] = useState(false)
  const [openState, setOpenState] = useState<'ready' | 'opening' | 'opened'>(
    'ready',
  )
  const [openError, setOpenError] = useState<string | null>(null)
  const image = isPreviewableImageType(item.type)
  const canInlineOpen = item.type !== 'application/octet-stream'
  const desktopDefault = Boolean(
    desktopOpen && item.desktop && canOpenSideWindow(),
  )

  useEffect(() => {
    if (openState !== 'opened') return
    const timer = window.setTimeout(() => setOpenState('ready'), 1800)
    return () => window.clearTimeout(timer)
  }, [openState])

  const openInAppDirect = async () => {
    await openTeamFileInApp(project, item.id)
  }

  const openInApp = async () => {
    if (openState === 'opening') return
    setOpenError(null)
    setOpenState('opening')
    try {
      await openInAppDirect()
      setOpenState('opened')
    } catch (error) {
      setOpenState('ready')
      setOpenError(
        error instanceof Error
          ? error.message
          : 'Couldn’t open this file in its default app.',
      )
    }
  }

  const previewImage: LightboxImage = {
    name: item.name,
    src: url,
    size: item.size,
    openHref: url,
    downloadHref,
    ...(desktopDefault ? { onOpenInApp: openInAppDirect } : {}),
  }

  const statusText =
    openState === 'opening'
      ? 'Opening…'
      : openState === 'opened'
        ? 'Opened in app'
        : failed
          ? 'Preview unavailable'
          : formatFileSize(item.size)

  if (image && !failed) {
    return (
      <div className={styles.fileCard}>
        <button
          type="button"
          className={styles.fileThumb}
          disabled={desktopDefault && openState === 'opening'}
          title={
            desktopDefault
              ? `Open ${item.name} in default app`
              : `Preview ${item.name}`
          }
          onClick={() => {
            if (desktopDefault) void openInApp()
            else onPreview(previewImage)
          }}
        >
          {/* biome-ignore lint/performance/noImgElement: private authenticated attachment */}
          <img
            loading="lazy"
            src={url}
            alt={item.name}
            onError={() => setFailed(true)}
          />
        </button>
        <div className={styles.fileMeta}>
          <span className={styles.fileInfo}>
            <span title={item.name}>{item.name}</span>
            <small aria-live="polite">{statusText}</small>
          </span>
          <div className={styles.fileActions}>
            {desktopDefault && (
              <button
                type="button"
                className="lantern-icon-btn compact"
                aria-label={`Preview ${item.name}`}
                title="Preview in chat"
                onClick={() => onPreview(previewImage)}
              >
                <Maximize2 size={15} aria-hidden />
              </button>
            )}
            <a
              className="lantern-icon-btn compact"
              href={url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${item.name} in new tab`}
              title="Open in new tab"
            >
              <ExternalLink size={15} aria-hidden />
            </a>
            <a
              className="lantern-icon-btn compact"
              href={downloadHref}
              aria-label={`Download ${item.name}`}
              title="Download"
              download={item.name}
            >
              <Download size={16} aria-hidden />
            </a>
          </div>
        </div>
        {openError && (
          <div className={styles.fileError} role="alert">
            <span>{openError}</span>
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => onPreview(previewImage)}
            >
              View here
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className={styles.fileWrap}>
      <div className={styles.file}>
        {desktopDefault ? (
          <button
            type="button"
            className={styles.fileMain}
            disabled={openState === 'opening'}
            title={`Open ${item.name} in default app`}
            onClick={() => void openInApp()}
          >
            <FileText size={18} aria-hidden />
            <span className={styles.fileInfo}>
              <span title={item.name}>{item.name}</span>
              <small aria-live="polite">{statusText}</small>
            </span>
          </button>
        ) : (
          <a
            className={styles.fileMain}
            target={canInlineOpen ? '_blank' : undefined}
            rel={canInlineOpen ? 'noreferrer' : undefined}
            href={canInlineOpen ? url : downloadHref}
            download={canInlineOpen ? undefined : item.name}
          >
            <FileText size={18} aria-hidden />
            <span className={styles.fileInfo}>
              <span title={item.name}>{item.name}</span>
              <small>{statusText}</small>
            </span>
          </a>
        )}
        <div className={styles.fileActions}>
          {desktopDefault && canInlineOpen && (
            <a
              className="lantern-icon-btn compact"
              href={url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${item.name} in browser`}
              title="Open in browser"
            >
              <ExternalLink size={15} aria-hidden />
            </a>
          )}
          <a
            className="lantern-icon-btn compact"
            href={downloadHref}
            aria-label={`Download ${item.name}`}
            title="Download"
            download={item.name}
          >
            <Download size={16} aria-hidden />
          </a>
        </div>
      </div>
      {openError && (
        <div className={styles.fileError} role="alert">
          <span>{openError}</span>
          {canInlineOpen ? (
            <a
              className="lantern-btn small ghost"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              Open in browser
            </a>
          ) : (
            <a
              className="lantern-btn small ghost"
              href={downloadHref}
              download={item.name}
            >
              Download
            </a>
          )}
        </div>
      )}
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
  projectName,
  local,
  team: all,
  compact,
  topic,
  choose,
  visible,
  read,
  retract,
  plan,
  threads,
  reply,
  addPin,
  revise,
  reviewDraft,
  searching,
  closeSearch,
}: {
  threads?: {
    byMessage: ReadonlyMap<string, TeamThread>
    canStart: boolean
    open: (entry: ThreadEntry) => void
  }
  plan?: {
    open: (request?: PlanRequest, focusItem?: string) => void
    canAdd: boolean
    linked: ReadonlySet<string>
  }
  reply?: (message: TeamMessage) => void
  addPin?: (pin: ReviewPin, comment: string, subject: string) => void
  revise?: (version: ReviewVersion, subject: string) => void
  reviewDraft?: (subject: string) => { capture: boolean; pin: boolean }
  topic: string
  choose: (name: string) => void
  searching: boolean
  closeSearch: () => void
  project: string
  projectName?: string
  local: boolean
  team: Team
  compact?: boolean
  visible: boolean
  read: (ids: string[]) => Promise<void>
  retract?: (id: string) => void
}) {
  const discussion = useQuery({
    queryKey: ['team-topic', project, all.me, all.roomId, topic, all.revision],
    queryFn: () => teamHistory(project, all.roomId, false, undefined, topic),
    enabled: !!topic && !local && visible,
    retry: false,
    gcTime: 0,
    placeholderData: (previous, q) =>
      q?.queryKey[1] === project &&
      q.queryKey[2] === all.me &&
      q.queryKey[3] === all.roomId &&
      q.queryKey[4] === topic
        ? previous
        : undefined,
  })
  const team =
    topic && !local
      ? { ...all, ...(discussion.data ?? { messages: [], older: false }) }
      : all
  const [filter, setFilter] = useState('')
  const [sender, setSender] = useState('')
  const [category, setCategory] = useState<'all' | 'files' | 'mentions'>('all')
  const [away, setAway] = useState(false)
  const searchBox = useRef<HTMLInputElement>(null)
  const log = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (searching) searchBox.current?.focus()
    else {
      setFilter('')
      setSender('')
      setCategory('all')
    }
  }, [searching])
  const nearEnd = useRef(true)
  const initialized = useRef(false)
  const [failed, setFailed] = useState(false)
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null)
  // Keep the page boundary fixed only while reading older pages. If the
  // entire visible window rotated offline, start from the latest page again.
  const [scrollback, setScrollback] = useState<TeamMessage[]>([])
  const recent = useMemo(() => {
    const overlap = scrollback.findIndex(
      (message) => message.id === team.messages[0]?.id,
    )
    return overlap > 0
      ? [...scrollback.slice(0, overlap), ...team.messages]
      : team.messages
  }, [scrollback, team.messages])
  const first = recent[0]?.id
  const pages = useInfiniteQuery({
    queryKey: [
      'team-history',
      project,
      team.me,
      team.roomId,
      local,
      first,
      topic,
      team.retractions,
    ],
    queryFn: ({ pageParam }) =>
      teamHistory(project, team.roomId, local, pageParam, topic),
    initialPageParam: local ? undefined : first,
    getNextPageParam: (page) => (page.older ? page.messages[0]?.id : undefined),
    enabled: local,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  })
  const [acknowledged, setAcknowledged] = useState<Set<string>>(() => new Set())
  const { messages, olderCount } = useMemo(() => {
    const older =
      pages.data?.pages
        .slice()
        .reverse()
        .flatMap((page) => page.messages) ?? []
    const messages = (local ? older : [...older, ...recent]).map((message) => {
      const text = driveText(message.text, 'href')
      const subject = splitTopic(text)
      const review = readReviewText(subject.text)
      const target =
        message.author === team.me &&
        message.agentDelivery &&
        message.agentTarget
      return {
        ...message,
        byline: senderName(message, projectName),
        recipient: target
          ? [
              agentByline(target.agent, target.agentRole, projectName).label,
              target.host,
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined,
        senderKey: message.agent
          ? JSON.stringify([message.author, message.agent])
          : message.author,
        text,
        subject,
        review,
        hasDrive: driveLinks(review.prose).length > 0,
      }
    })
    return { messages, olderCount: older.length }
  }, [local, pages.data, recent, projectName, team.me])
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
  // Resolve signed aliases only through the viewer’s own room picker.
  // Archived and inaccessible agents keep their original bylines.
  const showNames = !!(
    visible &&
    !local &&
    team.canAskAgent &&
    messages.some((m) => m.agent || m.recipient)
  )
  const agents = useTeamAgents(project, team.roomId, showNames)
  const nicknames = useMemo(() => {
    const names = new Map<string, string | undefined>()
    if (showNames) {
      for (const { agent, id } of agents.data?.sessions ?? []) {
        if (agent)
          names.set(agent, names.has(agent) ? undefined : agentName(id))
      }
    }
    return names
  }, [showNames, agents.data])
  const reviews = useMemo(() => {
    const versions = new Map<string, SharedReview[]>()
    const notes = new Map<string, SharedPin[]>()
    for (const message of messages) {
      const subject = message.subject.topic
      const { version, pins, prose } = message.review
      if (version) {
        const key = JSON.stringify([subject, version.id])
        const list = versions.get(key) ?? []
        list.push({ post: message, version })
        versions.set(key, list)
      }
      if (pins.length) {
        const key = subject
        const list = notes.get(key) ?? []
        list.push(
          ...pins.map((pin) => ({ post: message, pin, comment: prose })),
        )
        notes.set(key, list)
      }
    }
    return { versions, notes }
  }, [messages])
  const query = filter.toLocaleLowerCase().trim()
  const agentSenders = new Map<string, string>()
  if (searching)
    for (const m of messages)
      if (m.agent) agentSenders.set(m.senderKey, m.byline)
  const filtered = searching && !!(query || sender || category !== 'all')
  const shown = filtered
    ? messages.filter((m) => {
        if (sender && sender !== m.senderKey) return false
        if (
          category === 'files' &&
          !(m.attachments.length || m.remoteFiles?.count || m.hasDrive)
        )
          return false
        if (category === 'mentions' && !m.notified) return false
        return (
          !query ||
          [
            m.byline,
            m.agent ?? '',
            m.recipient ?? '',
            m.text,
            ...m.attachments.map((file) => file.name),
          ].some((value) => value.toLocaleLowerCase().includes(query))
        )
      })
    : messages
  const position = useRef<number | null>(null)
  useLayoutEffect(() => {
    const view = log.current
    if (!view) return
    if (filtered) {
      position.current ??= view.scrollTop
      view.scrollTop = 0
    } else if (position.current !== null) {
      view.scrollTop = position.current
      position.current = null
    }
  }, [filtered])
  const hasEarlier = pages.data ? pages.hasNextPage : !local && team.older
  const latest = messages.at(-1)
  const latestId = latest?.id
  const latestMine = latest?.author === team.me && !latest.agent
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
    if (!view || !latestId || filtered) return
    if (view.closest('[inert]')) {
      nearEnd.current = false
      setAway(true)
      return
    }
    const firstUnread = view.querySelector<HTMLElement>('[data-unread]')
    if (!initialized.current && firstUnread) {
      view.scrollTop = firstUnread.offsetTop
    } else if (nearEnd.current || latestMine) {
      view.scrollTop = view.scrollHeight
    }
    initialized.current = true
  }, [latestId, latestMine, filtered])
  const unread = shown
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
        // The browser may have queued a callback before Plan covered chat.
        if (view.closest('[inert]')) return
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
              if (olderCount || topic)
                setAcknowledged((previous) => new Set([...previous, ...ids]))
            })
            .catch(() => setFailed(true))
      },
      { root: view },
    )
    for (const node of view.querySelectorAll('[data-unread]'))
      observer.observe(node)
    return () => observer.disconnect()
  }, [visible, read, unread, failed, olderCount, topic])

  const desktopOpen = Boolean(team.desktopOpen)
  const firstUnseen = shown.findIndex(
    (m) => m.unread && !acknowledged.has(m.id),
  )
  const [openingUnread] = useState(
    () => team.messages.find((m) => m.unread)?.id,
  )
  const marker =
    openingUnread &&
    !local &&
    !filtered &&
    shown.some((m) => m.id === openingUnread)
      ? openingUnread
      : shown[firstUnseen]?.id

  return (
    <>
      {searching && (
        <div className={styles.searchBar}>
          <div>
            <Search size={15} aria-hidden />
            <input
              type="search"
              data-team-search="true"
              ref={searchBox}
              aria-label="Search loaded messages"
              placeholder="Find a message or file"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  closeSearch()
                }
              }}
            />
            <button
              type="button"
              className="lantern-icon-btn"
              aria-label="Close search"
              onClick={closeSearch}
            >
              <X size={16} />
            </button>
          </div>
          <div>
            <select
              aria-label="Filter by sender"
              value={sender}
              onChange={(event) => setSender(event.target.value)}
            >
              <option value="">Everyone</option>
              {team.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
              {[...agentSenders].map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-pressed={category === 'files'}
              onClick={() =>
                setCategory(category === 'files' ? 'all' : 'files')
              }
            >
              Files
            </button>
            {!local && !team.canSend && (
              <TeamDrive project={project} team={all} />
            )}
            {!local && (
              <button
                type="button"
                aria-pressed={category === 'mentions'}
                onClick={() =>
                  setCategory(category === 'mentions' ? 'all' : 'mentions')
                }
              >
                Mentions
              </button>
            )}
            <small aria-live="polite">
              {filtered ? shown.length + ' of ' : ''}
              {messages.length} loaded
            </small>
          </div>
        </div>
      )}
      <div className={styles.logWrap}>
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
            setAway(!nearEnd.current)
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
          {topic && discussion.isError && (
            <button
              className="lantern-btn small"
              type="button"
              onClick={() => void discussion.refetch()}
            >
              Couldn’t load this discussion. Retry
            </button>
          )}
          {topic && discussion.isLoading && (
            <p className={styles.empty}>Loading discussion…</p>
          )}
          {!messages.length &&
            !(topic && (discussion.isError || discussion.isLoading)) &&
            !pages.isFetching &&
            !pages.isError && (
              <p className={styles.empty}>
                {topic
                  ? 'Start this discussion with a message. Everyone in the project can read it.'
                  : 'No messages yet. This chat is shared with the project team.'}
              </p>
            )}
          {filtered && !shown.length && (
            <p className={styles.empty}>No matches in the loaded messages.</p>
          )}
          {shown.map((message, index) => {
            const mine = message.author === team.me
            const { topic: subject } = message.subject
            const { prose: text, version, pins } = message.review
            const thread = threads?.byMessage.get(message.id)
            const exact = plan?.linked.has(message.id)
            const linked = plan && (exact || thread?.planIds[0])
            const openPlan = () =>
              typeof linked === 'string'
                ? plan?.open(undefined, linked)
                : plan?.open({ messageId: message.id, title: planTitle(text) })
            const versions =
              version &&
              reviews.versions.get(JSON.stringify([subject, version.id]))
            const review = versions?.find(({ post }) => post.id === message.id)
            const available = review ? reviewDraft?.(subject) : undefined
            const reviewedFiles = new Set(
              version?.captures.map(({ file }) => file),
            )
            const attachments = message.attachments.filter(
              ({ id }) => !reviewedFiles.has(id),
            )
            const remoteUrls = message.remoteFiles?.urls.filter(
              (href) =>
                ![...reviewedFiles].some((file) => href.endsWith(`/${file}`)),
            )
            const remoteFiles = message.remoteFiles &&
              remoteUrls && {
                count:
                  message.remoteFiles.count -
                  (message.remoteFiles.urls.length - remoteUrls.length),
                urls: remoteUrls,
              }
            const prev = shown[index - 1]
            const newDay = !prev || dayStamp(prev.at) !== dayStamp(message.at)
            const boundary = marker === message.id
            const joined =
              !filtered &&
              !newDay &&
              !boundary &&
              !message.agent &&
              !message.agentDelivery &&
              !prev?.agentDelivery &&
              message.author === prev?.author &&
              message.agent === prev.agent &&
              subject === prev.subject.topic &&
              message.at - prev.at < 5 * 60_000
            return (
              <div key={message.id}>
                {newDay && (
                  <div className={styles.dateLine}>
                    {teamDayLabel(message.at)}
                  </div>
                )}
                {boundary && <div className={styles.newLine}>New messages</div>}
                <article
                  data-grouped={joined}
                  aria-label={
                    message.agent ? `Agent, ${message.byline}` : message.name
                  }
                  data-unread={
                    message.unread && !acknowledged.has(message.id)
                      ? message.id
                      : undefined
                  }
                >
                  {message.agent ? (
                    <span
                      className={styles.avatar}
                      data-tone="agent"
                      aria-hidden="true"
                    >
                      <Bot size={21} />
                    </span>
                  ) : !joined ? (
                    <TeamAvatar
                      id={message.author}
                      name={message.name}
                      mine={mine}
                    />
                  ) : (
                    <span className={styles.groupTime}>
                      <SentAt at={message.at} />
                    </span>
                  )}
                  <div className={styles.messageBody}>
                    <header>
                      {message.agent ? (
                        <AgentAuthor
                          nickname={nicknames.get(message.agent)}
                          message={message}
                          projectName={projectName}
                        />
                      ) : (
                        !joined && (
                          <strong data-mine={mine}>
                            {message.name}
                            {mine ? ' · You' : ''}
                          </strong>
                        )
                      )}
                      {!joined && <SentAt at={message.at} />}
                      {!joined && subject && !topic && !local && (
                        <button
                          type="button"
                          className={styles.subject}
                          onClick={() => choose(subject)}
                        >
                          #{subject}
                        </button>
                      )}
                      {mine &&
                        (!joined ||
                          message.agentDelivery ||
                          message.state !== prev?.state ||
                          message.state === 'saved') && (
                          <small>{delivery[message.state]}</small>
                        )}
                      {message.notified && <b>Mentioned you</b>}
                    </header>
                    {mine && message.agentDelivery && (
                      <AgentDelivery
                        message={message}
                        nickname={
                          message.recipient && message.agentTarget
                            ? nicknames.get(message.agentTarget.agent)
                            : undefined
                        }
                        recipient={message.recipient}
                      />
                    )}
                    {text && <MessageText text={text} />}
                    {review && versions && (
                      <TeamReviewCard
                        project={project}
                        review={review}
                        versions={versions}
                        notes={reviews.notes.get(subject) ?? []}
                        revise={
                          available?.capture && revise
                            ? (next) => revise(next, subject)
                            : undefined
                        }
                        addPin={
                          available?.pin && addPin
                            ? (point, comment) =>
                                addPin(point, comment, subject)
                            : undefined
                        }
                      />
                    )}
                    {pins.length > 0 && (
                      <small>
                        Review pin ·{' '}
                        {pins
                          .map(
                            ({ slot, x, y }) =>
                              `Capture ${slot ? 'B' : 'A'}, ${x}% across, ${y}% down`,
                          )
                          .join(' · ')}
                      </small>
                    )}
                    {message.hasDrive && <small>Drive access required</small>}
                    {mine && message.mentions?.length > 0 && (
                      <small>
                        Notified{' '}
                        {team.members
                          .filter((m) => message.mentions.includes(m.id))
                          .map((m) => m.name)
                          .join(', ')}
                      </small>
                    )}
                    {team.remote && attachments.length > 0 && (
                      <small>Files on this hub only</small>
                    )}
                    {attachments.map((item) => (
                      <FileTile
                        key={item.id}
                        item={item}
                        project={project}
                        desktopOpen={desktopOpen}
                        onPreview={setLightbox}
                      />
                    ))}
                    {remoteFiles && remoteFiles.count > 0 && (
                      <RemoteFiles files={remoteFiles} />
                    )}
                    {threads && (thread || threads.canStart) && (
                      <button
                        type="button"
                        className={styles.planLink}
                        data-start={!thread}
                        onClick={() =>
                          threads.open(
                            thread
                              ? { action: 'thread', id: thread.id }
                              : { action: 'start', message },
                          )
                        }
                      >
                        <MessagesSquare size={15} aria-hidden />
                        {!thread
                          ? 'Start thread'
                          : thread.settled
                            ? 'Settled thread'
                            : thread.replies.length
                              ? replyCount(thread.replies.length) + ' in thread'
                              : 'View thread'}
                        {thread?.id === message.id &&
                          !!thread.revisions?.length &&
                          ' · Edited'}
                      </button>
                    )}
                    {linked && (
                      <button
                        type="button"
                        className={styles.planLink}
                        onClick={openPlan}
                      >
                        <ClipboardList size={15} aria-hidden /> View in plan
                      </button>
                    )}
                  </div>
                  <MessageActions
                    message={message}
                    sender={message.byline}
                    retract={
                      mine &&
                      !local &&
                      team.canSend &&
                      message.canRetract &&
                      retract
                        ? () => retract(message.id)
                        : undefined
                    }
                    reply={reply}
                    compact={compact}
                    addToPlan={plan?.canAdd && !linked ? openPlan : undefined}
                    project={local ? undefined : project}
                  />
                </article>
              </div>
            )
          })}
        </div>
        {away && !filtered && (
          <button
            className={styles.jump}
            type="button"
            onClick={() => {
              const view = log.current
              if (view) {
                view.scrollTop = view.scrollHeight
                nearEnd.current = true
                setAway(false)
              }
            }}
          >
            <ArrowDown size={14} aria-hidden />
            Latest messages
          </button>
        )}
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
      {lightbox && (
        <TeamImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
      )}
    </>
  )
}

'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ArrowUpRight, FolderOpen, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { type Team, teamHistory } from '@/lib/api/project-team'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { senderName } from './TeamConversation'
import styles from './TeamDrive.module.css'
import { driveLink, driveLinks, validDriveName } from './TeamDriveLinks'
import panel from './TeamReview.module.css'

interface Props {
  project: string
  team: Team
  add?: (text: string) => void
  focusComposer?: () => void
  disabled?: boolean
}

function messageLinks(messages: Team['messages']) {
  return messages
    .slice()
    .reverse()
    .flatMap((message) =>
      driveLinks(message.text).map((link) => ({
        ...link,
        author: senderName(message),
      })),
    )
}

function uniqueLinks(links: ReturnType<typeof messageLinks>) {
  const seen = new Set<string>()
  return links.filter(({ id }) => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function Library({ project, team, add }: Props) {
  const [raw, setRaw] = useState('')
  const [name, setName] = useState('')
  const hint = useId()
  const { roomId } = team
  const folder = useQuery({
    queryKey: ['team-drive', project, roomId],
    queryFn: async ({ signal }) => {
      const data = await apiFetch<{ folderId: string | null }>(
        `/api/projects/${encodeURIComponent(project)}/team/drive?${new URLSearchParams({ roomId })}`,
        { signal, cache: 'no-store' },
      )
      const id = data?.folderId
      if (id === null) return null
      const href = `https://drive.google.com/drive/folders/${id}`
      if (typeof id !== 'string' || driveLink(href)?.id !== id)
        throw new Error('Invalid project folder')
      return href
    },
    retry: false,
    gcTime: 0,
  })
  // Keep links that slide off the live window while the library is open.
  // The component and its history are both scoped to this room and project.
  const [live, setLive] = useState<ReturnType<typeof messageLinks>>([])
  const retractions = useRef(team.retractions)
  useEffect(() => {
    const incoming = messageLinks(team.messages)
    if (retractions.current !== team.retractions) {
      retractions.current = team.retractions
      setLive(uniqueLinks(incoming))
      return
    }
    if (!incoming.length) return
    setLive((previous) => {
      const next = uniqueLinks([...incoming, ...previous])
      return next.length === previous.length &&
        next.every(
          (link, i) =>
            link.href === previous[i].href &&
            link.name === previous[i].name &&
            link.author === previous[i].author,
        )
        ? previous
        : next
    })
  }, [team.messages, team.retractions])
  const history = useInfiniteQuery({
    queryKey: ['team-drive-history', project, roomId, team.retractions],
    initialPageParam: team.messages[0]?.id,
    queryFn: ({ pageParam }) => teamHistory(project, roomId, false, pageParam),
    getNextPageParam: (page) => (page.older ? page.messages[0]?.id : undefined),
    enabled: false,
    retry: false,
    gcTime: 0,
  })
  const recent = useMemo(
    () =>
      uniqueLinks([
        ...live,
        ...(history.data?.pages.flatMap((page) =>
          messageLinks(page.messages),
        ) ?? []),
      ]),
    [live, history.data],
  )
  const denied = [folder.error, history.error].some(
    (error) =>
      error instanceof ApiError && [401, 403, 409].includes(error.status),
  )
  if (denied)
    return (
      <p className={panel.error} role="alert">
        This chat changed or you lost access. Reopen Team to check the current
        project.
      </p>
    )
  const link = driveLink(raw)
  const invalid = !!raw.trim() && !link
  const label = name.trim()
  const invalidName = !validDriveName(label)
  const solo = team.members.length === 1
  const accessNote = solo
    ? 'Use your own Google account. Adding a link here leaves Drive sharing unchanged.'
    : 'Share directly with your teammates in Drive. Adding a link here doesn’t change access.'
  return (
    <>
      {folder.isPending ? (
        <p className={panel.note} role="status">
          Loading project folder…
        </p>
      ) : folder.isError ? (
        <div className={panel.notice}>
          <span role="status">Couldn’t load the project folder.</span>
          <button
            className="lantern-btn small"
            type="button"
            onClick={() => void folder.refetch()}
          >
            Retry
          </button>
        </div>
      ) : (
        <div>
          <a
            className={styles.open}
            href={folder.data ?? 'https://drive.google.com/drive/my-drive'}
            target="_blank"
            rel="noopener noreferrer"
          >
            <FolderOpen size={16} aria-hidden />
            {folder.data ? 'Open project folder' : 'Open your Drive'}
            <ArrowUpRight size={15} aria-hidden />
          </a>
          <p className={panel.note}>
            {!folder.data && 'No project folder is set. '}
            {add
              ? 'Upload large files in Drive, then copy the link here.'
              : 'Your Google account needs access in Drive.'}
          </p>
        </div>
      )}
      {add && (
        <div className={panel.fields}>
          <label>
            Google Drive link
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              value={raw}
              aria-describedby={hint}
              aria-invalid={invalid}
              placeholder="Paste a file or folder link"
              onChange={(event) => setRaw(event.target.value)}
            />
          </label>
          <p id={hint} className={invalid ? panel.error : panel.note}>
            {invalid
              ? /resourcekey/i.test(raw)
                ? 'This link needs a resource key. Share the file directly in Drive, then use its address without the key.'
                : 'Use a Google Drive, Docs, Sheets or Slides link without private parameters.'
              : accessNote}
          </p>
          {link && (
            <>
              <label>
                Name (optional)
                <input
                  type="text"
                  value={name}
                  aria-invalid={invalidName}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              {invalidName && (
                <span className={panel.error}>Use a plain file name.</span>
              )}
              <div className={styles.row}>
                <a
                  className={styles.open}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open {link.kind} <ArrowUpRight size={14} aria-hidden />
                </a>
                <button
                  className="lantern-btn primary small"
                  type="button"
                  disabled={invalidName}
                  onClick={() =>
                    add(label ? `${label} — ${link.href}` : link.href)
                  }
                >
                  Add to draft
                </button>
              </div>
            </>
          )}
        </div>
      )}
      <section>
        <h3 className="lantern-sec">
          {solo ? 'In this project' : 'Shared in this chat'}
        </h3>
        {!recent.length && (
          <p className={panel.note}>No Drive links in the loaded messages.</p>
        )}
        {recent.map((item) => {
          const title = item.name || `${item.kind} · …${item.id.slice(-8)}`
          return (
            <div key={item.id} className={styles.row}>
              <a
                className={styles.open}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>
                  {title} <ArrowUpRight size={13} aria-hidden />
                </span>
                <small>
                  {item.name && `${item.kind} · `}From {item.author}
                </small>
              </a>
              {add && (
                <button
                  className="lantern-btn small"
                  type="button"
                  aria-label={`Attach ${title}`}
                  onClick={() =>
                    add(item.name ? `${item.name} — ${item.href}` : item.href)
                  }
                >
                  Attach
                </button>
              )}
            </div>
          )
        })}
        {(history.data ? history.hasNextPage : team.older) && (
          <button
            type="button"
            className="lantern-btn small ghost"
            disabled={history.isFetching}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetching
              ? 'Loading…'
              : history.isError
                ? 'Retry earlier messages'
                : 'Check earlier messages'}
          </button>
        )}
      </section>
    </>
  )
}

export function TeamDrive({
  project,
  team,
  add,
  disabled,
  focusComposer,
}: Props) {
  const [open, setOpen] = useState(false)
  const added = useRef(false)
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={`lantern-btn small ghost ${panel.trigger}`}
          disabled={disabled}
          title="Browse Google Drive links"
        >
          <FolderOpen size={16} aria-hidden /> Drive
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={panel.overlay} />
        <Dialog.Content
          className={panel.panel}
          aria-describedby={undefined}
          onPaste={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            if (added.current) {
              added.current = false
              if (focusComposer) {
                event.preventDefault()
                focusComposer()
              }
            }
          }}
        >
          <header className={panel.header}>
            <Dialog.Title>Google Drive</Dialog.Title>
            <Dialog.Close
              className="lantern-icon-btn"
              aria-label="Close Google Drive"
            >
              <X size={17} aria-hidden />
            </Dialog.Close>
          </header>
          <Library
            key={JSON.stringify([project, team.roomId])}
            project={project}
            team={team}
            add={
              add &&
              ((text) => {
                added.current = true
                setOpen(false)
                add(text)
              })
            }
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

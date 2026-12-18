'use client'

import { useQuery } from '@tanstack/react-query'
import {
  AtSign,
  Bot,
  FileText,
  ListOrdered,
  Paperclip,
  Reply,
  Send,
  X,
} from 'lucide-react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  type Team,
  type TeamAction,
  type TeamAgentTarget,
  type TeamFile,
  type TeamMember,
  type TeamMessage,
  teamAgents,
  uploadTeamFile,
} from '@/lib/api/project-team'
import { ApiError } from '@/lib/api-fetch'
import { toolName } from '@/lib/history'
import styles from './TeamComposer.module.css'
import { agentByline, senderName } from './TeamConversation'
import { TeamDrive } from './TeamDrive'
import { driveText, hasPrivateDriveLink } from './TeamDriveLinks'
import { type LightboxImage, TeamImageLightbox } from './TeamImageLightbox'
import {
  type CaptureDraft,
  type ReviewPin,
  reviewComment,
  reviewMessage,
} from './TeamReviewData'
import {
  extractClipboardFiles,
  formatFileSize,
  isPreviewableImageType,
  validateIncomingFiles,
} from './team-clipboard'

import {
  nextNumberedItem,
  numberedDraft,
  numberedMessage,
} from './team-numbered-list'

interface PendingFile {
  key: string
  file: File
  uploaded?: TeamFile
}
export interface TeamDraft {
  numbered?: boolean
  text: string
  files: PendingFile[]
  notify: string[]
  agent?: TeamAgentTarget
  review?: CaptureDraft
  reviewPin?: ReviewPin
  attempt?: string
  attemptPrefix?: string
  sending?: boolean
  error?: string
}
export interface TeamComposerHandle {
  addFiles: (files: readonly File[]) => void
  focus: () => void
}
export const emptyDraft: TeamDraft = { text: '', files: [], notify: [] }

const MAX_MESSAGE_LENGTH = 4000
const MAX_QUOTE_LENGTH = 170

// Two small uploads can overlap. Stop taking work after a failure, but wait
// for the other upload so its ID survives a retry in the same room and order.
async function uploadFiles(
  project: string,
  roomId: string,
  files: PendingFile[],
  progress: () => void,
) {
  const attachments: string[] = []
  const pending = files.entries()
  let failed = false
  async function upload() {
    for (const [index, entry] of pending) {
      if (failed) return
      try {
        const uploaded =
          entry.uploaded ?? (await uploadTeamFile(project, entry.file, roomId))
        attachments[index] = uploaded.id
        if (!entry.uploaded) {
          files[index] = { ...entry, uploaded }
          progress()
        }
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const results = await Promise.allSettled([upload(), upload()])
  for (const result of results)
    if (result.status === 'rejected') throw result.reason
  return attachments
}

interface Mention {
  start: number
  end: number
  query: string
}

function mentionAt(value: string, start: number, end: number): Mention | null {
  if (start !== end) return null
  const at = value.lastIndexOf('@', start - 1)
  if (at < 0 || at === start || (at > 0 && !/[\s([{“"‘']/.test(value[at - 1])))
    return null
  const query = value.slice(at + 1, start)
  if (!/^[\p{L}\p{M}\p{N}_. '’-]*$/u.test(query)) return null
  const suffix =
    query && !query.endsWith(' ')
      ? value.slice(end).match(/^[\p{L}\p{M}\p{N}_'’-]*/u)?.[0]
      : ''
  return { start: at, end: end + (suffix?.length ?? 0), query }
}

function oneLine(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function truncate(text: string, limit: number) {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`
}

function quoteReply(message: TeamMessage, projectName?: string) {
  const name = truncate(
    oneLine(senderName(message, projectName)) || 'Teammate',
    MAX_QUOTE_LENGTH - '> : …'.length,
  )
  const source =
    oneLine(message.text) ||
    oneLine(message.attachments[0]?.name ?? '') ||
    'Attachment'
  const prefix = `> ${name}: `
  const excerpt = truncate(source, MAX_QUOTE_LENGTH - prefix.length)
  return { name, excerpt, line: prefix + excerpt }
}

function PendingThumbnail({
  file,
  onPreview,
}: {
  file: File
  onPreview: (image: LightboxImage) => void
}) {
  const [url, setUrl] = useState<string>()
  const previewable = isPreviewableImageType(file.type)
  useEffect(() => {
    if (!previewable || !URL.createObjectURL) return
    const source = URL.createObjectURL(file)
    setUrl(source)
    return () => URL.revokeObjectURL(source)
  }, [file, previewable])

  if (!url) return <FileText size={16} aria-hidden />
  return (
    <button
      type="button"
      className={styles.pendingThumb}
      aria-label={`Preview ${file.name}`}
      title={`Preview ${file.name}`}
      onClick={() =>
        onPreview({
          name: file.name,
          src: url,
          size: file.size,
        })
      }
    >
      {/* biome-ignore lint/performance/noImgElement: local object URL preview */}
      <img src={url} alt={file.name} />
    </button>
  )
}

export function AgentPicker({
  project,
  roomId,
  select,
  context,
  agent,
  locked,
  choose,
  onReady,
}: {
  project: string
  roomId: string
  select?: RefObject<HTMLSelectElement | null>
  context?: string
  agent?: TeamAgentTarget
  locked: boolean
  choose: (target: TeamAgentTarget | undefined) => void
  onReady: (ready: boolean) => void
}) {
  const query = useQuery({
    queryKey: ['team-agents', project, roomId],
    queryFn: ({ signal }) => teamAgents(project, roomId, signal),
    retry: false,
  })
  const choices = query.data
  const contextId = useId()
  const selected =
    agent?.kind === 'session'
      ? choices?.sessions.find(
          (session) =>
            session.id === agent.id &&
            session.generation === agent.generation &&
            session.host === agent.host,
        )
      : undefined
  const empty =
    choices &&
    !choices.sessions.length &&
    !choices.canStart &&
    !choices.startOn?.length
  const value =
    agent?.kind === 'session'
      ? agent.id
      : agent?.host
        ? 'fresh:' + agent.host
        : (agent?.kind ?? 'pending')
  const toolsOn = (host?: string) =>
    choices?.launchTools?.find((source) => source.host === host)?.tools
  const start = (host?: string) => {
    const tool = toolsOn(host)?.[0]
    choose({ kind: 'fresh', ...(host && { host }), ...(tool && { tool }) })
  }
  const tools = agent?.kind === 'fresh' ? toolsOn(agent.host) : undefined
  const unavailable =
    choices &&
    agent &&
    (agent.kind === 'session'
      ? !selected
      : (agent.tool && !tools?.includes(agent.tool)) ||
        (agent.host
          ? !choices.startOn?.includes(agent.host)
          : !choices.canStart))
  const ready = !!agent && !!choices && !unavailable && !query.isError
  useEffect(() => {
    onReady(ready)
  }, [onReady, ready])
  return (
    <fieldset className={styles.picker} disabled={locked}>
      <legend>Ask a project agent</legend>
      {query.isError && (
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => void query.refetch()}
        >
          Retry loading agents
        </button>
      )}
      {query.isPending && <span role="status">Reading project agents…</span>}
      {choices && (
        <button
          type="button"
          className="lantern-btn small"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh agents
        </button>
      )}
      <label>
        Agent
        <select
          ref={select}
          aria-describedby={contextId}
          value={unavailable ? 'unavailable' : value}
          onChange={(event) => {
            const value = event.target.value
            const session = choices?.sessions.find(({ id }) => id === value)
            const host = choices?.startOn?.find(
              (host) => 'fresh:' + host === value,
            )
            if (session)
              choose({
                kind: 'session',
                id: session.id,
                generation: session.generation,
                ...(session.host && { host: session.host }),
              })
            else if (host) start(host)
            else if (value === 'fresh' && choices?.canStart) start()
            else if (value === '') choose(undefined)
          }}
        >
          <option value="pending" disabled>
            Choose an agent…
          </option>
          {unavailable && (
            <option value="unavailable" disabled>
              Selection unavailable
            </option>
          )}
          {choices?.sessions.map(
            ({ id, name, agent, agentRole, host, requestOnly }) => (
              <option key={id} value={id}>
                {host && host + ' · '}
                {agent && `${agentByline(agent, agentRole).label} — `}
                {name}
                {requestOnly && ' · Request only'}
              </option>
            ),
          )}
          {choices?.canStart && (
            <option value="fresh">
              Start a new agent{choices.localHost && ' on ' + choices.localHost}
            </option>
          )}
          {choices?.startOn?.map((host) => (
            <option key={host} value={'fresh:' + host}>
              Start a new agent on {host}
            </option>
          ))}
          {!context && <option value="">Team only</option>}
        </select>
      </label>
      {agent?.kind === 'fresh' && tools && !unavailable && (
        <label>
          Tool
          <select
            value={agent.tool ?? tools[0]}
            onChange={(event) => choose({ ...agent, tool: event.target.value })}
          >
            {tools.map((tool) => (
              <option key={tool} value={tool}>
                {toolName(tool)}
              </option>
            ))}
          </select>
        </label>
      )}
      <small id={contextId}>
        {empty
          ? 'No project agents or machines are available. Refresh when a machine connects.'
          : unavailable
            ? 'Choose another agent. Your request won’t move to a different machine.'
            : (context ??
              'Includes recent posts. The agent can search earlier messages in this discussion.')}
        {selected?.requestOnly &&
          ' The coordinator receives a Team request. Your session access stays the same.'}
      </small>
    </fieldset>
  )
}

export function TeamComposer({
  project,
  projectName,
  team,
  draft,
  save,
  send,
  composerRef,
  reply,
  onCancelReply,
  topic,
}: {
  project: string
  projectName?: string
  team: Team
  draft: TeamDraft
  save: (draft: TeamDraft) => void
  send: (
    body: Extract<TeamAction, { action: 'send' | 'ask-agent' }>,
  ) => Promise<void>
  composerRef?: RefObject<TeamComposerHandle | null>
  reply?: TeamMessage | null
  onCancelReply?: () => void
  topic?: string
}) {
  const [mention, setMention] = useState<Mention | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [choosingAgent, setChoosingAgent] = useState(false)
  const [agentReady, setAgentReady] = useState(false)
  const [optionIndex, setOptionIndex] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState<LightboxImage | null>(null)
  const dragDepth = useRef(0)
  const pick = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLFieldSetElement>(null)
  const agentSelect = useRef<HTMLSelectElement>(null)
  const focusAgent = useRef(false)
  const nextCaret = useRef<number | null>(null)
  const submitting = useRef(false)
  const listId = useId()
  const pickerId = useId()
  const hintId = useId()
  const replyId = useId()
  const people = team.members.filter((m) => m.id !== team.me)
  const recipients = people.filter(({ id }) => draft.notify.includes(id))
  const notify = recipients.map(({ id }) => id)
  const query = mention?.query.trim().toLowerCase() ?? ''
  const suggesting = team.canSend && !draft.sending && mention
  const offerAgent = suggesting && team.canAskAgent && 'agent'.startsWith(query)
  const suggestions: (TeamMember | 'agent')[] = suggesting
    ? people.filter(
        ({ name, id }) =>
          name.toLowerCase().includes(query) ||
          id.toLowerCase().includes(query),
      )
    : []
  if (offerAgent) suggestions.unshift('agent')
  const activeIndex = Math.min(optionIndex, suggestions.length - 1)
  const activeOptionId =
    activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined
  const quoted = reply ? quoteReply(reply, projectName) : undefined
  const prefix =
    (topic ? `[#${topic}]\n` : '') + (quoted ? `${quoted.line}\n\n` : '')
  const maxTextLength = Math.max(0, MAX_MESSAGE_LENGTH - prefix.length)
  const text = draft.numbered ? numberedMessage(draft.text) : draft.text.trim()
  const review = draft.review
  const reviewFiles = new Set(review?.captures.map(({ key }) => key))
  const messageWire = (ids: string[] = []) => {
    const body = [
      text,
      draft.reviewPin && reviewComment(draft.reviewPin),
      review &&
        reviewMessage(
          review,
          new Map(draft.files.map(({ key }, i) => [key, ids[i]])),
        ),
    ]
      .filter(Boolean)
      .join('\n\n')
    return driveText(prefix + body, 'wire')
  }
  const wire = messageWire()
  const privateLink = hasPrivateDriveLink(wire)
  const textTooLong = wire.length > MAX_MESSAGE_LENGTH
  const uploaded = draft.files.filter((entry) => entry.uploaded).length
  const locked = draft.sending || !team.canSend
  const agent = team.canAskAgent ? draft.agent : undefined
  const showAgentPicker = !!team.canAskAgent && (choosingAgent || !!agent)
  const agentUnavailable = !!draft.agent && !agent
  const edit = useCallback(
    (patch: Partial<TeamDraft>) =>
      save({
        ...draft,
        attempt: undefined,
        attemptPrefix: undefined,
        error: undefined,
        ...patch,
      }),
    [draft, save],
  )
  const add = useCallback(
    (incoming: readonly File[] | FileList) => {
      if (locked) return
      const checked = validateIncomingFiles(
        draft.files.length,
        incoming,
        team.maxFileBytes,
      )
      if (!checked.ok) {
        const large = Array.from(incoming).some(
          (file) => team.maxFileBytes && file.size > team.maxFileBytes,
        )
        save({
          ...draft,
          error: large
            ? checked.error + ' Use Drive for larger files.'
            : checked.error,
        })
        return
      }
      if (!checked.files.length) return
      edit({
        files: [
          ...draft.files,
          ...checked.files.map((file) => ({
            file,
            key: crypto.randomUUID(),
          })),
        ],
      })
    },
    [draft, edit, locked, save, team.maxFileBytes],
  )

  useEffect(() => {
    if (reply?.id) input.current?.focus()
  }, [reply?.id])

  useEffect(() => {
    if (choosing) picker.current?.querySelector('input')?.focus()
  }, [choosing])

  useLayoutEffect(() => {
    if (focusAgent.current) {
      focusAgent.current = false
      agentSelect.current?.focus()
    }
    if (nextCaret.current === null) return
    const caret = nextCaret.current
    nextCaret.current = null
    input.current?.focus()
    input.current?.setSelectionRange(caret, caret)
  })

  useEffect(() => {
    if (activeOptionId)
      document
        .getElementById(activeOptionId)
        ?.scrollIntoView?.({ block: 'nearest' })
  }, [activeOptionId])

  function writeList(result: { text: string; caret: number }) {
    setMention(null)
    nextCaret.current = result.caret
    edit({ numbered: true, text: result.text })
  }

  function trackMention(field: HTMLTextAreaElement) {
    setChoosing(false)
    setMention(mentionAt(field.value, field.selectionStart, field.selectionEnd))
    setOptionIndex(0)
  }

  function selectMention(person: TeamMember | 'agent', keepTyping = false) {
    if (!mention || locked) return
    const rest = draft.text.slice(mention.end)
    if (person === 'agent') {
      if (!offerAgent) return
      if (keepTyping) nextCaret.current = mention.start
      else focusAgent.current = true
      edit({ text: draft.text.slice(0, mention.start) + rest })
      setMention(null)
      setChoosingAgent(true)
      return
    }
    const name = oneLine(person.name) || person.id
    const marker = `@${name}${/^\s/.test(rest) ? '' : ' '}`
    const text = draft.text.slice(0, mention.start) + marker + rest
    if (text.length > maxTextLength) {
      save({ ...draft, error: 'Shorten your message to add this mention.' })
      setMention(null)
      return
    }
    nextCaret.current = mention.start + marker.length
    if (text === draft.text) {
      input.current?.setSelectionRange(nextCaret.current, nextCaret.current)
      nextCaret.current = null
    }
    edit({
      text,
      notify: notify.includes(person.id) ? notify : [...notify, person.id],
    })
    setMention(null)
  }

  useImperativeHandle(
    composerRef,
    () => ({
      addFiles: (files) => add(files),
      focus: () => input.current?.focus(),
    }),
    [add],
  )

  const ready =
    !locked &&
    (!showAgentPicker || (!!agent && agentReady)) &&
    !agentUnavailable &&
    !privateLink &&
    !textTooLong &&
    (text.length > 0 || draft.files.length > 0)
  const submit = async () => {
    if (!ready || submitting.current) return
    submitting.current = true
    setMention(null)
    const attempt =
      ((draft.attemptPrefix ?? '') === prefix && draft.attempt) ||
      crypto.randomUUID()
    const sending = {
      ...draft,
      sending: true,
      error: undefined,
      attempt,
      attemptPrefix: prefix,
    }
    save(sending)
    const files = draft.files.slice()
    try {
      const attachments = files.length
        ? await uploadFiles(project, team.roomId, files, () =>
            save({ ...sending, files: files.slice() }),
          )
        : []
      await send({
        ...(agent
          ? {
              action: 'ask-agent' as const,
              target: agent,
              ...(reply ? { context: reply.id } : {}),
            }
          : { action: 'send' as const }),
        roomId: team.roomId,
        id: attempt,
        text: messageWire(attachments),
        attachments,
        notify,
      })
      save(emptyDraft)
      setChoosing(false)
      setChoosingAgent(false)
      if (reply) onCancelReply?.()
      setPreview(null)
      input.current?.focus()
    } catch (error) {
      save({
        ...draft,
        files,
        attempt,
        attemptPrefix: prefix,
        error:
          error instanceof ApiError
            ? error.message
            : 'Couldn’t send. Your draft is still here. Try again.',
      })
    } finally {
      submitting.current = false
    }
  }
  return (
    <>
      <form
        className={styles.compose}
        data-dragging={dragging}
        aria-busy={draft.sending || undefined}
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
        onDragEnter={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            dragDepth.current += 1
            setDragging(true)
          }
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setDragging(false)
        }}
        onDrop={(event) => {
          dragDepth.current = 0
          setDragging(false)
          if (event.dataTransfer.files.length) {
            event.preventDefault()
            event.stopPropagation()
            add(event.dataTransfer.files)
          }
        }}
      >
        {quoted && (
          <div className={styles.reply} id={replyId}>
            <Reply size={16} aria-hidden />
            <span>
              <strong data-agent={!!reply?.agent}>
                Replying to {quoted.name}
              </strong>
              <small>{quoted.excerpt}</small>
            </span>
            {onCancelReply && (
              <button
                type="button"
                aria-label="Cancel reply"
                title="Cancel reply"
                className="lantern-icon-btn compact"
                disabled={locked}
                onClick={() => {
                  onCancelReply()
                  input.current?.focus()
                }}
              >
                <X size={15} aria-hidden />
              </button>
            )}
          </div>
        )}
        {draft.reviewPin && (
          <div className={styles.reply}>
            <span>
              <strong>Review comment</strong>
              <small>
                Capture {draft.reviewPin.slot === 0 ? 'A' : 'B'} ·{' '}
                {draft.reviewPin.x}% across, {draft.reviewPin.y}% down
              </small>
            </span>
            <button
              type="button"
              aria-label="Remove review pin"
              className="lantern-icon-btn compact"
              disabled={locked}
              onClick={() => edit({ reviewPin: undefined })}
            >
              <X size={15} aria-hidden />
            </button>
          </div>
        )}
        {showAgentPicker && (
          <AgentPicker
            project={project}
            roomId={team.roomId}
            select={agentSelect}
            onReady={setAgentReady}
            agent={agent}
            locked={!!locked}
            choose={(target) => {
              edit({ agent: target })
              setChoosingAgent(false)
              if (!target) input.current?.focus()
            }}
          />
        )}
        {agentUnavailable && (
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => edit({ agent: undefined })}
          >
            Agent access changed. Remove the agent from this draft.
          </button>
        )}
        {review && (
          <div className={styles.reply}>
            <span>
              <strong>Design review</strong>
              <small>
                {review.captures.map(({ name }) => name).join(' and ')} ·{' '}
                {review.width} × {review.height} CSS px
              </small>
            </span>
            <button
              type="button"
              aria-label="Remove design review"
              className="lantern-icon-btn compact"
              disabled={locked}
              onClick={() =>
                edit({
                  review: undefined,
                  files: draft.files.filter(({ key }) => !reviewFiles.has(key)),
                })
              }
            >
              <X size={15} aria-hidden />
            </button>
          </div>
        )}
        {draft.files.length > 0 && (
          <ul aria-label="Attached files" className={styles.pending}>
            {draft.files.map(({ file, key, uploaded }, i) => (
              <li key={key}>
                <PendingThumbnail file={file} onPreview={setPreview} />
                <div className={styles.pendingInfo}>
                  <span title={file.name}>{file.name}</span>
                  <small>
                    {uploaded ? 'On this hub' : formatFileSize(file.size)}
                  </small>
                </div>
                {!reviewFiles.has(key) && (
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    className="lantern-icon-btn compact"
                    disabled={locked}
                    onClick={() =>
                      edit({ files: draft.files.filter((_, j) => i !== j) })
                    }
                  >
                    <X size={14} aria-hidden />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {recipients.length > 0 && (
          <div className={styles.notifications}>
            <span>Notify</span>
            <ul aria-label="People to notify">
              {recipients.map(({ id, name }) => (
                <li key={id}>
                  <span title={name}>{name}</span>
                  <button
                    type="button"
                    className="lantern-icon-btn compact"
                    aria-label={`Remove notification for ${name}`}
                    title={`Remove notification for ${name}`}
                    disabled={locked}
                    onClick={() => {
                      edit({
                        notify: notify.filter((recipient) => recipient !== id),
                      })
                      input.current?.focus()
                    }}
                  >
                    <X size={13} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {choosing && people.length > 0 && (
          <fieldset
            className={styles.picker}
            id={pickerId}
            ref={picker}
            disabled={locked}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              setChoosing(false)
              input.current?.focus()
            }}
          >
            <legend>Notify people in this room</legend>
            {people.map(({ id, name }) => (
              <label key={id}>
                <input
                  type="checkbox"
                  data-team-mention-open="true"
                  checked={notify.includes(id)}
                  onChange={(event) =>
                    edit({
                      notify: event.target.checked
                        ? [...notify, id]
                        : notify.filter((recipient) => recipient !== id),
                    })
                  }
                />
                {name}
              </label>
            ))}
          </fieldset>
        )}
        {suggestions.length > 0 && (
          <div className={styles.suggestions}>
            <span id={`${listId}-label`}>
              {offerAgent
                ? 'Ask an agent or notify someone'
                : 'Choose someone to notify'}
            </span>
            <div role="listbox" id={listId} aria-labelledby={`${listId}-label`}>
              {suggestions.map((person, index) => (
                <button
                  key={person === 'agent' ? 'agent' : `person-${person.id}`}
                  type="button"
                  role="option"
                  id={`${listId}-${index}`}
                  aria-selected={index === activeIndex}
                  tabIndex={-1}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectMention(person)}
                >
                  {person === 'agent' ? (
                    <>
                      <Bot size={15} aria-hidden />
                      <span>@agent</span>
                      <small>Choose a project agent</small>
                    </>
                  ) : (
                    <>
                      <AtSign size={15} aria-hidden />
                      <span>{person.name}</span>
                      {notify.includes(person.id) && <small>Selected</small>}
                    </>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
        {(draft.error || privateLink || textTooLong) && (
          <p className={styles.error} role="alert">
            {draft.error ??
              (privateLink
                ? 'Share the item directly in Drive and remove private parameters from the link.'
                : `Shorten your message by ${(wire.length - MAX_MESSAGE_LENGTH).toLocaleString()} characters.`)}
          </p>
        )}
        <div className={styles.editor}>
          <textarea
            ref={input}
            rows={
              draft.numbered
                ? Math.min(6, Math.max(3, draft.text.split('\n').length))
                : 2
            }
            maxLength={maxTextLength}
            aria-label="Message the team"
            aria-describedby={reply ? `${replyId} ${hintId}` : hintId}
            aria-autocomplete={
              people.length > 0 || team.canAskAgent ? 'list' : undefined
            }
            aria-controls={activeIndex >= 0 ? listId : undefined}
            aria-activedescendant={activeOptionId}
            data-team-mention-open={activeIndex >= 0 ? 'true' : undefined}
            placeholder="Message the team…"
            value={draft.text}
            readOnly={locked}
            onBlur={() => setMention(null)}
            onClick={(event) => trackMention(event.currentTarget)}
            onChange={(event) => {
              if (
                offerAgent &&
                mention?.query.toLowerCase() === 'agent' &&
                event.currentTarget.value ===
                  draft.text.slice(0, mention.end) +
                    ' ' +
                    draft.text.slice(mention.end)
              ) {
                selectMention('agent', true)
                return
              }
              const field = event.currentTarget
              // Dictation and paste can insert several lines in a single input event.
              if (
                draft.numbered &&
                !(event.nativeEvent as InputEvent).isComposing &&
                field.value.split('\n').length !== draft.text.split('\n').length
              ) {
                writeList(numberedDraft(field.value, field.selectionStart))
                return
              }
              edit({ text: field.value })
              trackMention(field)
            }}
            onKeyUp={(event) => {
              if (
                ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
              ) {
                trackMention(event.currentTarget)
              }
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || locked) return
              if (activeIndex >= 0) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  const step = event.key === 'ArrowDown' ? 1 : -1
                  setOptionIndex(
                    (activeIndex + step + suggestions.length) %
                      suggestions.length,
                  )
                  return
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setMention(null)
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  selectMention(suggestions[activeIndex])
                  return
                }
              }
              if (draft.numbered && event.key === 'Enter') {
                event.preventDefault()
                const { value, selectionStart, selectionEnd } =
                  event.currentTarget
                writeList(nextNumberedItem(value, selectionStart, selectionEnd))
                return
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void submit()
              }
            }}
            onPaste={(event) => {
              const pasted = extractClipboardFiles(event.clipboardData)
              if (pasted.length) {
                event.preventDefault()
                event.stopPropagation()
                add(pasted)
              }
            }}
          />
          <div className={styles.toolbar}>
            <input
              hidden
              multiple
              type="file"
              aria-label="Choose files"
              ref={pick}
              onChange={(event) => {
                if (event.currentTarget.files) add(event.currentTarget.files)
                event.currentTarget.value = ''
              }}
            />
            <button
              type="button"
              title="Attach files"
              aria-label="Attach files"
              className="lantern-icon-btn"
              disabled={locked}
              onClick={() => pick.current?.click()}
            >
              <Paperclip size={17} aria-hidden />
            </button>
            <button
              type="button"
              title="Numbered list"
              aria-label="Numbered list"
              aria-pressed={!!draft.numbered}
              className="lantern-icon-btn"
              disabled={locked}
              onClick={() => {
                if (draft.numbered) {
                  const plain = draft.text.replace(/^\d+\.[ \t]/gm, '')
                  nextCaret.current = plain.length
                  edit({ numbered: false, text: plain })
                } else writeList(numberedDraft(draft.text))
              }}
            >
              <ListOrdered size={17} aria-hidden />
            </button>
            <TeamDrive
              project={project}
              team={team}
              disabled={locked}
              focusComposer={() => input.current?.focus()}
              add={(link) => {
                edit({
                  text: [draft.text.trimEnd(), link].filter(Boolean).join('\n'),
                })
              }}
            />
            {team.canAskAgent && (
              <button
                type="button"
                className="lantern-icon-btn"
                title="Choose a project agent"
                aria-label="Choose a project agent"
                aria-expanded={showAgentPicker}
                disabled={locked}
                onClick={() => {
                  setMention(null)
                  setChoosing(false)
                  if (showAgentPicker) edit({ agent: undefined })
                  setChoosingAgent(!showAgentPicker)
                }}
              >
                <Bot size={17} aria-hidden />
              </button>
            )}
            {people.length > 0 && (
              <button
                type="button"
                className="lantern-icon-btn"
                title="Notify people"
                aria-label="Notify people"
                disabled={locked}
                aria-expanded={choosing}
                aria-controls={choosing ? pickerId : undefined}
                onClick={() => {
                  setMention(null)
                  setChoosing(!choosing)
                }}
              >
                <AtSign size={17} aria-hidden />
              </button>
            )}
            <button
              type="submit"
              className={`lantern-btn primary small ${styles.send}`}
              disabled={!ready}
              aria-label={
                draft.sending
                  ? 'Sending message'
                  : agent
                    ? 'Post and ask agent'
                    : 'Send message'
              }
            >
              <Send size={15} aria-hidden />
              {draft.sending ? 'Sending…' : agent ? 'Post and ask' : 'Send'}
            </button>
          </div>
        </div>
        <div className={styles.hints} id={hintId}>
          <small className={styles.keys}>
            {activeIndex >= 0 ? (
              <>
                <kbd>↑ ↓</kbd> to choose · <kbd>Enter</kbd> to add ·{' '}
                <kbd>Esc</kbd> to close
              </>
            ) : showAgentPicker && !agent ? (
              'Choose an agent or Team only to send.'
            ) : draft.numbered ? (
              <>
                <kbd>Enter</kbd> for the next item · Send as one message
              </>
            ) : (
              <>
                <kbd>Enter</kbd> to send · <kbd>Shift+Enter</kbd> for a new line
              </>
            )}
          </small>
          <small role="status">
            {draft.sending && uploaded < draft.files.length
              ? `Uploading ${uploaded} of ${draft.files.length} files…`
              : dragging
                ? 'Drop files to attach.'
                : team.remote
                  ? 'Local files stay on this hub.'
                  : 'Paste or drop files to attach.'}
          </small>
        </div>
      </form>
      {preview && (
        <TeamImageLightbox image={preview} onClose={() => setPreview(null)} />
      )}
    </>
  )
}

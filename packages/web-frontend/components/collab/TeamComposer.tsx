'use client'

import { AtSign, FileText, Paperclip, Send, X } from 'lucide-react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import {
  type Team,
  type TeamAction,
  type TeamFile,
  uploadTeamFile,
} from '@/lib/api/project-team'
import { ApiError } from '@/lib/api-fetch'
import styles from './Team.module.css'
import { type LightboxImage, TeamImageLightbox } from './TeamImageLightbox'
import {
  extractClipboardFiles,
  formatFileSize,
  isPreviewableImageType,
  validateIncomingFiles,
} from './team-clipboard'

interface PendingFile {
  key: string
  file: File
  uploaded?: TeamFile
}
export interface TeamDraft {
  text: string
  files: PendingFile[]
  notify: string[]
  attempt?: string
  sending?: boolean
  error?: string
}
export interface TeamComposerHandle {
  addFiles: (files: readonly File[]) => void
  focus: () => void
}
export const emptyDraft: TeamDraft = { text: '', files: [], notify: [] }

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

export function TeamComposer({
  project,
  team,
  draft,
  save,
  send,
  composerRef,
}: {
  project: string
  team: Team
  draft: TeamDraft
  save: (draft: TeamDraft) => void
  send: (body: Extract<TeamAction, { action: 'send' }>) => Promise<void>
  composerRef?: RefObject<TeamComposerHandle | null>
}) {
  const [choosing, setChoosing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState<LightboxImage | null>(null)
  const dragDepth = useRef(0)
  const pick = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const people = team.members.filter((m) => m.id !== team.me)
  const notify = people
    .map((m) => m.id)
    .filter((id) => draft.notify.includes(id))
  const edit = useCallback(
    (patch: Partial<TeamDraft>) =>
      save({ ...draft, attempt: undefined, error: undefined, ...patch }),
    [draft, save],
  )
  const add = useCallback(
    (incoming: readonly File[] | FileList) => {
      if (draft.sending) return
      const checked = validateIncomingFiles(
        draft.files.length,
        incoming,
        team.maxFileBytes,
      )
      if (!checked.ok) {
        save({ ...draft, error: checked.error })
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
    [draft, edit, save, team.maxFileBytes],
  )

  useImperativeHandle(
    composerRef,
    () => ({
      addFiles: (files) => add(files),
      focus: () => input.current?.focus(),
    }),
    [add],
  )

  const ready = !draft.sending && (draft.text.trim() || draft.files.length > 0)
  const submit = async () => {
    if (!ready) return
    const attempt = draft.attempt ?? crypto.randomUUID()
    save({ ...draft, sending: true, error: undefined, attempt })
    const files = draft.files.slice()
    try {
      const attachments: string[] = []
      for (const [index, entry] of files.entries()) {
        const uploaded =
          entry.uploaded ??
          (await uploadTeamFile(project, entry.file, team.roomId))
        files[index] = { ...entry, uploaded }
        attachments.push(uploaded.id)
      }
      await send({
        action: 'send',
        roomId: team.roomId,
        id: attempt,
        text: draft.text.trim(),
        attachments,
        notify,
      })
      save(emptyDraft)
      setChoosing(false)
      setPreview(null)
      input.current?.focus()
    } catch (error) {
      save({
        ...draft,
        files,
        attempt,
        error:
          error instanceof ApiError
            ? error.message
            : 'Couldn’t send. Your draft is still here. Try again.',
      })
    }
  }
  return (
    <>
      <form
        className={styles.compose}
        data-dragging={dragging}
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
        {draft.files.length > 0 && (
          <ul aria-label="Attached files" className={styles.pending}>
            {draft.files.map(({ file, key }, i) => (
              <li key={key}>
                <PendingThumbnail file={file} onPreview={setPreview} />
                <div className={styles.pendingInfo}>
                  <span title={file.name}>{file.name}</span>
                  <small>{formatFileSize(file.size)}</small>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  className="lantern-icon-btn compact"
                  disabled={draft.sending}
                  onClick={() =>
                    edit({ files: draft.files.filter((_, j) => i !== j) })
                  }
                >
                  <X size={14} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        {choosing && (
          <fieldset disabled={draft.sending} className={styles.notify}>
            <legend>
              Notify people · Everyone in this project can read the message.
            </legend>
            {people.map((person) => (
              <label key={person.id}>
                <input
                  type="checkbox"
                  checked={notify.includes(person.id)}
                  onChange={(event) =>
                    edit({
                      notify: event.target.checked
                        ? [...notify, person.id]
                        : notify.filter((id) => id !== person.id),
                    })
                  }
                />
                {person.name}
              </label>
            ))}
          </fieldset>
        )}
        {draft.error && <p role="alert">{draft.error}</p>}
        <div className={styles.input}>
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
            disabled={draft.sending}
            onClick={() => pick.current?.click()}
          >
            <Paperclip size={18} aria-hidden />
          </button>
          {people.length > 0 && (
            <button
              type="button"
              className="lantern-icon-btn"
              title="Notify people"
              aria-label="Notify people"
              disabled={draft.sending}
              aria-expanded={choosing}
              onClick={() => setChoosing(!choosing)}
            >
              <AtSign size={18} aria-hidden />
              {notify.length > 0 && <b>{notify.length}</b>}
            </button>
          )}
          <textarea
            ref={input}
            rows={2}
            maxLength={4000}
            aria-label="Message the team"
            placeholder="Message the team…"
            value={draft.text}
            readOnly={draft.sending}
            onChange={(event) => edit({ text: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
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
          <button
            type="submit"
            className="lantern-btn primary"
            disabled={!ready}
            aria-label={draft.sending ? 'Sending message' : 'Send message'}
            title="Send message"
          >
            <Send size={17} aria-hidden />
          </button>
        </div>
        <small>
          {draft.sending
            ? 'Sending…'
            : dragging
              ? 'Drop files to attach.'
              : team.remote
                ? 'Text syncs across hubs. Files stay on this hub · paste a screenshot or drop files here.'
                : 'Paste a screenshot or drop files here.'}
        </small>
      </form>
      {preview && (
        <TeamImageLightbox image={preview} onClose={() => setPreview(null)} />
      )}
    </>
  )
}

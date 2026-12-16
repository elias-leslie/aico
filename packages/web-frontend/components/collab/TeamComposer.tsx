'use client'

import { AtSign, Paperclip, Send, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  type Team,
  type TeamAction,
  type TeamFile,
  uploadTeamFile,
} from '@/lib/api/project-team'
import { ApiError } from '@/lib/api-fetch'
import styles from './Team.module.css'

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
export const emptyDraft: TeamDraft = { text: '', files: [], notify: [] }

function Thumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (
      !/^image\/(png|gif|webp|jpeg)$/i.test(file.type) ||
      !URL.createObjectURL
    )
      return
    const source = URL.createObjectURL(file)
    setUrl(source)
    return () => URL.revokeObjectURL(source)
  }, [file])
  return url ? <img src={url} alt="" width="32" height="32" /> : null
}

export function TeamComposer({
  project,
  team,
  draft,
  save,
  send,
}: {
  project: string
  team: Team
  draft: TeamDraft
  save: (draft: TeamDraft) => void
  send: (body: Extract<TeamAction, { action: 'send' }>) => Promise<void>
}) {
  const [choosing, setChoosing] = useState(false)
  const pick = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const people = team.members.filter((m) => m.id !== team.me)
  const notify = people
    .map((m) => m.id)
    .filter((id) => draft.notify.includes(id))
  const edit = (patch: Partial<TeamDraft>) =>
    save({ ...draft, attempt: undefined, error: undefined, ...patch })
  const add = (files: FileList) => {
    if (!files.length || draft.sending) return
    if (draft.files.length + files.length > 8) {
      save({ ...draft, error: 'Choose up to 8 files per message.' })
      return
    }
    edit({
      files: [
        ...draft.files,
        ...Array.from(files, (file) => ({ file, key: crypto.randomUUID() })),
      ],
    })
  }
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
    <form
      className={styles.compose}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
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
              <Thumbnail file={file} />
              <span title={file.name}>{file.name}</span>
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
            if (event.clipboardData.files.length) {
              event.preventDefault()
              event.stopPropagation()
              add(event.clipboardData.files)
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
          : team.remote
            ? 'Text syncs across hubs. Files stay on this hub.'
            : 'Paste a screenshot or drop files here.'}
      </small>
    </form>
  )
}

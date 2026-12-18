import type { TeamThread } from '@aico/shared/team-threads'
import { useState } from 'react'
import css from './TeamThreads.module.css'
import type { ThreadChange } from './ThreadForms'

export function ThreadEditor({
  thread,
  busy,
  save,
  cancel,
}: {
  thread: TeamThread
  busy: boolean
  save: (change: ThreadChange) => void
  cancel: () => void
}) {
  // Hold the version that populated the editor, even across live refreshes.
  const [base, setBase] = useState(thread)
  const current = base.revisions?.at(-1)
  const [title, setTitle] = useState(current?.title ?? '')
  const [text, setText] = useState(current?.text ?? base.root.text)
  const stale = base.version !== thread.version
  const latest = thread.revisions?.at(-1)
  const changed =
    title.trim() !== (current?.title ?? '') ||
    text.trim() !== (current?.text ?? base.root.text)
  return (
    <>
      <div className={css.scroll}>
        <fieldset className={css.fields} disabled={busy}>
          <label>
            Thread title (optional)
            <input
              value={title}
              maxLength={240}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label>
            Opening message
            <textarea
              rows={7}
              value={text}
              maxLength={4000}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <small>
            Everyone in this thread can see the edit history. The original chat
            message stays in place.
          </small>
          {stale && (
            <>
              <p role="alert">
                This thread changed. Review the latest version before saving.
              </p>
              <div className={css.body}>
                {latest?.title && <strong>{latest.title}</strong>}
                <p>{latest?.text ?? thread.root.text}</p>
              </div>
              <button type="button" onClick={() => setBase(thread)}>
                Keep my draft
              </button>
            </>
          )}
        </fieldset>
      </div>
      <div className={css.footer}>
        <button type="button" disabled={busy} onClick={cancel}>
          Cancel
        </button>
        <button
          type="button"
          className={css.primary}
          disabled={busy || stale || !changed || !text.trim()}
          onClick={() =>
            save({
              action: 'edit',
              title: title.trim(),
              text: text.trim(),
              version: base.version,
            })
          }
        >
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </>
  )
}

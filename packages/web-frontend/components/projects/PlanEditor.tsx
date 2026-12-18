import {
  type Lane,
  laneNames,
  lanes,
  type PlanFields,
  type PlanItem,
  planRank,
} from '@aico/shared/project-plan'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import css from './Plan.module.css'

export interface PlanRequest {
  title: string
  messageId?: string
  source?: string
  lane?: Lane
  target?: string | null
}

export type Edit = PlanRequest & {
  id: string
  original?: PlanItem
  dateOnly?: boolean
  fromDraft?: boolean
}

export function PlanEditor({
  edit,
  items,
  today,
  pending,
  submitLabel,
  error,
  close,
  save,
}: {
  edit: Edit
  items: PlanItem[]
  today: string
  pending: boolean
  submitLabel?: string
  error?: string
  close: () => void
  save: (fields: PlanFields) => void
}) {
  const listId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const { original: item, dateOnly } = edit
  const [title, setTitle] = useState(edit.title)
  const tooLong = title.trim().length > 160
  const [phase, setPhase] = useState(item?.phase ?? '')
  const [lane, setLane] = useState<Lane>(edit.lane ?? 'next')
  const [target, setTarget] = useState(edit.target ?? '')
  // Keep the selected neighbor stable if another editor reorders while this form is open.
  const [after, setAfter] = useState<string>()
  const peers = items.filter(
    (x) => !x.done && x.lane === lane && x.id !== edit.id,
  )
  const keep = item && item.lane === lane && after === undefined
  const index = keep
    ? peers.filter((x) => x.rank < item.rank).length
    : after === undefined
      ? peers.length
      : after === ''
        ? 0
        : peers.findIndex((x) => x.id === after) + 1
  const conflict =
    (item &&
      !items.some(
        (x) => x.id === edit.id && x.version === item.version && !x.conflict,
      )) ||
    (!item && items.some((x) => x.id === edit.id)) ||
    (after && !index)
  const changed = !!item?.confirmed && item.target !== target
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={css.overlay} />
        <Dialog.Content
          className={css.editor}
          onPaste={(e) => e.stopPropagation()}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (!item) return
            event.preventDefault()
            heading.current?.focus()
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (tooLong || !title.trim() || conflict || pending) return
              save({
                title,
                phase,
                lane,
                rank: keep ? item.rank : planRank(items, lane, index, item?.id),
                done: item?.done ?? false,
                confirmed: !!item?.confirmed && !changed,
                target: target || null,
                messageId: edit.messageId,
              })
            }}
          >
            <header>
              <Dialog.Title ref={heading} tabIndex={-1}>
                {dateOnly ? 'Change due date' : item ? 'Edit item' : 'Add item'}
              </Dialog.Title>
              <Dialog.Close aria-label="Close editor" disabled={pending}>
                <X size={19} />
              </Dialog.Close>
            </header>
            <div className={css.fields}>
              {dateOnly ? (
                <p>{title}</p>
              ) : (
                <>
                  <label>
                    Title
                    <input
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      required
                      autoComplete="off"
                    />
                  </label>
                  {tooLong && (
                    <p role="alert">
                      Shorten the title to 160 characters ({title.trim().length}{' '}
                      now).
                    </p>
                  )}
                  <label>
                    Phase <small>· optional</small>
                    <input
                      list={listId}
                      value={phase}
                      onChange={(e) => setPhase(e.target.value)}
                      maxLength={80}
                      placeholder="No phase"
                      autoComplete="off"
                    />
                  </label>
                  <datalist id={listId}>
                    {[
                      ...new Set(items.map((x) => x.phase).filter(Boolean)),
                    ].map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                  <fieldset>
                    <legend>Priority</legend>
                    <div className={css.choices}>
                      {lanes.map((value) => (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={lane === value}
                          onClick={() => {
                            setLane(value)
                            setAfter(undefined)
                          }}
                        >
                          {laneNames[value]}
                        </button>
                      ))}
                    </div>
                  </fieldset>
                  <label>
                    Position
                    <select
                      value={peers[index - 1]?.id ?? ''}
                      onChange={(e) => setAfter(e.target.value)}
                    >
                      <option value="">First in {laneNames[lane]}</option>
                      {peers.map((x, i) => (
                        <option key={x.id} value={x.id}>
                          {i === peers.length - 1
                            ? 'Last in ' + laneNames[lane]
                            : 'After ' + x.title}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <div className={css.dateField}>
                <label>
                  Due date <small>· optional</small>
                  <input
                    type="date"
                    max="9999-12-31"
                    min="0001-01-01"
                    value={target}
                    onChange={(e) => setTarget(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  onClick={() => setTarget('')}
                  disabled={!target}
                >
                  Clear
                </button>
              </div>
              <div className={css.choices}>
                {(
                  [
                    ['Today', 0],
                    ['Tomorrow', 1],
                    ['In a week', 7],
                  ] as const
                ).map(([label, days]) => (
                  <button
                    type="button"
                    key={label}
                    onClick={() =>
                      setTarget(
                        new Date(Date.parse(today) + days * 86400000)
                          .toISOString()
                          .slice(0, 10),
                      )
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
              <small>
                {changed
                  ? 'Changing this date clears its confirmation.'
                  : !item && (edit.messageId || edit.source)
                    ? 'Check the title and date before adding this to the shared plan.'
                    : 'Changing a date keeps the same priority.'}
              </small>
            </div>
            <footer>
              {(conflict || error) && (
                <p role="alert">
                  {conflict
                    ? 'The plan changed. Close this editor and check the latest version.'
                    : error}
                </p>
              )}
              <Dialog.Close type="button" disabled={pending}>
                Cancel
              </Dialog.Close>
              <button
                type="submit"
                className={css.primary}
                disabled={tooLong || !!conflict || !title.trim() || pending}
              >
                {pending
                  ? 'Saving…'
                  : (submitLabel ?? (item ? 'Save changes' : 'Add item'))}
              </button>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

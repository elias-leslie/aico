'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { QueryClientContext } from '@tanstack/react-query'
import { Check, ClockPlus, Pencil, X } from 'lucide-react'
import Link from 'next/link'
import {
  type FormEvent,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { CreateTimeEntryInput, WorkRange } from '@/lib/api/time'
import { shownProject } from '@/lib/frame/shown-project'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useProjectOverview } from '@/lib/hooks/use-projects'
import { useCreateTimeEntry } from '@/lib/hooks/use-time'
import type { ProjectSummary } from '@/lib/projects'
import { DictationButton } from '../capture/DictationButton'
import { CleanUpNote } from './CleanUpNote'
import css from './LogTime.module.css'

type Project = Pick<ProjectSummary, 'id' | 'name' | 'billingRoundMin'>
type Receipt = { project: Project; text: string }
type EntryProps = {
  projects: Project[]
  owner: boolean
  initialDate?: string
}
const quickMinutes = [15, 30, 45, 60]
const duration = (minutes: number) =>
  minutes < 60
    ? minutes + 'm'
    : Math.floor(minutes / 60) +
      'h' +
      (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '')

// A just-finished call ends when the form opened, even if writing its note takes a while.
function localFields(date: Date) {
  const two = (n: number) => String(n).padStart(2, '0')
  return {
    date: [
      date.getFullYear(),
      two(date.getMonth() + 1),
      two(date.getDate()),
    ].join('-'),
    time: two(date.getHours()) + ':' + two(date.getMinutes()),
  }
}
function stamp(date: Date, today: string) {
  const day = localFields(date).date
  return (
    (day === today
      ? ''
      : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
        ' ') +
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  )
}

function TimeForm({
  projects,
  owner,
  initialDate,
  onSaved,
  cancel,
}: EntryProps & {
  onSaved: (receipt: Receipt) => void
  cancel?: () => void
}) {
  const noteId = useId()
  const [projectId, setProjectId] = useState(() => {
    if (projects.length === 1) return projects[0].id
    const current =
      new URLSearchParams(window.location.search).get('id') ?? shownProject()
    return projects.find((p) => p.id === current)?.id ?? ''
  })
  const project = projects.find((p) => p.id === projectId)
  const create = useCreateTimeEntry(projectId)
  const [end] = useState(() => Math.floor(Date.now() / 60_000) * 60_000)
  const today = localFields(new Date(end)).date
  const [multiple, setMultiple] = useState(false)
  const [range, setRange] = useState<WorkRange>(() => ({
    from: initialDate ?? today,
    to: initialDate ?? today,
  }))
  const [startEdit, setStartEdit] = useState(
    initialDate ? { date: initialDate, time: '09:00' } : undefined,
  )
  const [minutes, setMinutes] = useState('30')
  const [billable, setBillable] = useState(true)
  const [note, setNote] = useState('')
  const [listening, setListening] = useState(false)
  const [error, setError] = useState('')
  const attempt = useRef<{ body: string; ref: string } | null>(null)
  const saving = useRef(false)
  const raw = Number(minutes)
  const days = multiple
    ? 1 + (Date.parse(range.to) - Date.parse(range.from)) / 86400000
    : 1
  const maxMinutes = days * 1440
  const valid = Number.isInteger(raw) && raw >= 1 && raw <= maxMinutes
  const step = project?.billingRoundMin
  const charge = step && billable ? Math.ceil(raw / step) * step : raw
  const start = startEdit
    ? new Date(startEdit.date + 'T' + startEdit.time)
    : new Date(end - (valid ? raw : 0) * 60_000)
  const fields = localFields(start)
  const validStart = multiple
    ? days > 0
    : !startEdit ||
      (fields.date === startEdit.date && fields.time === startEdit.time)
  const tooLong = note.length > 1000

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (
      saving.current ||
      listening ||
      !valid ||
      !validStart ||
      !project ||
      tooLong
    )
      return
    const entry: CreateTimeEntryInput = {
      ...(multiple
        ? { work_range: range }
        : { started_at: start.toISOString() }),
      raw_minutes: raw,
      billable,
      source: 'manual',
      note: note.trim(),
      ...(owner ? { use_note_for_review: true } : {}),
    }
    // A response can get lost on the way back to a phone. Retrying the
    // same submission must not create another charge.
    const body = JSON.stringify([project.id, entry])
    if (owner) {
      if (attempt.current?.body !== body)
        attempt.current = { body, ref: 'manual:' + crypto.randomUUID() }
      entry.source_ref = attempt.current.ref
    }
    saving.current = true
    setError('')
    try {
      const saved = await create.mutateAsync(entry)
      onSaved({
        project,
        text:
          duration(saved.billable ? saved.effective_minutes : raw) +
          (saved.billable ? ' saved as draft' : ' saved as nonbillable') +
          ' · ' +
          project.name,
      })
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Couldn’t save this entry. Try again.',
      )
    } finally {
      saving.current = false
    }
  }
  return (
    <form
      className={css.form}
      onSubmit={submit}
      aria-label="Add manual time entry"
    >
      <fieldset disabled={create.isPending} className={css.content}>
        {projects.length === 1 && project ? (
          <div className={css.project}>
            <ClockPlus size={17} aria-hidden="true" />
            {project.name}
          </div>
        ) : (
          <label>
            Project
            <select
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              required
              disabled={listening}
            >
              <option value="">Choose a billing project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {owner && (
          <div className={css.kind}>
            <button
              type="button"
              aria-pressed={!multiple}
              onClick={() => setMultiple(false)}
            >
              Single session
            </button>
            <button
              type="button"
              aria-pressed={multiple}
              onClick={() => setMultiple(true)}
            >
              Date range
            </button>
          </div>
        )}
        {multiple && (
          <div>
            <div className={css.when}>
              <label>
                From
                <input
                  type="date"
                  required
                  value={range.from}
                  onChange={(e) => setRange({ ...range, from: e.target.value })}
                />
              </label>
              <label>
                Through
                <input
                  type="date"
                  required
                  value={range.to}
                  onChange={(e) => setRange({ ...range, to: e.target.value })}
                />
              </label>
            </div>
            {validStart ? (
              <small>
                Enter one total for these dates. It counts once on the last day.
              </small>
            ) : (
              <small role="alert">
                Choose dates in order, from first to last.
              </small>
            )}
          </div>
        )}
        <div>
          <div className={css.row}>
            <strong>{multiple ? 'Total time' : 'Duration'}</strong>
            <label className={css.check}>
              <input
                type="checkbox"
                checked={billable}
                onChange={(e) => setBillable(e.target.checked)}
              />
              Billable
            </label>
          </div>
          <div className={css.duration}>
            {quickMinutes.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={n === raw}
                onClick={() => setMinutes(String(n))}
              >
                {duration(n)}
              </button>
            ))}
            <label>
              <input
                aria-label="Minutes"
                type="number"
                inputMode="numeric"
                value={minutes}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setMinutes(e.target.value)}
                required
                min="1"
                max={days > 0 ? maxMinutes : undefined}
                step="1"
              />
              min
            </label>
          </div>
          {validStart && !valid && (
            <small>
              Enter 1 to {maxMinutes.toLocaleString()} whole minutes.
            </small>
          )}
          {valid && billable && raw !== charge && (
            <small role="status">
              {duration(raw)} worked · rounds up to {duration(charge)} billable
            </small>
          )}
          {!multiple &&
            (startEdit ? (
              <>
                <div className={css.when}>
                  <label>
                    Date
                    <input
                      type="date"
                      value={startEdit.date}
                      required
                      onChange={(e) =>
                        setStartEdit({ ...startEdit, date: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    Start time
                    <input
                      type="time"
                      value={startEdit.time}
                      required
                      onChange={(e) =>
                        setStartEdit({ ...startEdit, time: e.target.value })
                      }
                    />
                  </label>
                </div>
                {!validStart && (
                  <small role="alert">Choose a valid local start time.</small>
                )}
                <button
                  type="button"
                  className={css.edit}
                  onClick={() => setStartEdit(undefined)}
                >
                  Just finished
                </button>
              </>
            ) : (
              <button
                type="button"
                className={css.edit}
                onClick={() => setStartEdit(fields)}
              >
                {fields.date === today && 'Today · '}
                {stamp(start, today)} – {stamp(new Date(end), today)}
                <Pencil size={13} aria-hidden="true" /> Edit start
              </button>
            ))}
        </div>
        <div>
          <div className={css.row}>
            <label htmlFor={noteId}>{owner ? 'Work note' : 'Note'}</label>
            <DictationButton
              label="Dictate work note"
              onListeningChange={setListening}
              onText={(text) =>
                setNote((old) =>
                  [old.trimEnd(), text].filter(Boolean).join(' '),
                )
              }
              fallback="You can use your keyboard mic."
            />
          </div>
          <textarea
            id={noteId}
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={
              multiple
                ? 'Consulting, research, email and phone calls…'
                : 'Call with the team about the pilot timeline and next steps…'
            }
            maxLength={1000}
          />
          {tooLong && (
            <small role="alert">
              Shorten the note by {note.length - 1000} characters.
            </small>
          )}
          {owner && (
            <small>
              For monthly agreements, AI summarizes this work. Your note stays
              private.
            </small>
          )}
          {owner && project && (
            <CleanUpNote
              key={project.id}
              project={project.id}
              note={note}
              apply={setNote}
              max={1000}
              disabled={listening || create.isPending}
            />
          )}
        </div>
        {error && <p role="alert">{error}</p>}
      </fieldset>
      <div className={css.actions}>
        {cancel && (
          <button
            type="button"
            className="lantern-btn ghost"
            onClick={cancel}
            disabled={create.isPending}
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="lantern-btn primary"
          disabled={
            create.isPending ||
            listening ||
            tooLong ||
            !validStart ||
            !valid ||
            !project
          }
        >
          {create.isPending
            ? 'Saving…'
            : valid
              ? 'Save ' + duration(charge)
              : 'Save entry'}
        </button>
      </div>
    </form>
  )
}

function Saved({ receipt }: { receipt: Receipt }) {
  return (
    <>
      <Check size={18} aria-hidden="true" />
      {receipt.text}
      <Link
        href={
          '/projects?id=' + encodeURIComponent(receipt.project.id) + '&tab=time'
        }
        className="status-toast-link"
      >
        View time
      </Link>
    </>
  )
}

export function TimeEntrySheet({
  open,
  close,
  ...props
}: EntryProps & { open: boolean; close: () => void }) {
  const [receipt, setReceipt] = useState<Receipt>()
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(() => setReceipt(undefined), 4000)
    return () => clearTimeout(timer)
  }, [receipt])
  return (
    <>
      {receipt &&
        !open &&
        createPortal(
          <div role="status" className="status-toast">
            <Saved receipt={receipt} />
          </div>,
          document.body,
        )}
      {open && (
        <Dialog.Root
          open
          onOpenChange={(v) => {
            if (!v) close()
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className={css.scrim} />
            <Dialog.Content
              className={'lantern-sheet ' + css.sheet}
              aria-describedby={undefined}
            >
              <header className={css.row}>
                <Dialog.Title>Log time</Dialog.Title>
                <Dialog.Close className="lantern-icon-btn" aria-label="Close">
                  <X size={18} />
                </Dialog.Close>
              </header>
              <TimeForm
                {...props}
                onSaved={(saved) => {
                  setReceipt(saved)
                  close()
                }}
                cancel={close}
              />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  )
}

function useBillingProjects() {
  // Share the sidebar's existing list. No extra polling or client financial data.
  const overview = useProjectOverview(false)
  return {
    overview,
    projects:
      overview.data?.filter((p) => p.billingEnabled && !p.archived) ?? [],
  }
}

function Launcher({ compact }: { compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const { projects } = useBillingProjects()
  if (!projects.length && !open) return null
  return (
    <>
      <button
        type="button"
        aria-label="Log time"
        title="Log time"
        className={
          compact ? 'lantern-icon-btn compact' : 'lantern-btn ghost small'
        }
        onClick={() => setOpen(true)}
      >
        <ClockPlus size={18} strokeWidth={1.7} aria-hidden="true" />
        {!compact && 'Log time'}
      </button>
      <TimeEntrySheet
        owner
        projects={projects}
        open={open}
        close={() => setOpen(false)}
      />
    </>
  )
}

export function LogTimeButton({ compact }: { compact?: boolean }) {
  const auth = useAuthSession()
  const client = useContext(QueryClientContext)
  return client && auth.status === 'ready' && auth.role === 'owner' ? (
    <Launcher compact={compact} />
  ) : null
}

export function LogTimePage() {
  const [receipt, setReceipt] = useState<Receipt>()
  const { projects, overview } = useBillingProjects()
  return (
    <main className={css.page}>
      <h1>Log time</h1>
      {receipt ? (
        <div className={css.result}>
          <p role="status">
            <Saved receipt={receipt} />
          </p>
          <button
            type="button"
            className="lantern-btn"
            onClick={() => setReceipt(undefined)}
          >
            Log more time
          </button>
        </div>
      ) : projects.length ? (
        <TimeForm projects={projects} owner onSaved={setReceipt} />
      ) : overview.isPending ? (
        <p role="status">Loading projects…</p>
      ) : overview.isError ? (
        <p role="alert">
          Couldn’t load projects.{' '}
          <button
            type="button"
            className="lantern-btn"
            onClick={() => void overview.refetch()}
          >
            Try again
          </button>
        </p>
      ) : (
        <p>Enable billing in a project’s settings to log time here.</p>
      )}
    </main>
  )
}

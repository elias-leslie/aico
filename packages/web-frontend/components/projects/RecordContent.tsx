import { type ReactNode, useState } from 'react'
import type {
  Content,
  Kind,
  RecordNote,
  SharedMilestone,
} from '@/lib/api/project-records'
import { formatDateLong } from '@/lib/api/time'
import css from './ProjectRecords.module.css'
import shared from './ProjectsPage.module.css'
import workflow from './ProjectWorkflows.module.css'
import { type Draft, newDraft, numbered } from './WorkflowEditor'
import { Steps, WorkflowView } from './WorkflowView'
import { WorkflowWorkspace } from './WorkflowWorkspace'

const fields = {
  status: 'Status',
  assignee: 'Assignee',
  next: 'Next step',
  blocker: 'Blocker',
  target: 'Target',
  timeZone: 'Time zone',
  source: 'Source',
  url: 'Link',
  branch: 'Branch',
  commit: 'Commit',
  revision: 'Revision',
  dependencies: 'Dependencies',
  files: 'Files',
  checks: 'Checks',
}
const reviewStates = {
  needs_review: 'Needs review',
  reviewed: 'Reviewed',
  changes_requested: 'Changes requested',
  withdrawn: 'Withdrawn',
}

type Field = keyof typeof fields
const keys = Object.keys(fields) as Field[]
const listField = (key: Field) =>
  key === 'dependencies' || key === 'files' || key === 'checks'

export function RecordContent({ data }: { data: Content }) {
  if ('steps' in data)
    return (
      <div className={workflow.root}>
        {data.summary && <p>{data.summary}</p>}
        <Steps steps={data.steps} />
        {data.questions.length > 0 && (
          <>
            <h3>Questions</h3>
            <ol>
              {numbered(data.questions).map(({ value, number }) => (
                <li key={number}>{value}</li>
              ))}
            </ol>
          </>
        )}
      </div>
    )
  if ('done' in data)
    return (
      <p>
        {data.done ? 'Completed' : data.confirmed ? 'Confirmed' : 'Tentative'}
        {data.target ? ` · ${formatDateLong(data.target)}` : ' · No date set'}
      </p>
    )
  return (
    <>
      <p className={css.text}>{data.body}</p>
      <dl className={css.facts}>
        {keys.map((key) => {
          const value = data[key]
          if (!value?.length) return null
          return (
            <div key={key}>
              <dt>{fields[key]}</dt>
              <dd>
                {Array.isArray(value) ? (
                  value.join('\n')
                ) : key === 'status' && Object.hasOwn(reviewStates, value) ? (
                  (reviewStates[value as keyof typeof reviewStates] ?? value)
                ) : key === 'url' && /^https:\/\//i.test(value) ? (
                  <a href={value} target="_blank" rel="noopener noreferrer">
                    {value}
                  </a>
                ) : (
                  value
                )}
              </dd>
            </div>
          )
        })}
      </dl>
    </>
  )
}

function NoteFields({ note, review }: { note?: RecordNote; review: boolean }) {
  return (
    <>
      <label>
        Details
        <textarea
          className={shared.input}
          required
          maxLength={32000}
          name="body"
          rows={5}
          defaultValue={note?.body}
        />
      </label>
      {review && (
        <div className={css.grid}>
          <label>
            Revision
            <input
              className={shared.input}
              name="revision"
              required
              readOnly={!!note}
              defaultValue={note?.revision}
            />
          </label>
          <label>
            Status
            <select
              className={shared.input}
              name="status"
              defaultValue={note?.status}
            >
              {Object.entries(reviewStates).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <details open={keys.some((key) => !!note?.[key]?.length)}>
        <summary>People, status, links and more</summary>
        <div className={css.grid}>
          {keys.map((key) => {
            if (review && (key === 'revision' || key === 'status')) return null
            const value = note?.[key]
            return (
              <label key={key}>
                {fields[key]}
                {listField(key) ||
                key === 'next' ||
                key === 'blocker' ||
                value?.includes('\n') ? (
                  <textarea
                    name={key}
                    rows={listField(key) ? 3 : 2}
                    maxLength={listField(key) ? undefined : 2000}
                    placeholder={listField(key) ? 'One per line' : undefined}
                    defaultValue={
                      Array.isArray(value) ? value.join('\n') : (value ?? '')
                    }
                    className={shared.input}
                  />
                ) : (
                  <input
                    name={key}
                    defaultValue={value ?? undefined}
                    className={shared.input}
                    maxLength={2000}
                    pattern={key === 'commit' ? '[a-fA-F0-9]{7,64}' : undefined}
                    title={
                      key === 'commit'
                        ? 'Use 7 to 64 hexadecimal characters.'
                        : undefined
                    }
                    type={
                      key === 'url' ? 'url' : key === 'target' ? 'date' : 'text'
                    }
                    placeholder={
                      key === 'timeZone'
                        ? 'America/New_York'
                        : key === 'url'
                          ? 'https://'
                          : undefined
                    }
                  />
                )}
              </label>
            )
          })}
        </div>
      </details>
    </>
  )
}

function MilestoneFields({ item }: { item?: SharedMilestone }) {
  const [target, setTarget] = useState(item?.target ?? '')
  const [confirmed, setConfirmed] = useState(item?.confirmed ?? false)
  return (
    <>
      <label>
        Target date
        <input
          type="date"
          name="target"
          className={shared.input}
          value={target}
          onChange={(e) => {
            setTarget(e.target.value)
            setConfirmed(false)
          }}
        />
      </label>
      <div className={css.row}>
        <label className={workflow.check}>
          <input
            type="checkbox"
            name="confirmed"
            disabled={!target}
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          Confirmed date
        </label>
        <label className={workflow.check}>
          <input type="checkbox" name="done" defaultChecked={item?.done} />
          Completed
        </label>
      </div>
    </>
  )
}

function readFields(
  kind: Kind,
  form: FormData,
  data?: Content,
): SharedMilestone | RecordNote {
  const read = (key: string) => String(form.get(key) ?? '').trim()
  const title = read('title')
  if (kind === 'milestone')
    return {
      ...(data && 'done' in data ? data : {}),
      title,
      target: read('target') || null,
      confirmed: form.has('confirmed'),
      done: form.has('done'),
    }
  const note: RecordNote = {
    ...(data && 'body' in data ? data : {}),
    title,
    body: read('body'),
  }
  for (const key of keys) {
    const value = read(key)
    if (!value) {
      delete note[key]
      continue
    }
    if (listField(key))
      note[key] = value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    else note[key] = value
  }
  return note
}

interface EditorProps {
  kind: Kind
  data?: Content
  save: (data: Content) => void
  busy: boolean
  children: ReactNode
}

export function RecordEditor({
  kind,
  data,
  save,
  busy,
  children,
}: EditorProps) {
  const [draft, setDraft] = useState<Draft | undefined>(() =>
    kind === 'workflow'
      ? { ...newDraft(), ...(data && 'steps' in data ? data : {}) }
      : undefined,
  )
  const [diagram, setDiagram] = useState(false)
  if (draft) {
    const { title, summary, steps, questions } = draft
    return (
      <WorkflowWorkspace name="Shared">
        <div className={workflow.root}>
          <WorkflowView
            item={draft}
            busy={busy}
            diagram={diagram}
            setDiagram={setDiagram}
            setDraft={setDraft}
            onSave={() => save({ title, summary, steps, questions })}
          >
            {children}
          </WorkflowView>
        </div>
      </WorkflowWorkspace>
    )
  }
  return (
    <form
      className={workflow.root}
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy)
          save(readFields(kind, new FormData(event.currentTarget), data))
      }}
    >
      {children}
      <fieldset disabled={busy} className={workflow.fields}>
        <label>
          Title
          <input
            className={shared.input}
            name="title"
            maxLength={kind === 'milestone' ? 160 : 240}
            required
            pattern={String.raw`.*\S.*`}
            defaultValue={data?.title}
          />
        </label>
        {kind === 'milestone' ? (
          <MilestoneFields item={data && 'done' in data ? data : undefined} />
        ) : (
          <NoteFields
            review={kind === 'review'}
            note={data && 'body' in data ? data : undefined}
          />
        )}
      </fieldset>
    </form>
  )
}

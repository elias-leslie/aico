import { isPlanStatus, laneNames, planMeta } from '@aico/shared/project-plan'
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
  environment: 'Environment',
  owner: 'Owner',
  assignee: 'Assignee',
  role: 'Role',
  estimate: 'Estimate',
  next: 'Next step',
  blocker: 'Blocker',
  constraint: 'Constraint',
  question: 'Question',
  resolution: 'Resolution',
  rationale: 'Rationale',
  risk: 'Risk',
  target: 'Target',
  timeZone: 'Time zone',
  source: 'Source',
  url: 'Link',
  preview: 'Preview',
  branch: 'Branch',
  base: 'Base',
  commit: 'Commit',
  revision: 'Revision',
  deployment: 'Deployment',
  rollback: 'Rollback',
  dependencies: 'Dependencies',
  files: 'Files',
  checks: 'Checks',
} satisfies Record<Exclude<keyof RecordNote, 'title' | 'body'>, string>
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
const linkField = (key: Field) => key === 'url' || key === 'preview'

export function statusLabel(value: string) {
  return Object.hasOwn(reviewStates, value)
    ? reviewStates[value as keyof typeof reviewStates]
    : value
}

// Plan owns these fields. Resolution starts from the selected signed version.
function managedField(key: Field, data?: RecordNote | SharedMilestone) {
  if (!data || !('done' in data)) return false
  return (
    key === 'target' ||
    (key === 'status' && isPlanStatus(data)) ||
    (key === 'source' && data.source?.startsWith('roadmap:'))
  )
}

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
  const plan = 'done' in data && isPlanStatus(data) ? planMeta(data) : null
  return (
    <>
      {'done' in data ? (
        <p>
          {data.done ? 'Completed' : data.confirmed ? 'Confirmed' : 'Tentative'}
          {data.target ? ` · ${formatDateLong(data.target)}` : ' · No date set'}
        </p>
      ) : (
        data.body && <p className={css.text}>{data.body}</p>
      )}
      <dl className={css.facts}>
        {plan && (
          <div>
            <dt>Plan</dt>
            <dd>
              {[laneNames[plan.lane], plan.phase, plan.priorStatus]
                .filter(Boolean)
                .join(' · ')}
            </dd>
          </div>
        )}
        {keys.map((key) => {
          if (managedField(key, data)) return null
          const value = data[key]
          if (!value?.length) return null
          return (
            <div key={key}>
              <dt>{fields[key]}</dt>
              <dd>
                {Array.isArray(value) ? (
                  value.join('\n')
                ) : key === 'status' ? (
                  statusLabel(value)
                ) : linkField(key) && /^https:\/\//i.test(value) ? (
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

function fieldText(value: string | string[] | null | undefined) {
  return Array.isArray(value) ? value.join('\n') : (value ?? '')
}

function MetadataFields({
  kind,
  item,
}: {
  kind: Kind
  item?: RecordNote | SharedMilestone
}) {
  const primary: Field[] =
    kind === 'review'
      ? ['revision', 'status']
      : kind === 'delivery'
        ? ['environment', 'status', 'revision']
        : []
  const extra: Field[] = []
  for (const key of keys) {
    if (primary.includes(key) || managedField(key, item)) continue
    if (item?.[key]?.length) primary.push(key)
    else extra.push(key)
  }
  function field(key: Field) {
    const value = fieldText(item?.[key])
    const revision = kind === 'review' && key === 'revision'
    const hash = key === 'commit' || key === 'base'
    const list = listField(key)
    return (
      <label key={key}>
        {fields[key]}
        {kind === 'review' && key === 'status' ? (
          <select className={shared.input} name={key} defaultValue={value}>
            {Object.entries(reviewStates).map(([status, label]) => (
              <option key={status} value={status}>
                {label}
              </option>
            ))}
          </select>
        ) : list ||
          key === 'next' ||
          key === 'blocker' ||
          value.includes('\n') ? (
          <textarea
            name={key}
            rows={list ? 3 : 2}
            maxLength={list ? undefined : 2000}
            placeholder={list ? 'One per line' : undefined}
            defaultValue={value}
            className={shared.input}
            readOnly={revision && !!item}
          />
        ) : (
          <input
            name={key}
            defaultValue={value}
            className={shared.input}
            required={revision}
            readOnly={revision && !!item}
            maxLength={2000}
            pattern={hash ? '[a-fA-F0-9]{7,64}' : undefined}
            title={hash ? 'Use 7 to 64 hexadecimal characters.' : undefined}
            type={linkField(key) ? 'url' : key === 'target' ? 'date' : 'text'}
            placeholder={
              key === 'timeZone'
                ? 'America/New_York'
                : linkField(key)
                  ? 'https://'
                  : undefined
            }
          />
        )}
      </label>
    )
  }
  return (
    <>
      {primary.length > 0 && (
        <div className={css.grid}>{primary.map(field)}</div>
      )}
      {extra.length > 0 && (
        <details>
          <summary>
            {primary.length ? 'More fields' : 'People, status, links and more'}
          </summary>
          <div className={css.grid}>{extra.map(field)}</div>
        </details>
      )}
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
  const item: SharedMilestone | RecordNote =
    kind === 'milestone'
      ? {
          ...(data && 'done' in data ? data : {}),
          title,
          target: read('target') || null,
          confirmed: form.has('confirmed'),
          done: form.has('done'),
        }
      : {
          ...(data && 'body' in data ? data : {}),
          title,
          body: read('body'),
        }
  for (const key of keys) {
    if (managedField(key, item)) continue
    const raw = String(form.get(key) ?? '')
    if (raw === fieldText(item[key])) continue
    const value = raw.trim()
    if (!value) delete item[key]
    else if (listField(key))
      item[key] = value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    else item[key] = value
  }
  return item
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
          <label>
            Details
            <textarea
              className={shared.input}
              required={kind !== 'review'}
              maxLength={32000}
              name="body"
              rows={5}
              defaultValue={data && 'body' in data ? data.body : undefined}
            />
          </label>
        )}
        <MetadataFields
          kind={kind}
          item={data && !('steps' in data) ? data : undefined}
        />
      </fieldset>
    </form>
  )
}

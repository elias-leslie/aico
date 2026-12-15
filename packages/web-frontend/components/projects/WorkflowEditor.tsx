import type {
  ProjectWorkflow,
  WorkflowContent,
  WorkflowList,
  WorkflowStep,
} from '@aico/shared/project-workflow'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import shared from './ProjectsPage.module.css'
import css from './ProjectWorkflows.module.css'

export type Draft = WorkflowContent &
  Pick<ProjectWorkflow, 'source' | 'notes' | 'editors'> &
  Partial<Pick<ProjectWorkflow, 'id' | 'version'>>

const emptyStep = (): WorkflowStep => ({ title: '', detail: '', branches: [] })
export const newDraft = (): Draft => ({
  title: '',
  summary: '',
  steps: [emptyStep()],
  notes: '',
  source: '',
  questions: [],
  editors: [],
})

// Moving a step must also move every arrow that points to it. An incoming
// arrow prevents deletion until its author has removed or redirected it.
function reorder(steps: WorkflowStep[], from: number, to: number | null) {
  const order = steps.map((_, i) => i)
  order.splice(from, 1)
  if (to !== null) order.splice(to, 0, from)
  const numbers = new Map(order.map((old, i) => [old + 1, i + 1]))
  return order.map((old) => ({
    ...steps[old],
    branches: steps[old].branches.map((branch) => ({
      ...branch,
      to: numbers.get(branch.to)!,
    })),
  }))
}

// The form uses numbered slots so a change to a label never remounts a focused field.
export function numbered<T>(items: T[]) {
  return items.map((value, index) => ({ value, number: index + 1, index }))
}

function replace<T>(list: T[], index: number, value: T | null) {
  return value === null
    ? list.filter((_, i) => i !== index)
    : list.map((item, i) => (i === index ? value : item))
}

function Remove({
  label,
  remove,
  disabled,
}: {
  label: string
  remove: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="lantern-btn small ghost"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={remove}
    >
      <Trash2 size={15} aria-hidden />
    </button>
  )
}

export function WorkflowEditor({
  draft,
  setDraft,
  list,
}: {
  draft: Draft
  setDraft: (next: Draft) => void
  list: WorkflowList
}) {
  const { steps, questions, editors = [] } = draft
  const change = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })

  return (
    <>
      <label>
        Workflow name
        <input
          required
          className={shared.input}
          maxLength={240}
          value={draft.title}
          onChange={(e) => change({ title: e.target.value })}
        />
      </label>
      <label>
        Purpose
        <textarea
          className={shared.input}
          rows={2}
          maxLength={4000}
          value={draft.summary}
          onChange={(e) => change({ summary: e.target.value })}
        />
      </label>
      <h3>Steps</h3>
      {numbered(steps).map(({ value: step, number, index: i }) => {
        const update = (patch: Partial<WorkflowStep>) =>
          change({ steps: replace(steps, i, { ...step, ...patch }) })
        const incoming = steps.findIndex(
          (other, j) =>
            i !== j && other.branches.some((branch) => branch.to === i + 1),
        )
        return (
          <section
            key={number}
            aria-label={`Step ${number}`}
            className={css.card}
          >
            <div className={css.row}>
              <strong className={css.grow}>Step {number}</strong>
              <button
                type="button"
                className="lantern-btn small ghost"
                aria-label={`Move step ${number} up`}
                disabled={!i}
                onClick={() => change({ steps: reorder(steps, i, i - 1) })}
              >
                <ArrowUp size={16} aria-hidden />
              </button>
              <button
                type="button"
                className="lantern-btn small ghost"
                aria-label={`Move step ${number} down`}
                disabled={i === steps.length - 1}
                onClick={() => change({ steps: reorder(steps, i, i + 1) })}
              >
                <ArrowDown size={16} aria-hidden />
              </button>
              <Remove
                label={`Remove step ${number}`}
                disabled={steps.length === 1 || incoming !== -1}
                remove={() => change({ steps: reorder(steps, i, null) })}
              />
            </div>
            {incoming !== -1 && (
              <small>
                To remove this step, first redirect the choice in step{' '}
                {incoming + 1}.
              </small>
            )}
            <label>
              Step {number} name
              <input
                className={shared.input}
                required
                maxLength={240}
                value={step.title}
                onChange={(e) => update({ title: e.target.value })}
              />
            </label>
            <label>
              Details
              <textarea
                className={shared.input}
                rows={Math.max(2, step.detail.split('\n').length)}
                maxLength={8000}
                value={step.detail}
                onChange={(e) => update({ detail: e.target.value })}
              />
            </label>
            {numbered(step.branches).map(
              ({ value: branch, number: choice, index: j }) => {
                const set = (value: typeof branch | null) =>
                  update({ branches: replace(step.branches, j, value) })
                return (
                  <div key={choice} className={css.choice}>
                    <label>
                      Choice
                      <input
                        required
                        className={shared.input}
                        value={branch.label}
                        maxLength={240}
                        onChange={(e) =>
                          set({ ...branch, label: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      Go to
                      <select
                        className={shared.input}
                        value={branch.to}
                        onChange={(e) =>
                          set({ ...branch, to: Number(e.target.value) })
                        }
                      >
                        {numbered(steps).map(({ value: s, number: to }) => (
                          <option key={to} value={to}>
                            {to}. {s.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Remove
                      label={`Remove choice ${choice} in step ${number}`}
                      remove={() => set(null)}
                    />
                  </div>
                )
              },
            )}
            <div>
              <button
                className="lantern-btn ghost small"
                type="button"
                onClick={() =>
                  update({
                    branches: [
                      ...step.branches,
                      { label: '', to: Math.min(steps.length, i + 2) },
                    ],
                  })
                }
              >
                <Plus size={14} aria-hidden />
                Add choice
              </button>
            </div>
          </section>
        )
      })}
      <div>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => change({ steps: [...steps, emptyStep()] })}
        >
          <Plus size={14} aria-hidden />
          Add step
        </button>
      </div>
      <h3>Questions</h3>
      {numbered(questions).map(({ value: q, number, index: i }) => (
        <div key={number} className={css.row}>
          <label className={css.grow}>
            Question {number}
            <textarea
              className={shared.input}
              rows={Math.max(2, q.split('\n').length)}
              required
              maxLength={4000}
              value={q}
              onChange={(e) =>
                change({ questions: replace(questions, i, e.target.value) })
              }
            />
          </label>
          <Remove
            label={`Remove question ${number}`}
            remove={() => change({ questions: replace(questions, i, null) })}
          />
        </div>
      ))}
      <div>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => change({ questions: [...questions, ''] })}
        >
          <Plus size={14} aria-hidden />
          Add question
        </button>
      </div>
      <label>
        Shared notes
        <textarea
          className={shared.input}
          rows={5}
          maxLength={32000}
          value={draft.notes}
          onChange={(e) => change({ notes: e.target.value })}
        />
      </label>
      {list.owner && (
        <>
          <label>
            Source file name (optional)
            <input
              className={shared.input}
              maxLength={512}
              value={draft.source}
              onChange={(e) => change({ source: e.target.value })}
            />
          </label>
          <section className={css.card}>
            <h3>Who can edit?</h3>
            <p>
              Only you and the people you select can see and edit this workflow,
              including its notes.
            </p>
            {list.availableEditors.map(({ email, name }) => (
              <label className={css.check} key={email}>
                <input
                  type="checkbox"
                  checked={editors.includes(email)}
                  onChange={(e) =>
                    change({
                      editors: e.target.checked
                        ? [...editors, email]
                        : editors.filter((x) => x !== email),
                    })
                  }
                />
                {name} · {email}
              </label>
            ))}
            {editors
              .filter(
                (email) =>
                  !list.availableEditors.some((e) => e.email === email),
              )
              .map((email) => (
                <label className={css.check} key={email}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() =>
                      change({ editors: editors.filter((x) => x !== email) })
                    }
                  />
                  {email} lost project access. Uncheck to remove.
                </label>
              ))}
          </section>
        </>
      )}
    </>
  )
}

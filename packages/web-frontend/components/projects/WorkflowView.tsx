import {
  implicitWorkflowSteps,
  type WorkflowList,
  type WorkflowStep,
  workflowTerminals,
} from '@aico/shared/project-workflow'
import {
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  ListOrdered,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Square,
  Workflow,
  X,
} from 'lucide-react'
import {
  Component,
  type Dispatch,
  lazy,
  memo,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useDeferredValue,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import shared from './ProjectsPage.module.css'
import css from './ProjectWorkflows.module.css'
import {
  type Draft,
  emptyStep,
  numbered,
  StepEditor,
  WorkflowEditor,
} from './WorkflowEditor'
import { WorkflowSizeButton } from './WorkflowWorkspace'

const Diagram = memo(
  lazy(async () => ({
    default: (await import('./WorkflowDiagram')).WorkflowDiagram,
  })),
)

class DiagramBoundary extends Component<
  { children: ReactNode; showSteps?: () => void },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    if (this.state.failed) {
      return (
        <div role="alert" className={css.card}>
          <p>Couldn’t display the diagram.</p>
          {this.props.showSteps && (
            <button
              type="button"
              className="lantern-btn"
              onClick={this.props.showSteps}
            >
              Switch to Steps
            </button>
          )}
        </div>
      )
    }
    return (
      <Suspense fallback={<p role="status">Loading diagram…</p>}>
        {this.props.children}
      </Suspense>
    )
  }
}

function Choices({
  steps,
  index,
  onChoose,
  continuation,
}: {
  steps: WorkflowStep[]
  index: number
  onChoose: (index: number, branch: number | null) => void
  continuation?: 'next' | 'end'
}) {
  const { branches } = steps[index]
  if (!branches.length && !continuation) return null
  if (!branches.length && continuation === 'end')
    return (
      <div className={css.end}>
        <CircleCheck size={17} aria-hidden /> End of path
      </div>
    )
  const choices = branches.length
    ? branches
    : [{ label: 'Next', to: index + 2 }]
  return (
    <div className={css.choices}>
      {numbered(choices).map(({ value: { label, to }, number }) => (
        <button
          key={number}
          type="button"
          className={css.branch}
          onClick={() => onChoose(to - 1, branches.length ? number - 1 : null)}
        >
          <span>{label || 'Unnamed choice'}</span>
          <ArrowRight size={15} aria-hidden />
          <span>
            {to}. {steps[to - 1].title || 'Untitled step'}
          </span>
        </button>
      ))}
    </div>
  )
}

export function Steps({
  steps,
  selected,
  onSelect,
}: {
  steps: WorkflowStep[]
  selected?: number | null
  onSelect?: (index: number) => void
}) {
  const prefix = useId()
  const ends = useMemo(() => workflowTerminals(steps), [steps])
  function jump(index: number) {
    onSelect?.(index)
    const target = document.getElementById(prefix + index)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: 'center' })
  }
  return (
    <ol className={css.steps}>
      {numbered(steps).map(({ value: step, number, index }) => (
        <li
          key={number}
          tabIndex={-1}
          id={prefix + index}
          aria-current={selected === index ? 'step' : undefined}
          data-end={ends[index]}
        >
          <span className={css.number} aria-hidden>
            {number}
          </span>
          <div>
            <strong>{step.title}</strong>
            {step.detail && <p>{step.detail}</p>}
            <Choices
              steps={steps}
              index={index}
              onChoose={jump}
              continuation={ends[index] ? 'end' : undefined}
            />
          </div>
        </li>
      ))}
    </ol>
  )
}

function Notes({ item }: { item: Draft }) {
  return (
    <>
      {item.questions.length > 0 && (
        <details className={css.questions}>
          <summary>Questions ({item.questions.length})</summary>
          <ol>
            {numbered(item.questions).map(({ value: question, number }) => (
              <li key={number}>{question}</li>
            ))}
          </ol>
        </details>
      )}
      {item.notes && (
        <div className={css.card}>
          <h3>Shared notes</h3>
          <p>{item.notes}</p>
        </div>
      )}
      {item.source && <small>Source · {item.source}</small>}
    </>
  )
}

// Steps have no stable IDs. Only a unique unchanged name can safely carry
// a position across someone else's insertions, removals and moves.
function uniqueTitles(steps: WorkflowStep[]) {
  const titles = new Map<string, WorkflowStep | null>()
  for (const step of steps) {
    const title = step.title.trim()
    titles.set(title, titles.has(title) ? null : step)
  }
  return titles
}

export function EarlierEdits({
  item,
  current,
  onRestore,
  disabled,
}: {
  item: Draft
  current: Draft
  onRestore: (draft: Draft) => void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const earlier = uniqueTitles(item.steps)
  const now = uniqueTitles(current.steps)
  const restored = current.steps.map((step) => {
    const title = step.title.trim()
    const match = earlier.get(title)
    if (!match || !now.get(title)) return step
    const { position, ...content } = step
    if (position?.x === match.position?.x && position?.y === match.position?.y)
      return step
    return match.position ? { ...content, position: match.position } : content
  })
  const changed = restored.some((step, i) => step !== current.steps[i])
  return (
    <details
      className={css.questions}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Your earlier edits</summary>
      {open && (
        <div className={css.body}>
          <h2>{item.title}</h2>
          {item.summary && <p>{item.summary}</p>}
          {item.editors && current.editors && (
            <div>
              <p>Earlier access · {item.editors.join(', ') || 'Only you'}</p>
              <p>Current access · {current.editors.join(', ') || 'Only you'}</p>
            </div>
          )}
          <DiagramBoundary>
            <Diagram
              steps={item.steps}
              selected={selected}
              onSelect={setSelected}
            />
          </DiagramBoundary>
          {changed && (
            <div className={css.row}>
              <button
                type="button"
                className="lantern-btn small"
                disabled={disabled}
                onClick={() => onRestore({ ...current, steps: restored })}
              >
                Use earlier layout
              </button>
              <small>Only steps with a unique matching name will move.</small>
            </div>
          )}
          <Steps
            steps={item.steps}
            selected={selected}
            onSelect={setSelected}
          />
          <Notes item={item} />
        </div>
      )}
    </details>
  )
}

type Visit = { index: number; via: number | null }
const first: Visit = { index: 0, via: null }

function StepDetails({
  steps,
  index,
  path,
  walk,
  select,
  edit,
}: {
  steps: WorkflowStep[]
  index: number
  path?: Visit[]
  walk: (path: Visit[]) => void
  select: (index: number | null) => void
  edit?: () => void
}) {
  const step = steps[index]
  const current = path?.at(-1)?.index
  const via = path?.at(-1)?.via
  const from = path?.at(-2)
  const answer = via != null && from && steps[from.index]?.branches[via]?.label
  const preview = current !== undefined && current !== index
  return (
    <section
      className={css.inspector}
      aria-label={path ? 'Walkthrough' : 'Step details'}
      tabIndex={-1}
      data-details
    >
      <div className={css.row}>
        <strong className={css.stepNumber}>Step {index + 1}</strong>
        {path ? (
          preview ? (
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => walk(path)}
            >
              <ArrowLeft size={15} aria-hidden />
              Resume at step {current + 1}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="lantern-btn small"
                disabled={path.length === 1}
                onClick={() => walk(path.slice(0, -1))}
              >
                <ArrowLeft size={15} aria-hidden /> Back
              </button>
              <button
                type="button"
                className="lantern-btn small ghost"
                disabled={path.length === 1}
                onClick={() => walk([first])}
              >
                <RotateCcw size={14} aria-hidden /> Restart
              </button>
            </>
          )
        ) : (
          <>
            <button
              type="button"
              className="lantern-btn small"
              disabled={!edit}
              onClick={edit}
            >
              <Pencil size={14} aria-hidden /> Edit step
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              aria-label="Close step details"
              onClick={() => select(null)}
            >
              <X size={16} aria-hidden />
            </button>
          </>
        )}
      </div>
      {path && !preview && path.length > 1 && (
        <small className={css.trail}>
          Path {path.length > 6 && '… → '}
          {path
            .slice(-6)
            .map((visit) => visit.index + 1)
            .join(' → ')}
          {answer && <span> · {answer}</span>}
        </small>
      )}
      <h3 aria-live="polite">{step.title || 'Untitled step'}</h3>
      {step.detail && <p>{step.detail}</p>}
      {!preview && (
        <Choices
          steps={steps}
          index={index}
          continuation={implicitWorkflowSteps(steps)[index] ? 'next' : 'end'}
          onChoose={(index, via) =>
            path ? walk([...path, { index, via }]) : select(index)
          }
        />
      )}
    </section>
  )
}

export function WorkflowView({
  item,
  list,
  busy,
  diagram,
  setDiagram,
  setDraft,
  onSave,
  children,
}: {
  item: Draft
  list?: WorkflowList
  busy: boolean
  diagram: boolean
  setDiagram: (value: boolean) => void
  setDraft: Dispatch<SetStateAction<Draft | undefined>>
  onSave?: () => void
  children: ReactNode
}) {
  const editing = !!onSave
  const steps = useMemo(() => {
    if (!editing) return item.steps
    const ends = workflowTerminals(item.steps)
    return item.steps.map((step, i) =>
      ends[i] && !step.terminal ? { ...step, terminal: true } : step,
    )
  }, [editing, item.steps])
  // Keep the fields synchronous while React schedules the expensive drawing.
  // On blur (including moving to the canvas) render the latest editable steps.
  const [typing, setTyping] = useState(false)
  const deferredSteps = useDeferredValue(typing && diagram ? steps : null)
  const [selection, setSelection] = useState<number | null>(null)
  const selected =
    selection !== null && steps[selection] ? selection : editing ? 0 : null
  const [path, setPath] = useState<Visit[]>()
  const indices = useMemo(() => path?.map((visit) => visit.index), [path])
  const pathBranches = useMemo(
    () => path?.slice(1).map((visit) => visit.via),
    [path],
  )
  const form = useRef<HTMLFormElement>(null)
  const focus = useRef<
    'details' | 'name' | 'invalid' | 'toggle' | 'editor' | 'moved' | null
  >(null)
  const [problem, setProblem] = useState<string>()
  const toggle = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    setPath(undefined)
    if (!editing) setProblem(undefined)
  }, [editing])

  useLayoutEffect(() => {
    const request = focus.current
    if (!request) return
    focus.current = null
    if (request === 'moved') return
    const target =
      request === 'toggle'
        ? toggle.current
        : form.current?.querySelector<HTMLElement>(
            request === 'details'
              ? '[data-details]'
              : request === 'invalid'
                ? 'input:invalid'
                : `[data-step="${selected}"] ${request === 'editor' ? 'strong' : 'input'}`,
          )
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: 'nearest' })
  })

  const select = useCallback((index: number | null) => {
    focus.current = index === null ? 'toggle' : 'details'
    setSelection(index)
  }, [])
  function walk(next: Visit[]) {
    setPath(next)
    select(next[next.length - 1].index)
  }
  const update = useCallback(
    (steps: WorkflowStep[], index?: number) => {
      if (index !== undefined) {
        setSelection(index)
        focus.current = 'name'
      }
      setDraft((current) => current && { ...current, steps })
      setProblem(undefined)
    },
    [setDraft],
  )
  const changeDiagram = useCallback(
    (steps: WorkflowStep[]) => {
      // A drag also selects its node. Keep the canvas in place on release.
      focus.current = 'moved'
      update(steps)
    },
    [update],
  )
  const selectEditor = useCallback((index: number) => {
    if (focus.current !== 'moved') {
      const heading = form.current?.querySelector<HTMLElement>(
        `[data-step="${index}"] strong`,
      )
      if (heading) {
        heading.focus({ preventScroll: true })
        heading.scrollIntoView?.({ block: 'nearest' })
      } else {
        focus.current = 'editor'
      }
    }
    setSelection(index)
  }, [])
  function save() {
    if (!onSave || busy) return
    // The diagram mounts just one editor. Reveal a missing field in another step
    // (or behind the walkthrough) before sending the full draft.
    const invalid = steps.findIndex(
      (step) =>
        !step.title.trim() || step.branches.some((b) => !b.label.trim()),
    )
    if (invalid !== -1) {
      setPath(undefined)
      setSelection(invalid)
      setProblem(`Check the name and choices in step ${invalid + 1}.`)
      focus.current = 'invalid'
      return
    }
    onSave()
  }

  const add = editing && !path && (
    <button
      type="button"
      className="lantern-btn small"
      onClick={() => update([...steps, emptyStep()], steps.length)}
    >
      <Plus size={15} aria-hidden /> Add step
    </button>
  )

  return (
    <form
      ref={form}
      className={css.body}
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      {children}
      <fieldset className={css.fields} disabled={editing && busy}>
        {editing && (
          <div className={css.headingFields}>
            <label>
              Workflow name
              <input
                required
                className={shared.input}
                maxLength={240}
                value={item.title}
                onChange={(e) => setDraft({ ...item, title: e.target.value })}
              />
            </label>
            <label>
              Purpose
              <textarea
                className={shared.input}
                rows={2}
                maxLength={4000}
                value={item.summary}
                onChange={(e) => setDraft({ ...item, summary: e.target.value })}
              />
            </label>
          </div>
        )}
        <div className={css.tools}>
          <div className={css.switcher} role="group" aria-label="Workflow view">
            <button
              type="button"
              ref={toggle}
              aria-pressed={diagram}
              onClick={() => setDiagram(true)}
            >
              <Workflow size={16} aria-hidden /> Diagram
            </button>
            <button
              type="button"
              aria-pressed={!diagram}
              onClick={() => setDiagram(false)}
            >
              <ListOrdered size={16} aria-hidden /> Steps
            </button>
          </div>
          {diagram && add}
          <button
            type="button"
            className="lantern-btn primary"
            onClick={() => {
              if (path) setPath(undefined)
              else walk([first])
            }}
          >
            {path ? (
              <Square size={14} aria-hidden />
            ) : (
              <Play size={14} aria-hidden />
            )}
            {path ? 'End walkthrough' : 'Walk through'}
          </button>
          <WorkflowSizeButton />
        </div>
        {problem && (
          <p role="alert" className={css.error}>
            {problem}
          </p>
        )}
        <div
          className={css.workspace}
          data-split={diagram && selected !== null}
          onFocusCapture={(event) => {
            const field = event.target
            setTyping(
              diagram &&
                (field instanceof HTMLTextAreaElement ||
                  (field instanceof HTMLInputElement && field.type === 'text')),
            )
          }}
          onBlurCapture={() => setTyping(false)}
          onPointerDownCapture={(event) => {
            if (
              typing &&
              event.target instanceof Element &&
              !event.target.closest('[data-step]')
            )
              setTyping(false)
          }}
        >
          {diagram && (
            <DiagramBoundary showSteps={() => setDiagram(false)}>
              <Diagram
                steps={
                  typing && !path && editing && deferredSteps
                    ? deferredSteps
                    : steps
                }
                selected={selected}
                onSelect={editing && !path ? selectEditor : setSelection}
                onChoose={
                  path
                    ? (index, via) => walk([...path, { index, via }])
                    : undefined
                }
                onChange={editing && !path && !busy ? changeDiagram : undefined}
                path={indices}
                pathBranches={pathBranches}
              />
            </DiagramBoundary>
          )}
          {(diagram || path) &&
            selected !== null &&
            (editing && !path ? (
              <StepEditor
                steps={steps}
                index={selected}
                onChange={update}
                onSelect={setSelection}
              />
            ) : (
              <StepDetails
                steps={steps}
                index={selected}
                select={select}
                path={path}
                walk={walk}
                edit={
                  busy
                    ? undefined
                    : () => {
                        focus.current = 'name'
                        setDraft(item)
                      }
                }
              />
            ))}
          {!diagram &&
            !path &&
            (editing ? (
              <>
                {numbered(steps).map(({ index, number }) => (
                  <StepEditor
                    key={number}
                    steps={steps}
                    index={index}
                    onChange={update}
                    onSelect={setSelection}
                  />
                ))}
                <div>{add}</div>
              </>
            ) : (
              <Steps
                steps={steps}
                selected={selected}
                onSelect={setSelection}
              />
            ))}
        </div>
        {editing ? (
          <WorkflowEditor draft={item} setDraft={setDraft} list={list} />
        ) : (
          <Notes item={item} />
        )}
      </fieldset>
    </form>
  )
}

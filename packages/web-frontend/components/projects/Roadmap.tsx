'use client'

import {
  AlertTriangle,
  ArrowRight,
  Check,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import {
  type FormEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useEditRoadmap } from '@/lib/hooks/use-projects'
import {
  blockedReason,
  emptyRoadmapText,
  LANES,
  type ProjectDetail,
  type RoadmapEditOp,
  type RoadmapItem,
  type RoadmapLane,
} from '@/lib/projects'
import { PlanSheet } from './PlanSheet'
import styles from './ProjectsPage.module.css'

const LANE_LABEL: Record<RoadmapLane, string> = {
  now: 'Now',
  next: 'Next',
  later: 'Later',
}

/** Items with a key of their text, counted when two lines read the same. */
function keyed(items: RoadmapItem[]): [string, RoadmapItem, number][] {
  const seen = new Map<string, number>()
  return items.map((item, index) => {
    const n = (seen.get(item.text) ?? 0) + 1
    seen.set(item.text, n)
    return [`${item.text}#${n}`, item, index]
  })
}

interface MenuState {
  lane: RoadmapLane
  index: number
  item: RoadmapItem
  x: number
  y: number
}

interface InlineEditState {
  mode: 'text' | 'blocked'
  lane: RoadmapLane
  index: number
  item: RoadmapItem
  value: string
}

function RoadmapMenu({
  menu,
  busy,
  onMove,
  onEditText,
  onEditBlocked,
  onClearBlocked,
  onDelete,
  onClose,
}: {
  menu: MenuState
  busy: boolean
  onMove: (to: RoadmapLane) => void
  onEditText: () => void
  onEditBlocked: () => void
  onClearBlocked: () => void
  onDelete: () => void
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    menuRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const left = Math.max(8, Math.min(menu.x, vw - 224))
  const top = Math.max(8, Math.min(menu.y, vh - 260))
  const otherLanes = LANES.filter((l) => l.key !== menu.lane)
  const isBlocked = Boolean(menu.item.blocked)

  return (
    <>
      <div className={styles.menuScrim} aria-hidden="true" onClick={onClose} />
      <div
        ref={menuRef}
        className={styles.actionMenu}
        style={{ left, top }}
        role="menu"
        aria-label={`Actions for “${menu.item.text}”`}
        tabIndex={-1}
      >
        <div className={styles.actionMenuHead}>{menu.item.text}</div>
        {otherLanes.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="menuitem"
            className={styles.menuItem}
            disabled={busy}
            onClick={() => onMove(key)}
          >
            <ArrowRight size={14} aria-hidden="true" />
            <span>Move to {label}</span>
          </button>
        ))}
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          disabled={busy}
          onClick={onEditText}
        >
          <Pencil size={14} aria-hidden="true" />
          <span>Edit</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          disabled={busy}
          onClick={onEditBlocked}
        >
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{isBlocked ? 'Edit blocked reason' : 'Mark blocked'}</span>
        </button>
        {isBlocked && (
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            disabled={busy}
            onClick={onClearBlocked}
          >
            <Check size={14} aria-hidden="true" />
            <span>Clear blocked</span>
          </button>
        )}
        <hr className={styles.menuRule} />
        <button
          type="button"
          role="menuitem"
          className={`${styles.menuItem} ${styles.menuDanger}`}
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={14} aria-hidden="true" />
          <span>Delete</span>
        </button>
      </div>
    </>
  )
}

function RoadmapLine({
  item,
  lane,
  index,
  canEdit,
  editing,
  busy,
  onPlan,
  onOpenMenu,
  onChangeInline,
  onSubmitInline,
  onCancelInline,
}: {
  item: RoadmapItem
  lane: RoadmapLane
  index: number
  canEdit: boolean
  editing: InlineEditState | null
  busy: boolean
  onPlan: (path: string) => void
  onOpenMenu: (state: MenuState) => void
  onChangeInline: (value: string) => void
  onSubmitInline: () => void
  onCancelInline: () => void
}) {
  const blocked = !!item.blocked
  const editable = canEdit && !item.raw
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  const openFromButton = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    onOpenMenu({
      lane,
      index,
      item,
      x: rect.right - 210,
      y: rect.bottom + 4,
    })
  }

  const openFromContext = (event: MouseEvent<HTMLLIElement>) => {
    if (!editable || editing) return
    event.preventDefault()
    onOpenMenu({
      lane,
      index,
      item,
      x: event.clientX,
      y: event.clientY,
    })
  }

  const handleInlineSubmit = (event: FormEvent) => {
    event.preventDefault()
    onSubmitInline()
  }

  if (editing?.mode === 'text') {
    return (
      <li
        className={`${styles[lane]} ${styles.roadmapRow} ${styles.editingRow}`}
      >
        <span className={styles.dot} aria-hidden="true" />
        <form className={styles.inlineForm} onSubmit={handleInlineSubmit}>
          <input
            ref={inputRef}
            type="text"
            className={`${styles.input} ${styles.inputCompact}`}
            aria-label={`Edit plan item in ${LANE_LABEL[lane]}`}
            value={editing.value}
            maxLength={1000}
            disabled={busy}
            onChange={(event) => onChangeInline(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onCancelInline()
              }
            }}
          />
          <button
            type="submit"
            className="lantern-btn primary small"
            disabled={busy || !editing.value.trim()}
          >
            Save
          </button>
          <button
            type="button"
            className="lantern-btn ghost small"
            disabled={busy}
            onClick={onCancelInline}
          >
            Cancel
          </button>
        </form>
      </li>
    )
  }

  return (
    <li
      className={`${styles[lane]} ${styles.roadmapRow} ${blocked ? styles.blocked : ''} ${item.raw ? styles.raw : ''}`}
      title={blocked ? blockedReason(item) : undefined}
      onContextMenu={openFromContext}
    >
      <span className={styles.dot} aria-hidden="true" />
      <span className={styles.tx}>
        {item.text}
        {blocked && (
          <span className={styles.blockedNote}>{blockedReason(item)}</span>
        )}
        {editing?.mode === 'blocked' && (
          <form className={styles.blockedForm} onSubmit={handleInlineSubmit}>
            <input
              ref={inputRef}
              type="text"
              className={`${styles.input} ${styles.inputCompact}`}
              placeholder="Blocked reason"
              aria-label={`Blocked reason for “${item.text}”`}
              value={editing.value}
              maxLength={200}
              disabled={busy}
              onChange={(event) => onChangeInline(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  onCancelInline()
                }
              }}
            />
            <button
              type="submit"
              className="lantern-btn primary small"
              disabled={busy || !editing.value.trim()}
            >
              Save
            </button>
            <button
              type="button"
              className="lantern-btn ghost small"
              disabled={busy}
              onClick={onCancelInline}
            >
              Cancel
            </button>
          </form>
        )}
      </span>
      <span className={styles.meta}>
        {item.session && (
          <a href={`/?session=${encodeURIComponent(item.session)}`}>session</a>
        )}
        {item.plan && (
          <button
            type="button"
            title={`Read the plan: ${item.plan}`}
            aria-label={`Read the plan for “${item.text}”`}
            onClick={() => onPlan(item.plan as string)}
          >
            Doc
          </button>
        )}
        {editable && (
          <button
            type="button"
            className={styles.lineMoreBtn}
            aria-label={`Actions for “${item.text}”`}
            title="Line actions"
            disabled={busy}
            onClick={openFromButton}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
        )}
      </span>
    </li>
  )
}

/** Now, Next and Later as headed groups with inline quick-edit; a project without a roadmap says what would fill it. */
export function Roadmap({
  project,
  canEdit = false,
}: {
  project: ProjectDetail
  canEdit?: boolean
}) {
  const edit = useEditRoadmap(project.id)
  const [plan, setPlan] = useState<string | null>(null)
  const [addingLane, setAddingLane] = useState<RoadmapLane | null>(null)
  const [draftText, setDraftText] = useState('')
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const addInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (addingLane) addInputRef.current?.focus()
  }, [addingLane])

  const runEdit = useCallback(
    (op: RoadmapEditOp, onDone?: () => void) => {
      setError(null)
      edit.mutate(op, {
        onSuccess: () => onDone?.(),
        onError: (err) =>
          setError(
            err instanceof Error ? err.message : 'Couldn’t update ROADMAP.md',
          ),
      })
    },
    [edit],
  )

  const handleAddSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!addingLane) return
    const text = draftText.trim()
    if (!text) return
    runEdit({ op: 'add', lane: addingLane, text }, () => {
      setDraftText('')
      setAddingLane(null)
    })
  }

  const handleInlineSubmit = () => {
    if (!inlineEdit) return
    const value = inlineEdit.value.trim()
    if (!value) return
    if (inlineEdit.mode === 'text') {
      runEdit(
        {
          op: 'edit',
          lane: inlineEdit.lane,
          index: inlineEdit.index,
          text: value,
          expectedText: inlineEdit.item.text,
        },
        () => setInlineEdit(null),
      )
    } else {
      runEdit(
        {
          op: 'edit',
          lane: inlineEdit.lane,
          index: inlineEdit.index,
          blocked: value,
          expectedText: inlineEdit.item.text,
        },
        () => setInlineEdit(null),
      )
    }
  }

  const other = (project.roadmap?.other ?? []).filter(
    (line) => line.trim() && !/^##\s/.test(line),
  )
  const empty =
    project.now.length + project.next.length + project.later.length === 0 &&
    other.length === 0
  const found = project.roadmap ? project.roadmap.found : false

  return (
    <section className={styles.roadmap} aria-label="Project plan">
      {error && (
        <div className={styles.errorBanner} role="alert">
          <span>{error}</span>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {empty && addingLane === null && (
        <p className={styles.empty}>{emptyRoadmapText(found)}</p>
      )}
      {LANES.map(({ key, label, hint }) => {
        const items = project[key]
        const addingHere = addingLane === key
        if (items.length === 0 && !canEdit && !addingHere) return null
        return (
          <div key={key} className={styles.lane}>
            <div className={styles.laneHeadRow}>
              <h2 className={styles.laneHead}>
                {label}
                <span className={styles.laneHint}>{hint}</span>
              </h2>
              {canEdit && (
                <button
                  type="button"
                  className={styles.laneAddBtn}
                  aria-label={`Add item to ${label}`}
                  disabled={edit.isPending}
                  onClick={() => {
                    setError(null)
                    setInlineEdit(null)
                    setMenu(null)
                    if (addingLane === key) {
                      setAddingLane(null)
                      setDraftText('')
                    } else {
                      setAddingLane(key)
                      setDraftText('')
                    }
                  }}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>Add</span>
                </button>
              )}
            </div>
            {(items.length > 0 || addingHere) && (
              <ul className={styles.tl} aria-label={label}>
                {keyed(items).map(([id, item, index]) => {
                  const rowEdit =
                    inlineEdit &&
                    inlineEdit.lane === key &&
                    inlineEdit.index === index
                      ? inlineEdit
                      : null
                  return (
                    <RoadmapLine
                      key={`${key}-${id}`}
                      item={item}
                      lane={key}
                      index={index}
                      canEdit={canEdit}
                      editing={rowEdit}
                      busy={edit.isPending}
                      onPlan={setPlan}
                      onOpenMenu={(state) => {
                        setAddingLane(null)
                        setInlineEdit(null)
                        setMenu(state)
                      }}
                      onChangeInline={(val) =>
                        setInlineEdit((prev) =>
                          prev ? { ...prev, value: val } : null,
                        )
                      }
                      onSubmitInline={handleInlineSubmit}
                      onCancelInline={() => setInlineEdit(null)}
                    />
                  )
                })}
                {addingHere && (
                  <li
                    className={`${styles[key]} ${styles.roadmapRow} ${styles.editingRow}`}
                  >
                    <span className={styles.dot} aria-hidden="true" />
                    <form
                      className={styles.inlineForm}
                      onSubmit={handleAddSubmit}
                    >
                      <input
                        ref={addInputRef}
                        type="text"
                        className={`${styles.input} ${styles.inputCompact}`}
                        placeholder={`New line for ${label}`}
                        aria-label={`New line for ${label}`}
                        value={draftText}
                        maxLength={1000}
                        disabled={edit.isPending}
                        onChange={(event) => setDraftText(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.preventDefault()
                            setAddingLane(null)
                            setDraftText('')
                          }
                        }}
                      />
                      <button
                        type="submit"
                        className="lantern-btn primary small"
                        disabled={edit.isPending || !draftText.trim()}
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        className="lantern-btn ghost small"
                        disabled={edit.isPending}
                        onClick={() => {
                          setAddingLane(null)
                          setDraftText('')
                        }}
                      >
                        Cancel
                      </button>
                    </form>
                  </li>
                )}
              </ul>
            )}
          </div>
        )
      })}
      {other.length > 0 && (
        <div className={styles.lane}>
          <h2 className={styles.laneHead}>
            Other lines
            <span className={styles.laneHint}>
              not under Now, Next or Later
            </span>
          </h2>
          <ul className={styles.tl} aria-label="Other lines">
            {other.map((line, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: static lines, never reordered
                key={index}
                className={`${styles.later} ${styles.raw}`}
              >
                <span className={styles.dot} aria-hidden="true" />
                <span className={styles.tx}>{line.trim()}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {menu && (
        <RoadmapMenu
          menu={menu}
          busy={edit.isPending}
          onClose={() => setMenu(null)}
          onMove={(to) => {
            const target = menu
            setMenu(null)
            runEdit({
              op: 'move',
              from: target.lane,
              index: target.index,
              to,
              expectedText: target.item.text,
            })
          }}
          onEditText={() => {
            const target = menu
            setMenu(null)
            setInlineEdit({
              mode: 'text',
              lane: target.lane,
              index: target.index,
              item: target.item,
              value: target.item.text,
            })
          }}
          onEditBlocked={() => {
            const target = menu
            setMenu(null)
            setInlineEdit({
              mode: 'blocked',
              lane: target.lane,
              index: target.index,
              item: target.item,
              value:
                typeof target.item.blocked === 'string'
                  ? target.item.blocked
                  : '',
            })
          }}
          onClearBlocked={() => {
            const target = menu
            setMenu(null)
            runEdit({
              op: 'edit',
              lane: target.lane,
              index: target.index,
              blocked: null,
              expectedText: target.item.text,
            })
          }}
          onDelete={() => {
            const target = menu
            setMenu(null)
            runEdit({
              op: 'delete',
              lane: target.lane,
              index: target.index,
              expectedText: target.item.text,
            })
          }}
        />
      )}
      {plan && (
        <PlanSheet
          projectId={project.id}
          path={plan}
          onClose={() => setPlan(null)}
        />
      )}
    </section>
  )
}

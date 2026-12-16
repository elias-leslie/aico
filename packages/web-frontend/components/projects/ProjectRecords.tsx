'use client'

import { localTime } from '@aico/shared/time'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BookOpen,
  CheckSquare,
  ChevronRight,
  CircleAlert,
  ClipboardCheck,
  Copy,
  FileText,
  Flag,
  GitFork,
  Link2,
  MessageSquare,
  Package,
  Plus,
  RefreshCw,
  Send,
  Workflow,
} from 'lucide-react'
import { useRef, useState } from 'react'
import {
  type Content,
  type Head,
  type Kind,
  projectRecords,
  type RecordAction,
  type RecordsSnapshot,
  recordKinds,
  type SharedRecord,
} from '@/lib/api/project-records'
import { ApiError } from '@/lib/api-fetch'
import css from './ProjectRecords.module.css'
import shared from './ProjectsPage.module.css'
import workflow from './ProjectWorkflows.module.css'
import { RecordContent, RecordEditor } from './RecordContent'
import { ShareRecord } from './ShareRecord'

const icons = {
  handoff: Send,
  work: CheckSquare,
  decision: GitFork,
  review: ClipboardCheck,
  milestone: Flag,
  workflow: Workflow,
  knowledge: BookOpen,
  reference: Link2,
  comment: MessageSquare,
  delivery: Package,
  incident: CircleAlert,
  standard: FileText,
}
const kinds = Object.keys(recordKinds) as Kind[]
const states = {
  off: 'Off',
  saved: 'Saved locally',
  published: 'Published',
  applied: 'Applied',
  conflict: 'Conflict',
  blocked: 'Blocked',
}
type Editor = {
  id: string
  kind: Kind
  original?: SharedRecord
  data?: Content
}
const versions = (record: SharedRecord) =>
  record.heads.map((h) => h.version).sort()

function reveal(node: HTMLElement | null) {
  node?.scrollIntoView?.({ block: 'center' })
}

function Version({ head }: { head: Head }) {
  return (
    <div className={css.version}>
      <small>
        {head.author} · {localTime(head.at)} · {states[head.state]} ·{' '}
        <span title={head.version}>{head.version.slice(0, 8)}</span>
      </small>
      <h3>{head.data?.title ?? 'Removed'}</h3>
      {head.data && <RecordContent data={head.data} />}
    </div>
  )
}

function RecordRow({
  record,
  editable,
  edit,
  remove,
}: {
  record: SharedRecord
  editable: boolean
  edit: (editor: Editor) => void
  remove: () => void
}) {
  const [open, setOpen] = useState(false)
  const { kind, heads } = record
  const first = heads.find((h) => h.data) ?? heads[0]
  const conflict = heads.length > 1
  const Icon = icons[kind]
  const history = record.history
  const editButton = (data: Content | null) =>
    editable &&
    data && (
      <button
        type="button"
        className="lantern-btn"
        onClick={() => edit({ id: record.id, kind, original: record, data })}
      >
        {conflict ? 'Start with this version' : 'Edit'}
      </button>
    )
  return (
    <details
      className={css.record}
      data-conflict={conflict}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Icon size={18} aria-hidden />
        <div>
          <strong>{first.data?.title ?? 'Removed'}</strong>
          <small>
            {recordKinds[kind]} · {first.author} · {localTime(first.at)}
          </small>
        </div>
        <span
          className={css.state}
          data-state={conflict ? 'conflict' : first.state}
        >
          {conflict ? `${heads.length} versions` : states[first.state]}
        </span>
        <ChevronRight size={16} aria-hidden />
      </summary>
      {open && (
        <div className={css.section}>
          {conflict ? (
            <>
              <p>
                {editable
                  ? 'Choose a starting version and combine any changes you want to keep. Saving replaces all current versions.'
                  : 'These versions have conflicting changes.'}
              </p>
              <div className={css.compare}>
                {heads.map((head) => (
                  <div key={head.version}>
                    <Version head={head} />
                    {editButton(head.data)}
                  </div>
                ))}
              </div>
            </>
          ) : (
            first.data && <RecordContent data={first.data} />
          )}
          <div className={css.row}>
            {!conflict && editButton(first.data)}
            {!!history?.length && (
              <details className={css.history}>
                <summary>Earlier versions ({history.length})</summary>
                {history.map((h) => (
                  <Version key={h.version} head={h} />
                ))}
              </details>
            )}
            {editable && (
              <button
                className="lantern-btn danger"
                type="button"
                onClick={() => {
                  if (
                    window.confirm(
                      conflict
                        ? 'Remove all current versions of this shared record?'
                        : 'Remove this shared record for everyone?',
                    )
                  )
                    remove()
                }}
              >
                {conflict ? 'Remove all versions' : 'Remove'}
              </button>
            )}
          </div>
        </div>
      )}
    </details>
  )
}

export default function ProjectRecords({
  project,
  viewer,
  owner,
}: {
  project: string
  viewer: string | null
  owner: boolean
}) {
  const client = useQueryClient()
  const queryKey = ['project-records', project, viewer]
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      // Display the local copy while the exchange started by GET completes.
      if (!client.getQueryData<RecordsSnapshot>(queryKey)?.enabled) {
        const cached = await projectRecords(project, undefined, signal)
        if (!cached.enabled || signal.aborted) return cached
        client.setQueryData(queryKey, cached)
      }
      return projectRecords(project, { action: 'sync' }, signal)
    },
    refetchOnMount: 'always',
    refetchOnReconnect: 'always',
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  })
  const [panel, setPanel] = useState<'new' | 'copy' | Editor>()
  const [filter, setFilter] = useState('')
  const top = useRef<HTMLElement>(null)
  function show(next?: typeof panel) {
    update.reset()
    setPanel(next)
    top.current?.focus({ preventScroll: true })
    top.current?.scrollIntoView?.({ block: 'start' })
  }
  const update = useMutation({
    mutationFn: (action: RecordAction) => projectRecords(project, action),
    retry: false,
    onSuccess: async (snapshot, action) => {
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, snapshot)
      if (snapshot.pending) void query.refetch()
      if (action.action === 'save' || action.action === 'share') {
        setFilter('')
        show()
      }
    },
    onError: (error, action) => {
      if (error instanceof ApiError && [403, 409].includes(error.status)) {
        void query.refetch()
        if (action.action === 'share')
          void client.invalidateQueries({
            queryKey: ['record-sources', project],
          })
      }
    },
  })
  const busy = update.isPending
  const snapshot = query.data
  const retry = (
    <button
      type="button"
      className="lantern-btn"
      disabled={query.isFetching}
      onClick={() => void query.refetch()}
    >
      Retry
    </button>
  )
  if (query.isPending) return <p role="status">Loading shared records…</p>
  if (
    !snapshot ||
    (query.error instanceof ApiError &&
      [401, 403, 404].includes(query.error.status))
  ) {
    return <p role="alert">Couldn’t load shared records. {retry}</p>
  }
  const { enabled, canEdit, state, detail, lastSyncAt, pending, records } =
    snapshot
  const writable = enabled && canEdit
  const canReview = !!snapshot.canReview
  const canShare = owner || canReview
  const editor = typeof panel === 'object' ? panel : undefined
  // Bind edits to what the person actually reviewed, even if the query refreshes.
  const original = editor?.original
  const ownReview = (record?: SharedRecord) =>
    canReview &&
    (!record || record.heads.every((h) => h.author === snapshot.author))
  const allowed =
    writable &&
    (panel !== 'copy' || canShare) &&
    (editor?.kind !== 'review' || ownReview(original))
  const latest =
    original &&
    records.find((r) => r.kind === original.kind && r.id === original.id)
  const stale =
    original &&
    (!latest || versions(original).join() !== versions(latest).join())
  const visible = records
    .filter(
      (r) =>
        (r.heads.length > 1 || r.heads[0]?.data) &&
        (!filter || r.kind === filter),
    )
    .sort(
      (a, b) =>
        Number(b.heads.length > 1) - Number(a.heads.length > 1) ||
        b.heads[0].at - a.heads[0].at,
    )
  const submit = (action: RecordAction) => {
    if (allowed && !busy && !stale) update.mutate(action)
  }
  const failure = update.error && (
    <p role="alert" ref={reveal}>
      {update.error.message}
    </p>
  )
  const cancel = (
    <button
      type="button"
      className="lantern-btn"
      disabled={busy}
      onClick={() => show()}
    >
      Cancel
    </button>
  )
  return (
    <section
      className={css.root}
      aria-label="Shared records"
      ref={top}
      tabIndex={-1}
    >
      <div className={css.row}>
        <h2>Shared records</h2>
        <span className={css.state} data-state={state}>
          {states[state]}
        </span>
        {!panel && (
          <button
            type="button"
            className="lantern-btn"
            disabled={busy || query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={14} aria-hidden />
            {query.isFetching ? 'Syncing…' : enabled ? 'Sync' : 'Refresh'}
          </button>
        )}
      </div>
      <div role="status">
        {detail && detail !== `${states[state]}.` && <p>{detail}</p>}
        {enabled && (
          <small>
            {[
              !canEdit && 'Read only',
              pending > 0 && `${pending} pending`,
              lastSyncAt === null
                ? 'No sync yet'
                : `Last sync ${localTime(lastSyncAt)}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        )}
      </div>
      {query.error && (
        <p role="alert">Couldn’t refresh shared records. {retry}</p>
      )}
      {!editor && failure}
      {enabled && !panel && (
        <>
          <div className={css.row}>
            <select
              className={shared.input}
              aria-label="Filter by type"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="">All types</option>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {recordKinds[k]}
                </option>
              ))}
            </select>
            {writable && (
              <>
                {canShare && (
                  <button
                    type="button"
                    disabled={busy}
                    className="lantern-btn"
                    onClick={() => show('copy')}
                  >
                    <Copy size={15} aria-hidden /> Share a copy
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  className="lantern-btn primary"
                  onClick={() => show('new')}
                >
                  <Plus size={16} aria-hidden /> New record
                </button>
              </>
            )}
          </div>
          <div>
            {!visible.length && (
              <p className={css.empty}>
                {filter ? 'No records of this type.' : 'No shared records yet.'}
              </p>
            )}
            {visible.map((record) => (
              <RecordRow
                key={record.kind + record.id}
                record={record}
                editable={
                  writable &&
                  !busy &&
                  (record.kind !== 'review' || ownReview(record))
                }
                edit={show}
                remove={() =>
                  submit({
                    action: 'remove',
                    kind: record.kind,
                    id: record.id,
                    parents: versions(record),
                  })
                }
              />
            ))}
          </div>
        </>
      )}
      {writable && panel === 'new' && (
        <>
          <div className={css.row}>
            <h2>New shared record</h2>
            {cancel}
          </div>
          <div className={css.types}>
            {kinds.map((kind) => {
              if (kind === 'review' && !canReview) return null
              const Icon = icons[kind]
              return (
                <button
                  key={kind}
                  className="lantern-btn"
                  type="button"
                  onClick={() => show({ kind, id: crypto.randomUUID() })}
                >
                  <Icon size={17} aria-hidden /> {recordKinds[kind]}
                </button>
              )
            })}
          </div>
        </>
      )}
      {writable && canShare && panel === 'copy' && (
        <ShareRecord
          key={String(owner) + String(canReview)}
          project={project}
          owner={owner}
          viewer={viewer}
          canReview={canReview}
          records={records}
          busy={busy}
          submit={submit}
          close={() => show()}
        />
      )}
      {allowed && editor && (
        <RecordEditor
          kind={editor.kind}
          data={editor.data}
          busy={busy}
          save={(data) =>
            submit({
              action: 'save',
              kind: editor.kind,
              data,
              id: editor.id,
              parents: original ? versions(original) : [],
            })
          }
        >
          <div className={workflow.bar} data-record-controls="">
            <strong>
              {original ? 'Edit' : 'New'} shared {editor.kind}
            </strong>
            {cancel}
            <button
              type="submit"
              disabled={busy || stale}
              className="lantern-btn primary"
            >
              {busy
                ? 'Saving…'
                : original && original.heads.length > 1
                  ? 'Save resolution'
                  : 'Save'}
            </button>
          </div>
          {!stale && failure}
          {stale && (
            <div role="alert" ref={reveal}>
              {latest?.heads.some((h) => h.data) ? (
                <>
                  <p>
                    This record changed. Compare the latest version below before
                    replacing it with your edits.
                  </p>
                  <button
                    type="button"
                    className="lantern-btn"
                    onClick={() => show({ ...editor, original: latest })}
                  >
                    Continue with my edits
                  </button>
                </>
              ) : (
                'Someone removed this record. You can still copy your edits below.'
              )}
            </div>
          )}
          {latest && (stale || latest.heads.length > 1) && (
            <details open={!!stale}>
              <summary>Compare current versions</summary>
              <div className={css.compare}>
                {latest.heads.map((h) => (
                  <Version key={h.version} head={h} />
                ))}
              </div>
            </details>
          )}
        </RecordEditor>
      )}
      {panel && !allowed && cancel}
    </section>
  )
}

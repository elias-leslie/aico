'use client'

import { overlaps, teamWorkNote, validWorkPath } from '@aico/shared/team-work'
import { localTime } from '@aico/shared/time'
import * as Dialog from '@radix-ui/react-dialog'
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { ClipboardList, X } from 'lucide-react'
import {
  type CSSProperties,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  type Head,
  projectRecords,
  type RecordAction,
  type RecordNote,
  type SharedRecord,
} from '@/lib/api/project-records'
import { ApiError, isPermanentRefusal } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import styles from './TeamWork.module.css'

const subscribeOnline = (listener: () => void) =>
  onlineManager.subscribe(listener)
const online = () => onlineManager.isOnline() && navigator.onLine

type Work = { id: string; head: Head; data: RecordNote; conflict: boolean }

function activeWork(records: SharedRecord[]) {
  const work: Work[] = []
  for (const { id, kind, heads } of records) {
    if (kind !== 'work') continue
    for (const head of heads) {
      const { data } = head
      if (
        data &&
        'body' in data &&
        data.source === 'team-work' &&
        data.status === 'active'
      )
        work.push({ id, head, data, conflict: heads.length > 1 })
    }
  }
  return work.sort((a, b) => b.head.at - a.head.at)
}

function Overlaps({
  branch,
  paths,
  peers,
}: {
  branch: string
  paths: string[]
  peers: Work[]
}) {
  const onBranch = new Set<string>()
  const onPaths = new Set<string>()
  for (const peer of peers) {
    if (branch && peer.data.branch === branch) onBranch.add(peer.head.author)
    if (
      peer.data.files?.some((file) =>
        paths.some((path) => overlaps(file, path)),
      )
    )
      onPaths.add(peer.head.author)
  }
  if (!onBranch.size && !onPaths.size) return null
  return (
    <div className={styles.warnings}>
      {!!onBranch.size && <p>Same branch as {[...onBranch].join(', ')}</p>}
      {!!onPaths.size && (
        <p>Overlapping paths with {[...onPaths].join(', ')}</p>
      )}
    </div>
  )
}

function WorkRecords({
  project,
  topic,
  actor,
  heartbeatMs,
}: {
  project: string
  topic: string
  actor: string
  heartbeatMs?: number
}) {
  const client = useQueryClient()
  const key = ['team-work', project, actor]
  const live = useSyncExternalStore(subscribeOnline, online, () => true)
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => projectRecords(project, undefined, signal),
    networkMode: 'always',
    retry: false,
    refetchInterval: (q) =>
      live && !isPermanentRefusal(q.state.error) ? heartbeatMs : false,
    gcTime: 0,
  })
  const [title, setTitle] = useState('')
  const [branch, setBranch] = useState('')
  const [pathText, setPathText] = useState('')
  const newId = useRef<string | null>(null)
  const update = useMutation({
    mutationFn: (action: RecordAction) => projectRecords(project, action),
    networkMode: 'always',
    async onSuccess(next, action) {
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData(key, next)
      if (action.action === 'save' && !action.parents) {
        newId.current = null
        setTitle('')
        setBranch('')
        setPathText('')
      }
    },
    async onError(error) {
      if (error instanceof ApiError && [401, 403, 409].includes(error.status))
        await query.refetch()
    },
  })
  const snapshot = isPermanentRefusal(query.error) ? undefined : query.data
  const work = activeWork(snapshot?.records ?? [])
  const paths = [
    ...new Set(
      pathText
        .split('\n')
        .map((path) => path.trim())
        .filter(Boolean),
    ),
  ]
  const invalidPath = paths.some((path) => !validWorkPath(path))
  const shared = work.some((peer) =>
    peer.data.files?.some((file) => paths.some((path) => overlaps(file, path))),
  )

  return (
    <>
      <div className={styles.controls}>
        <a
          href={`/projects?id=${encodeURIComponent(project)}&tab=shared`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Shared records
        </a>
        <button
          type="button"
          className="lantern-btn small"
          disabled={query.isFetching || update.isPending}
          onClick={() => {
            update.reset()
            void query.refetch()
          }}
        >
          Refresh
        </button>
      </div>
      {query.isPending ? (
        <p role="status" className={styles.quiet}>
          Loading shared work…
        </p>
      ) : !snapshot ? (
        <p role="alert" className={styles.warning}>
          Couldn’t load shared work.
        </p>
      ) : (
        <>
          <div className={styles.quiet} role="status">
            {!live && <p>Offline · showing work saved on this device.</p>}
            {query.isError && <p>Couldn’t refresh shared work.</p>}
            <p>{snapshot.detail}</p>
            {snapshot.lastSyncAt !== null && (
              <p>Last sync {localTime(snapshot.lastSyncAt)}</p>
            )}
          </div>
          {snapshot.enabled && (
            <>
              {work.length ? (
                <ul className={styles.items} aria-label="Active work">
                  {work.map((item) => {
                    const { id, head, data, conflict } = item
                    return (
                      <li key={`${id}:${head.version}`}>
                        <div className={styles.itemTop}>
                          <div>
                            <strong>{data.title}</strong>
                            <small>
                              {head.author} · {data.body} · {localTime(head.at)}
                            </small>
                          </div>
                          {snapshot.canEdit &&
                            !conflict &&
                            head.author === snapshot.author && (
                              <button
                                type="button"
                                className="lantern-btn small"
                                aria-label={`Finish ${data.title}`}
                                disabled={update.isPending}
                                onClick={() =>
                                  update.mutate({
                                    action: 'save',
                                    kind: 'work',
                                    id,
                                    parents: [head.version],
                                    data: { ...data, status: 'done' },
                                  })
                                }
                              >
                                Finish
                              </button>
                            )}
                        </div>
                        {data.branch && <code>{data.branch}</code>}
                        {!!data.files?.length && (
                          <p className={styles.paths}>
                            {data.files.join('\n')}
                          </p>
                        )}
                        {head.state === 'saved' && <small>Saved locally</small>}
                        {conflict && (
                          <p className={styles.warning}>
                            Conflicting versions. Compare them in Shared
                            records.
                          </p>
                        )}
                        <Overlaps
                          branch={data.branch ?? ''}
                          paths={data.files ?? []}
                          peers={work.filter((peer) => peer !== item)}
                        />
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className={styles.quiet}>No active work in this project.</p>
              )}
              {snapshot.canEdit ? (
                <form
                  className={styles.form}
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (!title.trim() || invalidPath || update.isPending) return
                    newId.current ??= crypto.randomUUID()
                    update.mutate({
                      action: 'save',
                      kind: 'work',
                      id: newId.current,
                      data: teamWorkNote(
                        title.trim(),
                        topic,
                        branch.trim(),
                        paths,
                      ),
                    })
                  }}
                >
                  <label>
                    Work title
                    <span className="lantern-field">
                      <input
                        placeholder="What are you changing?"
                        value={title}
                        maxLength={240}
                        disabled={update.isPending}
                        onChange={(event) => setTitle(event.target.value)}
                        required
                      />
                    </span>
                  </label>
                  <label>
                    Branch
                    <span className="lantern-field">
                      <input
                        placeholder="Your working branch"
                        value={branch}
                        maxLength={2000}
                        disabled={update.isPending}
                        onChange={(event) => setBranch(event.target.value)}
                      />
                    </span>
                  </label>
                  <label>
                    Repository paths
                    <span className="lantern-field area">
                      <textarea
                        rows={2}
                        value={pathText}
                        disabled={update.isPending}
                        onChange={(event) => setPathText(event.target.value)}
                        placeholder="One file or folder per line"
                      />
                    </span>
                  </label>
                  {invalidPath && (
                    <p className={styles.warning} role="alert">
                      Enter paths relative to the project.
                    </p>
                  )}
                  <Overlaps branch={branch.trim()} paths={paths} peers={work} />
                  <button
                    className="lantern-btn primary small"
                    type="submit"
                    disabled={!title.trim() || invalidPath || update.isPending}
                  >
                    {shared ? 'Start overlapping work' : 'Start work'}
                  </button>
                </form>
              ) : (
                <p className={styles.quiet}>Read only</p>
              )}
            </>
          )}
        </>
      )}
      {update.error && (
        <p className={styles.warning} role="alert">
          {update.error.message}
        </p>
      )}
    </>
  )
}

export function TeamWork({
  heartbeatMs,
  project,
  topic,
}: {
  project: string
  topic: string
  heartbeatMs?: number
}) {
  const auth = useAuthSession()
  const actor = auth.email ?? auth.role
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<CSSProperties>({})
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (next && trigger.current) {
          const rect = trigger.current.getBoundingClientRect()
          setAnchor({
            '--work-top': `${rect.bottom + 8}px`,
            '--work-right': `${window.innerWidth - rect.right}px`,
          } as CSSProperties)
        }
        setOpen(next)
      }}
    >
      <Dialog.Trigger ref={trigger} type="button" className="lantern-btn small">
        <ClipboardList size={15} aria-hidden /> Work
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.panel}
          style={anchor}
          aria-describedby={undefined}
          onPaste={(event) => event.stopPropagation()}
        >
          <header>
            <Dialog.Title>Shared work</Dialog.Title>
            <Dialog.Close
              type="button"
              className="lantern-icon-btn"
              aria-label="Close shared work"
            >
              <X size={16} aria-hidden />
            </Dialog.Close>
          </header>
          {auth.status === 'ready' ? (
            <WorkRecords
              key={JSON.stringify([project, actor])}
              project={project}
              topic={topic}
              actor={actor}
              heartbeatMs={heartbeatMs}
            />
          ) : (
            <p className={styles.quiet}>Shared work is unavailable.</p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

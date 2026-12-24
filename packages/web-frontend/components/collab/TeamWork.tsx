'use client'

import {
  deployed,
  overlaps,
  type TeamDelivery,
  teamWorkNote,
  validWorkPath,
} from '@aico/shared/team-work'
import { localTime } from '@aico/shared/time'
import { useRef, useState } from 'react'
import type { Head, RecordNote, SharedRecord } from '@/lib/api/project-records'
import type { usePlanRecords } from '../projects/use-plan'
import styles from './TeamWork.module.css'

type Work = { id: string; head: Head; data: RecordNote; conflict: boolean }

export function activeWork(records: SharedRecord[]) {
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

const deliveryState = {
  pending: 'Pending',
  deploying: 'Deploying',
  verified: 'Verified',
  conflict: 'Conflict',
  failed: 'Failed',
  unverified: 'Unverified',
} satisfies Record<TeamDelivery['status'], string>

function DeliveryStatus({
  deliveries = [],
  records,
  unavailable,
}: {
  deliveries?: TeamDelivery[]
  records: SharedRecord[]
  unavailable?: boolean
}) {
  // A signed claim can report a commit. Only the executor can verify its
  // deployment. A database or directory update does not verify a site build.
  const changes = records
    .flatMap(({ kind, heads }) =>
      kind !== 'work'
        ? []
        : heads.flatMap(({ data, author, version, at, state }) =>
            data &&
            'body' in data &&
            data.source === 'team-work' &&
            data.commit &&
            !deployed(data.commit, deliveries)
              ? [
                  {
                    author,
                    version,
                    at,
                    state,
                    commit: data.commit,
                    branch: data.branch,
                    conflict: heads.length > 1,
                  },
                ]
              : [],
          ),
    )
    .sort((a, b) => b.at - a.at)
  return (
    <>
      {unavailable && (
        <p role="status" className={styles.warning}>
          Couldn’t reach the hub to check deployments.
        </p>
      )}
      {!!deliveries.length && (
        <ul aria-label="Deployments" className={styles.items}>
          {deliveries.map(
            ({ target, component, revision, status, at, recovery }) => (
              <li key={`${target}/${component ?? 'site'}/${status}/${at}`}>
                <div className={styles.itemTop}>
                  <strong>
                    {target === 'review' ? 'Review' : target} ·{' '}
                    {component ?? 'site'}
                  </strong>
                  <span
                    className={
                      ['conflict', 'failed', 'unverified'].includes(status)
                        ? styles.warning
                        : undefined
                    }
                  >
                    {deliveryState[status]}
                  </span>
                </div>
                <small>
                  {revision && <code>{revision.slice(0, 12)} · </code>}
                  {localTime(at)}
                </small>
                {recovery && <small>{recovery}</small>}
              </li>
            ),
          )}
        </ul>
      )}
      {!!changes.length && (
        <details className={styles.changes}>
          <summary>
            {unavailable
              ? 'Reported commits'
              : 'Commits without a matching deployment'}{' '}
            ({changes.length})
          </summary>
          <ul className={styles.items}>
            {changes.map(
              ({ author, version, at, state, commit, branch, conflict }) => (
                <li key={version}>
                  <code>
                    {commit.slice(0, 12)} · {branch}
                  </code>
                  <small>
                    {author} · {localTime(at)}
                    {state === 'saved' && ' · Saved locally'}
                  </small>
                  {conflict && (
                    <p className={styles.warning}>
                      Conflicting versions. Compare them in Shared records.
                    </p>
                  )}
                </li>
              ),
            )}
          </ul>
        </details>
      )}
    </>
  )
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

export function TeamWork({
  project,
  topic,
  records: { snapshot, live, query, update },
  work,
}: {
  project: string
  topic: string
  records: ReturnType<typeof usePlanRecords>
  work: Work[]
}) {
  const [title, setTitle] = useState('')
  const [branch, setBranch] = useState('')
  const [pathText, setPathText] = useState('')
  const newId = useRef<string | null>(null)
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
    <div className={styles.panel}>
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
              <DeliveryStatus
                deliveries={snapshot.deliveries}
                unavailable={snapshot.deliveryUnavailable}
                records={snapshot.records}
              />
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
                    update.mutate(
                      {
                        action: 'save',
                        kind: 'work',
                        id: newId.current,
                        data: teamWorkNote(
                          title.trim(),
                          topic,
                          branch.trim(),
                          paths,
                        ),
                      },
                      {
                        onSuccess: () => {
                          newId.current = null
                          setTitle('')
                          setBranch('')
                          setPathText('')
                        },
                      },
                    )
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
    </div>
  )
}

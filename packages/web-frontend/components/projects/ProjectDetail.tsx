'use client'

import { ExternalLink, Plus, Settings } from 'lucide-react'
import Link from 'next/link'
import { lazy, Suspense, useState } from 'react'
import { requestNewSession } from '@/lib/frame/new-session-request'
import { openProjectWindow } from '@/lib/frame/project-window'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClock } from '@/lib/hooks/use-clock'
import { useProjectDetail } from '@/lib/hooks/use-projects'
import { useWorkActivity } from '@/lib/hooks/use-work-activity'
import {
  agentsText,
  type ProjectDetail as Detail,
  isBillingEnabled,
  type Place,
  type ProblemKind,
  type ProjectTab,
  placeLine,
  placeName,
  powerActions,
  powerButtonText,
  problemText,
  resolveProjectTab,
  runStateText,
  unknownReason,
} from '@/lib/projects'
import { AgentsBadge, Beacon, ProblemBadge } from './Badges'
import { BackIcon, PowerIcon } from './icons'
import { Popover } from './Popover'
import { PowerSheet } from './PowerSheet'
import styles from './ProjectsPage.module.css'
import { ProjectServices } from './ServicesDirectory'
import { Timeline } from './Timeline'
import { WorkflowWorkspace } from './WorkflowWorkspace'

const LazyChangesView = lazy(() =>
  import('@/components/changes/ChangesView').then((mod) => ({
    default: mod.ChangesView,
  })),
)
const LazyProjectSettingsSheet = lazy(() =>
  import('./ProjectSettingsSheet').then((mod) => ({
    default: mod.ProjectSettingsSheet,
  })),
)
const LazyProjectTimeTab = lazy(() =>
  import('./ProjectTimeTab').then((mod) => ({ default: mod.ProjectTimeTab })),
)

const ProjectRecords = lazy(() => import('./ProjectRecords'))

const ProjectWorkflows = lazy(() =>
  import('./ProjectWorkflows').then(
    (module) => ({ default: module.ProjectWorkflows }),
    () => ({
      default: () => (
        <p role="alert">
          Couldn’t load workflows. Reload the page to try again.
        </p>
      ),
    }),
  ),
)

function PlaceRow({
  place,
  onOpen,
  now,
}: {
  place: Place
  onOpen?: () => void
  now: number
}) {
  const name = placeName(place)
  const state = runStateText[place.state]
  const actions = onOpen && powerActions(place)
  const note = place.busy
    ? ` · ${placeLine(place, now)}`
    : !place.power
      ? ' · can’t be changed from here'
      : place.state === 'unknown'
        ? ` · ${unknownReason(place)}`
        : ''
  return (
    <div className={styles.place}>
      {actions ? (
        <button
          type="button"
          className={styles.powerBtn}
          aria-label={powerButtonText(place).full}
          title={powerButtonText(place).full}
          onClick={onOpen}
        >
          <span
            className={styles.power}
            data-state={place.busy ? 'starting' : place.state}
            aria-hidden="true"
          >
            <PowerIcon />
          </span>
          <span className={styles.powerWord}>
            {powerButtonText(place).short}
          </span>
        </button>
      ) : (
        <span
          className={styles.power}
          data-state={place.busy ? 'starting' : place.state}
          data-indicator="true"
          role="img"
          aria-label={`${name}: ${state.toLowerCase()}${note}`}
          title={`${state}${note}`}
        >
          <PowerIcon />
        </span>
      )}
      <span className={styles.where} title={place.label}>
        {name}
      </span>
      <span className={styles.sub}>
        {[
          !place.busy && place.state === 'running' && state,
          placeLine(place, now),
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </div>
  )
}

function Machines({
  project,
  now,
  canPower,
}: {
  project: Detail
  now: number
  canPower: boolean
}) {
  // A background refresh must never move a confirmation to another guest.
  const [selected, select] = useState<Place | null>(null)
  const index = project.places.findIndex(
    (p) =>
      selected &&
      p.key === selected.key &&
      p.id === selected.id &&
      p.kind === selected.kind,
  )
  const place = project.places[index]
  const actions = canPower && place && powerActions(place)
  if (!project.places.length) return null
  return (
    <section className={styles.places}>
      <h2 className={styles.fieldLabelInline}>Project machines</h2>
      {project.places.map((item) => (
        <PlaceRow
          key={item.key ?? placeName(item)}
          place={item}
          now={now}
          onOpen={canPower ? () => select(item) : undefined}
        />
      ))}
      {actions && (
        <PowerSheet
          projectId={project.id}
          index={index}
          place={place}
          actions={actions}
          agents={project.agents.length}
          environments={
            project.settings?.environments
              ?.filter((env) => place.key && env.machineKey === place.key)
              .map((env) => env.name) ?? []
          }
          now={now}
          onClose={() => select(null)}
        />
      )}
    </section>
  )
}

/** Rows a popover lists before "+ N more". */
const MAX_ROWS = 5

type SettingsSection = 'billing' | 'environments'

type Open = { type: 'problem'; kind: ProblemKind } | { type: 'agents' } | null

export function ProjectDetail({
  id,
  openProblem,
  initialSettingsOpen = false,
  onSettingsClosed,
  initialTab,
  onBack,
  onNewSession = requestNewSession,
}: {
  id: string
  /** A badge tapped in the list opens its rows here once they arrive. */
  openProblem?: ProblemKind | 'agents' | null
  /** Opens Project Settings automatically (e.g. from `?settings=1`). */
  initialSettingsOpen?: boolean | SettingsSection
  onSettingsClosed?: () => void
  initialTab?: string | null
  onBack?: () => void
  onNewSession?: (id: string) => void
}) {
  const auth = useAuthSession()
  const isOwner = !auth.isCollaborator
  const query = useProjectDetail(id)
  const now = useClock(30_000)
  const [open, setOpen] = useState<Open>(null)
  const [seenFor, setSeenFor] = useState<string>('')
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen)
  const [lastSettings, setLastSettings] = useState(initialSettingsOpen)
  // A reused project window can receive another request from the main chat.
  if (lastSettings !== initialSettingsOpen) {
    setLastSettings(initialSettingsOpen)
    if (initialSettingsOpen) setSettingsOpen(initialSettingsOpen)
  }
  const openSettings = (section?: SettingsSection) => {
    const settings = '/projects?id=' + encodeURIComponent(id) + '&settings=1'
    if (
      !openProjectWindow(section ? settings + '&section=' + section : settings)
    )
      setSettingsOpen(section ?? true)
  }
  const [requestedTab, setRequestedTab] = useState<string | null>(
    initialTab ?? null,
  )

  const wanted = `${id}:${openProblem ?? ''}`
  if (seenFor !== wanted && query.data) {
    setSeenFor(wanted)
    if (openProblem === 'agents') setOpen({ type: 'agents' })
    else if (openProblem) setOpen({ type: 'problem', kind: openProblem })
    else setOpen(null)
  }

  const close = () => setOpen(null)
  const closeSettings = () => {
    setSettingsOpen(false)
    onSettingsClosed?.()
  }

  const project: Detail | undefined = query.data
  const billingOn = project ? isBillingEnabled(project) : false
  const viewChanges = isOwner || auth.permissions?.viewChanges === true
  const activeTab: ProjectTab = resolveProjectTab(
    (!viewChanges && requestedTab === 'changes') ||
      (project?.archived &&
        (requestedTab === 'workflows' || requestedTab === 'shared'))
      ? null
      : requestedTab,
    billingOn,
  )
  const activity = useWorkActivity(
    isOwner && billingOn && activeTab !== 'time' && !settingsOpen,
    () => {
      void fetch(
        '/api/time/projects/' + encodeURIComponent(id) + '/attention',
        { method: 'POST' },
      ).catch(() => {})
    },
  )
  const canStartSession =
    Boolean(project) &&
    !project?.archived &&
    (isOwner ||
      auth.permissions?.interactiveTerminals === true ||
      auth.workProjects?.includes(id))

  return (
    <div className={styles.detail} ref={activity}>
      {onBack && (
        <button
          type="button"
          className={styles.back}
          onClick={onBack}
          data-skip-work-activity
        >
          <BackIcon />
          Projects
        </button>
      )}
      {!project && query.isPending && <DetailSkeleton />}
      {!project && query.isError && (
        <div className={styles.problem} role="alert">
          Couldn’t load this project
          <button
            type="button"
            className="lantern-btn small"
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </div>
      )}
      {project && (
        <>
          <div className={styles.detailHead}>
            <div className={styles.detailTitleWrap}>
              <h1>{project.name}</h1>
              {project.archived && (
                <span className={styles.quietChip}>Archived</span>
              )}
            </div>
            <div className={styles.detailActions}>
              {canStartSession && (
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => onNewSession(project.id)}
                >
                  <Plus size={14} aria-hidden="true" />
                  New session
                </button>
              )}
              {isOwner && (
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label="Project settings"
                  title="Project settings"
                  data-skip-work-activity
                  onClick={() => openSettings()}
                >
                  <Settings size={17} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {project.overview && (
            <p className={styles.overview}>{project.overview}</p>
          )}
          <ProjectServices
            project={project}
            onEdit={isOwner ? () => openSettings('environments') : undefined}
          />
          <Machines
            project={project}
            now={now}
            canPower={isOwner && !project.archived}
          />
          {(project.problems.length > 0 || project.agents.length > 0) && (
            <div className={styles.probs}>
              {project.problems.map((problem) => (
                <ProblemBadge
                  key={problem.kind}
                  kind={problem.kind}
                  count={problem.count}
                  worst={problem.worst}
                  expanded={
                    open?.type === 'problem' && open.kind === problem.kind
                  }
                  onClick={() =>
                    setOpen({ type: 'problem', kind: problem.kind })
                  }
                />
              ))}
              {project.agents.length > 0 && (
                <AgentsBadge
                  count={project.agents.length}
                  expanded={open?.type === 'agents'}
                  onClick={() => setOpen({ type: 'agents' })}
                />
              )}
              {open?.type === 'problem' &&
                (() => {
                  const problem = project.problems.find(
                    (p) => p.kind === open.kind,
                  )
                  if (!problem) return null
                  const rows = problem.rows.slice(0, MAX_ROWS)
                  const more =
                    Math.max(problem.count, problem.rows.length) - rows.length
                  return (
                    <Popover
                      label={problemText(
                        problem.kind,
                        problem.count,
                        problem.worst,
                      )}
                      onClose={close}
                    >
                      <ul>
                        {rows.map((row) => (
                          <li key={row.name}>
                            {row.name}
                            {row.detail && (
                              <div className={styles.hint}>{row.detail}</div>
                            )}
                          </li>
                        ))}
                        {more > 0 && (
                          <li className={styles.hint}>+ {more} more</li>
                        )}
                      </ul>
                      <div className={styles.acts}>
                        <Link
                          href={`/status?project=${encodeURIComponent(project.id)}`}
                          className="lantern-btn"
                        >
                          Open in Status
                        </Link>
                      </div>
                    </Popover>
                  )
                })()}
              {open?.type === 'agents' && (
                <Popover
                  label={agentsText(project.agents.length)}
                  onClose={close}
                >
                  <ul>
                    {project.agents.map((agent) => (
                      <li key={agent.sessionId}>
                        <Link
                          href={`/?session=${encodeURIComponent(agent.sessionId)}`}
                          title={agent.blocked ? 'Waiting on you' : undefined}
                        >
                          {agent.blocked && <Beacon />}
                          {agent.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </Popover>
              )}
            </div>
          )}
          <div
            className={styles.subtabs}
            role="tablist"
            aria-label="Project sections"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'roadmap'}
              className={
                activeTab === 'roadmap' ? styles.subtabActive : undefined
              }
              onClick={() => setRequestedTab('roadmap')}
            >
              Plan
            </button>
            {!project.archived && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'workflows'}
                className={
                  activeTab === 'workflows' ? styles.subtabActive : undefined
                }
                onClick={() => setRequestedTab('workflows')}
              >
                Workflows
              </button>
            )}
            {!project.archived && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'shared'}
                className={
                  activeTab === 'shared' ? styles.subtabActive : undefined
                }
                onClick={() => setRequestedTab('shared')}
              >
                Shared
              </button>
            )}
            {viewChanges && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'changes'}
                className={
                  activeTab === 'changes' ? styles.subtabActive : undefined
                }
                onClick={() => setRequestedTab('changes')}
              >
                Changes
              </button>
            )}
            {billingOn && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'time'}
                data-skip-work-activity
                className={
                  activeTab === 'time' ? styles.subtabActive : undefined
                }
                onClick={() => setRequestedTab('time')}
              >
                {isOwner ? 'Billing' : 'Time'}
              </button>
            )}
          </div>
          {activeTab === 'roadmap' && (
            <Timeline
              project={project}
              now={now}
              canEdit={auth.status === 'ready' && isOwner && !project.archived}
            />
          )}
          {activeTab === 'workflows' && (
            <Suspense fallback={<p role="status">Loading workflows…</p>}>
              <WorkflowWorkspace key={project.id} name={project.name}>
                <ProjectWorkflows project={project.id} viewer={auth.email} />
              </WorkflowWorkspace>
            </Suspense>
          )}
          {activeTab === 'shared' && (
            <Suspense fallback={<p role="status">Loading shared records…</p>}>
              <ProjectRecords
                key={JSON.stringify([project.id, auth.email])}
                project={project.id}
                viewer={auth.email}
                openPlan={() => setRequestedTab('roadmap')}
                owner={auth.status === 'ready' && isOwner}
              />
            </Suspense>
          )}
          {activeTab === 'changes' && (
            <div className={styles.changesPanel}>
              <div className={styles.changesBox}>
                <Suspense fallback={<p role="status">Loading changes…</p>}>
                  <LazyChangesView initialProject={project.id} />
                </Suspense>
              </div>
              <div className={styles.changesFoot}>
                <Link
                  href={`/changes?project=${encodeURIComponent(project.id)}`}
                  className="lantern-btn ghost small"
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  All changes for {project.name}
                </Link>
              </div>
            </div>
          )}
          {activeTab === 'time' && billingOn && (
            <Suspense fallback={<p role="status">Loading time…</p>}>
              <LazyProjectTimeTab
                project={project}
                isOwner={isOwner}
                onOpenSettings={() => openSettings('billing')}
              />
            </Suspense>
          )}
          {settingsOpen && isOwner && (
            <Suspense fallback={null}>
              <LazyProjectSettingsSheet
                project={project}
                openSection={settingsOpen === true ? undefined : settingsOpen}
                onClose={closeSettings}
              />
            </Suspense>
          )}
        </>
      )}
    </div>
  )
}

function DetailSkeleton() {
  return (
    <div role="status" aria-label="Loading project">
      {[40, 85, 70, 60].map((width) => (
        <div
          key={width}
          className={styles.skel}
          style={{ width: `${width}%`, margin: '10px 0' }}
        />
      ))}
    </div>
  )
}

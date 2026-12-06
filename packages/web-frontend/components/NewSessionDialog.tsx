'use client'

import { MAX_PROJECT_NAME, projectIdForName } from '@aico/shared/project-name'
import * as Dialog from '@radix-ui/react-dialog'
import { clsx } from 'clsx'
import { Plus, Search } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  pickerGlance,
  pickerSuffix,
  type QuotaGlance,
  quotaGlances,
} from '@/lib/frame/quota'
import { type AgentTool, useAgentTools } from '@/lib/hooks/use-agent-tools'
import {
  HOST_STATE_LABELS,
  startingLabel,
  useHostProjects,
  useHosts,
} from '@/lib/hooks/use-hosts'
import { useLocalStorageState } from '@/lib/hooks/use-local-storage-state'
import {
  type ProjectSetting,
  useProjectSettings,
} from '@/lib/hooks/use-project-settings'
import {
  type NewProject,
  newProjectFirstMessage,
  useProjectSetup,
} from '@/lib/hooks/use-project-setup'
import { useStatus } from '@/lib/hooks/use-status'
import { useUsage } from '@/lib/hooks/use-usage'
import { sessionHostLabel } from '@/lib/machines'
import { AgentIcon, getAgentColor } from './AgentIcon'
import { SheetHandle, SheetTitleBar } from './SheetChrome'

const SHELL_MODE = 'shell'
const LAST_PROJECT_KEY = 'aico:new-session-project'
const LAST_AGENT_KEY = 'aico:new-session-agent'
const MAX_NAME = 160

interface NewSessionDialogProps {
  isOpen: boolean
  onClose: () => void
  /** Preselected project: the open session's, else the project link's. */
  defaultProjectId?: string | null
  /** `mode` is an agent tool's slug, or `shell`; `host` a Tether peer, or
   * absent for this computer; `name` is the owner's own and `firstMessage`
   * what the agent is told first, when given. A rejection keeps the dialog
   * open with its reason. */
  onStart: (
    projectId: string,
    rootPath: string | null,
    mode: string,
    host?: string,
    name?: string,
    firstMessage?: string,
  ) => void | Promise<void>
  /** The agent of the newest session, for a device that hasn't started one. */
  recentAgentSlug?: string | null
  isMobile?: boolean
}

function matchesProject(project: ProjectSetting, query: string): boolean {
  if (!query) return true
  return (
    project.name.toLowerCase().includes(query) ||
    (project.root_path ?? '').toLowerCase().includes(query)
  )
}

/**
 * Start a session: pick an agent or a shell (the last one used is preselected),
 * then a project, and optionally name it. The picker stays put above the
 * project list, which scrolls on its own.
 */
/** The agent buttons, each with what its subscription has left. */
function AgentChoices({
  tools,
  glances,
  picked,
  onPick,
}: {
  tools: readonly AgentTool[]
  glances: readonly QuotaGlance[]
  picked: string | undefined
  onPick: (slug: string) => void
}) {
  return tools.map((t) => {
    const glance = pickerGlance(glances, [t.slug, ...t.aliases])
    const suffix = glance && pickerSuffix(glance)
    return (
      <button
        key={t.slug}
        type="button"
        aria-pressed={t.slug === picked}
        onClick={() => onPick(t.slug)}
        className="lantern-tool"
        title={glance?.answer}
      >
        <AgentIcon slug={t.slug} color={getAgentColor(t.slug, t.color)} />
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate">{t.name}</span>
          {suffix && (
            <span className="truncate text-xs" style={{ color: 'var(--mist)' }}>
              {suffix}
            </span>
          )}
        </span>
      </button>
    )
  })
}

export function NewSessionDialog({
  isOpen,
  onClose,
  defaultProjectId,
  onStart,
  recentAgentSlug,
  isMobile = false,
}: NewSessionDialogProps) {
  const local = useProjectSettings()
  const { enabledTools, defaultTool } = useAgentTools()
  // Only while open, so a closed dialog doesn't poll usage.
  const glances = quotaGlances(useUsage(isOpen).report)
  const [query, setQuery] = useState('')
  const [pickedProjectId, setPickedProjectId] = useState<string | null>(null)
  const [kind, setKind] = useState<'agent' | 'shell'>('agent')
  const [pickedToolSlug, setPickedToolSlug] = useState<string | null>(null)
  const [pickedHost, setPickedHost] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [firstMessage, setFirstMessage] = useState('')
  const [lastToolSlug, setLastToolSlug] = useLocalStorageState<string | null>(
    LAST_AGENT_KEY,
    null,
  )
  const [lastProjectId, setLastProjectId] = useLocalStorageState<string | null>(
    LAST_PROJECT_KEY,
    null,
  )
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [newProjectName, setNewProjectName] = useState<string | null>(null)
  const [newProject, setNewProject] = useState<NewProject | null>(null)
  const {
    hosts,
    isLoading: hostsLoading,
    isError: hostsError,
  } = useHosts(isOpen, starting && !!pickedHost)
  // Status says which machine serves this page: on the Standby, "here" isn't the Workstation.
  useStatus()

  // The pick, else the agent this device started last, else the newest
  // session's, else the registry's default; past one with no plan to the next
  // that has one, unless it is picked.
  const enabledTool = (slug: string | null | undefined) =>
    enabledTools.find((t) => t.slug === slug)
  const rememberedTool =
    enabledTool(lastToolSlug) ?? enabledTool(recentAgentSlug)
  const hasPlan = (candidate: AgentTool | undefined) =>
    !!candidate &&
    pickerGlance(glances, [candidate.slug, ...candidate.aliases])?.state !==
      'no_plan'
  const tool =
    kind === 'agent'
      ? (enabledTool(pickedToolSlug) ??
        [rememberedTool, defaultTool, ...enabledTools].find(hasPlan) ??
        rememberedTool ??
        defaultTool)
      : undefined
  const toolIsLastUsed =
    !!tool && !pickedToolSlug && tool.slug === rememberedTool?.slug
  const host = hosts.some((h) => h.name === pickedHost)
    ? (pickedHost ?? undefined)
    : undefined
  const setup = useProjectSetup(isOpen && !host)
  const creating = newProjectName !== null
  const newProjectId = projectIdForName(newProjectName ?? '')
  const projectNameInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!creating || starting) return
    projectNameInput.current?.focus({ preventScroll: true })
    projectNameInput.current?.scrollIntoView?.({ block: 'center' })
  }, [creating, starting])
  // A session on another host starts in one of that host's projects.
  const remote = useHostProjects(host)
  // A host that is off can't list them; starting there turns it on, and its
  // projects sit at the same paths as here.
  const away =
    !!host &&
    remote.isError &&
    hosts.find((h) => h.name === host)?.state !== 'connected'
  const list = host && !away ? remote : local
  const { isLoading, isError, refetch } = list
  const preparedProject = host ? null : newProject
  const projects = useMemo(() => {
    if (
      !preparedProject ||
      list.projects.some((p) => p.id === preparedProject.id)
    )
      return list.projects
    return [
      { ...preparedProject, enabled: true, mode: SHELL_MODE, display_order: 0 },
      ...list.projects,
    ]
  }, [list.projects, preparedProject])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleProjects = useMemo(
    () => projects.filter((p) => matchesProject(p, normalizedQuery)),
    [projects, normalizedQuery],
  )
  // The pick, else the project in view, else the last one started here, else
  // the first enabled one. A pick from another host's list falls back to
  // those. A project the search hides is not the choice: nothing names it.
  const inList = (id: string | null | undefined) =>
    projects.some((p) => p.id === id) ? id : null
  const projectId =
    inList(pickedProjectId) ??
    inList(defaultProjectId) ??
    inList(lastProjectId) ??
    projects.find((p) => p.enabled !== false)?.id ??
    null
  const project = visibleProjects.find((p) => p.id === projectId)
  const checkProject =
    project?.id === preparedProject?.id ? preparedProject : null
  const verifying = creating || !!checkProject
  const canVerify = tool?.accepts_first_message === true

  const close = () => {
    setQuery('')
    setPickedProjectId(null)
    setKind('agent')
    setPickedToolSlug(null)
    setPickedHost(null)
    setName('')
    setFirstMessage('')
    setNewProjectName(null)
    setNewProject(null)
    setStartError(null)
    setStarting(false)
    onClose()
  }
  const start = async () => {
    if (
      starting ||
      (creating ? !newProjectId || !setup.root || !!host : !project)
    )
      return
    if (verifying && !canVerify) return
    setStarting(true)
    setStartError(null)
    let freshlyCreated = false
    try {
      const prepared = creating
        ? await setup.create(newProjectName.trim())
        : null
      if (prepared) {
        freshlyCreated = true
        setNewProject(prepared)
        setPickedProjectId(prepared.id)
        setQuery('')
        setNewProjectName(null)
      }
      const target = prepared ?? project
      if (!target) return
      const named = name.trim()
      const check = prepared ?? checkProject
      const message = check
        ? newProjectFirstMessage(check, firstMessage.trim())
        : tool
          ? firstMessage.trim()
          : ''
      const extra: [string?, string?, string?] = message
        ? [host, named || undefined, message]
        : named
          ? [host, named]
          : host
            ? [host]
            : []
      const started = onStart(
        target.id,
        target.root_path,
        tool?.slug ?? SHELL_MODE,
        ...extra,
      )
      if (started instanceof Promise) await started
      setLastProjectId(target.id)
      if (tool) setLastToolSlug(tool.slug)
      close()
    } catch (error) {
      const detail =
        error instanceof Error && error.message
          ? error.message
          : creating && !freshlyCreated
            ? 'Couldn’t create the project.'
            : 'Couldn’t start the session.'
      setStartError(freshlyCreated ? `Project created. ${detail}` : detail)
    } finally {
      setStarting(false)
    }
  }

  const startLabel = !project
    ? visibleProjects.length > 0
      ? 'Pick a project'
      : 'Start'
    : tool
      ? `Start ${tool.name} in ${project.name}`
      : `Start a shell in ${project.name}`
  const startText = host
    ? `${startLabel} on ${sessionHostLabel(host)}`
    : startLabel

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !(starting && verifying)) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[10000]"
          style={{ backgroundColor: 'var(--scrim)' }}
        />
        <Dialog.Content
          data-testid="new-session-dialog"
          aria-describedby={undefined}
          className={clsx(
            'lantern-sheet fixed z-[10001] flex flex-col overflow-hidden outline-none',
            isMobile
              ? 'lantern-rise inset-x-0 bottom-0 h-[92dvh] rounded-t-[14px]'
              : 'lantern-enter top-1/2 left-1/2 max-h-[min(92dvh,820px)] w-[min(92vw,520px)] -translate-x-1/2 -translate-y-1/2 rounded-xl',
          )}
          style={{ color: 'var(--bone)' }}
        >
          {isMobile && <SheetHandle />}
          <SheetTitleBar title="New session" />

          <div
            className="lantern-new-session"
            data-creating-project={creating || undefined}
          >
            <div className="flex-none pb-1">
              <SectionTitle>Start</SectionTitle>
              <div className="px-[18px]">
                {enabledTools.length > 0 && (
                  <fieldset aria-label="Session kind" className="lantern-seg">
                    {(['agent', 'shell'] as const).map((value) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={kind === value}
                        onClick={() => setKind(value)}
                      >
                        {value === 'agent' ? 'Agent' : 'Shell'}
                      </button>
                    ))}
                  </fieldset>
                )}
                {kind === 'agent' && enabledTools.length > 0 && (
                  <fieldset aria-label="Agent" className="lantern-tools mt-2.5">
                    <AgentChoices
                      tools={enabledTools}
                      glances={glances}
                      picked={tool?.slug}
                      onPick={setPickedToolSlug}
                    />
                  </fieldset>
                )}
                {toolIsLastUsed && (
                  <p
                    className="mt-1.5 text-xs"
                    style={{ color: 'var(--mist)' }}
                    data-testid="last-used-agent"
                  >
                    {tool.name} was the last one you used.
                  </p>
                )}
              </div>
            </div>

            {(hosts.length > 0 || hostsError) && (
              <div className="flex-none pb-1">
                <SectionTitle>Runs on</SectionTitle>
                {hostsError ? (
                  <Note>Couldn’t load hosts. New sessions run here.</Note>
                ) : (
                  <fieldset
                    aria-label="Runs on"
                    className="lantern-tools mx-[18px]"
                    data-testid="new-session-hosts"
                  >
                    {[
                      { name: null, state: 'connected' as const },
                      ...hosts,
                    ].map((h) => {
                      const note = h.name ? HOST_STATE_LABELS[h.state] : ''
                      return (
                        <button
                          key={h.name ?? ''}
                          type="button"
                          disabled={(creating && !!h.name) || starting}
                          aria-pressed={(h.name ?? undefined) === host}
                          onClick={() => setPickedHost(h.name)}
                          className="lantern-tool"
                        >
                          <span className="truncate">
                            {sessionHostLabel(h.name)}
                          </span>
                          {note && (
                            <span
                              className="ml-auto flex-none text-xs"
                              style={{ color: 'var(--mist)' }}
                            >
                              {note}
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </fieldset>
                )}
              </div>
            )}
            {hostsLoading && hosts.length === 0 && (
              <p className="sr-only" aria-live="polite">
                Loading hosts…
              </p>
            )}

            <div className="projects overscroll-contain pb-2">
              <SectionTitle>Project</SectionTitle>
              {creating ? (
                <div className="space-y-2 px-[18px]">
                  <div className="flex items-center gap-2">
                    <label className="lantern-field min-w-0 flex-1">
                      <input
                        type="text"
                        placeholder="Project name"
                        aria-label="Project name"
                        value={newProjectName}
                        maxLength={MAX_PROJECT_NAME}
                        disabled={starting}
                        onChange={(event) =>
                          setNewProjectName(event.target.value)
                        }
                        ref={projectNameInput}
                        className="text-sm"
                      />
                    </label>
                    <button
                      className="lantern-btn"
                      type="button"
                      disabled={starting}
                      onClick={() => {
                        setNewProjectName(null)
                        setStartError(null)
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                  {setup.root && newProjectId && (
                    <p
                      className="break-all font-mono text-xs"
                      style={{ color: 'var(--mist)' }}
                    >
                      {setup.root === '/' ? '' : setup.root}/{newProjectId}
                    </p>
                  )}
                  {newProjectName.trim() && !newProjectId && (
                    <p className="text-xs" style={{ color: 'var(--mist)' }}>
                      Include a letter A–Z or a digit in the project name.
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-2 px-[18px]">
                  <label className="lantern-field min-w-0 flex-1">
                    <Search
                      className="h-4 w-4 flex-shrink-0"
                      strokeWidth={1.7}
                    />
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Find a project"
                      aria-label="Find a project"
                      className="text-sm"
                    />
                  </label>
                  {!host && setup.root && (
                    <button
                      type="button"
                      className="lantern-btn shrink-0"
                      disabled={starting}
                      onClick={() => {
                        setNewProjectName('')
                        setKind('agent')
                        setStartError(null)
                      }}
                    >
                      <Plus size={15} aria-hidden="true" />
                      New project
                    </button>
                  )}
                </div>
              )}
              {away && (
                <Note>{`${sessionHostLabel(host)} is off or out of reach. Starting a session there turns it on first.`}</Note>
              )}
              {creating ? null : isLoading && !preparedProject ? (
                <Note>Loading projects…</Note>
              ) : isError && !preparedProject ? (
                <Note>
                  {host
                    ? `${remote.error?.message || `Couldn’t load projects on ${sessionHostLabel(host)}`}.`
                    : "Couldn't load projects."}{' '}
                  <button
                    type="button"
                    onClick={() => void refetch()}
                    className="underline"
                    style={{ color: 'var(--lantern)' }}
                  >
                    Try again
                  </button>
                </Note>
              ) : projects.length === 0 ? (
                <Note>
                  {host
                    ? `No projects on ${sessionHostLabel(host)}.`
                    : 'No projects.'}
                </Note>
              ) : visibleProjects.length === 0 ? (
                <Note>No project matches “{query.trim()}”.</Note>
              ) : (
                <div
                  role="radiogroup"
                  aria-label="Project"
                  className="mx-2 mt-2 flex flex-col"
                >
                  {visibleProjects.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={p.id === projectId}
                      disabled={starting && verifying}
                      onClick={() => setPickedProjectId(p.id)}
                      className="lantern-choice"
                    >
                      <span aria-hidden="true" className="radio" />
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{p.name}</span>
                        {p.root_path && (
                          <span className="path block truncate">
                            {p.root_path}
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {verifying && !canVerify && (
                <Note>Choose an agent that can verify the project.</Note>
              )}
            </div>
          </div>

          <div
            className="flex-none px-[18px] pt-2.5 pb-[18px]"
            style={{ borderTop: '1px solid var(--paper)' }}
          >
            {startError && (
              <p
                role="alert"
                className="mb-2 text-sm"
                style={{ color: 'var(--bone)' }}
                data-testid="new-session-error"
              >
                {startError}
              </p>
            )}
            {tool && (
              <label className="mb-2 flex items-start gap-2.5 text-xs">
                <span
                  className="flex-none pt-2.5"
                  style={{ color: 'var(--mist)' }}
                >
                  First message
                </span>
                <span className="lantern-field area min-w-0 flex-1">
                  <textarea
                    rows={2}
                    value={firstMessage}
                    onChange={(event) => setFirstMessage(event.target.value)}
                    placeholder="Optional"
                    className="text-sm"
                    data-testid="new-session-first-message"
                  />
                </span>
              </label>
            )}
            <label className="mb-2 flex items-center gap-2.5 text-xs">
              <span className="flex-none" style={{ color: 'var(--mist)' }}>
                Name <span className="font-normal">(optional)</span>
              </span>
              <span className="lantern-field min-w-0 flex-1">
                <input
                  type="text"
                  value={name}
                  maxLength={MAX_NAME}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void start()
                    }
                  }}
                  placeholder={
                    creating
                      ? 'Defaults to the project name'
                      : project
                        ? `Defaults to “${project.name}”`
                        : ''
                  }
                  aria-label="Name (optional)"
                  autoComplete="off"
                  className="text-sm"
                  data-testid="new-session-name"
                />
              </span>
            </label>
            <button
              type="button"
              onClick={() => void start()}
              disabled={
                starting ||
                (creating ? !newProjectId || !setup.root : !project) ||
                (verifying && !canVerify)
              }
              className="lantern-btn primary h-11! w-full text-sm!"
            >
              {starting
                ? creating
                  ? 'Creating project…'
                  : (startingLabel(hosts.find((h) => h.name === host)) ??
                    'Starting…')
                : creating
                  ? 'Create project and start'
                  : startText}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function SectionTitle({ children }: { children: string }) {
  return <h3 className="lantern-sec mx-[18px] mt-3.5 mb-1.5">{children}</h3>
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="px-[18px] pt-3 text-sm" style={{ color: 'var(--mist)' }}>
      {children}
    </p>
  )
}

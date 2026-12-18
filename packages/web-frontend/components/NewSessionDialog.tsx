'use client'

import { MAX_PROJECT_NAME, projectIdForName } from '@aico/shared/project-name'
import * as Dialog from '@radix-ui/react-dialog'
import { clsx } from 'clsx'
import { CircleMinus, Plus, Search } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { modelsForTool } from '@/lib/api/provider-updates'
import {
  pickerGlance,
  pickerSuffix,
  type QuotaGlance,
  quotaGlances,
} from '@/lib/frame/quota'
import {
  type AgentTool,
  useSessionAgentTools,
} from '@/lib/hooks/use-agent-tools'
import { retryAuthSession } from '@/lib/hooks/use-auth-session'
import { startingLabel, useHostProjects } from '@/lib/hooks/use-hosts'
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
import { useModelCatalog } from '@/lib/hooks/use-provider-updates'
import {
  bestMachine,
  machineStatus,
  preferredMachine,
  useSessionMachines,
} from '@/lib/hooks/use-session-machines'
import { useUsage } from '@/lib/hooks/use-usage'
import { AgentIcon, getAgentColor } from './AgentIcon'
import { SessionHostOrder } from './SessionHostOrder'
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
  /** My machines opens this picker on one specific host in shell mode. */
  defaultShellHost?: string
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
    model?: string,
  ) => void | Promise<void>
  /** The agent of the newest session, for a device that hasn't started one. */
  recentAgentSlug?: string | null
  isMobile?: boolean
  /** Tether's regular session endpoint does not accept a model. Only show
   * the picker for a caller that can honor the model passed to onStart. */
  supportsModelSelection?: boolean
}

function matchesProject(project: ProjectSetting, query: string): boolean {
  if (!query) return true
  return (
    project.name.toLowerCase().includes(query) ||
    (project.root_path ?? '').toLowerCase().includes(query)
  )
}

/** The agent buttons, each with what its subscription has left. */
function AgentChoices({
  tools,
  glances,
  picked,
  hostname,
  checkAvailability,
  onPick,
}: {
  tools: readonly AgentTool[]
  glances: readonly QuotaGlance[]
  picked: string | undefined
  hostname: string
  checkAvailability: boolean
  onPick: (slug: string) => void
}) {
  return tools.map((t) => {
    const missing = checkAvailability && t.launchable === false
    const glance = missing
      ? undefined
      : pickerGlance(glances, [t.slug, ...t.aliases])
    const suffix = glance && pickerSuffix(glance)
    return (
      <button
        key={t.slug}
        type="button"
        aria-pressed={t.slug === picked}
        aria-disabled={missing || undefined}
        onClick={missing ? undefined : () => onPick(t.slug)}
        className="lantern-tool"
        title={missing ? `Missing on ${hostname}` : glance?.answer}
        style={missing ? { color: 'var(--mist)' } : undefined}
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
        {missing && (
          <>
            <CircleMinus
              size={14}
              className="ml-auto shrink-0"
              aria-hidden="true"
            />
            <span className="sr-only">Missing on {hostname}</span>
          </>
        )}
      </button>
    )
  })
}

export function NewSessionDialog({
  isOpen,
  onClose,
  defaultProjectId,
  defaultShellHost,
  onStart,
  recentAgentSlug,
  isMobile = false,
  supportsModelSelection = false,
}: NewSessionDialogProps) {
  const local = useProjectSettings()
  const [query, setQuery] = useState('')
  const [pickedProjectId, setPickedProjectId] = useState<string | null>(null)
  const [kind, setKind] = useState<'agent' | 'shell'>(
    defaultShellHost ? 'shell' : 'agent',
  )
  const [pickedToolSlug, setPickedToolSlug] = useState<string | null>(null)
  const [allModels, setAllModels] = useState(false)
  const [pickedModelId, setPickedModelId] = useState<string | null>(null)
  const [pickedHost, setPickedHost] = useState<string | null>(
    defaultShellHost ?? null,
  )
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
  const roster = useSessionMachines(isOpen, starting)
  const {
    auth,
    identified,
    owner,
    usableRoster,
    hosts,
    localName,
    order,
    bestAvailable,
    machines,
    isLoading: hostsLoading,
    isError: hostsError,
    refetch: retryHosts,
  } = roster
  const localAllowed = !!localName
  const recommendation =
    bestAvailable && usableRoster && !roster.orderUnavailable
      ? bestMachine(
          roster.ranked,
          pickedProjectId ?? defaultProjectId,
          lastProjectId,
        )
      : undefined
  const automatic = roster.orderUnavailable
    ? null
    : bestAvailable
      ? (recommendation?.host ?? null)
      : preferredMachine(order, hosts, localName, roster.unlinked)
  const selectedName = pickedHost ?? automatic
  const unlinked = selectedName && roster.unlinked.includes(selectedName)
  const selectedHost = hosts.find(
    (candidate) => candidate.name === selectedName,
  )
  const host = selectedHost?.name
  const needsHost =
    selectedHost?.state === 'identity_changed' ||
    (!host && (!localAllowed || selectedName !== localName))
  const launchHost = host ?? (owner ? undefined : localName)
  const targetHostname =
    selectedHost?.hostname || host || localName || 'This server'
  const pickMachine = (name: string | null) => {
    setPickedHost(name)
    setAllModels(false)
    setPickedModelId(null)
    setStartError(null)
  }
  // A roster refresh during composition must not move a draft onto a different machine.
  const keepDestination = () => {
    if (!pickedHost && selectedName && !needsHost) setPickedHost(selectedName)
  }
  const hostConnected = !selectedHost || selectedHost.state === 'connected'
  const localTools = useSessionAgentTools(
    undefined,
    isOpen && (owner || localAllowed || (!!host && !hostConnected)),
  )
  const remoteTools = useSessionAgentTools(
    host,
    isOpen && !!host && hostConnected,
  )
  const catalogue = host && hostConnected ? remoteTools : localTools
  const tools = unlinked ? [] : catalogue.tools
  const selectableTools = tools.filter(
    (t) => !hostConnected || t.launchable !== false,
  )
  const defaultTool =
    selectableTools.find((t) => t.is_default) ?? selectableTools[0]
  // Usage describes the local sign-in.
  const glances = quotaGlances(useUsage(isOpen && owner && !host).report)
  const modelCatalog = useModelCatalog(
    isOpen && owner && supportsModelSelection,
  )

  // The pick, else the agent this device started last, else the newest
  // session's, else the registry's default; past one with no plan to the next
  // that has one, unless it is picked.
  const selectableTool = (slug: string | null | undefined) =>
    selectableTools.find((t) => t.slug === slug)
  const rememberedTool =
    selectableTool(lastToolSlug) ?? selectableTool(recentAgentSlug)
  const hasPlan = (candidate: AgentTool | undefined) =>
    !!candidate &&
    (!!host ||
      pickerGlance(glances, [candidate.slug, ...candidate.aliases])?.state !==
        'no_plan')
  // Defaults apply only until a choice is made. A catalogue refresh must
  // never silently change an explicit choice while the owner is typing.
  const tool =
    kind === 'shell'
      ? undefined
      : pickedToolSlug
        ? selectableTool(pickedToolSlug)
        : ([rememberedTool, defaultTool, ...selectableTools].find(hasPlan) ??
          rememberedTool ??
          defaultTool)
  const toolIsLastUsed =
    !!tool && !pickedToolSlug && tool.slug === rememberedTool?.slug
  const toolModels = useMemo(
    () => (tool ? modelsForTool(modelCatalog.models, tool.slug, host) : []),
    [modelCatalog.models, tool, host],
  )
  const activeModelId = toolModels.some((m) => m.id === pickedModelId)
    ? pickedModelId
    : null
  const setup = useProjectSetup(isOpen && owner && !host)
  const creating = newProjectName !== null
  const newProjectId = projectIdForName(newProjectName ?? '')
  const searchInput = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const projectNameInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!creating || starting) return
    projectNameInput.current?.focus({ preventScroll: true })
    projectNameInput.current?.scrollIntoView?.({ block: 'center' })
  }, [creating, starting])
  // A session on another host starts in one of that host's projects.
  const remote = useHostProjects(hostConnected ? host : undefined)
  // Offer known project IDs when a host is away. Its Tether resolves the path
  // once it is reachable.
  const away = !!host && !hostConnected
  const list = host && !away ? remote : local
  const { isLoading, isError, refetch } = list
  const preparedProject = host ? null : newProject
  const projects = useMemo(() => {
    if (roster.work)
      return list.projects.filter((p) =>
        roster.work?.some((g) => g.host === launchHost && g.project === p.id),
      )
    if (
      !preparedProject ||
      list.projects.some((p) => p.id === preparedProject.id)
    )
      return list.projects
    return [
      { ...preparedProject, enabled: true, mode: SHELL_MODE, display_order: 0 },
      ...list.projects,
    ]
  }, [list.projects, preparedProject, roster.work, launchHost])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleProjects = useMemo(
    () => projects.filter((p) => matchesProject(p, normalizedQuery)),
    [projects, normalizedQuery],
  )
  // Never substitute a different checkout for an explicit project or link.
  const inList = (id: string | null | undefined) =>
    projects.some((p) => p.id === id) ? id : null
  const projectId =
    pickedProjectId ??
    defaultProjectId ??
    inList(lastProjectId) ??
    projects.find((p) => p.enabled !== false)?.id ??
    null
  const project = visibleProjects.find((p) => p.id === projectId)
  const focusProject = (index: number) => {
    const target = visibleProjects[index]
    const row = results.current?.children[index] as
      | HTMLButtonElement
      | undefined
    if (!target || !row || row.disabled) return
    setPickedProjectId(target.id)
    row.focus()
  }
  const checkProject =
    project?.id === preparedProject?.id ? preparedProject : null
  const verifying = creating || !!checkProject
  const canVerify = tool?.accepts_first_message === true
  const canStart = !needsHost && (kind === 'shell' || !!tool)

  const close = () => {
    setQuery('')
    setPickedProjectId(null)
    setKind('agent')
    setPickedToolSlug(null)
    setAllModels(false)
    setPickedModelId(null)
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
      !canStart ||
      (creating ? !newProjectId || !setup.root || !!host : !project)
    )
      return
    if (verifying && !canVerify) return
    keepDestination()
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
      const extra: [string?, string?, string?, string?] = activeModelId
        ? [launchHost, named || undefined, message || undefined, activeModelId]
        : message
          ? [launchHost, named || undefined, message]
          : named
            ? [launchHost, named]
            : launchHost
              ? [launchHost]
              : []
      const started = onStart(
        target.id,
        away ? null : target.root_path,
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

  const startLabel = needsHost
    ? 'Pick a host'
    : !canStart
      ? pickedToolSlug
        ? 'Pick an agent'
        : 'Start'
      : !project
        ? visibleProjects.length > 0
          ? 'Pick a project'
          : 'Start'
        : tool
          ? `Start ${tool.name} in ${project.name}`
          : `Start a shell in ${project.name}`
  const startText =
    host && project && canStart
      ? `${startLabel} on ${targetHostname}`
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
          onOpenAutoFocus={(event) => {
            if (!isMobile && searchInput.current) {
              event.preventDefault()
              searchInput.current.focus()
            }
          }}
          className={clsx(
            'lantern-sheet fixed z-[10001] flex flex-col overflow-hidden outline-none',
            isMobile
              ? 'lantern-rise inset-x-0 rounded-t-[14px]'
              : 'lantern-enter top-1/2 left-1/2 h-[min(92dvh,820px)] w-[min(94vw,960px)] -translate-x-1/2 -translate-y-1/2 rounded-xl',
          )}
          style={{
            color: 'var(--bone)',
            ...(isMobile && {
              height: 'min(92dvh, var(--terminal-viewport-height, 100dvh))',
              bottom: 'calc(100% - var(--terminal-viewport-height, 100dvh))',
            }),
          }}
        >
          {isMobile && <SheetHandle />}
          <SheetTitleBar title="New session" />

          <div className="lantern-new-session">
            <div className="projects">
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
                    <>
                      <Note>New folder on {localName || 'this server'}</Note>
                      <p
                        className="select-text break-all font-mono text-xs"
                        style={{ color: 'var(--mist)' }}
                      >
                        {setup.root === '/' ? '' : setup.root}/{newProjectId}
                      </p>
                      <Note>Aico starts a local Git history here.</Note>
                    </>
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
                      ref={searchInput}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return
                        if (
                          event.key === 'ArrowDown' &&
                          visibleProjects.length
                        ) {
                          event.preventDefault()
                          focusProject(0)
                        }
                      }}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Find a project"
                      aria-label="Find a project"
                      className="text-sm"
                    />
                  </label>
                  {owner && !host && !needsHost && setup.root && (
                    <button
                      type="button"
                      className="lantern-btn shrink-0"
                      disabled={starting}
                      onClick={() => {
                        setPickedHost(localName ?? null)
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
                <Note>
                  {targetHostname}{' '}
                  {selectedHost?.state === 'powered_off'
                    ? 'is off.'
                    : selectedHost?.state === 'connecting'
                      ? 'is connecting.'
                      : selectedHost?.state === 'identity_changed'
                        ? 'has changed identity.'
                        : 'is unreachable.'}{' '}
                  {selectedHost?.canWake &&
                    (selectedHost.state === 'powered_off' ||
                      selectedHost.state === 'offline') &&
                    `Will try to start ${targetHostname}.`}
                </Note>
              )}
              {!creating &&
                !needsHost &&
                !isLoading &&
                !isError &&
                projectId &&
                !inList(projectId) && (
                  <Note>
                    {projectId} isn’t listed on {targetHostname}. Pick another
                    machine or project.
                  </Note>
                )}
              {creating ? null : isLoading && !preparedProject ? (
                <Note>Loading projects…</Note>
              ) : isError && !preparedProject ? (
                <Note>
                  {host
                    ? `${remote.error?.message || `Couldn’t load projects on ${targetHostname}`}.`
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
                  {host ? `No projects on ${targetHostname}.` : 'No projects.'}
                </Note>
              ) : visibleProjects.length === 0 ? (
                <Note>No project matches “{query.trim()}”.</Note>
              ) : (
                <div
                  role="radiogroup"
                  aria-label="Project"
                  ref={results}
                  className="project-results"
                >
                  {visibleProjects.map((p, index) => (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={p.id === projectId}
                      tabIndex={
                        p.id === projectId || (!project && index === 0) ? 0 : -1
                      }
                      onKeyDown={(event) => {
                        const count = visibleProjects.length
                        const next = {
                          ArrowDown: (index + 1) % count,
                          ArrowUp: (index + count - 1) % count,
                          Home: 0,
                          End: count - 1,
                        }[event.key]
                        if (next === undefined) return
                        event.preventDefault()
                        focusProject(next)
                      }}
                      disabled={starting && verifying}
                      onClick={() => setPickedProjectId(p.id)}
                      className="lantern-choice"
                    >
                      <span aria-hidden="true" className="radio" />
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{p.name}</span>
                        {p.root_path && !away && !needsHost && (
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

            <div className="session-settings">
              <div className="flex-none pb-1">
                <div className="mr-[18px] mt-2 flex items-center justify-between gap-2">
                  <h3 className="lantern-sec ml-[18px]">Runs on</h3>
                  {usableRoster &&
                    (machines.length > 1 ||
                      bestAvailable ||
                      order.length > 0 ||
                      roster.orderUnavailable) && (
                      <SessionHostOrder
                        roster={roster}
                        projectId={projectId}
                        disabled={creating || starting}
                        onSaved={() => pickMachine(null)}
                      />
                    )}
                </div>
                <fieldset
                  aria-label="Runs on"
                  aria-busy={hostsLoading || undefined}
                  className={
                    machines.length
                      ? 'lantern-tools mx-[18px] mt-1.5'
                      : 'hidden'
                  }
                  data-testid="new-session-hosts"
                >
                  {machines.map((machine) => {
                    const status = machineStatus(machine)
                    const rank = order.indexOf(machine.name)
                    return (
                      <button
                        key={machine.name}
                        type="button"
                        disabled={
                          creating ||
                          starting ||
                          machine.state === 'unlinked' ||
                          machine.state === 'identity_changed'
                        }
                        aria-pressed={machine.name === selectedName}
                        aria-description={machine.location}
                        onClick={() => pickMachine(machine.name)}
                        className="lantern-tool min-h-11 min-w-0 disabled:opacity-70"
                        style={{ height: 'auto', paddingBlock: '6px' }}
                        title={[
                          machine.name === localName
                            ? 'Serving this page'
                            : machine.label,
                          machine.detail === 'Serving this page'
                            ? null
                            : machine.detail,
                          machine.state === 'connected' ? null : status,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        <span className="flex min-w-0 flex-1 flex-col leading-tight">
                          <span className="wrap-anywhere">{machine.label}</span>
                          {(machine.detail ||
                            machine.state !== 'connected') && (
                            <span className="truncate text-xs text-(--mist)">
                              {status}
                            </span>
                          )}
                          {machine.location && (
                            <span
                              aria-hidden="true"
                              className="text-xs text-(--bone)"
                            >
                              {machine.location}
                            </span>
                          )}
                        </span>
                        {rank >= 0 && (
                          <span
                            aria-hidden="true"
                            className="text-xs text-(--mist) tabular-nums"
                          >
                            {rank + 1}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </fieldset>
                {auth.status === 'failed' ? (
                  <Note>
                    Couldn’t check session access.{' '}
                    <button
                      type="button"
                      className="underline"
                      onClick={retryAuthSession}
                    >
                      Try again
                    </button>
                  </Note>
                ) : !identified || hostsLoading ? (
                  <Note>Checking available hosts…</Note>
                ) : hostsError ? (
                  <Note>
                    Couldn’t load your session hosts.{' '}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => void retryHosts()}
                    >
                      Retry hosts
                    </button>
                  </Note>
                ) : unlinked ? (
                  <Note>
                    {selectedName} isn’t linked yet.{' '}
                    {localAllowed || hosts.length
                      ? 'Choose another machine for this session or '
                      : ''}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => void retryHosts()}
                    >
                      {localAllowed || hosts.length
                        ? 'refresh machines'
                        : 'Refresh machines'}
                    </button>
                    .
                  </Note>
                ) : pickedHost && needsHost && !selectedHost ? (
                  <Note>
                    {pickedHost} is no longer listed. Pick a host to continue.{' '}
                    <button
                      type="button"
                      className="underline"
                      onClick={() => void retryHosts()}
                    >
                      Refresh machines
                    </button>
                  </Note>
                ) : !localAllowed && !hosts.length ? (
                  <Note>
                    No session hosts are available for your account. Ask the
                    project owner to check your access.
                  </Note>
                ) : bestAvailable || order.length || roster.orderUnavailable ? (
                  <p
                    role="status"
                    className="mx-[18px] mt-2 text-xs text-(--mist) wrap-anywhere"
                  >
                    {pickedHost ? (
                      <>
                        Just this session.{' '}
                        <button
                          type="button"
                          className="text-(--lantern) underline"
                          disabled={creating || starting}
                          onClick={() => pickMachine(null)}
                        >
                          {bestAvailable
                            ? 'Use best available'
                            : 'Use preferred order'}
                        </button>
                      </>
                    ) : bestAvailable && !roster.orderUnavailable ? (
                      !recommendation ? (
                        'No online match for this project. Pick a machine for this session.'
                      ) : recommendation.measured ? (
                        `Best available · ${targetHostname}`
                      ) : (
                        `No resource readings. Using ${targetHostname}.`
                      )
                    ) : !automatic ? (
                      'No preferred machine is available. Pick a machine for this session.'
                    ) : automatic !== order[0] ? (
                      `${order[0]} is unavailable. Using ${targetHostname}.`
                    ) : (
                      'First choice · Pick another machine for just this session.'
                    )}
                  </p>
                ) : null}
              </div>

              <div className="flex-none pb-1">
                <SectionTitle>Session type</SectionTitle>
                <div className="px-[18px]">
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
                  <Note>
                    {auth.isCollaborator
                      ? 'This workspace is shared. Use your own computer for personal AI sign-ins.'
                      : 'Agent follows your instructions. In Shell, you enter commands yourself.'}
                  </Note>
                  {kind === 'agent' && tools.length > 0 && (
                    <fieldset
                      aria-label="Agent"
                      className="lantern-tools mt-2.5"
                    >
                      <AgentChoices
                        tools={tools}
                        glances={host ? [] : glances}
                        picked={tool?.slug}
                        hostname={targetHostname}
                        checkAvailability={hostConnected}
                        onPick={(slug) => {
                          if (bestAvailable) keepDestination()
                          setPickedToolSlug(slug)
                          setAllModels(false)
                          setPickedModelId(null)
                        }}
                      />
                    </fieldset>
                  )}
                  {kind === 'agent' && tool && toolModels.length > 0 && (
                    <div
                      className="mt-2.5"
                      data-testid="new-session-model-picker"
                    >
                      <div
                        className="mb-1 flex items-center gap-2 text-xs"
                        style={{ color: 'var(--mist)' }}
                      >
                        <span>Model</span>
                        {toolModels.length > 8 && (
                          <button
                            className="lantern-btn small"
                            type="button"
                            aria-expanded={allModels}
                            onClick={() => setAllModels((v) => !v)}
                          >
                            {allModels
                              ? 'Show fewer'
                              : `All models (${toolModels.length})`}
                          </button>
                        )}
                        {toolModels.some((m) => m.isNew) && (
                          <span
                            className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{
                              backgroundColor: 'var(--beacon-tint)',
                              color: 'var(--lantern)',
                            }}
                            data-testid="new-session-model-has-new"
                          >
                            new available
                          </span>
                        )}
                      </div>
                      <div
                        role="radiogroup"
                        aria-label="Model"
                        className="flex flex-wrap gap-1.5"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={activeModelId === null}
                          className="lantern-btn small"
                          style={
                            activeModelId === null
                              ? {
                                  borderColor: 'var(--lantern)',
                                  color: 'var(--bone)',
                                }
                              : undefined
                          }
                          onClick={() => {
                            if (bestAvailable) keepDestination()
                            setPickedModelId(null)
                          }}
                        >
                          Agent default
                        </button>
                        {toolModels
                          .filter(
                            (m, i) =>
                              allModels || i < 8 || m.id === activeModelId,
                          )
                          .map((m) => {
                            const selected = activeModelId === m.id
                            return (
                              <button
                                key={m.id}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                data-testid={`new-session-model-${m.id}`}
                                className="lantern-btn small"
                                style={
                                  selected
                                    ? {
                                        borderColor: 'var(--lantern)',
                                        color: 'var(--bone)',
                                      }
                                    : undefined
                                }
                                onClick={() => {
                                  if (bestAvailable) keepDestination()
                                  setPickedModelId(m.id)
                                }}
                              >
                                <span>{m.name}</span>
                                {m.isNew && (
                                  <span
                                    className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                                    style={{
                                      backgroundColor: 'var(--beacon-tint)',
                                      color: 'var(--lantern)',
                                    }}
                                    data-testid={`model-new-badge-${m.id}`}
                                  >
                                    new
                                  </span>
                                )}
                              </button>
                            )
                          })}
                      </div>
                    </div>
                  )}
                  {kind === 'agent' &&
                    !needsHost &&
                    (catalogue.isLoading ||
                      catalogue.isError ||
                      !tool ||
                      away) && (
                      <p
                        className="mt-1.5 text-xs"
                        style={{ color: 'var(--mist)' }}
                        aria-live="polite"
                      >
                        {catalogue.isLoading ? (
                          'Checking agents…'
                        ) : catalogue.isError ? (
                          <>
                            Couldn’t check agents.{' '}
                            <button
                              type="button"
                              className="underline"
                              onClick={() => void catalogue.refetch()}
                            >
                              Try again
                            </button>
                          </>
                        ) : pickedToolSlug && !tool ? (
                          'The selected agent is unavailable. Pick another agent or Shell.'
                        ) : away ? (
                          'Agents will be checked when this host connects.'
                        ) : (
                          `No agents available on ${targetHostname}.`
                        )}
                      </p>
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
            </div>
            <div className="session-details">
              {(tool || (kind === 'agent' && !!firstMessage)) && (
                <label className="flex min-w-0 items-start gap-2.5 text-xs">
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
                      onChange={(event) => {
                        keepDestination()
                        setFirstMessage(event.target.value)
                      }}
                      placeholder="Optional"
                      className="text-sm"
                      data-testid="new-session-first-message"
                    />
                  </span>
                </label>
              )}
              <label className="flex min-w-0 items-center gap-2.5 text-xs">
                <span className="flex-none" style={{ color: 'var(--mist)' }}>
                  Name <span className="font-normal">(optional)</span>
                </span>
                <span className="lantern-field min-w-0 flex-1">
                  <input
                    type="text"
                    value={name}
                    maxLength={MAX_NAME}
                    onChange={(event) => {
                      keepDestination()
                      setName(event.target.value)
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !event.nativeEvent.isComposing
                      ) {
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
            </div>
          </div>

          <div className="session-start px-[18px] pt-2.5 pb-[18px]">
            {startError && (
              <p
                role="alert"
                className="mb-2 max-h-[18dvh] overflow-y-auto text-sm break-words"
                style={{ color: 'var(--bone)' }}
                data-testid="new-session-error"
              >
                {startError}
              </p>
            )}
            <button
              type="button"
              onClick={() => void start()}
              disabled={
                starting ||
                !canStart ||
                (creating ? !newProjectId || !setup.root : !project) ||
                (verifying && !canVerify)
              }
              className="lantern-btn primary h-auto! min-h-11 w-full py-2 text-sm! wrap-anywhere whitespace-normal!"
            >
              {starting
                ? creating
                  ? 'Creating project…'
                  : (startingLabel(selectedHost) ?? 'Starting…')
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

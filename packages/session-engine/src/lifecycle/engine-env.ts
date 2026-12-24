// Pane/server environment construction, supervisor inspection, context delivery
// wiring, and executable readiness probes for the session lifecycle engine.

import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  cleanEnvArgv,
  passthroughFromEnv,
  sessionEnvironment,
  shimDirectory,
  tmuxServerEnvironment,
  withShimPath,
} from '../env'
import {
  accountsFile,
  loadAccounts,
  pickAccount,
  projectToolingEnv,
  resolveAccountEnv,
} from './accounts'
import {
  getSessionEntry,
  getSessionScope,
  getWidget,
  listSessionScopes,
  listSessions,
  rootRequestForWidget,
  type WidgetRow,
} from './catalog'
import { cfg, getConfig, isDir, supervisorExitDir } from './engine-runtime'
import { ownershipEnvironment } from './ownership'
import {
  cgroupProcessIds,
  processControlGroup,
  processEnvironment,
  processStartTime,
} from './procfs'
import { rootLaunchEnvironment } from './root-launch'
import { terminalClientEnv } from './terminal-env'
import { resolveLauncher } from './tui/context-support'
import {
  type DeliveryDeps,
  type DeliveryOverrides,
  withContextDelivery as deliverContext,
  deliveryDeps,
} from './tui/delivery'
import {
  AGENT_EXIT_ENV,
  type AgentExitMarker,
  effectiveTuiPath,
  isExecutableFile,
  isLegacySupervisorArgv,
  isPythonSupervisorArgv,
  paneGatePath,
  parseAgentExitMarker,
  probePaneSupervisorPython,
} from './tui/launch'
import type { TuiSpec } from './tui/spec'

/** What a launch's context delivery reads: the catalog and the project registry. */
function contextDeliveryDeps(): DeliveryDeps {
  return deliveryDeps(
    {
      widget: getWidget,
      hasEntry: (id) => getSessionEntry(id) !== null,
      workRole: (id) => rootRequestForWidget(id)?.workRole ?? null,
      sessions: () => {
        const scopes = listSessionScopes()
        return listSessions().map((row) => {
          const scope = scopes.get(row.id)
          // Unannotated local sessions and explicit owner sessions stay private to collaborators.
          if (!scope || scope.visibility === 'owner') {
            return { ...row, visibility: 'private' as const, ownerEmail: scope?.ownerEmail ?? null }
          }
          return {
            ...row,
            visibility: 'shared' as const,
            ownerEmail: scope.visibility === 'collaborator' ? scope.ownerEmail : null,
          }
        })
      },
    },
    getConfig()?.registeredProject,
  )
}

export function withContextDelivery<T extends TuiSpec | undefined>(
  spec: T,
  widgetId: string,
  overrides?: DeliveryOverrides,
): Promise<T> {
  const scope = getSessionScope(widgetId)
  // Persisted collaborator/shared visibility & project allow-lists always win over caller overrides.
  const merged: DeliveryOverrides | undefined =
    scope || overrides
      ? {
          ...overrides,
          ...(scope
            ? {
                visibility: scope.visibility,
                ownerEmail: scope.ownerEmail,
                allowedProjects: scope.allowedProjects,
              }
            : {}),
        }
      : undefined
  return deliverContext(spec, widgetId, contextDeliveryDeps(), merged)
}

// --- pane supervisor & exit markers ----------------------------------------

let supervisorPythonCache: string | null | undefined
let loggedMissingSupervisorPython = false

/** Resolved system python3 for the pane supervisor, memoized after the first
 * probe and re-checked for executability on each launch. Returns null when
 * python3 is unavailable so launches fall back to the legacy bash supervisor. */
export function resolveSupervisorPython(): string | null {
  if (supervisorPythonCache !== undefined) {
    if (supervisorPythonCache === null || isExecutableFile(supervisorPythonCache)) {
      return supervisorPythonCache
    }
    supervisorPythonCache = undefined
  }
  supervisorPythonCache = probePaneSupervisorPython()
  if (supervisorPythonCache === null && !loggedMissingSupervisorPython) {
    loggedMissingSupervisorPython = true
    console.warn(
      '[tether:lifecycle] python3 unavailable; falling back to legacy bash pane supervisor (Ctrl+Z may pause agents until python3 is installed)',
    )
  }
  return supervisorPythonCache
}

export function paneSupervisorKind(pid: number | null): 'python' | 'legacy' | 'shell' | null {
  if (pid === null) return null
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
    if (argv.length === 0) return null
    if (isPythonSupervisorArgv(argv)) return 'python'
    if (isLegacySupervisorArgv(argv)) return 'legacy'
    return 'shell'
  } catch {
    return null
  }
}

/** What the pane supervisor last recorded for the session's agent, or null
 * when it recorded nothing (a shell, or no pane). */
export function agentExitOf(row: WidgetRow): AgentExitMarker | null {
  const dir = supervisorExitDir()
  if (!dir || !row.scopeUnit) return null
  try {
    return parseAgentExitMarker(readFileSync(join(dir, row.scopeUnit), 'utf8'))
  } catch {
    return null
  }
}

// Maintenance may replace only the supervisor's clean fallback shell. Check
// again under the lifecycle lock after admission and context delivery.
export function idleMaintenanceShell(row: WidgetRow, pane: { pid: number; startTime: string }) {
  try {
    const exit = agentExitOf(row)
    if (exit?.state !== 'exit' || exit.status !== 0) return false
    const { pid } = pane
    const group = processControlGroup(pid)
    if (!group || !row.scopeUnit || !group.endsWith('/' + row.scopeUnit)) return false
    const pids = cgroupProcessIds(group)
    if (pids?.length !== 1 || pids[0] !== pid) return false
    const env = processEnvironment(pid)
    return (
      env?.get(AGENT_EXIT_ENV) === '0' &&
      realpathSync('/proc/' + pid + '/exe') === realpathSync(env.get('SHELL') || '/bin/bash') &&
      processStartTime(pid) === pane.startTime
    )
  } catch {
    return false
  }
}

// --- server & pane environment ---------------------------------------------

/** `path` with the agent shim directory first, once the installer created it. */
function agentPanePath(path: string): string {
  const shimDir = shimDirectory(cfg().env)
  return isDir(shimDir) ? withShimPath(path, shimDir) : path
}

/** Environment of a tmux client that spawns a pane. tmux hands the pane the
 * client's PATH, not the `-e PATH=` value, so the client carries the pane's. */
export function paneSpawnClientEnv(environment: Record<string, string>): Record<string, string> {
  const env = terminalClientEnv()
  if (environment.PATH) env.PATH = environment.PATH
  return env
}

/** Tether: the exact environment a new tmux server starts with. It becomes the
 * tmux global environment and so reaches every pane; the user manager's own
 * block (which systemd-run services otherwise inherit) is replaced. */
export function serverEnvironmentPrefix(serverId: string): string[] {
  const base = { ...cfg().env, ...cfg().graphicalEnv?.() }
  const serverEnvironment = tmuxServerEnvironment(base, passthroughFromEnv(base))
  // tmux gives a new pane the PATH of the client that spawned it, whatever -e
  // PATH says, so the shims must be on this client's PATH too.
  if (serverEnvironment.PATH) serverEnvironment.PATH = agentPanePath(serverEnvironment.PATH)
  return cleanEnvArgv({
    ...serverEnvironment,
    AICO_OWNER: 'aico',
    AICO_WORKLOAD_CLASS: 'durable-tmux-server',
    AICO_TMUX_SERVER_ID: serverId,
  })
}

function paneLauncherEnvironment(): { PATH: string; HOME: string } {
  const env = cfg().env
  return { PATH: agentPanePath(paneGatePath(env)), HOME: env.HOME ?? homedir() }
}

/** Pane environment (docs/compat-contract.md "Pane environment markers"). */
export function managedEnvironment(
  widgetId: string,
  toolSlug: string,
  projectId?: string | null,
  options?: {
    accountId?: string | null
    ownerEmail?: string | null
    graphical?: Record<string, string>
  },
): Record<string, string> {
  const row = getWidget(widgetId)
  const resolvedProject = projectId === undefined ? (row?.projectId ?? null) : projectId
  const environment = ownershipEnvironment({
    widgetId,
    sessionId: row?.sessionId ?? `aico-widget-${widgetId}`,
    projectId: resolvedProject,
    tool: toolSlug,
  })
  // The launch gate and supervisor never source shell profiles. Pin the exact
  // service PATH onto every new/respawned pane so context verification and the
  // command that actually runs cannot resolve different launcher binaries.
  // Agent shims go first on PATH so a system-bus systemctl/systemd-run/pkexec
  // from an agent fails at once instead of popping the owner's polkit dialog
  // (scripts/shims/). Skipped until the installer has created the directory.
  // The durable tmux server starts under the user manager, whose HOME may
  // differ from this process (for example in an isolated test run). Keep the
  // pane's home aligned with the daemon profile and its chosen cwd.
  Object.assign(environment, paneLauncherEnvironment())
  // Clipboard image paste and desktop notifications need the live desktop
  // session, even in panes of a server that started before it existed.
  Object.assign(environment, options?.graphical ?? cfg().graphicalEnv?.())
  Object.assign(environment, rootLaunchEnvironment(widgetId))
  if (row?.tmuxServerId) environment.AICO_TMUX_SERVER_ID = row.tmuxServerId
  // Tether: sessions the web app created carry its session id. AICO_TMUX_SOCKET
  // is never exported (it is Aico's process override, not a pane marker).
  if (row?.origin === 'a-term' && row.aTermSessionId) {
    environment.A_TERM_SESSION_ID = row.aTermSessionId
  }
  const configured = loadAccounts(accountsFile()).accounts
  if (configured.length > 0) {
    const scope = getSessionScope(widgetId)
    const isCollaborator = scope?.visibility === 'collaborator'
    const ownerEmail =
      options?.ownerEmail !== undefined ? options.ownerEmail : (scope?.ownerEmail ?? null)
    const accountId =
      options?.accountId !== undefined ? options.accountId : (scope?.accountId ?? null)
    const projectAllowed =
      !resolvedProject ||
      !scope?.allowedProjects ||
      scope.allowedProjects.includes(resolvedProject.toLowerCase())
    // Fail closed for collaborators with no verified ownerEmail: never inherit an owner-scoped account.
    const eligibleAccounts =
      isCollaborator && !ownerEmail ? configured.filter((a) => !a.ownerEmail) : configured
    if (resolvedProject && projectAllowed) {
      Object.assign(
        environment,
        projectToolingEnv(eligibleAccounts, resolvedProject, { ownerEmail }),
      )
    }
    const chosen = pickAccount(eligibleAccounts, {
      provider: toolSlug,
      accountId,
      ownerEmail,
      projectId: projectAllowed ? resolvedProject : null,
    })
    if (chosen) Object.assign(environment, resolveAccountEnv(chosen))
  }
  return sessionEnvironment(environment)
}

// --- launcher executable readiness -----------------------------------------

/** Check a registry launcher without starting a session. Project-relative
 * launchers and lookup paths can only be checked when a project is known. */
export async function launcherAvailable(tool: TuiSpec): Promise<boolean | null> {
  const executable = tool.command[0]
  if (!executable) return null
  const graphical = cfg().graphicalEnv?.()
  const base = { ...cfg().env, ...graphical }
  const environment = {
    ...tmuxServerEnvironment(base, passthroughFromEnv(base)),
    ...paneLauncherEnvironment(),
    ...graphical,
  }
  const path = effectiveTuiPath(tool, environment)
  if (
    !isAbsolute(executable) &&
    (executable.includes('/') || path.split(':').some((dir) => !isAbsolute(dir)))
  )
    return null
  return !!(await resolveLauncher(executable, tool, { env: environment }))
}

/** Check the host executable only for a new direct launch. Entry sessions run
 * their agent elsewhere; an already-running workload never needs this probe. */
export async function launchUnavailable(
  widgetId: string,
  tool: TuiSpec | undefined,
  cwd: string,
  gateEnvironment?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const executable = tool?.command[0]
  if (!tool || !executable || getSessionEntry(widgetId)) return null
  let environment = gateEnvironment
  if (!environment) {
    const graphical = cfg().graphicalEnv?.()
    const base = { ...cfg().env, ...graphical }
    environment = {
      ...tmuxServerEnvironment(base, passthroughFromEnv(base)),
      ...managedEnvironment(widgetId, tool.slug, undefined, { graphical }),
    }
  }
  const commands = [executable]
  const native = tool.context?.kind === 'blank-slate' ? tool.blankSlateNative : undefined
  if (native) {
    const env = { ...environment, ...tool.env, ...tool.deliveredContext?.env }
    if (native.kind === 'command') commands.push(native.command)
    else {
      const target = env[native.variable] || join(env.HOME ?? homedir(), native.path)
      // The wrapper tests a native path relative to its cwd before execvpe.
      commands.push(resolve(cwd, target))
      if (!target.includes('/')) commands.push(target)
    }
  }
  for (const command of commands) {
    if (!(await resolveLauncher(command, tool, { env: environment, cwd })))
      return `${tool.displayName} cannot start: ${command} is not installed or executable.`
  }
  return null
}

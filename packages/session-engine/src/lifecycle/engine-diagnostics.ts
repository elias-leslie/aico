// Per-session diagnostics, systemd scope resource accounting, and verified
// in-cgroup SIGCONT unpausing.

import { uptime } from 'node:os'
import { getTmuxServer, getWidget } from './catalog'
import { paneSupervisorKind, resolveSupervisorPython } from './engine-env'
import { verifiedCurrentManagedPane } from './engine-pane'
import { isPaneExitEventReady, retryUnresolvedPaneExitReconciliation } from './engine-pane-exit'
import {
  execFileAsync,
  getAgentAdmissionReason,
  getDurableUnavailableReason,
  getLifetimeBoundary,
  lingerEnabled,
  ownsServerRow,
  SYSTEMCTL_BIN,
  SYSTEMD_QUERY_TIMEOUT_MS,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxTargetForWidget,
} from './engine-runtime'
import {
  getTmuxServerRuntimeState,
  type InternalSessionState,
  internalSessionState,
} from './engine-tmux-servers'
import { type UnpausePaneResult, unpausePaneAgents } from './job-guard'
import { scopeIdentity } from './owner-scope'
import {
  isOwnedPaneControlGroup,
  isOwnedPaneScope,
  MANAGED_LIFECYCLE_VERSION,
  parseScopeResources,
} from './ownership'
import { cgroupProcessIds, isExactLaunchGateProcess, processInControlGroup } from './procfs'
import { terminalClientEnv } from './terminal-env'
import { listSessionPaneDetailsTargetArgs } from './tmux'
import { agentProcessNames } from './tui/registry'

const SCOPE_RESOURCE_PROPERTIES = [
  'ActiveState',
  'ActiveEnterTimestampMonotonic',
  'ControlGroup',
  'CPUUsageNSec',
  'MemoryCurrent',
  'MemoryPeak',
  'MemorySwapCurrent',
  'MemorySwapPeak',
  'TasksCurrent',
] as const

async function accountedScopeResources(
  scopeUnit: string,
): Promise<(ReturnType<typeof parseScopeResources> & { processCount: number | null }) | null> {
  try {
    const { stdout } = await execFileAsync(
      SYSTEMCTL_BIN,
      [
        '--user',
        'show',
        scopeUnit,
        '--no-pager',
        ...SCOPE_RESOURCE_PROPERTIES.map((property) => `--property=${property}`),
      ],
      { timeout: SYSTEMD_QUERY_TIMEOUT_MS },
    )
    const resources = parseScopeResources(stdout, uptime())
    const processIds = resources.controlGroup ? cgroupProcessIds(resources.controlGroup) : null
    return { ...resources, processCount: processIds?.length ?? null }
  } catch {
    return null
  }
}

export interface UnpauseSessionResult {
  ok: boolean
  unpaused: number[]
  layout?: UnpausePaneResult['layout']
  reason?: string
}

/** Send SIGCONT to the agent process(es) inside a verified managed pane scope.
 * Never signals outside the session's exact owned pane cgroup. */
export async function unpauseSession(widgetId: string): Promise<UnpauseSessionResult> {
  const row = getWidget(widgetId)
  if (!row?.scopeUnit || !isOwnedPaneScope(row.scopeUnit)) {
    return { ok: false, unpaused: [], reason: 'managed pane scope unavailable' }
  }
  const pane = await verifiedCurrentManagedPane(row)
  if (!pane) return { ok: false, unpaused: [], reason: 'pane is not live' }
  const identity = await scopeIdentity(row.scopeUnit)
  const uid = process.getuid?.() ?? -1
  if (
    !identity ||
    !isOwnedPaneControlGroup(row.scopeUnit, identity.controlGroup, uid) ||
    !processInControlGroup(pane.pid, identity.controlGroup)
  ) {
    return { ok: false, unpaused: [], reason: 'pane containment could not be verified' }
  }
  const result = unpausePaneAgents(`/sys/fs/cgroup${identity.controlGroup}`, agentProcessNames())
  return { ok: true, ...result }
}

export async function sessionDiagnostics(widgetId: string): Promise<Record<string, unknown>> {
  const row = getWidget(widgetId)
  if (!row) return { capturedAt: new Date().toISOString(), error: 'session not found' }
  retryUnresolvedPaneExitReconciliation(row.tmuxServerId)
  const target = tmuxTargetForWidget(widgetId)
  const sessionState: InternalSessionState = await internalSessionState(widgetId)
  const exists = sessionState === 'present'
  let pane: { pid: number | null; command: string; cwd: string; paneCount: number } = {
    pid: null,
    command: '',
    cwd: '',
    paneCount: 0,
  }
  if (exists) {
    try {
      const { stdout } = await execFileAsync(TMUX_BIN, listSessionPaneDetailsTargetArgs(target), {
        env: terminalClientEnv(),
        timeout: TMUX_QUERY_TIMEOUT_MS,
      })
      const rows = stdout.split('\n').filter(Boolean)
      const [_paneId, pid, command, cwd] = rows[0]?.split('\t') ?? []
      pane = {
        pid: Number(pid) || null,
        command: command ?? '',
        cwd: cwd ?? '',
        paneCount: rows.length,
      }
    } catch {
      // The session can disappear between the existence check and inspection.
    }
  }

  const resources = isOwnedPaneScope(row.scopeUnit)
    ? await accountedScopeResources(row.scopeUnit)
    : null
  const pendingResources = isOwnedPaneScope(row.pendingScopeUnit)
    ? await accountedScopeResources(row.pendingScopeUnit)
    : null

  const warnings: string[] = []
  if (!lingerEnabled()) {
    warnings.push(
      getLifetimeBoundary() === 'container'
        ? `The container boundary is unverified (${getDurableUnavailableReason()}); new durable sessions are blocked.`
        : 'User linger is disabled or unverified; new durable sessions are blocked because logout could destroy them.',
    )
  }
  if (sessionState === 'unknown') {
    warnings.push('tmux state is unknown; Tether will preserve the workload and refuse cleanup.')
  }
  const server = row.tmuxServerId ? getTmuxServer(row.tmuxServerId) : undefined
  const serverRuntimeState = server
    ? (getTmuxServerRuntimeState(server.id) ?? (server.phase === 'dead' ? 'dead' : 'ambiguous'))
    : null
  const serverResources =
    server && ownsServerRow(server) ? await accountedScopeResources(server.scopeUnit) : null
  if (serverRuntimeState === 'live-unreachable') {
    warnings.push(
      'The exact tmux server process is alive but its socket is unreachable; no replacement or cleanup is allowed.',
    )
  } else if (serverRuntimeState === 'socket-collision') {
    warnings.push(
      'The persisted tmux socket answered as a different server; all mutations are blocked.',
    )
  } else if (serverRuntimeState === 'ambiguous' && server) {
    warnings.push('The tmux server generation identity is ambiguous; all mutations are blocked.')
  }
  if (
    server?.kind === 'managed' &&
    server.phase === 'active' &&
    serverRuntimeState === 'reachable' &&
    !isPaneExitEventReady(server.id)
  ) {
    warnings.push(
      'Detached pane-exit monitoring is unavailable for this server; restart Tether before leaving work unattended.',
    )
  }
  if (row.lifecycleVersion < MANAGED_LIFECYCLE_VERSION) {
    warnings.push(
      'Legacy containment is preserved read-only. Create a new managed session and move work deliberately; retirement stays blocked because historical descendants are unattributable.',
    )
  } else if (!row.scopeUnit) {
    warnings.push('Managed session has no narrow pane scope; whole-tree cleanup is unavailable.')
  }
  if (row.pendingScopeUnit) {
    warnings.push(`Former scope ${row.pendingScopeUnit} is still pending verified cleanup.`)
  }
  if (row.launchState === 'dispatched' && pane.pid !== null && isExactLaunchGateProcess(pane.pid)) {
    warnings.push(
      'A launch was dispatched but the pane still resembles its gate; Tether will not auto-replay it. Inspect before retrying manually.',
    )
  }
  if (pane.paneCount > 1) {
    warnings.push(
      `This managed session has ${pane.paneCount} panes; destructive lifecycle actions are blocked.`,
    )
  }
  if (!exists && resources?.activeState === 'active') {
    warnings.push(
      'Owned scope is active without its tmux session; startup reconciliation is pending.',
    )
  }
  if (resources?.swapCurrent && resources.swapCurrent > 0) {
    warnings.push(
      'This session is consuming swap; inspect its processes before host pressure grows.',
    )
  }
  const averageCores =
    resources?.cpuUsageNSec != null && resources.ageSeconds && resources.ageSeconds >= 300
      ? resources.cpuUsageNSec / 1_000_000_000 / resources.ageSeconds
      : null
  if (averageCores !== null && averageCores >= 0.9) {
    warnings.push('Lifetime CPU use averages at least 90% of one core; check for a stuck workload.')
  }
  const admission = getAgentAdmissionReason(row.id)
  if (admission) warnings.push(admission)
  if (resolveSupervisorPython() === null) {
    warnings.push('Ctrl+Z will pause agents on this host until python3 is installed.')
  }
  const supervisor = paneSupervisorKind(pane.pid)

  return {
    capturedAt: new Date().toISOString(),
    supervisor,
    ownership: {
      owner: 'aico',
      workloadClass: 'durable-session',
      widgetId: row.id,
      sessionId: row.sessionId,
      agentSlug: row.tool,
      agentSessionId: null,
      projectId: row.projectId,
      projectRoot: row.projectRoot,
      lifecycleVersion: row.lifecycleVersion,
      scopeUnit: row.scopeUnit,
      scopeInvocationId: row.scopeInvocationId,
      pendingScopeUnit: row.pendingScopeUnit,
      pendingScopeInvocationId: row.pendingScopeInvocationId,
      tmuxAllocationState: row.tmuxAllocationState,
      tmuxServerId: row.tmuxServerId,
      tmuxSessionId: row.tmuxSessionId,
      paneId: row.paneId,
      launchState: row.launchState,
      launchNonce: row.launchNonce,
    },
    tmux: {
      socket: target.socket,
      session: target.session,
      state: sessionState,
      exists,
      server: server
        ? {
            id: server.id,
            kind: server.kind,
            phase: server.phase,
            runtimeState: serverRuntimeState,
            pid: server.serverPid,
            scopeUnit: server.scopeUnit,
            invocationId: server.invocationId,
          }
        : null,
      ...pane,
    },
    resources: resources ? { ...resources, averageCores } : null,
    pendingResources,
    serverResources,
    warnings,
  }
}

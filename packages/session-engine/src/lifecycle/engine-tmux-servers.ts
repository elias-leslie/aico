// Durable tmux server observation, roster verification, provisioning,
// serialized session allocation, and historical server adoption.

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  activateTmuxServer,
  adoptActiveLegacyTmuxServer,
  bindWidgetTmuxServer,
  getCurrentManagedTmuxServer,
  getTmuxServer,
  getWidget,
  insertLegacyUnclassifiedWidget,
  insertProvisioningTmuxServer,
  listTmuxServers,
  markTmuxServerDead,
  type TmuxServerRow,
  type WidgetRow,
} from './catalog'
import { paneSpawnClientEnv, serverEnvironmentPrefix } from './engine-env'
import { syncManagedTmuxProfile } from './engine-pane-exit'
import {
  cfg,
  execFileAsync,
  logWidgetEvent,
  ownsServerRow,
  PANE_SCOPE_POLL_MS,
  type PtySize,
  SYSTEMD_QUERY_TIMEOUT_MS,
  SYSTEMD_RUN_BIN,
  SYSTEMD_STOP_TIMEOUT_MS,
  TMUX_BIN,
  TMUX_QUERY_TIMEOUT_MS,
  tmuxConfPath,
  tmuxErrorText,
} from './engine-runtime'
import { readCgroupPopulated, scopeIdentity } from './owner-scope'
import {
  currentLifecycleInstance,
  durableTmuxServerArgs,
  durableTmuxServerUnit,
  isOwnedTmuxServerControlGroup,
  isSystemdInvocationId,
} from './ownership'
import { processControlGroup, processEnvironment, processStartTimeFromStat } from './procfs'
import { terminalClientEnv } from './terminal-env'
import {
  isTmuxTransportUnavailable,
  listSessionPanesTargetArgs,
  matchesServerIdentityEnvironment,
  newDetachedTargetArgs,
  serverIdentityEnvironmentTargetArgs,
  serverRosterArgs,
  sessionName,
  TMUX_SOCKET,
  type TmuxTarget,
  widgetIdFromSession,
} from './tmux'
import {
  classifyTmuxServerState,
  type TmuxServerProcessEvidence,
  type TmuxServerRosterEvidence,
  type TmuxServerRuntimeState,
  type TmuxServerUnitEvidence,
} from './tmux-server-state'

export type InternalSessionState = 'present' | 'absent' | 'unknown'

interface TmuxServerRosterEntry {
  serverPid: number
  sessionId: string
  sessionName: string
  createdAt: number
}

interface TmuxRosterRead {
  evidence: TmuxServerRosterEvidence
  entries: readonly TmuxServerRosterEntry[]
  detail: string
}

const TMUX_SERVER_SETTLE_MS = 5_000
const TMUX_SERVER_POLL_MS = 50

const tmuxServerRuntimeStates = new Map<string, TmuxServerRuntimeState>()
const tmuxServerRosters = new Map<string, readonly TmuxServerRosterEntry[]>()
const tmuxServerObservations = new Map<string, Promise<TmuxServerRuntimeState>>()
let tmuxServerAllocationTail: Promise<void> = Promise.resolve()

export function getTmuxServerRuntimeState(serverId: string): TmuxServerRuntimeState | undefined {
  return tmuxServerRuntimeStates.get(serverId)
}

// --- server observation & session presence ---------------------------------

/** Resolve session presence only through a freshly revalidated server
 * generation. A cached successful probe or a bare `has-session` response is
 * not cleanup authority: a socket path can be unlinked and rebound to another
 * tmux server while the persisted generation remains alive elsewhere. */
export async function internalSessionState(widgetId: string): Promise<InternalSessionState> {
  const row = getWidget(widgetId)
  if (!row) return 'unknown'
  if (row.tmuxServerId) {
    const server = getTmuxServer(row.tmuxServerId)
    if (server?.phase === 'dead') return 'absent'
    if (server?.phase !== 'active') return 'unknown'
    // Tether: a row bound to another instance's server is never probed.
    if (!ownsServerRow(server)) return 'unknown'
    await observeTmuxServer(server)
  }
  return observedInternalSessionState(row)
}

/** Interpret only a roster snapshot that was already proven against its exact
 * server tuple. Startup uses this for present sessions; an absent result is
 * always freshly re-probed before it can authorize cleanup. */
export function observedInternalSessionState(row: WidgetRow): InternalSessionState {
  if (row.tmuxServerId) {
    const server = getTmuxServer(row.tmuxServerId)
    if (server?.phase === 'dead') return 'absent'
    if (!server || tmuxServerRuntimeStates.get(server.id) !== 'reachable') return 'unknown'
    const roster = tmuxServerRosters.get(server.id)
    if (!roster) return 'unknown'
    const present = row.tmuxSessionId
      ? roster.some((entry) => entry.sessionId === row.tmuxSessionId)
      : roster.some((entry) => entry.sessionName === sessionName(row.id))
    return present ? 'present' : 'absent'
  }
  // Only a row created by the current schema and never allocated is known not
  // to have durable tmux work. Migrated legacy rows remain unclassified until a
  // verified historical roster binds them; name lookup failure is not absence.
  return row.tmuxAllocationState === 'unallocated' ? 'absent' : 'unknown'
}

async function readTmuxServerRoster(
  socketPath: string,
  expected?: { serverId: string; serverPid: number },
): Promise<TmuxRosterRead> {
  try {
    const { stdout } = await execFileAsync(TMUX_BIN, serverRosterArgs(socketPath), {
      encoding: 'utf8',
      env: terminalClientEnv(),
      timeout: TMUX_QUERY_TIMEOUT_MS,
    })
    const entries: TmuxServerRosterEntry[] = []
    for (const line of stdout.split('\n').filter(Boolean)) {
      const [pidText, sessionId, name, createdText] = line.split('\t')
      const serverPid = Number(pidText)
      const createdSeconds = Number(createdText)
      if (
        !Number.isInteger(serverPid) ||
        serverPid <= 0 ||
        !/^\$\d+$/.test(sessionId) ||
        !name ||
        !Number.isFinite(createdSeconds) ||
        createdSeconds < 0
      ) {
        return { evidence: { status: 'unavailable' }, entries: [], detail: 'malformed roster' }
      }
      entries.push({
        serverPid,
        sessionId,
        sessionName: name,
        createdAt: createdSeconds * 1000,
      })
    }
    if (entries.length === 0) {
      if (!expected) {
        return { evidence: { status: 'unavailable' }, entries: [], detail: 'empty roster' }
      }
      const { stdout: identity } = await execFileAsync(
        TMUX_BIN,
        serverIdentityEnvironmentTargetArgs(socketPath),
        {
          encoding: 'utf8',
          env: terminalClientEnv(),
          timeout: TMUX_QUERY_TIMEOUT_MS,
        },
      )
      if (!matchesServerIdentityEnvironment(identity, expected.serverId)) {
        return {
          evidence: { status: 'unavailable' },
          entries: [],
          detail: 'empty roster identity mismatch',
        }
      }
      return {
        evidence: { status: 'reachable', serverPid: expected.serverPid },
        entries: [],
        detail: '',
      }
    }
    const serverPids = new Set(entries.map((entry) => entry.serverPid))
    if (serverPids.size !== 1) {
      return { evidence: { status: 'unavailable' }, entries: [], detail: 'mixed roster' }
    }
    return {
      evidence: { status: 'reachable', serverPid: entries[0].serverPid },
      entries,
      detail: '',
    }
  } catch (error) {
    const detail = tmuxErrorText(error)
    return {
      evidence: {
        status: isTmuxTransportUnavailable(detail) ? 'transport-failure' : 'unavailable',
      },
      entries: [],
      detail,
    }
  }
}

function tmuxServerProcessEvidence(server: TmuxServerRow): TmuxServerProcessEvidence {
  const pid = server.serverPid ?? -1
  if (pid <= 0) return { status: 'unavailable', pid }
  try {
    const startTime = processStartTimeFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    if (!startTime) return { status: 'unavailable', pid }
    const controlGroup = processControlGroup(pid)
    if (!controlGroup) return { status: 'unavailable', pid }
    return { status: 'present', pid, procStartTime: startTime, controlGroup }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing', pid }
      : { status: 'unavailable', pid }
  }
}

async function tmuxServerUnitEvidence(server: TmuxServerRow): Promise<TmuxServerUnitEvidence> {
  const identity = await scopeIdentity(server.scopeUnit)
  if (!identity) return { status: 'unavailable', scopeUnit: server.scopeUnit }
  if (identity.loadState === 'not-found') {
    return { status: 'missing', scopeUnit: server.scopeUnit }
  }
  if (identity.activeState !== 'active') {
    return { status: 'inactive', scopeUnit: server.scopeUnit }
  }
  return {
    status: 'active',
    scopeUnit: server.scopeUnit,
    controlGroup: identity.controlGroup,
    invocationId: identity.invocationId,
  }
}

/** Concurrent readers share a fresh probe of the same immutable server tuple.
 * Completed observations are never reused as absence or cleanup authority. */
function observeTmuxServer(server: TmuxServerRow): Promise<TmuxServerRuntimeState> {
  const key = JSON.stringify(server)
  const pending = tmuxServerObservations.get(key)
  if (pending) return pending
  const next = observeTmuxServerOnce(server).finally(() => {
    if (tmuxServerObservations.get(key) === next) tmuxServerObservations.delete(key)
  })
  tmuxServerObservations.set(key, next)
  return next
}

async function observeTmuxServerOnce(server: TmuxServerRow): Promise<TmuxServerRuntimeState> {
  if (server.phase === 'dead') {
    tmuxServerRuntimeStates.set(server.id, 'dead')
    tmuxServerRosters.delete(server.id)
    return 'dead'
  }
  if (server.phase !== 'active' || !ownsServerRow(server)) {
    tmuxServerRuntimeStates.set(server.id, 'ambiguous')
    return 'ambiguous'
  }
  const roster = await readTmuxServerRoster(
    server.socketPath,
    server.serverPid ? { serverId: server.id, serverPid: server.serverPid } : undefined,
  )
  const state = classifyTmuxServerState(server, {
    process: tmuxServerProcessEvidence(server),
    unit: await tmuxServerUnitEvidence(server),
    roster: roster.evidence,
  })
  tmuxServerRuntimeStates.set(server.id, state)
  if (state === 'reachable') {
    tmuxServerRosters.set(server.id, roster.entries)
  } else {
    tmuxServerRosters.delete(server.id)
  }
  if (state === 'dead') markTmuxServerDead(server.id)
  if (state !== 'reachable') {
    console.warn(
      `[tether:lifecycle] tmux server=${server.id} kind=${server.kind} state=${state}` +
        (roster.detail ? ` detail=${roster.detail.trim()}` : ''),
    )
  }
  return state
}

export async function settleServerAfterSessionStop(row: WidgetRow): Promise<void> {
  if (!row.tmuxServerId) return
  const deadline = Date.now() + SYSTEMD_QUERY_TIMEOUT_MS
  do {
    const server = getTmuxServer(row.tmuxServerId)
    if (!server || server.phase === 'dead') return
    const state = await observeTmuxServer(server)
    if (state === 'reachable' || state === 'dead') return
    if (state !== 'live-unreachable') return
    await new Promise((resolve) => setTimeout(resolve, PANE_SCOPE_POLL_MS))
  } while (Date.now() < deadline)
}

// --- provisioning & session allocation -------------------------------------

async function serializeTmuxServerAllocation<T>(operation: () => Promise<T>): Promise<T> {
  const predecessor = tmuxServerAllocationTail
  let release = (): void => {}
  tmuxServerAllocationTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await predecessor
  try {
    return await operation()
  } finally {
    release()
  }
}

function tmuxServerEnvironmentMatches(pid: number, serverId: string): boolean {
  const values = processEnvironment(pid)
  return (
    values?.get('AICO_OWNER') === 'aico' &&
    values.get('AICO_WORKLOAD_CLASS') === 'durable-tmux-server' &&
    values.get('AICO_TMUX_SERVER_ID') === serverId
  )
}

export async function recoverProvisioningTmuxServer(
  server: TmuxServerRow,
  allowDeadTransition: boolean,
): Promise<TmuxServerRow | null> {
  if (server.kind !== 'managed' || server.phase !== 'provisioning') return null
  if (!ownsServerRow(server)) return null
  const roster = await readTmuxServerRoster(server.socketPath)
  if (roster.evidence.status === 'reachable') {
    const pid = roster.evidence.serverPid
    try {
      const startTime = processStartTimeFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
      const processCgroup = processControlGroup(pid)
      const identity = await scopeIdentity(server.scopeUnit)
      const uid = process.getuid?.() ?? -1
      if (
        !startTime ||
        !processCgroup ||
        !identity ||
        identity.activeState !== 'active' ||
        !isSystemdInvocationId(identity.invocationId) ||
        !isOwnedTmuxServerControlGroup(server.scopeUnit, identity.controlGroup, uid) ||
        processCgroup !== identity.controlGroup ||
        !tmuxServerEnvironmentMatches(pid, server.id)
      ) {
        return null
      }
      if (
        !activateTmuxServer(server.id, {
          controlGroup: identity.controlGroup,
          invocationId: identity.invocationId,
          serverPid: pid,
          procStartTime: startTime,
        })
      ) {
        return null
      }
      const active = getTmuxServer(server.id)
      if (!active || (await observeTmuxServer(active)) !== 'reachable') return null
      if (!syncManagedTmuxProfile(active)) return null
      return active
    } catch {
      return null
    }
  }

  if (allowDeadTransition && roster.evidence.status === 'transport-failure') {
    const identity = await scopeIdentity(server.scopeUnit)
    const uid = process.getuid?.() ?? -1
    const expectedControlGroup = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${server.scopeUnit}`
    if (
      identity?.loadState === 'not-found' &&
      identity.job === '' &&
      readCgroupPopulated(expectedControlGroup) === false
    ) {
      markTmuxServerDead(server.id)
      tmuxServerRuntimeStates.set(server.id, 'dead')
    }
  }
  return null
}

async function provisioningTmuxServerProvablyAbsent(server: TmuxServerRow): Promise<boolean> {
  const roster = await readTmuxServerRoster(server.socketPath)
  if (roster.evidence.status !== 'transport-failure') return false
  const identity = await scopeIdentity(server.scopeUnit)
  const uid = process.getuid?.() ?? -1
  const controlGroup = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${server.scopeUnit}`
  return Boolean(
    identity?.loadState === 'not-found' &&
      identity.job === '' &&
      readCgroupPopulated(controlGroup) === false,
  )
}

/** Only startup reconciliation may tombstone an incomplete generation, after
 * the socket, exact unit/job, and exact cgroup have all remained absent for the
 * same intrinsic server-placement settle window used by creation. Runtime
 * allocators preserve an unresolved provisioning record and never race it with
 * a competing generation. */
async function reconcileProvisioningTmuxServer(
  server: TmuxServerRow,
): Promise<TmuxServerRow | null> {
  const deadline = Date.now() + TMUX_SERVER_SETTLE_MS
  do {
    const recovered = await recoverProvisioningTmuxServer(server, false)
    if (recovered) return recovered
    if (!(await provisioningTmuxServerProvablyAbsent(server))) return null
    await new Promise((resolve) => setTimeout(resolve, TMUX_SERVER_POLL_MS))
  } while (Date.now() < deadline)
  await recoverProvisioningTmuxServer(server, true)
  return null
}

function createManagedServerDirectory(serverId: string): string {
  const parent = cfg().paths.tmuxDir
  const directory = join(parent, serverId)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  chmodSync(parent, 0o700)
  mkdirSync(directory, { mode: 0o700 })
  chmodSync(directory, 0o700)
  return directory
}

async function provisionManagedServerWithSession(
  widgetId: string,
  expectedServerId: string | null,
  size: PtySize,
  cwd: string,
  environment: Record<string, string>,
): Promise<TmuxServerRow> {
  const serverId = randomBytes(16).toString('hex')
  const directory = createManagedServerDirectory(serverId)
  const socketPath = join(directory, 'server.sock')
  const scopeUnit = durableTmuxServerUnit(serverId)
  const provisioning = insertProvisioningTmuxServer({ id: serverId, socketPath, scopeUnit })
  if (!bindWidgetTmuxServer(widgetId, expectedServerId, serverId)) {
    markTmuxServerDead(serverId)
    throw new Error(`could not bind ${widgetId} to new tmux server generation`)
  }

  const target: TmuxTarget = { socket: socketPath, session: sessionName(widgetId) }
  const tmuxArgs = newDetachedTargetArgs(target, size.cols, size.rows, tmuxConfPath(), cwd, {
    ...environment,
    AICO_TMUX_SERVER_ID: serverId,
  })
  let launchError: unknown = null
  try {
    execFileSync(
      SYSTEMD_RUN_BIN,
      durableTmuxServerArgs(serverId, tmuxArgs, serverEnvironmentPrefix(serverId)),
      {
        env: terminalClientEnv(),
        timeout: SYSTEMD_STOP_TIMEOUT_MS,
      },
    )
  } catch (error) {
    launchError = error
  }

  const deadline = Date.now() + TMUX_SERVER_SETTLE_MS
  do {
    const active = await recoverProvisioningTmuxServer(provisioning, false)
    if (active) {
      console.log(
        `[tether:lifecycle] tmux server=${active.id} pid=${active.serverPid} ` +
          `unit=${active.scopeUnit} invocation=${active.invocationId} class=durable-tmux-server`,
      )
      logWidgetEvent(widgetId, 'lifecycle_tmux_server_owned', {
        tmux_server_id: active.id,
        pid: active.serverPid,
        scope_unit: active.scopeUnit,
        scope_invocation_id: active.invocationId,
        workload_class: 'durable-tmux-server',
      })
      return active
    }
    await new Promise((resolve) => setTimeout(resolve, TMUX_SERVER_POLL_MS))
  } while (Date.now() < deadline)

  // Preserve the provisioning generation on runtime failure. Only a future
  // single-instance startup reconciliation may prove it stayed wholly absent.
  throw new Error('Tether could not prove durable tmux-server ownership; launch remains gated', {
    cause: launchError,
  })
}

async function createInternalSessionOwned(
  widgetId: string,
  size: PtySize,
  cwd: string,
  environment: Record<string, string>,
): Promise<void> {
  let row = getWidget(widgetId)
  if (!row) throw new Error(`session ${widgetId} disappeared before tmux allocation`)

  if (row.tmuxServerId) {
    const bound = getTmuxServer(row.tmuxServerId)
    if (bound?.phase === 'provisioning') {
      const recovered = await recoverProvisioningTmuxServer(bound, false)
      if (recovered && (await internalSessionState(widgetId)) === 'present') return
      throw new Error(`bound tmux server ${row.tmuxServerId} is still provisioning`)
    } else if (
      bound?.phase === 'active' &&
      ownsServerRow(bound) &&
      (await observeTmuxServer(bound)) === 'reachable'
    ) {
      if (bound.scopeUnit.endsWith('.scope')) {
        // Caller-spawned v1 server scopes may have inherited caller file
        // descriptors. Preserve and reconnect their existing sessions, but do
        // not allocate more work into them; unbound sessions use the clean-FD
        // manager-spawned service generation selected below.
        if (observedInternalSessionState(row) === 'present') return
        throw new Error(`historical tmux server ${bound.id} is observation-only`)
      }
      execFileSync(
        TMUX_BIN,
        newDetachedTargetArgs(
          { socket: bound.socketPath, session: sessionName(widgetId) },
          size.cols,
          size.rows,
          tmuxConfPath(),
          cwd,
          { ...environment, AICO_TMUX_SERVER_ID: bound.id },
        ),
        { env: paneSpawnClientEnv(environment), timeout: TMUX_QUERY_TIMEOUT_MS },
      )
      return
    } else if (bound?.phase !== 'dead') {
      throw new Error(`bound tmux server ${row.tmuxServerId} is not safely reachable`)
    }
  }

  let current = getCurrentManagedTmuxServer()
  if (current && !ownsServerRow(current)) {
    // Tether: an imported/foreign generation occupies the one-live-service
    // slot. Never allocate beside it or into it from this instance.
    throw new Error(`current tmux server ${current.id} belongs to another instance`)
  }
  if (current?.phase === 'provisioning') {
    const recovered = await recoverProvisioningTmuxServer(current, false)
    if (!recovered) {
      throw new Error(
        `tmux server ${current.id} is still provisioning; refusing another generation`,
      )
    }
    current = recovered
  }
  if (current?.phase === 'active') {
    const state = await observeTmuxServer(current)
    if (state !== 'reachable') {
      throw new Error(`current tmux server ${current.id} is ${state}; refusing a competing server`)
    }
    if (!bindWidgetTmuxServer(widgetId, row.tmuxServerId, current.id)) {
      throw new Error(`could not bind ${widgetId} to current tmux server ${current.id}`)
    }
    execFileSync(
      TMUX_BIN,
      newDetachedTargetArgs(
        { socket: current.socketPath, session: sessionName(widgetId) },
        size.cols,
        size.rows,
        tmuxConfPath(),
        cwd,
        { ...environment, AICO_TMUX_SERVER_ID: current.id },
      ),
      { env: paneSpawnClientEnv(environment), timeout: TMUX_QUERY_TIMEOUT_MS },
    )
    return
  }
  if (current) {
    throw new Error(`tmux server ${current.id} is unresolved; refusing another generation`)
  }

  row = getWidget(widgetId)
  await provisionManagedServerWithSession(
    widgetId,
    row?.tmuxServerId ?? null,
    size,
    cwd,
    environment,
  )
}

export function createInternalSession(
  widgetId: string,
  size: PtySize,
  cwd: string,
  environment: Record<string, string>,
): Promise<void> {
  return serializeTmuxServerAllocation(() =>
    createInternalSessionOwned(widgetId, size, cwd, environment),
  )
}

// --- startup server reconciliation & historical adoption -------------------

function solePaneId(socketPath: string, stableSessionId: string): string | null {
  try {
    const rows = execFileSync(
      TMUX_BIN,
      listSessionPanesTargetArgs({ socket: socketPath, session: stableSessionId }),
      {
        encoding: 'utf8',
        env: terminalClientEnv(),
        timeout: TMUX_QUERY_TIMEOUT_MS,
      },
    )
      .split('\n')
      .filter(Boolean)
    if (rows.length !== 1) return null
    const [paneId, pidText] = rows[0].split('\t')
    return /^%\d+$/.test(paneId) && Number(pidText) > 0 ? paneId : null
  } catch {
    return null
  }
}

function bindVerifiedServerRoster(
  server: TmuxServerRow,
  entries: readonly TmuxServerRosterEntry[],
): void {
  for (const entry of entries) {
    const widgetId = widgetIdFromSession(entry.sessionName)
    if (!widgetId || !/^[a-f0-9]{8}$/.test(widgetId)) continue
    let row = getWidget(widgetId)
    if (!row) row = insertLegacyUnclassifiedWidget(widgetId, 'shell', entry.createdAt)
    if (row.tmuxServerId && row.tmuxServerId !== server.id) {
      console.warn(
        `[tether:lifecycle] preserving ${entry.sessionName}: session is already bound to server=${row.tmuxServerId}, refusing roster collision with server=${server.id}`,
      )
      continue
    }
    const paneId = solePaneId(server.socketPath, entry.sessionId)
    if (!paneId) {
      console.warn(
        `[tether:lifecycle] preserving ${entry.sessionName}: expected one pane while adopting server=${server.id}`,
      )
      continue
    }
    if (!bindWidgetTmuxServer(row.id, row.tmuxServerId, server.id, entry.sessionId, paneId)) {
      console.warn(
        `[tether:lifecycle] could not bind ${entry.sessionName} to observed server=${server.id}`,
      )
    }
  }
}

/** Default instance only: the historical shared socket is Aico's. */
async function adoptHistoricalTmuxServer(): Promise<TmuxServerRow | null> {
  if (currentLifecycleInstance() !== 'default') return null
  const existing = listTmuxServers().find((server) => server.socketPath === TMUX_SOCKET)
  if (existing) return existing.phase === 'active' ? existing : null

  // Double-read the legacy roster before recording identity. No profile update,
  // key send, respawn, or scope mutation occurs on this observation path.
  const first = await readTmuxServerRoster(TMUX_SOCKET)
  const second = await readTmuxServerRoster(TMUX_SOCKET)
  if (
    first.evidence.status !== 'reachable' ||
    second.evidence.status !== 'reachable' ||
    first.evidence.serverPid !== second.evidence.serverPid ||
    JSON.stringify(first.entries) !== JSON.stringify(second.entries)
  ) {
    return null
  }
  const pid = first.evidence.serverPid
  try {
    const procStartTime = processStartTimeFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    const controlGroup = processControlGroup(pid)
    const scopeUnit = controlGroup?.split('/').filter(Boolean).at(-1) ?? null
    if (!procStartTime || !controlGroup || !scopeUnit?.endsWith('.scope')) return null
    const identity = await scopeIdentity(scopeUnit)
    if (
      identity?.activeState !== 'active' ||
      identity.controlGroup !== controlGroup ||
      !isSystemdInvocationId(identity.invocationId)
    ) {
      return null
    }
    const adopted = adoptActiveLegacyTmuxServer({
      id: randomBytes(16).toString('hex'),
      socketPath: TMUX_SOCKET,
      scopeUnit,
      controlGroup,
      invocationId: identity.invocationId,
      serverPid: pid,
      procStartTime,
    })
    tmuxServerRuntimeStates.set(adopted.id, 'reachable')
    tmuxServerRosters.set(adopted.id, first.entries)
    bindVerifiedServerRoster(adopted, first.entries)
    console.log(
      `[tether:lifecycle] adopted legacy tmux server=${adopted.id} pid=${pid} ` +
        `scope=${scopeUnit} sessions=${first.entries.length} observation_only=true`,
    )
    return adopted
  } catch (error) {
    console.warn('[tether:lifecycle] legacy tmux server adoption failed closed:', error)
    return null
  }
}

export async function reconcileTmuxServers(): Promise<void> {
  for (const server of listTmuxServers()) {
    if (!ownsServerRow(server)) continue
    if (server.phase === 'provisioning') {
      await reconcileProvisioningTmuxServer(server)
      continue
    }
    if (server.phase === 'active') await observeTmuxServer(server)
  }

  const legacy = await adoptHistoricalTmuxServer()
  if (legacy && (await observeTmuxServer(legacy)) === 'reachable') {
    bindVerifiedServerRoster(legacy, tmuxServerRosters.get(legacy.id) ?? [])
  }
  const managed = getCurrentManagedTmuxServer()
  if (
    managed?.phase === 'active' &&
    ownsServerRow(managed) &&
    (await observeTmuxServer(managed)) === 'reachable'
  ) {
    syncManagedTmuxProfile(managed)
    bindVerifiedServerRoster(managed, tmuxServerRosters.get(managed.id) ?? [])
  }
}

// Adopt any live `aico-*` tmux sessions not yet in the catalog as legacy rows,
// preserving their creation time.
export function adoptOrphans(): void {
  for (const server of listTmuxServers()) {
    if (!ownsServerRow(server)) continue
    if (tmuxServerRuntimeStates.get(server.id) !== 'reachable') continue
    bindVerifiedServerRoster(server, tmuxServerRosters.get(server.id) ?? [])
  }
}

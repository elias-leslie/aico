// Reboot continuity service: the observer that keeps continuity.json current,
// the restore that runs after startup reconciliation, and the routes
// host-steward uses around a planned reboot (docs/reboot-continuity.md).

import { existsSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getWidget, listWidgets, type WidgetRow } from '@aico/session-engine/catalog'
import {
  CHECKPOINT_PROMPT,
  type ContinuitySnapshot,
  currentBootId,
  mergeSnapshot,
  observeAgent,
  RESUME_PROMPT,
  type RestoreEntry,
  type RestoreReport,
  readJsonFile,
  restoreCandidates,
  snapshotResumeId,
  writeJsonFile,
} from '@aico/session-engine/continuity'
import {
  agentExitOf,
  ensureSessionSerialized,
  lastEnsureFailure,
  respawnAndRelaunch,
  verifiedCurrentManagedPane,
  verifySessionStatus,
  whenReady,
} from '@aico/session-engine/engine'
import { ENTRY_RETRY_EXIT } from '@aico/session-engine/entries'
import { probeEntryAgent } from '@aico/session-engine/entry-agent'
import { nodeProcFs } from '@aico/session-engine/proc-fs'
import { holdResume, launchingResume, withRootPrompt } from '@aico/session-engine/root-launch'
import { generationOf, pasteIntoRunningSession } from '@aico/session-engine/running-session'
import { isResumeSessionId } from '@aico/session-engine/tui/launch'
import { getTui } from '@aico/session-engine/tui/registry'
import { AgentAdmissionDenied } from '@aico/shared/host-pressure'
import { HttpError, type Router, readJsonObject, sendJson } from '@aico/shared/http'
import { conversationHolder } from './conversation-holder'
import type { LifecycleContext } from './lifecycle-context'
import type { Recovery } from './recovery'
import { MACHINE_DOWN, SERVER_LOST } from './recovery-facts'
import { restoreSessionReservation } from './recovery-placement'

const OBSERVE_INTERVAL_MS = 60_000
const RESTORE_RETRY_MS = 30_000
const CONFIRM_MS = 120_000
const CONFIRM_POLL_MS = 5_000
const DESKTOP_WAIT_MS = 5 * 60_000
const PREPARE_POLL_MS = 3_000
/** An agent may still report idle for a moment after the checkpoint prompt lands. */
const PREPARE_SETTLE_MS = 15_000
/** A checkpoint this close to the last observation was for the shutdown that followed. */
const CHECKPOINT_FRESH_MS = 30 * 60_000

export interface PreparedSession {
  id: string
  name: string | null
  tool: string
  agent: boolean
  resumable: boolean
  idle: boolean | null
  notified: boolean
}

export interface PrepareResult {
  ready: boolean
  bootId: string
  sessions: PreparedSession[]
}

/** Wait up to five minutes for the desktop session's variables, unless no desktop will come. */
async function waitForDesktop(options: {
  headless: boolean
  desktopReady: () => boolean
  now: () => number
  sleep: (ms: number) => Promise<void>
}): Promise<void> {
  if (options.headless) return
  const waitUntil = options.now() + DESKTOP_WAIT_MS
  while (!options.desktopReady() && options.now() < waitUntil) await options.sleep(5_000)
}

export interface ContinuityOptions {
  changed?: (id: string) => void
  /** True once the desktop session's variables reach the user manager. */
  desktopReady?: () => boolean
  /** No desktop will ever come (TETHER_HEADLESS=1): restore at once. */
  headless?: boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
  /** Same shutdown probe as crash recovery; unavailable evidence is not a normal stop. */
  hostStopping?: () => Promise<boolean>
}

interface Observed {
  row: WidgetRow
  resumeId: string | null
  idle: boolean | null
  /** At a permission prompt or question, where a pasted Enter could answer it. */
  blocked: boolean
}

function isAgent(tool: string): boolean {
  return (getTui(tool)?.command.length ?? 0) > 0
}

function entry(row: WidgetRow | undefined, id: string, tool: string): RestoreEntry {
  return { id, name: row?.name ?? null, tool: row?.tool ?? tool }
}

export class Continuity {
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private observing: Promise<Observed[]> | null = null
  private readonly snapshotPath: string
  private readonly reportPath: string
  private readonly home: string
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly log: (message: string) => void
  private readonly changed: ContinuityOptions['changed']
  private readonly desktopReady: () => boolean
  private readonly headless: boolean
  private readonly hostStopping: () => Promise<boolean>
  private readonly normalStops = new Set<string>()
  private readonly maintenance = new Set<string>()
  private readonly verified = new Map<string, { generation: string; original: string }>()
  /** Sessions still waiting to be restored; the observer keeps them listed. */
  private readonly awaitingRestore = new Set<string>()
  /** Terminal launch failures retain their saved conversation until repaired or ended. */
  private readonly failedRestore = new Set<string>()
  /** Crash recovery: told about each agent session on every pass. */
  private recovery: Recovery | null = null
  private readonly checkpointPath: string
  /** How the sessions being restored went down; null when they were told first. */
  private wentDown: { at: number; cause: string } | null = null
  private markPlanned: () => void = () => {}
  private markFinished: () => void = () => {}
  /** Settles once this start knows which sessions it restores (they are then
   * awaiting restore), and once the first full restore pass is through: each
   * session restored, failed or retrying (still awaiting restore). A session
   * that stays pending must not hold back what waits on the pass. */
  readonly restorePlanned = new Promise<void>((resolve) => {
    this.markPlanned = resolve
  })
  readonly restoreFinished = new Promise<void>((resolve) => {
    this.markFinished = resolve
  })

  constructor(
    private readonly context: Pick<LifecycleContext, 'paths' | 'placement'>,
    options: ContinuityOptions = {},
  ) {
    this.snapshotPath = join(context.paths.stateDir, 'continuity.json')
    this.reportPath = join(context.paths.stateDir, 'restore.json')
    this.checkpointPath = join(context.paths.stateDir, 'checkpoint.json')
    this.home = process.env.HOME ?? homedir()
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.log = options.log ?? ((message) => console.log(`[tether:continuity] ${message}`))
    this.changed = options.changed
    this.desktopReady = options.desktopReady ?? (() => true)
    this.headless = options.headless ?? false
    this.hostStopping =
      options.hostStopping ?? (() => this.recovery?.hostStopping() ?? Promise.resolve(false))
  }

  /** Restore what the last boot left running, then keep the snapshot fresh. */
  async start(): Promise<void> {
    this.stopped = false
    await whenReady()
    const restoring = this.restoreAfterStart()
      .catch((error) => this.log(`restore failed: ${(error as Error).message}`))
      .finally(() => {
        this.markPlanned()
        this.markFinished()
      })
    this.timer = setInterval(() => void this.observe().catch(() => {}), OBSERVE_INTERVAL_MS)
    this.timer.unref()
    await restoring
    // Discover an entry's failed launch immediately after restart, even when
    // startup found a surviving fallback shell and had nothing to recreate.
    await this.observe()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Freeze the last usable snapshot before shutdown tears down its panes. */
  async shutdown(): Promise<void> {
    this.stop()
    await this.observing?.catch(() => {})
    if (await this.hostStopping().catch(() => false)) this.recordNormalStop()
  }

  private recordNormalStop(): void {
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    if (!snapshot || snapshot.bootId !== currentBootId()) return
    writeJsonFile(this.snapshotPath, {
      ...snapshot,
      sessions: snapshot.sessions.map((session) =>
        this.recovery?.hasActiveCrash(session.id) ||
        this.awaitingRestore.has(session.id) ||
        this.failedRestore.has(session.id)
          ? session
          : { ...session, shutdownAt: this.now() },
      ),
    })
  }

  setRecovery(recovery: Recovery | null): void {
    this.recovery = recovery
  }

  /** The native resume ID the observer last saw for a running session (updated every minute). */
  resumeIdOf(id: string, tool: string): string | null {
    const seen = snapshotResumeId(readJsonFile<ContinuitySnapshot>(this.snapshotPath), id, tool)
    return seen && isResumeSessionId(getTui(tool), seen) ? seen : null
  }

  // Only a confirmed native recovery can bridge two pane generations. This
  // never changes generationOf(), run-specific mutations or an ordinary Reopen.
  sessionContinuity(row: WidgetRow) {
    if (
      this.maintenance.has(row.id) ||
      this.awaitingRestore.has(row.id) ||
      this.recovery?.retains(row.id)
    )
      return { continuityPending: true }
    const link = this.verified.get(row.id)
    return link?.generation === generationOf(row) ? { continuityGeneration: link.original } : {}
  }

  private remember(snapshot: ContinuitySnapshot | null) {
    this.verified.clear()
    for (const s of snapshot?.sessions ?? []) {
      if (s.generation && s.continuityGeneration)
        this.verified.set(s.id, { generation: s.generation, original: s.continuityGeneration })
    }
  }

  confirmedResume(row: WidgetRow, native: string) {
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    const saved = snapshot?.sessions.find((s) => s.id === row.id && s.tool === row.tool)
    if (!snapshot || !saved?.generation || saved.resumeId !== native) return
    const live = getWidget(row.id)
    if (!live || generationOf(live) !== generationOf(row)) return
    saved.continuityGeneration ??= saved.generation
    saved.generation = generationOf(row)
    saved.observedAt = this.now()
    writeJsonFile(this.snapshotPath, snapshot)
    this.remember(snapshot)
  }

  isAwaitingRestore(id: string): boolean {
    return this.awaitingRestore.has(id)
  }

  /** One serialized pass over running sessions; rewrites continuity.json. */
  observe(): Promise<Observed[]> {
    if (!this.observing) {
      this.observing = this.observeOnce().finally(() => {
        this.observing = null
      })
    }
    return this.observing
  }

  private async observeOnce(): Promise<Observed[]> {
    if (this.stopped) return []
    if (await this.hostStopping().catch(() => false)) {
      this.recordNormalStop()
      return []
    }
    const observed: Observed[] = []
    const skippedRestore = new Set<string>()
    for (const row of listWidgets()) {
      if (this.awaitingRestore.has(row.id)) {
        skippedRestore.add(row.id)
        continue
      }
      let status: string
      try {
        status = await verifySessionStatus(row)
      } catch {
        continue
      }
      if (status !== 'running') {
        if (isAgent(row.tool)) await this.recovery?.inspect(row, status, null, null).catch(() => {})
        continue
      }
      let resumeId: string | null = null
      let idle: boolean | null = null
      let blocked = false
      if (isAgent(row.tool)) {
        const pane = await verifiedCurrentManagedPane(row).catch(() => null)
        const probe = pane ? await probeEntryAgent(row.id) : null
        const agent =
          probe?.kind === 'running'
            ? { ...probe, idle: null, blocked: false }
            : probe?.kind === 'unconfigured' && pane
              ? observeAgent(nodeProcFs, this.home, pane.pid)
              : null
        if (agent && isResumeSessionId(getTui(row.tool), agent.resumeId)) resumeId = agent.resumeId
        idle = agent?.idle ?? null
        blocked = agent?.blocked ?? false
        await this.recovery
          ?.inspect(row, status, pane?.pid ?? null, agent?.pid ?? null)
          .catch(() => {})
      }
      observed.push({ row, resumeId, idle, blocked })
    }
    // A pass that started before SIGTERM must not erase the shutdown record.
    if (!this.stopped) {
      if (await this.hostStopping().catch(() => false)) this.recordNormalStop()
      else if (!this.stopped) {
        // No await between reading and writing: a concurrent restore may just
        // have consumed its marker while this pass was probing shutdown.
        const snapshot = mergeSnapshot(
          readJsonFile<ContinuitySnapshot>(this.snapshotPath),
          observed
            .filter(({ row }) => !this.maintenance.has(row.id) && !this.recovery?.retains(row.id))
            .map(({ row, resumeId }) => ({
              id: row.id,
              tool: row.tool,
              resumeId,
              generation: generationOf(row),
            })),
          (id) =>
            skippedRestore.has(id) ||
            this.maintenance.has(id) ||
            this.awaitingRestore.has(id) ||
            this.failedRestore.has(id) ||
            Boolean(this.recovery?.retains(id)),
          currentBootId(),
          this.now(),
        )
        writeJsonFile(this.snapshotPath, snapshot)
        this.remember(snapshot)
      }
    }
    return observed
  }

  /** Ask every running agent to checkpoint, then wait until they are idle. */
  async prepare(options: { timeoutMs: number; notify: boolean }): Promise<PrepareResult> {
    await whenReady()
    const started = this.now()
    const notified = new Set<string>()
    let observed = await this.observe()
    if (options.notify) {
      for (const { row, blocked } of observed) {
        // A submitted paste into a prompt could pick its default answer.
        if (blocked || !isAgent(row.tool)) continue
        if (await pasteIntoRunningSession(row.id, CHECKPOINT_PROMPT)) notified.add(row.id)
      }
      if (notified.size) writeJsonFile(this.checkpointPath, { at: this.now() })
      if (notified.size) await this.sleep(Math.min(PREPARE_SETTLE_MS, options.timeoutMs))
    }
    const busy = () => observed.some(({ row, idle }) => isAgent(row.tool) && idle === false)
    observed = await this.observe()
    while (busy() && this.now() - started < options.timeoutMs) {
      await this.sleep(PREPARE_POLL_MS)
      observed = await this.observe()
    }
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    const resumeIds = new Map((snapshot?.sessions ?? []).map((s) => [s.id, s.resumeId]))
    return {
      ready: !busy(),
      bootId: currentBootId(),
      sessions: observed.map(({ row, idle }) => ({
        id: row.id,
        name: row.name ?? null,
        tool: row.tool,
        agent: isAgent(row.tool),
        resumable: Boolean(resumeIds.get(row.id)),
        idle,
        notified: notified.has(row.id),
      })),
    }
  }

  /** host-steward's post-boot view (contract agreed with LANE A2). */
  status(): Record<string, unknown> {
    const report = readJsonFile<RestoreReport>(this.reportPath)
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    return {
      boot_id: currentBootId(),
      restore_boot_id: report?.bootId ?? null,
      restore_started_at: report?.startedAt ?? null,
      restore_finished_at: report?.finishedAt ?? null,
      restored: report?.restored ?? [],
      failed: report?.failed ?? [],
      pending: report?.pending ?? [],
      snapshot_updated_at: snapshot?.updatedAt ?? null,
      snapshot_sessions: snapshot?.sessions.length ?? 0,
    }
  }

  /** Relaunch every session the snapshot saw running whose tmux server is
   * gone (a reboot, or the server ended), resuming its agent. */
  async restoreAfterStart(): Promise<RestoreReport | null> {
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    if (!snapshot && existsSync(this.snapshotPath)) {
      // Not "nothing was running": the observer would write over the evidence within a minute.
      renameSync(this.snapshotPath, `${this.snapshotPath}.unreadable`)
      this.log(
        "the record of running sessions can't be read (kept as continuity.json.unreadable); sessions were not brought back, reopen them from Aico",
      )
    }
    this.remember(snapshot)
    this.wentDown = snapshot ? this.howItWentDown(snapshot) : null
    this.normalStops.clear()
    for (const session of snapshot?.sessions ?? []) {
      if (Number.isFinite(session.shutdownAt) && (session.shutdownAt ?? 0) >= session.observedAt)
        this.normalStops.add(session.id)
    }
    const previous = readJsonFile<RestoreReport>(this.reportPath)
    for (const failed of previous?.failed ?? []) this.failedRestore.add(failed.id)
    const statuses = new Map<string, string>()
    for (const session of snapshot?.sessions ?? []) {
      const row = getWidget(session.id)
      if (row) statuses.set(row.id, await verifySessionStatus(row).catch(() => 'uncertain'))
    }
    // A session crash recovery holds is resumed there, never twice.
    const unfinished = new Set((previous?.pending ?? []).map((s) => s.id))
    const absent = new Set(
      restoreCandidates(snapshot, (id) => statuses.get(id) ?? null).map((s) => s.id),
    )
    const candidates = (snapshot?.sessions ?? [])
      .filter((session) => getWidget(session.id)?.tool === session.tool)
      .filter(
        (session) =>
          absent.has(session.id) ||
          (unfinished.has(session.id) && getWidget(session.id)?.tool === session.tool),
      )
      .filter((session) => !this.recovery?.retains(session.id))
    for (const session of candidates) this.awaitingRestore.add(session.id)
    this.markPlanned()
    if (candidates.length === 0) return null
    const report: RestoreReport = {
      v: 1,
      bootId: currentBootId(),
      startedAt: this.now(),
      finishedAt: null,
      restored: [],
      failed: [],
      pending: candidates.map((s) => entry(getWidget(s.id), s.id, s.tool)),
    }
    writeJsonFile(this.reportPath, report)
    this.log(`restoring ${candidates.length} session(s) from the last boot`)

    // Panes started before the desktop session would have no DISPLAY.
    await waitForDesktop({
      headless: this.headless,
      desktopReady: this.desktopReady,
      now: this.now,
      sleep: this.sleep,
    })

    let queue = candidates
    while (queue.length && !this.stopped) {
      const retry: typeof queue = []
      for (const session of queue) {
        const outcome = await this.restoreOne(session.id, session.resumeId)
        const row = getWidget(session.id)
        report.pending = report.pending.filter((p) => p.id !== session.id)
        if (outcome.status === 'restored') {
          this.awaitingRestore.delete(session.id)
          this.failedRestore.delete(session.id)
          report.restored.push({
            ...entry(row, session.id, session.tool),
            resumed: outcome.resumed,
          })
        } else if (outcome.status === 'retry') {
          retry.push(session)
          report.pending.push({ ...entry(row, session.id, session.tool), reason: outcome.reason })
        } else {
          this.awaitingRestore.delete(session.id)
          this.failedRestore.add(session.id)
          report.failed.push({ ...entry(row, session.id, session.tool), reason: outcome.reason })
        }
        if (outcome.status !== 'retry' && row) this.changed?.(session.id)
        writeJsonFile(this.reportPath, report)
      }
      queue = retry
      this.markFinished()
      if (queue.length) await this.sleep(RESTORE_RETRY_MS)
    }
    report.finishedAt = queue.length ? null : this.now()
    writeJsonFile(this.reportPath, report)
    this.log(`restore finished: ${report.restored.length} restored, ${report.failed.length} failed`)
    void this.observe().catch(() => {})
    return report
  }

  /** A reboot the agents checkpointed for needs no account: they wrote their
   * own and were told what comes next. Anything else came without warning. */
  private howItWentDown(snapshot: ContinuitySnapshot): { at: number; cause: string } | null {
    const checkpoint = readJsonFile<{ at?: number }>(this.checkpointPath)
    rmSync(this.checkpointPath, { force: true })
    if (
      typeof checkpoint?.at === 'number' &&
      snapshot.updatedAt - checkpoint.at < CHECKPOINT_FRESH_MS
    )
      return null
    return {
      at: snapshot.updatedAt,
      cause: snapshot.bootId === currentBootId() ? SERVER_LOST : MACHINE_DOWN,
    }
  }

  private async promptFor(
    id: string,
    resume: string | null,
  ): Promise<{ prompt: string; settle: () => void }> {
    const account =
      !this.normalStops.has(id) &&
      this.wentDown &&
      (await this.recovery
        ?.bootAccount(id, resume, this.wentDown.at, this.wentDown.cause)
        .catch(() => null))
    return (
      account ||
      (await this.lostNote(id, RESUME_PROMPT)) || { prompt: RESUME_PROMPT, settle: () => {} }
    )
  }

  private lostNote(id: string, base: string | null) {
    return (
      this.recovery?.lostNote(id, base, this.wentDown?.at ?? this.now()).catch(() => null) ??
      Promise.resolve(null)
    )
  }

  /** Consume normal-stop proof at confirmation, before restoring another session. */
  private restored(id: string, resumed: boolean): { status: 'restored'; resumed: boolean } {
    this.normalStops.delete(id)
    const snapshot = readJsonFile<ContinuitySnapshot>(this.snapshotPath)
    if (snapshot?.sessions.some((session) => session.id === id)) {
      const now = this.now()
      writeJsonFile(this.snapshotPath, {
        ...snapshot,
        bootId: currentBootId(),
        updatedAt: now,
        sessions: snapshot.sessions.map((session) => {
          if (session.id !== id) return session
          const { shutdownAt: _, ...running } = session
          return { ...running, observedAt: now }
        }),
      })
    }
    return { status: 'restored', resumed }
  }

  // A controlled /exit leaves the original widget, owner and project in
  // place. Only this pane's observed conversation may replace its empty shell.
  // History Reopen, Continue and new sessions never enter this path.
  async resumeMaintenance(id: string, generation: string) {
    const check = () => {
      const row = getWidget(id)
      if (!row || generationOf(row) !== generation) throw new HttpError(409, 'stale_generation')
      const session = readJsonFile<ContinuitySnapshot>(this.snapshotPath)?.sessions?.find(
        (s) => s.id === id && s.tool === row.tool && s.generation === generation,
      )
      const exit = agentExitOf(row)
      if (
        !session?.resumeId ||
        !isResumeSessionId(getTui(row.tool), session.resumeId) ||
        exit?.state !== 'exit' ||
        exit.status !== 0 ||
        this.isAwaitingRestore(id) ||
        this.recovery?.retains(id)
      )
        throw new HttpError(409, 'maintenance_exit_unverified')
      return { row, native: session.resumeId }
    }
    await whenReady()
    const { row, native } = check()
    const holder = await conversationHolder(
      { continuity: this, recovery: this.recovery ?? undefined },
      native,
    ).catch(() => {
      throw new HttpError(503, 'conversation_unknown')
    })
    if (holder) throw new HttpError(409, 'conversation_open')
    const reason = await restoreSessionReservation(this.context, id)
    if (reason) throw new HttpError(409, 'reservation_unavailable', { reason })
    if (
      check().native !== native ||
      launchingResume(native, '') ||
      this.recovery?.resumeOwner(native)
    )
      throw new HttpError(409, 'conversation_changed')
    if (this.maintenance.has(id)) throw new HttpError(409, 'maintenance_in_progress')
    this.maintenance.add(id)
    try {
      const result = await withRootPrompt(
        id,
        'Aico resumed this same session after maintenance. Wait for the next message.',
        () =>
          respawnAndRelaunch(id, getTui(row.tool), {
            initialLaunch: true,
            maintenance: true,
            expectedGeneration: generation,
            generationOf,
          }),
        native,
      )
      if (result.status !== 'replaced')
        throw new HttpError(409, 'maintenance_resume_unavailable', { status: result.status })
      holdResume(id, native)
      const confirmed = await this.confirmAgent(id, native)
      if (confirmed.status !== 'restored' || !confirmed.resumed)
        throw new HttpError(409, 'maintenance_resume_unconfirmed')
      return { id, resumed: true }
    } finally {
      this.maintenance.delete(id)
      if (getWidget(id)) this.changed?.(id)
    }
  }

  private async restoreOne(
    id: string,
    resumeId: string | null,
  ): Promise<
    { status: 'restored'; resumed: boolean } | { status: 'retry' | 'failed'; reason: string }
  > {
    const row = getWidget(id)
    if (!row) return { status: 'failed', reason: 'session was ended' }
    const tool = getTui(row.tool)
    const resume = resumeId !== null && isResumeSessionId(tool, resumeId) ? resumeId : null
    try {
      const reservation = await restoreSessionReservation(this.context, id)
      if (reservation) return { status: 'retry', reason: reservation }
      const pane = await verifiedCurrentManagedPane(row).catch(() => null)
      if (pane && isAgent(row.tool)) {
        const marker = agentExitOf(row)
        if (marker?.state !== 'exit' || marker.status !== ENTRY_RETRY_EXIT)
          return this.confirmAgent(id, resume)
        const account = await this.promptFor(id, resume)
        const result = await withRootPrompt(
          id,
          account.prompt,
          () => respawnAndRelaunch(id, tool, { initialLaunch: true }),
          resume,
        )
        if (result.status === 'busy' || result.status === 'admission_denied')
          return {
            status: 'retry',
            reason: 'reason' in result ? result.reason : 'another session operation is in progress',
          }
        if (result.status !== 'replaced')
          return { status: 'failed', reason: 'reason' in result ? result.reason : result.status }
        const confirmed = await this.confirmAgent(id, resume)
        if (confirmed.status === 'restored') account.settle()
        return confirmed
      }
      const launch = () => ensureSessionSerialized(id, { cols: 100, rows: 30 })
      // With nothing to resume the agent starts over; what it was sent still comes back.
      const account = resume ? await this.promptFor(id, resume) : await this.lostNote(id, null)
      const ok = account ? await withRootPrompt(id, account.prompt, launch, resume) : await launch()
      const latest = getWidget(id)
      const status = latest ? await verifySessionStatus(latest) : 'pending'
      if (!ok || status === 'pending') {
        const failure = lastEnsureFailure(id)
        const reason = failure?.reason ?? 'launch did not start'
        return failure?.code === 'admission_denied'
          ? { status: 'retry', reason }
          : { status: 'failed', reason }
      }
      if (!isAgent(row.tool)) return this.restored(id, false)
      const confirmed = await this.confirmAgent(id, resume)
      if (confirmed.status === 'restored') account?.settle()
      return confirmed
    } catch (error) {
      const reason = (error as Error).message
      return error instanceof AgentAdmissionDenied
        ? { status: 'retry', reason }
        : { status: 'failed', reason }
    }
  }

  /** Launch dispatch and a fallback shell never count as a restored agent. */
  private async confirmAgent(
    id: string,
    resume: string | null,
  ): Promise<
    { status: 'restored'; resumed: boolean } | { status: 'retry' | 'failed'; reason: string }
  > {
    const deadline = this.now() + CONFIRM_MS
    // Like Recovery.confirm: a conversation id read too early (the agent has
    // not opened the resumed one yet) is not the answer; poll to the deadline.
    let other = false
    for (;;) {
      const row = getWidget(id)
      if (!row) return { status: 'failed', reason: 'session was ended' }
      const marker = agentExitOf(row)
      if (marker?.state === 'exit')
        return {
          status: marker.status === ENTRY_RETRY_EXIT ? 'retry' : 'failed',
          reason: `the agent entry exited ${marker.status}; ${marker.status === ENTRY_RETRY_EXIT ? 'waiting for its prerequisites' : 'the agent did not resume'}`,
        }
      if (marker?.state === 'signal')
        return { status: 'failed', reason: `the agent launch stopped (${marker.signal})` }
      const pane = await verifiedCurrentManagedPane(row).catch(() => null)
      const probe = pane ? await probeEntryAgent(id) : null
      if (probe?.kind === 'failed') return { status: 'failed', reason: probe.reason }
      const agent =
        probe?.kind === 'running'
          ? probe
          : probe?.kind === 'unconfigured' && pane
            ? observeAgent(nodeProcFs, this.home, pane.pid)
            : null
      if (agent && (resume === null || agent.resumeId === resume)) {
        if (resume) this.confirmedResume(row, resume)
        return this.restored(id, resume !== null)
      }
      other = agent !== null
      if (this.now() >= deadline)
        return {
          status: 'failed',
          reason: other
            ? 'a different conversation is running; it was left untouched'
            : 'no live agent with its conversation appeared within 2 minutes',
        }
      await this.sleep(CONFIRM_POLL_MS)
    }
  }
}

export function registerRebootRoutes(router: Router, continuity: Continuity): void {
  router
    .add('POST', '/v1/sessions/:id/resume-maintenance', async (req, res, params) => {
      const body = await readJsonObject(req)
      if (
        !params.id ||
        typeof body.generation !== 'string' ||
        !body.generation ||
        Object.keys(body).length !== 1
      )
        throw new HttpError(400, 'invalid_body')
      sendJson(res, 200, await continuity.resumeMaintenance(params.id, body.generation))
    })
    .add('POST', '/v1/reboot/prepare', async (req, res) => {
      const body = await readJsonObject(req)
      for (const key of Object.keys(body))
        if (key !== 'timeoutSec' && key !== 'notify')
          throw new HttpError(400, 'invalid_body', { field: key })
      const timeoutSec = body.timeoutSec ?? 300
      if (
        typeof timeoutSec !== 'number' ||
        !Number.isFinite(timeoutSec) ||
        timeoutSec < 0 ||
        timeoutSec > 3600
      )
        throw new HttpError(400, 'invalid_body', { field: 'timeoutSec' })
      if (body.notify !== undefined && typeof body.notify !== 'boolean')
        throw new HttpError(400, 'invalid_body', { field: 'notify' })
      const result = await continuity.prepare({
        timeoutMs: timeoutSec * 1000,
        notify: body.notify !== false,
      })
      sendJson(res, 200, result)
    })
    .add('GET', '/v1/reboot/status', async (_req, res) => {
      sendJson(res, 200, continuity.status())
    })
}

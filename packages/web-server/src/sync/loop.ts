// The pull loop: for each peer, one after another, `notes` then `web`, then the
// blobs the notes now name. It runs every interval, when a peer nudges, and
// after a local write (which nudges the peers first). A local write is a change
// in a file's `seq` that no pull accounts for, noticed by a cheap poll. Once a day it clears old
// tombstones and unreferenced blobs. Timers live only in `start()`; everything
// else is called directly, so tests drive it with a fake clock.

import type { SyncPeer } from '@aico/tether-client'
import { copyMissingBlobs, removeUnreferenced } from './blobs'
import {
  type PeerReleaseSnapshot,
  type PullStatus,
  pullSet,
  purgeTombstones,
  type SyncDatabase,
  type SyncHandle,
  type SyncRowFilter,
} from './engine'
import { cursorHost, type Peer } from './peer'

const DAY_MS = 86_400_000
const LAST_MAINTENANCE = 'maintenance_at'

export interface LoopSyncPeer extends SyncPeer {
  /** Databases allowed to sync with this peer (e.g. `['web']` for collab/WAN peers). */
  databases?: readonly SyncDatabase[]
  /** Optional inbound row filter enforced on pages pulled from this peer. */
  rowFilter?: (set: SyncDatabase) => SyncRowFilter | undefined
}

export interface LoopDeps {
  notes: SyncHandle
  web: SyncHandle
  /** The notification list (notify.db), pulled like the others. */
  notify?: SyncHandle
  blobsDir: string
  /** The peers that have a sync socket, read fresh so a hosts.json edit applies. */
  peers(): LoopSyncPeer[]
  connect(peer: LoopSyncPeer): Peer
  now(): number
  tombstoneMs: number
  maxAheadMs: number
  /** This build's fingerprint, compared with each peer's. */
  buildId?: string
  blobGraceMs: number
  intervalMs: number
  /** How often to look for a local write (a change of the files' `seq`). */
  watchMs: number
  log(message: string): void
}

export interface PeerStatus {
  /** The hosts.json name. */
  name: string
  /** What the peer calls itself, once it has answered. */
  host: string | null
  state: 'ok' | 'down' | 'paused' | 'error' | 'waiting'
  /** When a pass last finished cleanly. */
  lastSyncAt: number | null
  /** The peer's clock minus ours, in ms. */
  skewMs: number | null
  /** Why sync is paused or failing, in words. */
  reason: string | null
  /** The peer runs a different build than this host (both said). Sync works; update the older one. */
  buildMismatch: boolean
  /** The peer says it stands in for a primary. */
  standby?: boolean
  /** Databases allowed for this peer when explicitly scoped. */
  databases?: SyncDatabase[]
  /** Optional sanitized release snapshot last observed on `/sync/hello` (omitted by older peers). */
  release?: PeerReleaseSnapshot
  /** Epoch ms when `release` was last observed from a live `/sync/hello`, or null. */
  releaseObservedAt?: number | null
}

const PAUSED: Partial<Record<PullStatus, string>> = {
  schema_mismatch: "The two Aico versions have different databases. Update the one that's behind.",
  clock_ahead: "The other computer's clock is more than a day ahead. Fix its clock.",
}

export class SyncLoop {
  private statuses = new Map<string, PeerStatus>()
  private running: Promise<void> | null = null
  private again = false
  private dirty = false
  private dirtySets = new Set<string>()
  private timers: NodeJS.Timeout[] = []
  /** The `seq` of each file as far as this host's own pulls explain it. */
  private known: Record<string, number>

  constructor(private readonly deps: LoopDeps) {
    this.known = this.seqs()
  }

  private sets(): SyncHandle[] {
    const { notes, web, notify } = this.deps
    return notify ? [notes, web, notify] : [notes, web]
  }

  private handlesFor(peer: LoopSyncPeer): SyncHandle[] {
    const all = this.sets()
    if (!peer.databases) return all
    return all.filter((handle) => peer.databases?.includes(handle.set as SyncDatabase))
  }

  private seqs(): Record<string, number> {
    return Object.fromEntries(
      this.sets().map((handle) => [handle.set, Number(handle.meta('seq') ?? 0)]),
    )
  }

  /** Notices writes that did not come from a pull, and tells the peers allowed to sync those sets. */
  watch(): void {
    const now = this.seqs()
    const changed = this.sets()
      .filter(({ set }) => now[set] !== this.known[set])
      .map(({ set }) => set)
    if (changed.length === 0) return
    this.known = now
    for (const set of changed) this.dirtySets.add(set)
    this.localWrite(false)
  }

  start(): void {
    if (this.timers.length === 0) {
      this.timers = [
        setInterval(() => void this.run(), this.deps.intervalMs),
        setInterval(() => this.watch(), this.deps.watchMs),
      ]
      for (const timer of this.timers) timer.unref()
    }
    void this.run()
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
  }

  /** A peer says it wrote: pull soon. */
  nudged(): void {
    void this.run()
  }

  /** This host wrote: tell the peers, then pull. */
  localWrite(allSets = true): void {
    if (allSets) this.dirty = true
    queueMicrotask(() => void this.run())
  }

  /** The state of every peer in hosts.json that syncs. */
  status(): PeerStatus[] {
    return this.deps.peers().map(
      (peer) =>
        this.statuses.get(peer.name) ?? {
          name: peer.name,
          host: null,
          state: 'waiting',
          lastSyncAt: null,
          skewMs: null,
          reason: null,
          buildMismatch: false,
        },
    )
  }

  /** One pass over all peers; a request that comes while one runs makes it go round again. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      try {
        do {
          this.again = false
          await this.pass()
        } while (this.again)
      } catch (error) {
        this.deps.log(`sync pass failed: ${(error as Error).message}`)
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  private async pass(): Promise<void> {
    const peers = this.deps.peers()
    const tellAll = this.dirty
    const tellSets = new Set(this.dirtySets)
    this.dirty = false
    this.dirtySets.clear()
    for (const peer of peers) {
      const allowed = this.handlesFor(peer)
      if (allowed.length === 0) continue
      const link = this.deps.connect(peer)
      const shouldNudge = tellAll || allowed.some((handle) => tellSets.has(handle.set))
      if (shouldNudge) await link.nudge().catch(() => {}) // down: it pulls on its own tick
      try {
        await this.pull(peer, link, allowed)
      } catch (error) {
        this.deps.log(`${peer.name}: ${(error as Error).message}`)
      }
    }
    await this.maintain(peers)
  }

  private async pull(
    peer: LoopSyncPeer,
    link: Peer,
    allowed: readonly SyncHandle[],
  ): Promise<void> {
    const { notes, maxAheadMs } = this.deps
    const results = []
    for (const handle of allowed) {
      const rowFilter = peer.rowFilter?.(handle.set as SyncDatabase)
      const result = await pullSet(handle, link, {
        maxAheadMs,
        ...(peer.databases ? { allowedSets: peer.databases } : {}),
        ...(rowFilter ? { rowFilter } : {}),
      })
      results.push(result)
      // Each applied row took one change number: not a local write.
      this.known[handle.set] = (this.known[handle.set] ?? 0) + result.applied
    }
    const host = results.find((result) => result.host)?.host ?? null
    const paused = results.find((result) => PAUSED[result.status])
    const failed = results.find((result) => result.status === 'error')
    const down = results.every((result) => result.status === 'unreachable')
    let state: PeerStatus['state'] = 'ok'
    let reason: string | null = null
    if (paused) {
      state = 'paused'
      reason = PAUSED[paused.status] ?? null
    } else if (failed) {
      state = 'error'
      reason = failed.error ?? 'Sync failed'
    } else if (down) state = 'down'
    else if (results.some((result) => result.status === 'unreachable')) state = 'error'
    const before = this.statuses.get(peer.name)
    const peerBuild = results.find((result) => result.buildId)?.buildId
    const buildMismatch = peerBuild
      ? !!this.deps.buildId && peerBuild !== this.deps.buildId
      : (before?.buildMismatch ?? false)
    const skew = results.find((result) => result.skewMs !== null)?.skewMs ?? null
    const reached = results.some((result) => result.host !== undefined)
    const peerRelease = results.find((result) => result.release)?.release
    const release = reached ? peerRelease : before?.release
    const releaseObservedAt = peerRelease
      ? this.deps.now()
      : reached
        ? null
        : (before?.releaseObservedAt ?? null)
    this.statuses.set(peer.name, {
      name: peer.name,
      host: host ?? before?.host ?? null,
      state,
      lastSyncAt: state === 'ok' ? this.deps.now() : (before?.lastSyncAt ?? null),
      skewMs: skew ?? before?.skewMs ?? null,
      reason,
      buildMismatch,
      standby: results.some((result) => result.standby) || (before?.standby ?? false),
      ...(peer.databases ? { databases: [...peer.databases] } : {}),
      ...(release ? { release } : {}),
      ...(releaseObservedAt !== null ? { releaseObservedAt } : {}),
    })
    // A peer that is down is skipped quietly; say only when something changes.
    if (state !== 'down' && state !== before?.state)
      this.deps.log(`${peer.name}: sync ${state}${reason ? ` (${reason})` : ''}`)
    const applied = results.reduce((sum, result) => sum + result.applied, 0)
    if (applied > 0) this.deps.log(`${peer.name}: pulled ${applied} change(s)`)
    if (state === 'ok' && allowed.some((handle) => handle.set === 'notes')) {
      const copy = await copyMissingBlobs(notes, link, this.deps.blobsDir, this.deps.log).catch(
        (error) => {
          this.deps.log(`${peer.name}: blob copy stopped: ${(error as Error).message}`)
          return null
        },
      )
      if (copy?.fetched) this.deps.log(`${peer.name}: copied ${copy.fetched} file(s)`)
    }
  }

  /** Once a day: tombstones every peer has pulled past, and blobs nothing names. */
  private async maintain(peers: LoopSyncPeer[]): Promise<void> {
    const { notes, web, now } = this.deps
    const last = Number(notes.meta(LAST_MAINTENANCE) ?? 0)
    if (now() - last < DAY_MS) return
    // Match the listener's served: keys even before the peer has answered a hello.
    // Only wait on peers that are actually allowed to pull each database.
    const removed = [notes, web].map((handle) => {
      const names = peers
        .filter((peer) => this.handlesFor(peer).some((allowed) => allowed.set === handle.set))
        .map((peer) => cursorHost(peer.name))
      return purgeTombstones(handle, { retentionMs: this.deps.tombstoneMs, peers: names })
    })
    const blobs = await removeUnreferenced(this.deps.blobsDir, [notes, web], {
      graceMs: this.deps.blobGraceMs,
      now: now(),
    }).catch((error) => {
      this.deps.log(`blob cleanup failed: ${(error as Error).message}`)
      return 0
    })
    notes.setMeta(LAST_MAINTENANCE, String(now()))
    this.deps.log(`cleanup: ${removed[0]} + ${removed[1]} tombstone(s), ${blobs} blob file(s)`)
  }
}

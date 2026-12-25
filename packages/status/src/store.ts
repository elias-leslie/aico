// status.db: one row per id, the posted row as JSON plus when the server took
// it. This package owns the file (package.json aico.db); others ask aico-web.

import { hostname } from 'node:os'
import { join } from 'node:path'
import { type Database, type Migration, openDatabase, transaction } from '@aico/store'
import { type AlertBatch, type AlertHook, transitions } from './alerts'
import { expectedOffSince, type Intent, type MachineIntent, showsBack } from './intent'
import { backupFailure, type MajorWindows, majorOf } from './major'
import { parseRow, type StatusRow } from './row'
import {
  type Filter,
  LATE_GRACE_MS,
  SETTLE_MS,
  type Settling,
  type Shown,
  type ShownRow,
  type StatusView,
  type StoredRow,
  type Sustained,
  show,
  summary,
  view,
} from './show'

/**
 * What a row's alert state is remembered as. Unknown, and off with its machine, are never kept: a
 * row whose machine went away keeps the state it had, so coming back to it is no change.
 */
function seenState(row: ShownRow): Shown | null {
  return row.shown === 'unknown' || row.machine_off ? null : row.shown
}

function readRows(db: Database): StoredRow[] {
  // Every column: an early migration reads rows before off_at exists.
  const all = db.prepare('SELECT * FROM status_rows').all() as {
    doc: string
    updated_at: number
    back_at: number | null
    off_at?: number | null
  }[]
  return all.map(({ doc, updated_at, back_at, off_at }) => ({
    row: JSON.parse(doc) as StatusRow,
    updatedAt: updated_at,
    ...(back_at === null ? {} : { backAt: back_at }),
    ...(off_at == null ? {} : { offAt: off_at }),
  }))
}

function migrations(now: () => number): Migration[] {
  return [
    `CREATE TABLE status_rows (
       id TEXT PRIMARY KEY,
       doc TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     ) STRICT`,
    // Each row's state at the last alert pass (alerts.ts).
    `CREATE TABLE status_seen (
       id TEXT PRIMARY KEY,
       shown TEXT NOT NULL
     ) STRICT`,
    // Machine rows: when the machine reported again after being off or late (show.ts, back).
    // And the alert states start from the rows as they are, so a first start (or this one, after
    // seen states that kept unknown) alerts on nothing already showing.
    (db) => {
      db.exec('ALTER TABLE status_rows ADD COLUMN back_at INTEGER')
      db.exec('DELETE FROM status_seen')
      const put = db.prepare('INSERT INTO status_seen (id, shown) VALUES (?, ?)')
      for (const row of show(readRows(db), now())) put.run(row.id, seenState(row) ?? row.state)
    },
    // Where each machine is meant to be (intent.ts): declared in the registry, copied here.
    `CREATE TABLE machine_intent (
       machine TEXT PRIMARY KEY,
       intent TEXT NOT NULL CHECK (intent IN ('always', 'on-demand', 'off')),
       since INTEGER NOT NULL,
       stopped_at INTEGER,
       used_since INTEGER
     ) STRICT`,
    // Power is observed, not marked: what the hypervisor last said, since when, and as of when.
    (db) => {
      db.exec('ALTER TABLE machine_intent DROP COLUMN used_since')
      db.exec('ALTER TABLE machine_intent ADD COLUMN power_on INTEGER')
      db.exec('ALTER TABLE machine_intent ADD COLUMN power_since INTEGER')
      db.exec('ALTER TABLE machine_intent ADD COLUMN power_at INTEGER')
    },
    // Planned outages (`aico away`): a machine meant to be off for a while. It need not be a
    // declared place (the two computers are not). `at` is the moment after which a report
    // from the machine means it is back; until then it shows off.
    `CREATE TABLE planned_outage (
       machine TEXT PRIMARY KEY,
       at INTEGER NOT NULL
     ) STRICT`,
    // How long each row has been in its alert state, and whether the phone was told it stayed
    // that way (major.ts). Rows already showing start counting now.
    (db) => {
      db.exec('ALTER TABLE status_seen ADD COLUMN since INTEGER')
      db.exec('ALTER TABLE status_seen ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0')
      db.prepare('UPDATE status_seen SET since = ?').run(now())
    },
    // When a row started saying off (show.ts: "off since"); rows already off count from their
    // last report, the best moment known.
    (db) => {
      db.exec('ALTER TABLE status_rows ADD COLUMN off_at INTEGER')
      db.exec(
        `UPDATE status_rows SET off_at = updated_at WHERE json_extract(doc, '$.state') = 'off'`,
      )
    },
    // An open backup alert can belong to several sources. Older alerts keep
    // their individual keys until their sources recover.
    'ALTER TABLE status_seen ADD COLUMN notice_id TEXT',
  ]
}

type SeenRow = {
  id: string
  shown: Shown
  since: number | null
  escalated: number
  notice_id: string | null
}

/** This host's id on its rows: the short host name in lower case ('davion-sidarli'). */
export function machineId(name: string = hostname()): string {
  return (name.split('.')[0] as string).toLowerCase()
}

/** The status DB file in a data directory. */
export function statusDbPath(dataDir: string): string {
  return join(dataDir, 'status.db')
}

/** Told of rows that stayed bad past their window, and of those told before that are well again. */
export type SustainedHook = (told: {
  stayed: Sustained[]
  recovered: string[]
  ended: string[]
}) => unknown

export class StatusStore {
  private readonly db: Database
  private alertHook: AlertHook | null = null
  private sustained: { windows: MajorWindows; hook: SustainedHook } | null = null
  private readonly settleMs: number
  private readonly startedUntil: number | undefined
  /** In-flight notice key → sources still waiting for a healthy report after going off. */
  private readonly delivering = new Map<string, Set<string>>()

  /**
   * Opens `path` (`':memory:'` for tests); `now` stamps updated_at. The server passes `server`: for
   * `settleMs` after it starts nothing it hasn't heard from is late, since its writers (a timer that
   * got a refused connection during the restart, machines that just booted) haven't had a turn.
   */
  constructor(
    path: string,
    private readonly now: () => number = Date.now,
    private readonly options: {
      settleMs?: number
      server?: boolean
      retiredProjects?: () => ReadonlySet<string> | undefined
    } = {},
  ) {
    this.db = openDatabase(path, migrations(now))
    this.settleMs = options.settleMs ?? SETTLE_MS
    this.startedUntil = options.server ? now() + this.settleMs : undefined
  }

  /** What holds a row past due back from late now (show.ts). */
  private settling(intents: readonly MachineIntent[] = this.intents()): Settling {
    const onDemand = new Map<string, number>()
    for (const m of intents)
      if (m.intent === 'on-demand' && m.power === 'on')
        onDemand.set(m.machine, m.powerSince ?? m.powerAt ?? 0)
    return {
      ms: this.settleMs,
      onDemand,
      ...(this.startedUntil === undefined ? {} : { until: this.startedUntil }),
    }
  }

  /**
   * Writes rows, all or none (each checked by `parseRow` first); the same id replaces its row.
   * A machine row that reports after being off or late (or for the first time) marks the machine
   * back now.
   */
  upsert(rows: readonly StatusRow[]): void {
    const checked = rows.map(parseRow)
    const at = this.now()
    const before = this.db.prepare('SELECT doc, back_at, off_at FROM status_rows WHERE id = ?')
    const ended = this.db.prepare('DELETE FROM planned_outage WHERE machine = ? AND at < ?')
    const put = this.db.prepare(
      `INSERT INTO status_rows (id, doc, updated_at, back_at, off_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         doc = excluded.doc, updated_at = excluded.updated_at, back_at = excluded.back_at,
         off_at = excluded.off_at`,
    )
    transaction(this.db, () => {
      for (const row of checked) {
        const old = before.get(row.id) as
          | { doc: string; back_at: number | null; off_at: number | null }
          | undefined
        const was = old ? (JSON.parse(old.doc) as StatusRow) : null
        // A row that keeps saying off stays off since the first report that said so.
        const offAt = row.state !== 'off' ? null : was?.state === 'off' ? (old?.off_at ?? at) : at
        let backAt: number | null = null
        if (row.kind === 'machine') {
          const away =
            !was ||
            was.state === 'off' ||
            (was.next_run !== undefined && Date.parse(was.next_run) + LATE_GRACE_MS < at)
          backAt = row.state === 'off' ? null : away ? at : (old?.back_at ?? null)
        }
        put.run(row.id, JSON.stringify(row), at, backAt, offAt)
        // A planned outage ends when the machine reports again after it was due to be gone.
        if (showsBack(row)) ended.run(row.machine, at)
      }
      // A timed run can cross the following slot it was handed at launch. Once that run completes,
      // the scheduler knows its real next slot. Correct that expired deadline once, keeping the
      // writer's own report time: later runs that omit the report must still let it go late. The
      // same transaction handles either arrival order (including a report retried from the outbox).
      if (checked.some((row) => row.kind === 'job' || row.run_by !== undefined)) {
        const all = readRows(this.db)
        const byId = new Map(all.map(({ row }) => [row.id, row]))
        const correct = this.db.prepare('UPDATE status_rows SET doc = ? WHERE id = ?')
        for (const { row } of all) {
          if (!row.run_by || !row.run_id || !row.next_run || !row.last_run) continue
          const reported = Date.parse(row.last_run)
          if (reported < Date.parse(row.next_run)) continue
          const job = byId.get(row.run_by)
          if (
            job?.kind !== 'job' ||
            job.machine !== row.machine ||
            job.run_id !== row.run_id ||
            !job.last_run ||
            !job.next_run ||
            Date.parse(job.next_run) <= reported
          )
            continue
          correct.run(JSON.stringify({ ...row, next_run: job.next_run }), row.id)
        }
      }
    })
    if (this.alertHook || this.sustained) this.checkAlerts()
  }

  /** The declared intent of each machine and what the owner did since. */
  intents(): MachineIntent[] {
    return (
      this.db
        .prepare(
          'SELECT machine, intent, since, stopped_at, power_on, power_since, power_at FROM machine_intent',
        )
        .all() as {
        machine: string
        intent: Intent
        since: number
        stopped_at: number | null
        power_on: number | null
        power_since: number | null
        power_at: number | null
      }[]
    ).map((r) => ({
      machine: r.machine,
      intent: r.intent,
      since: r.since,
      stoppedAt: r.stopped_at,
      power: r.power_on === null ? null : r.power_on ? 'on' : 'off',
      powerSince: r.power_since,
      powerAt: r.power_at,
    }))
  }

  /** Machines expected to be off, with since when (epoch ms). */
  expectedOff(): Map<string, number> {
    return this.expectedOffFrom(this.intents())
  }

  private expectedOffFrom(intents: readonly MachineIntent[]): Map<string, number> {
    const off = new Map<string, number>()
    for (const m of intents) {
      const since = expectedOffSince(m)
      if (since !== null) off.set(m.machine, since)
    }
    for (const [machine, at] of this.plannedOutages())
      off.set(machine, Math.max(at, off.get(machine) ?? at))
    return off
  }

  /** Machines with a planned outage, with the moment after which a report means they are back. */
  plannedOutages(): Map<string, number> {
    const rows = this.db.prepare('SELECT machine, at FROM planned_outage').all() as {
      machine: string
      at: number
    }[]
    return new Map(rows.map((r) => [r.machine, r.at]))
  }

  /**
   * Plans an outage for `machines`: they show off, and their rows with them, and never page,
   * until one reports after `at` (default now). Give `at` a little ahead of now so a report sent
   * while the machine is still shutting down does not end it.
   */
  planOutage(machines: readonly string[], at: number = this.now()): void {
    const put = this.db.prepare(
      `INSERT INTO planned_outage (machine, at) VALUES (?, ?)
       ON CONFLICT (machine) DO UPDATE SET at = excluded.at`,
    )
    transaction(this.db, () => {
      for (const machine of machines) put.run(machine, at)
    })
    if (this.alertHook || this.sustained) this.checkAlerts()
  }

  /** Takes back a planned outage (the plan failed, or the machine stays on). */
  clearOutage(machines: readonly string[]): void {
    const drop = this.db.prepare('DELETE FROM planned_outage WHERE machine = ?')
    transaction(this.db, () => {
      for (const machine of machines) drop.run(machine)
    })
    if (this.alertHook || this.sustained) this.checkAlerts()
  }

  /** Whether `machine` is meant to be off now. */
  isExpectedOff(machine: string): boolean {
    return this.expectedOff().has(machine)
  }

  /**
   * Makes the table match the registry: new machines are added, a changed intent starts over,
   * and machines no longer declared are dropped. The owner's stops and the observed power survive a sync.
   */
  syncIntents(declared: readonly { machine: string; intent: Intent }[]): void {
    const at = this.now()
    const known = new Map(this.intents().map((m) => [m.machine, m]))
    const names = new Set(declared.map((d) => d.machine))
    const removed = [...known.values()].filter((m) => !names.has(m.machine))
    const changed = declared.filter(({ machine, intent }) => known.get(machine)?.intent !== intent)
    if (removed.length === 0 && changed.length === 0) return
    transaction(this.db, () => {
      if (removed.length > 0) {
        const del = this.db.prepare('DELETE FROM machine_intent WHERE machine = ?')
        for (const m of removed) del.run(m.machine)
      }
      if (changed.length > 0) {
        const put = this.db.prepare(
          `INSERT INTO machine_intent (machine, intent, since) VALUES (?, ?, ?)
           ON CONFLICT (machine) DO UPDATE SET
             intent = excluded.intent, since = excluded.since, stopped_at = NULL`,
        )
        for (const { machine, intent } of changed) put.run(machine, intent, at)
      }
    })
    if (this.alertHook || this.sustained) this.checkAlerts()
  }

  /** The owner shut `machine` down (`at`, default now) or undid that (`null`). */
  markStopped(machine: string, at: number | null = this.now()): void {
    this.db.prepare('UPDATE machine_intent SET stopped_at = ? WHERE machine = ?').run(at, machine)
    if (this.alertHook || this.sustained) this.checkAlerts()
  }

  /**
   * What the hypervisor says about `machine`'s power, read at `at`; `since` is when it reached
   * that state if known (a running guest's start). Call it only with a reading: when the
   * hypervisor cannot be reached the last reading stays, with its own time.
   */
  setObservedPower(machine: string, running: boolean, at: number, since: number = at): void {
    this.setObservedPowers([{ machine, running, at, since }])
  }

  /** Batched variant of `setObservedPower`: writes all observations in one transaction and checks alerts once. */
  setObservedPowers(
    observations: readonly { machine: string; running: boolean; at: number; since?: number }[],
  ): void {
    if (observations.length === 0) return
    const known = new Map(this.intents().map((m) => [m.machine, m]))
    const updates: { machine: string; running: boolean; since: number; at: number }[] = []
    let anyChanged = false
    for (const obs of observations) {
      const m = known.get(obs.machine)
      if (!m) continue
      const nextPower = obs.running ? 'on' : 'off'
      const changed = m.power !== nextPower
      const since = obs.since ?? obs.at
      const nextSince = changed ? since : (m.powerSince ?? since)
      updates.push({ machine: obs.machine, running: obs.running, since: nextSince, at: obs.at })
      known.set(obs.machine, { ...m, power: nextPower, powerSince: nextSince, powerAt: obs.at })
      if (changed) anyChanged = true
    }
    if (updates.length === 0) return
    const put = this.db.prepare(
      'UPDATE machine_intent SET power_on = ?, power_since = ?, power_at = ? WHERE machine = ?',
    )
    transaction(this.db, () => {
      for (const u of updates) put.run(u.running ? 1 : 0, u.since, u.at, u.machine)
    })
    if (anyChanged && (this.alertHook || this.sustained)) this.checkAlerts()
  }

  /** Drops a row (a thing that no longer exists); false when there was none. */
  remove(id: string): boolean {
    const removed = this.db.prepare('DELETE FROM status_rows WHERE id = ?').run(id).changes > 0
    if (removed) {
      // Keep the membership until its end has been accepted, even across a restart.
      const dropped = this.db
        .prepare('DELETE FROM status_seen WHERE id = ? AND escalated != 1')
        .run(id)
      if (!dropped.changes && this.sustained) this.checkAlerts()
    }
    return removed
  }

  /**
   * Hands each alerting batch to `hook`: on every upsert, and whenever the caller runs
   * checkAlerts() (on a timer, since rows go late without a write).
   */
  onAlert(hook: AlertHook): void {
    this.alertHook = hook
  }

  /**
   * Hands `hook` the rows that stayed failed or late past their class's window (major.ts), once
   * each, and the ids of rows it was told about that are well again. Checked with the alerts.
   */
  onSustained(windows: MajorWindows, hook: SustainedHook): void {
    this.sustained = { windows, hook }
  }

  /**
   * Compares the rows with the last pass, hands the batch that alerts to the hook, then records
   * the states. When the hook throws, the rows it was told of are not recorded, so the next pass
   * tells it again. Returns the batch, or null.
   */
  checkAlerts(): AlertBatch | null {
    const now = this.now()
    const intents = this.intents()
    const all = show(readRows(this.db), now, this.expectedOffFrom(intents), this.settling(intents))
    const rows = all.filter(this.activeProjectRow())
    const seenRows = this.seenRows()
    const seen = new Map(seenRows.map(({ id, shown }) => [id, shown]))
    const escalated = new Map(
      seenRows.filter((r) => r.escalated === 1).map((r) => [r.id, r.notice_id ?? r.id]),
    )
    const changes = transitions(seen, rows)
    const batch = changes.length
      ? { generated_at: new Date(now).toISOString(), changes, summary: summary(rows) }
      : null
    let unsent = new Set<string>()
    if (batch && this.alertHook) {
      try {
        this.alertHook(batch)
      } catch (error) {
        console.error('[status] alert hook failed; the next pass tries again:', error)
        unsent = new Set(changes.map((change) => change.row.id))
      }
    }
    const updates: [string, Shown, number][] = []
    // Baseline retired results too so reactivation doesn't replay stale alerts.
    for (const row of all) {
      const state = seenState(row)
      if (state !== null && seen.get(row.id) !== state && !unsent.has(row.id))
        updates.push([row.id, state, row.shown_since ? Date.parse(row.shown_since) : now])
    }
    if (updates.length > 0) {
      const put = this.db.prepare(
        `INSERT INTO status_seen (id, shown, since, escalated) VALUES (?, ?, ?, 0)
         ON CONFLICT (id) DO UPDATE SET shown = excluded.shown, since = excluded.since,
           escalated = CASE WHEN status_seen.escalated = 1 OR excluded.shown IN ('failed','late','off')
             THEN status_seen.escalated ELSE 0 END`,
      )
      transaction(this.db, () => {
        for (const [id, state, since] of updates) put.run(id, state, since)
      })
    }
    this.checkSustained(rows, now, escalated, intents, updates.length > 0 ? undefined : seenRows)
    return batch
  }

  private seenRows() {
    return this.db
      .prepare('SELECT id, shown, since, escalated, notice_id FROM status_seen')
      .all() as SeenRow[]
  }

  /**
   * The sustained pass (major.ts): keep each source's window and notice membership. `escalated`
   * is 0 (not told), 1 (told, its notice open) or 2 (told, its notice ended because its machine went
   * off; not told again, since the row hasn't said it's well). A row whose machine is off or silent
   * says nothing, so its window starts over when the machine is back.
   */
  private checkSustained(
    rows: readonly ShownRow[],
    now: number,
    wasTold: ReadonlyMap<string, string>,
    loadedIntents: readonly MachineIntent[],
    preloadedSeen?: readonly SeenRow[],
  ): void {
    if (!this.sustained) return
    const { windows, hook } = this.sustained
    const seenList = preloadedSeen ?? this.seenRows()
    const kept = new Map(seenList.map((r) => [r.id, r]))
    const intents = new Map(loadedIntents.map((m) => [m.machine, m.intent]))
    const stayed: Sustained[] = []
    const recovered: string[] = []
    const ended: string[] = []
    const replaced = new Set<string>()
    const missing = new Set(wasTold.keys())
    const sinceUpdates: [number | null, string][] = []
    for (const row of rows) {
      missing.delete(row.id)
      const record = kept.get(row.id)
      if (!record) continue
      if (row.machine_off || row.unknown_why === 'late') {
        if (record.since !== null) sinceUpdates.push([null, row.id])
        if (row.machine_off && wasTold.has(row.id)) ended.push(row.id)
        continue
      }
      const major = majorOf(row, intents)
      if (major && record.shown === row.shown) {
        if (record.since === null) {
          sinceUpdates.push([now, row.id])
          continue
        }
        if (
          row.shown === 'failed' &&
          record.escalated === 1 &&
          record.notice_id?.startsWith('backup-failure/') &&
          record.notice_id !== backupFailure(row)?.id
        ) {
          replaced.add(row.id)
          ended.push(row.id)
          continue
        }
        const since = record.since
        if (!record.escalated && now - since >= windows[major]) stayed.push({ row, major, since })
      } else if (wasTold.has(row.id) && row.shown === 'off') ended.push(row.id)
      else if (wasTold.has(row.id) && (row.shown === 'ok' || row.shown === 'warn'))
        recovered.push(row.id)
    }
    if (sinceUpdates.length > 0) {
      const setSince = this.db.prepare('UPDATE status_seen SET since = ? WHERE id = ?')
      transaction(this.db, () => {
        for (const [since, id] of sinceUpdates) setSince.run(since, id)
      })
    }
    ended.push(...missing)
    if (!stayed.length && !recovered.length && !ended.length) return
    // A hook accepts one notice at a time. Keep each member pending until
    // the sender accepts that key, without replaying successful siblings.
    const members = new Map<string, string[]>()
    const change = (key: string, id: string) => {
      const ids = members.get(key) ?? []
      ids.push(id)
      members.set(key, ids)
    }
    const remaining = new Map(wasTold)
    const open = new Set(wasTold.values())
    const fresh = new Map<string, Sustained>()
    // An offline close may still be pending when a source recovers. Don't
    // suppress its next failure, even if it fails again before the close finishes.
    for (const id of recovered) this.delivering.get(wasTold.get(id)!)?.delete(id)
    const off = new Set(ended)
    for (const id of [...recovered, ...ended]) {
      change(wasTold.get(id)!, id)
      remaining.delete(id)
    }
    for (const item of stayed) {
      const group = backupFailure(item.row)
      const key = group?.id ?? item.row.id
      change(key, item.row.id)
      remaining.set(item.row.id, key)
      if (open.has(key)) continue
      const prior = fresh.get(key)
      if (prior?.group) {
        prior.group.count++
        prior.since = Math.min(prior.since, item.since)
      } else fresh.set(key, group ? { ...item, group: { ...group, count: 1 } } : item)
    }
    const active = new Set(remaining.values())
    const mark = this.db.prepare(
      'UPDATE status_seen SET escalated=?,notice_id=?,since=coalesce(?,since) WHERE id=?',
    )
    const drop = this.db.prepare(
      'DELETE FROM status_seen WHERE id=? AND NOT EXISTS (SELECT 1 FROM status_rows WHERE id=?)',
    )
    const failed = (error: unknown) =>
      console.error('[status] sustained hook failed; the next pass tries again:', error)
    for (const [key, ids] of members) {
      if (this.delivering.has(key)) continue
      const acknowledge = () => {
        if (!this.db.isOpen) return
        transaction(this.db, () => {
          for (const id of ids) {
            if (missing.has(id) && drop.run(id, id).changes) continue
            // A source added back during an async close starts a new window.
            if (missing.has(id) || replaced.has(id)) mark.run(0, null, now, id)
            else if (remaining.has(id)) mark.run(1, key, null, id)
            else mark.run(off.has(id) ? 2 : 0, null, null, id)
          }
        })
      }
      const notice = fresh.get(key)
      const close = !active.has(key)
      const end = close && ids.some((id) => off.has(id))
      try {
        const result =
          notice || close
            ? hook({
                stayed: notice ? [notice] : [],
                recovered: close && !end ? [key] : [],
                ended: end ? [key] : [],
              })
            : undefined
        if (result instanceof Promise) {
          this.delivering.set(key, off)
          void result
            .then(acknowledge)
            .catch(failed)
            .finally(() => this.delivering.delete(key))
        } else acknowledge()
      } catch (error) {
        failed(error)
      }
    }
  }

  // Keep repository checks and publication history. Backup and mirror
  // coverage remain active even when a project has been retired.
  private activeProjectRow() {
    const retired = this.options.retiredProjects?.()
    return (row: StatusRow) =>
      !(
        row.project &&
        retired?.has(row.project) &&
        ((row.kind === 'check' && row.id === 'check:' + row.project) ||
          (row.kind === 'job' && row.id === 'publish:' + row.project))
      )
  }

  rows(): StoredRow[] {
    const active = this.activeProjectRow()
    return readRows(this.db).filter(({ row }) => active(row))
  }

  /** The rows as a reader sees them now. */
  read(filter: Filter = {}): StatusView {
    const intents = this.intents()
    return view(
      this.rows(),
      this.now(),
      filter,
      this.expectedOffFrom(intents),
      this.settling(intents),
    )
  }

  close(): void {
    this.db.close()
  }
}

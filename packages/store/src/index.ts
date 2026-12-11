// The only code that touches node:sqlite (cutlist 1.1, layer 1). A package that
// owns a DB file opens it here: created 0600 in a 0700 directory, WAL, a busy
// timeout, and its migrations applied in order. A migration is one SQL script, or
// a function for one that has to read the data it changes; the file's PRAGMA
// user_version counts how many have run.

import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Database = DatabaseSync

/** One schema step: SQL, or a function given the open file (inside the migration transaction). */
export type Migration = string | ((db: Database) => void)

function userVersion(db: Database): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
}

/** Wait this long for another writer's lock before failing. */
const BUSY_TIMEOUT_MS = 10_000

const SQLITE_BUSY = 5

/**
 * Switches to WAL. Another process opening the same fresh file can hold the lock this needs, and
 * SQLite then answers busy at once rather than through the busy timeout, so retry until it passes.
 */
function useWal(db: Database): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      return
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== SQLITE_BUSY || Date.now() > deadline)
        throw error
      Atomics.wait(pause, 0, 0, 10)
    }
  }
}

/**
 * Opens (creating when missing) and migrates `path`; `':memory:'` for tests.
 * `migrations[i]` takes the file from version i to i + 1; the pending ones run in one transaction.
 * A file newer than the code (more versions than `migrations`) is refused.
 */
export function openDatabase(path: string, migrations: readonly Migration[]): Database {
  const memory = path === ':memory:'
  const fresh = !memory && !existsSync(path)
  if (!memory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    if (fresh) chmodSync(path, 0o600)
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    useWal(db)
    const check = () => {
      const version = userVersion(db)
      if (version > migrations.length)
        throw new Error(
          `${path} is at schema version ${version}, newer than this Aico (${migrations.length})`,
        )
      return version
    }
    if (check() < migrations.length)
      // Read the version again under the write lock: another process opening the same file may
      // have migrated it since. All pending migrations land together, or none.
      transaction(db, () => {
        for (let from = check(); from < migrations.length; from += 1) {
          const migration = migrations[from] as Migration
          if (typeof migration === 'string') db.exec(migration)
          else migration(db)
          db.exec(`PRAGMA user_version = ${from + 1}`)
        }
      })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Options for `openPrivateDb`. */
export interface PrivateDbOptions {
  readOnly?: boolean
  enableForeignKeyConstraints?: boolean
}

/**
 * Opens a private SQLite file (creating 0600 in a 0700 directory) in WAL mode with busy timeout,
 * without touching `PRAGMA user_version` (for stores tracking `schema_version` in a `meta` table
 * or read-only inspection handles). `':memory:'` for tests.
 */
export function openPrivateDb(path: string, options?: PrivateDbOptions): Database {
  const memory = path === ':memory:'
  const readOnly = options?.readOnly === true
  const fresh = !memory && !readOnly && !existsSync(path)
  if (!memory && !readOnly) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = options === undefined ? new DatabaseSync(path) : new DatabaseSync(path, options)
  try {
    if (fresh) chmodSync(path, 0o600)
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    if (!readOnly) useWal(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** Reads a value from a store's `meta (key, value)` table, or null when missing. */
export function readMeta(db: Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | Record<string, unknown>
    | undefined
  return row ? String(row.value) : null
}

/** Upserts a value into a store's `meta (key, value)` table. */
export function writeMeta(db: Database, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

/** One transaction; a call made inside another joins it (and rolls back with it). */
export function transactor(db: Database): <T>(work: () => T) => T {
  let depth = 0
  return (work) => {
    if (depth > 0) {
      depth += 1
      try {
        return work()
      } finally {
        depth -= 1
      }
    }
    db.exec('BEGIN IMMEDIATE')
    depth = 1
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    } finally {
      depth -= 1
    }
  }
}

/** Runs `work` in one write transaction (BEGIN IMMEDIATE): all of it lands, or none. */
export function transaction<T>(db: Database, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function snapshotDatabase(source: string, destination: string): void {
  const temporary = `${destination}.${process.pid}.tmp`
  rmSync(temporary, { force: true })
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=10000')
    db.exec(`VACUUM INTO '${temporary.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
  const check = new DatabaseSync(temporary, { readOnly: true })
  try {
    const rows = check.prepare('PRAGMA integrity_check').all()
    if (rows.length !== 1 || Object.values(rows[0] ?? {})[0] !== 'ok')
      throw new Error('The database backup did not pass its integrity check.')
  } finally {
    check.close()
  }
  chmodSync(temporary, 0o600)
  renameSync(temporary, destination)
}

/** Inspection opens an existing store with SQLite's read-only handle. No migrations or writes. */
export function readQuery(path: string, sql: string): Record<string, unknown>[] {
  if (!/^\s*(?:SELECT|WITH|EXPLAIN)\b/i.test(sql))
    throw new Error('Only SELECT, WITH and EXPLAIN queries are supported')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=10000')
    const statement = db.prepare(sql)
    statement.setReadBigInts(true)
    return statement.all()
  } finally {
    db.close()
  }
}

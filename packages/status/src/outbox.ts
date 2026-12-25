// Status rows that could not be posted wait here, one file per row id, and go out the next time
// any writer reaches aico-web (or the scheduler's tick). A row is a state, not an event: a newer
// row for the same id replaces the waiting one, and a row that did go out clears its file.

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { StatusRow } from './row'
import { postStatusRows } from './rows-api'

const TIMEOUT_MS = 10_000

export const outboxDir = (dataDir: string) => join(dataDir, 'status-outbox')

export interface OutboxOptions {
  dir: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const fileFor = (dir: string, id: string) =>
  join(dir, `${createHash('sha256').update(id).digest('hex').slice(0, 24)}.json`)

class Refused extends Error {
  constructor(readonly status: number) {
    super(`aico-web answered ${status}`)
  }
}

async function send(url: string | URL, rows: StatusRow[], options: OutboxOptions): Promise<void> {
  const response = await postStatusRows(url, rows, {
    fetch: options.fetch,
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
  })
  if (!response.ok) throw new Refused(response.status)
}

function keep(dir: string, rows: StatusRow[]): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const row of rows) {
    const file = fileFor(dir, row.id)
    writeFileSync(`${file}.tmp`, JSON.stringify(row), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  }
}

/** A writer retiring its own rows can cancel their pending reports before removing them from Status. */
export function discardQueuedRows(dir: string, ids: readonly string[]): void {
  for (const id of ids) rmSync(fileFor(dir, id), { force: true })
}

// keep() replaces the file by rename. A reply for an older send must not remove
// a newer report queued for the same id while that send was in flight.
function pendingRemoval(file: string): () => void {
  const before = statSync(file, { bigint: true, throwIfNoEntry: false })
  return () => {
    if (!before) return
    const now = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (now?.ino === before.ino && now.ctimeNs === before.ctimeNs) rmSync(file, { force: true })
  }
}

// Read each row just before sending it. A previous send may have waited while a
// writer replaced or removed a later row.
function* waiting(dir: string): Generator<{ clear: () => void; row: StatusRow }> {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return
  }
  for (const name of names) {
    const file = join(dir, name)
    const clear = pendingRemoval(file)
    try {
      yield { clear, row: JSON.parse(readFileSync(file, 'utf8')) as StatusRow }
    } catch {
      clear()
    }
  }
}

/** Sends the rows waiting from earlier attempts. Stops at the first unreachable answer; a row
 * aico-web refuses outright (4xx) will never be accepted, so it is dropped. Returns how many went out. */
export async function drainOutbox(url: string | URL, options: OutboxOptions): Promise<number> {
  let sent = 0
  for (const { clear, row } of waiting(options.dir)) {
    try {
      await send(url, [row], options)
      sent += 1
      clear()
    } catch (error) {
      if (error instanceof Refused && error.status >= 400 && error.status < 500) clear()
      else return sent
    }
  }
  return sent
}

/** Posts the rows to `url` (an aico-web origin or its rows endpoint); when aico-web cannot take
 * them they wait in the outbox instead of being lost.
 * Null when they went out, else the reason they are waiting. Rows aico-web refuses (4xx) throw:
 * waiting would never help. */
export async function postOrKeep(
  url: string | URL,
  rows: StatusRow[],
  options: OutboxOptions,
): Promise<string | null> {
  const pending = rows.map((row) => pendingRemoval(fileFor(options.dir, row.id)))
  try {
    await send(url, rows, options)
  } catch (error) {
    if (error instanceof Refused && error.status >= 400 && error.status < 500) throw error
    keep(options.dir, rows)
    return (error as Error).message
  }
  for (const clear of pending) clear()
  await drainOutbox(url, options)
  return null
}

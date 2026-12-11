// Hybrid logical clock, in milliseconds. `next()` is `max(Date.now(), last + 1)`,
// so stamps from one clock never repeat or go backwards even when the wall
// clock steps back, and `observe(remote)` pulls the clock past a stamp seen
// from a peer, so an edit made after receiving a row always sorts after it.
// The caller persists `last` (NotesStore keeps it in `meta.hlc_last`).

export class HybridClock {
  private latest: number

  constructor(
    last = 0,
    private readonly now: () => number = Date.now,
  ) {
    this.latest = last
  }

  /** The highest stamp issued or observed. */
  get last(): number {
    return this.latest
  }

  next(): number {
    this.latest = Math.max(this.now(), this.latest + 1)
    return this.latest
  }

  observe(remote: number): void {
    if (Number.isFinite(remote) && remote > this.latest) this.latest = remote
  }
}

/**
 * Computes the base (`prev`, `prev_origin`) for a synced edit built on `current` by `host`.
 * Across hosts, the base moves to the remote row's clock and origin; same-host edits keep
 * their existing remote base so multi-edit streaks on one host remain descended from the peer.
 */
export function baseOf(
  host: string,
  current: { origin?: unknown; prev?: unknown; prev_origin?: unknown },
  clock: unknown,
): { prev: number | null; prev_origin: string | null } {
  if (current.origin !== host) return { prev: Number(clock), prev_origin: String(current.origin) }
  return current.prev_origin != null && current.prev != null
    ? { prev: Number(current.prev), prev_origin: String(current.prev_origin) }
    : { prev: null, prev_origin: null }
}

/** Persistent key/value metadata store backing a synced file's HLC (`hlc_last`) and change `seq`. */
export interface MetaStore {
  read(key: string): string | null
  write(key: string, value: string): void
}

/**
 * A file's sync clock and change number, kept in `meta` (`hlc_last`, `seq`). Another process
 * can write the same file (e.g. CLI imports), so each step reads the saved clock first and
 * never saves an older one. Call inside a transaction.
 */
export function metaClock(meta: MetaStore, wall: () => number) {
  const clock = new HybridClock(Number(meta.read('hlc_last') ?? 0), wall)
  const catchUp = () => clock.observe(Number(meta.read('hlc_last') ?? 0))
  return {
    /** The next change number and clock value for one write, saved with it. */
    stamp(): { at: number; seq: number } {
      const seq = Number(meta.read('seq') ?? 0) + 1
      catchUp()
      const at = clock.next()
      meta.write('seq', String(seq))
      meta.write('hlc_last', String(at))
      return { at, seq }
    },
    /** Moves the clock past a stamp seen from a peer (sync), and remembers it. */
    observe(remote: number): void {
      catchUp()
      clock.observe(remote)
      meta.write('hlc_last', String(clock.last))
    },
  }
}

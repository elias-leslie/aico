// The paired phones, for the phone app's API (app-api.ts): one JSON file in Aico's data directory
// (0600) with each phone's keys, FCM token and what its last ack said. The sender (packages/notify
// fcm.ts) reads the same file.
//
// Every request from the app is signed by the phone's own key (docs of the wire protocol: the
// phone app's protocol, unchanged): METHOD \n PATH \n TS \n b64u(sha256(body)), ECDSA P-256
// SHA-256, DER signature, the timestamp within 5 minutes of this clock.

import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { withFileLock, writeFileDurable } from '@aico/shared/durable-file'

export const CLOCK_SKEW_S = 300
/** Channels the app's state report may name (the app creates these). */
const CHANNELS = ['critical', 'needs_you', 'warning', 'info', 'reports']

/** A refusal the app reads: `{error}` with this status. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** One paired phone, as the file stores it (snake_case). */
export interface Phone {
  id: string
  sig_pub: string
  enc_pub: string
  auth: string
  fcm_token?: string
  token_at?: number
  token_gone?: number | null
  name?: string
  app_version?: string
  added_at?: number
  /** One local pairing event; a re-pair is distinct even when its device id and second are unchanged. */
  pairing_id?: string
  last_ack?: number
  last_message_ack?: { id: string; received_at: number; shown: boolean }
  last_probe?: number
  read_error?: string
  read_error_at?: number
  /** When a good ack last cleared `read_error`: the merge needs the time, or the other copy's old error comes back. */
  read_ok_at?: number
  state?: PhoneState
  state_at?: number
  [extra: string]: unknown
}

/** What the app reports about itself with each ack. */
export interface PhoneState {
  notifications: boolean
  channels: Record<string, number>
  dnd_bypass: Record<string, boolean>
  interruption_filter: number | null
  battery_unrestricted: boolean
  app_version: string
}

const b64u = (data: Buffer) => data.toString('base64url')
const unb64u = (text: string) => Buffer.from(text, 'base64url')

/** DER SubjectPublicKeyInfo header for an uncompressed P-256 point. */
const SPKI_P256 = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')

/** `base64url(sha256(sig_pub))` cut to 22 characters: the id the app names itself by. */
export function deviceIdOf(sigPub: string): string {
  return b64u(createHash('sha256').update(unb64u(sigPub)).digest()).slice(0, 22)
}

export function canonical(method: string, path: string, ts: string, body: Buffer): string {
  return `${method}\n${path}\n${ts}\n${b64u(createHash('sha256').update(body).digest())}`
}

/** Whether `sig` (base64url DER) is the phone's signature over the request. */
export function signatureHolds(
  sigPub: string,
  method: string,
  path: string,
  ts: string,
  body: Buffer,
  sig: string,
): boolean {
  try {
    const point = unb64u(sigPub)
    if (point.length !== 65 || point[0] !== 4) return false
    const key = createPublicKey({
      key: Buffer.concat([SPKI_P256, point]),
      format: 'der',
      type: 'spki',
    })
    // Only the one spelling the app writes: Node's decoder would take padding and stray characters.
    const der = unb64u(sig)
    if (b64u(der) !== sig) return false
    return verify('sha256', Buffer.from(canonical(method, path, ts, body)), key, der)
  } catch {
    return false
  }
}

function readPhones(path: string): Phone[] | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(raw)) return null
    return raw.filter((d): d is Phone => !!d && typeof d === 'object' && typeof d.id === 'string')
  } catch {
    return null
  }
}

function cleanState(raw: Record<string, unknown>): PhoneState {
  const int = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value)
  const channels = (raw.channels ?? {}) as Record<string, unknown>
  const dnd = (raw.dnd_bypass ?? {}) as Record<string, unknown>
  return {
    notifications: raw.notifications === true,
    channels: Object.fromEntries(
      Object.entries(channels).filter(([k, v]) => CHANNELS.includes(k) && int(v)),
    ) as Record<string, number>,
    dnd_bypass: Object.fromEntries(
      Object.entries(dnd)
        .filter(([k]) => CHANNELS.includes(k))
        .map(([k, v]) => [k, v === true]),
    ),
    interruption_filter: int(raw.interruption_filter) ? raw.interruption_filter : null,
    battery_unrestricted: raw.battery_unrestricted === true,
    app_version: String(raw.app_version ?? '').slice(0, 20),
  }
}

/** Why this phone cannot show Aico alerts, or '' (only notifications off, or an alert it could not read). */
export function cantBuzz(phone: Phone): string {
  if (phone.read_error) return 'the app could not read an Aico alert; it may need pairing again'
  if (!phone.state) return ''
  return phone.state.notifications ? '' : 'notifications are off for the app'
}

export class PhoneRegistry {
  /** Writers go one at a time; every change is read-modify-write of the whole file. */
  private tail: Promise<unknown> = Promise.resolve()
  /** Signed state-changing requests seen inside the clock window (request key -> epoch s it stops counting). */
  private seen = new Map<string, number>()

  /**
   * `startedAt` (epoch s) is when this process began: the replay memory is in-process, so a signed
   * POST dated before it may have been used before a restart and is refused as used.
   */
  constructor(
    readonly path: string,
    private readonly startedAt = Math.floor(Date.now() / 1000),
    private readonly syncApprovals?: (pairings: Record<string, string>) => Promise<unknown>,
  ) {}

  /** The paired phones; null when the file exists but cannot be read. A missing file is no phones. */
  all(): Phone[] | null {
    if (!existsSync(this.path)) return []
    return readPhones(this.path)
  }

  get(id: string): Phone | null {
    return this.all()?.find((phone) => phone.id === id) ?? null
  }

  // The durable pairing list is authoritative, including changes from peer sync.
  // Removal must work even while the local grant service is restarting.
  private async reconcile(phones: Phone[]) {
    if (!this.syncApprovals) return
    try {
      await this.syncApprovals(
        Object.fromEntries(phones.map((p) => [p.id, p.pairing_id ?? 'legacy'])),
      )
    } catch {
      console.warn(
        '[app] Could not synchronize phone approvals. Maintenance will reconcile the paired phones.',
      )
    }
  }

  async reconcileApprovals() {
    if (!this.syncApprovals || !existsSync(this.path)) return
    await withFileLock(this.path, async () => {
      const phones = readPhones(this.path)
      if (phones) await this.reconcile(phones)
    })
  }

  /** An approval verified before an unpair must not race past that unpair. */
  withPairing<T>(phone: Phone, act: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      const current = this.get(phone.id)
      if (!current || current.pairing_id !== phone.pairing_id)
        throw new AppError(401, 'Phone pairing changed. Open the app again.')
      return act()
    })
    this.tail = run.catch(() => {})
    return run
  }

  /** Pairing replaces this installation's record, preserving every other phone. */
  register(phone: Phone): Promise<void> {
    const run = this.tail.then(() =>
      withFileLock(this.path, async () => {
        const current = this.all()
        if (!current) throw new AppError(503, 'the phone file cannot be read')
        const phones = current.filter(
          (p) => p.id !== phone.id && !(phone.fcm_token && p.fcm_token === phone.fcm_token),
        )
        phones.push({ ...phone, pairing_id: randomUUID() })
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
        writeFileDurable(this.path, JSON.stringify(phones), { mode: 0o600 })
        if (current.length) await this.reconcile(phones)
      }),
    )
    this.tail = run.catch(() => {})
    return run
  }

  remove(id: string): Promise<boolean> {
    const run = this.tail.then(() =>
      withFileLock(this.path, async () => {
        const phones = this.all()
        if (!phones) throw new AppError(503, 'the phone file cannot be read')
        const keep = phones.filter((phone) => phone.id !== id)
        if (keep.length === phones.length) return false
        writeFileDurable(this.path, JSON.stringify(keep), { mode: 0o600 })
        await this.reconcile(keep)
        return true
      }),
    )
    this.tail = run.catch(() => {})
    return run
  }

  /** The phone that signed this request, or an AppError (401: pair again). `now` in epoch seconds. */
  verify(
    method: string,
    path: string,
    headers: Record<string, string | string[] | undefined>,
    body: Buffer,
    now: number,
  ): Phone {
    const header = (name: string) => {
      const value = headers[name]
      return (Array.isArray(value) ? value[0] : value) ?? ''
    }
    const phones = this.all()
    if (!phones) throw new AppError(503, 'the phone file cannot be read')
    const phone = phones.find((p) => p.id === header('x-nightshift-device'))
    if (!phone) throw new AppError(401, 'unknown device; pair the app again')
    const ts = header('x-nightshift-ts')
    if (!/^\d+$/.test(ts) || Math.abs(Number(ts) - now) > CLOCK_SKEW_S)
      throw new AppError(401, "clock or timestamp off; check the phone's time")
    // A signed POST is good for one answer: the clock window alone would let a copy repeat an act.
    // The key is the signed request itself, never the signature text (which can be respelled, or
    // re-signed as (r, n-s)), and a copy of a used request is told so (409) before its signature
    // matters: only a request that verified is remembered, so a forgery cannot burn a real one.
    let key: string | null = null
    if (method !== 'GET') {
      if (Number(ts) < this.startedAt)
        throw new AppError(409, 'request already used; the app signs a new one')
      key = createHash('sha256')
        .update(`${phone.id}\n${canonical(method, path, ts, body)}`)
        .digest('base64url')
      for (const [seen, until] of this.seen) if (until <= now) this.seen.delete(seen)
      if (this.seen.has(key))
        throw new AppError(409, 'request already used; the app signs a new one')
    }
    if (!signatureHolds(phone.sig_pub, method, path, ts, body, header('x-nightshift-sig')))
      throw new AppError(401, 'signature refused; pair the app again')
    if (key) this.seen.set(key, now + CLOCK_SKEW_S * 2)
    return phone
  }

  private change(id: string, update: (phone: Phone) => void): Promise<void> {
    const run = this.tail.then(() =>
      withFileLock(this.path, () => {
        const phones = readPhones(this.path)
        if (!phones) throw new AppError(503, 'the phone file cannot be read')
        const phone = phones.find((p) => p.id === id)
        if (!phone) return
        update(phone)
        writeFileDurable(this.path, JSON.stringify(phones), { mode: 0o600 })
      }),
    )
    this.tail = run.catch(() => {})
    return run
  }

  /** The app's acks: it is alive; a push it could not read (`e`) or read (`m`); its state report. */
  ack(id: string, body: Record<string, unknown>, now: number): Promise<void> {
    const acks = Array.isArray(body.acks) ? body.acks.slice(0, 100) : []
    let readError = ''
    let readOk = false
    let messageAck: Phone['last_message_ack']
    for (const ack of acks) {
      if (!ack || typeof ack !== 'object') continue
      const { t, error, id, received_at, shown } = ack as {
        t?: unknown
        error?: unknown
        id?: unknown
        received_at?: unknown
        shown?: unknown
      }
      if (t === 'e') {
        readError =
          String(error ?? 'unknown')
            .slice(0, 60)
            .replace(/[^A-Za-z0-9._-]/g, '') || 'unknown'
        readOk = false
      } else if (t === 'm') {
        readOk = true
        readError = ''
        if (
          typeof id === 'string' &&
          /^[A-Za-z0-9._:-]{1,200}$/.test(id) &&
          typeof received_at === 'number' &&
          Number.isSafeInteger(received_at) &&
          received_at >= 0 &&
          typeof shown === 'boolean'
        )
          messageAck = { id, received_at, shown }
      }
    }
    const state =
      body.state && typeof body.state === 'object' && !Array.isArray(body.state)
        ? cleanState(body.state as Record<string, unknown>)
        : null
    return this.change(id, (phone) => {
      phone.last_ack = now
      if (messageAck && messageAck.received_at >= (phone.last_message_ack?.received_at ?? 0))
        phone.last_message_ack = messageAck
      if (readError) {
        phone.read_error = readError
        phone.read_error_at = now
      } else if (readOk) {
        delete phone.read_error
        delete phone.read_error_at
        phone.read_ok_at = now
      }
      if (state) {
        phone.state = state
        phone.state_at = now
      }
    })
  }

  /** FCM rotated the phone's token. */
  setToken(id: string, token: string, now: number): Promise<void> {
    const clean = token.slice(0, 4096)
    if (!clean) throw new AppError(400, 'fcm_token required')
    return this.change(id, (phone) => {
      if (clean === phone.fcm_token) return
      phone.fcm_token = clean
      phone.token_at = now
      phone.token_gone = null
    })
  }

  /**
   * The outage probe reached us (shown on the app's Status screen). Only a request signed later
   * than the last recorded probe moves it, so a replayed copy cannot make a dead phone look alive;
   * the time kept never runs ahead of this clock.
   */
  probed(id: string, now: number, signedAt: number): Promise<void> {
    return this.change(id, (phone) => {
      if (signedAt <= (phone.last_probe ?? 0)) return
      phone.last_probe = Math.min(now, signedAt)
    })
  }
}

const newest = (a: number | null | undefined, b: number | null | undefined) =>
  Math.max(a ?? 0, b ?? 0) || undefined

/**
 * The phones two Aico machines should both hold (`aico context-sync` sends the workstation's list to
 * the standby), so the phone app can talk to either. `ours` is the machine that answers: the sender
 * decides which phones exist, so one removed there goes, except a phone paired here since the last
 * sync. Each phone keeps the newer of what the two heard from it.
 */
export function mergePhones(
  theirs: Phone[],
  ours: Phone[],
  lastSync: number,
  confirmedIds?: ReadonlySet<string>,
  knownPairs?: ReadonlyMap<string, string | null>,
  receivedPairs?: ReadonlyMap<string, ReadonlySet<string | null>>,
): Phone[] {
  const mine = new Map(ours.map((phone) => [phone.id, phone]))
  const merged = theirs.map((sent) => {
    const here = mine.get(sent.id)
    if (!here) return sent
    const sentPairing = sent.pairing_id ?? null
    const localPairing = here.pairing_id ?? null
    if (sentPairing !== localPairing) {
      // The acknowledged generation is the common baseline. Preserve a genuinely new local
      // pairing against an unchanged sender copy; otherwise the sender's new pairing wins.
      // State from another pairing (including old acknowledgements and FCM tokens) is not merged.
      const senderUnchanged = knownPairs?.has(sent.id) && knownPairs.get(sent.id) === sentPairing
      const localAcknowledged = knownPairs?.has(sent.id) && knownPairs.get(sent.id) === localPairing
      const localReceived = receivedPairs?.get(sent.id)?.has(localPairing)
      return { ...(senderUnchanged && !localAcknowledged && !localReceived ? here : sent) }
    }
    const keep: Phone = { ...sent }
    if ((here.token_at ?? 0) > (sent.token_at ?? 0)) {
      if (here.fcm_token) keep.fcm_token = here.fcm_token
      keep.token_at = here.token_at as number
      keep.token_gone = here.token_gone ?? null
    }
    const lastAck = newest(sent.last_ack, here.last_ack)
    if (lastAck) keep.last_ack = lastAck
    const probe = newest(sent.last_probe, here.last_probe)
    if (probe) keep.last_probe = probe
    if ((here.last_message_ack?.received_at ?? 0) > (sent.last_message_ack?.received_at ?? 0))
      keep.last_message_ack = here.last_message_ack as NonNullable<Phone['last_message_ack']>
    if ((here.state_at ?? 0) > (sent.state_at ?? 0) && here.state) {
      keep.state = here.state
      keep.state_at = here.state_at as number
    }
    // The newest word on the alert it could not read wins, whether that was an error or an ack that cleared it.
    const wordAt = (p: Phone) => Math.max(p.read_error_at ?? 0, p.read_ok_at ?? 0)
    if (wordAt(here) > wordAt(sent)) {
      delete keep.read_error
      delete keep.read_error_at
      delete keep.read_ok_at
      if (here.read_error) keep.read_error = here.read_error
      if (here.read_error_at) keep.read_error_at = here.read_error_at
      if (here.read_ok_at) keep.read_ok_at = here.read_ok_at
    }
    return keep
  })
  const sentIds = new Set(theirs.map((phone) => phone.id))
  return [
    ...merged,
    ...ours.filter((phone) => {
      if (sentIds.has(phone.id)) return false
      const pairing = phone.pairing_id ?? null
      // A received or confirmed pairing is already known to the sender. A genuinely new local
      // registration has another generation, even for the same device in the same second.
      if (receivedPairs?.get(phone.id)?.has(pairing)) return false
      if (knownPairs?.has(phone.id)) return knownPairs.get(phone.id) !== pairing
      return (
        pairing !== null ||
        (phone.added_at ?? 0) > lastSync ||
        (confirmedIds !== undefined && !confirmedIds.has(phone.id))
      )
    }),
  ]
}

/**
 * One side of that sync, on the file: writes the merged list here and returns it to the sender. The
 * sync time only moves when the sender confirms it has the reply (`confirmPhonesMerge`): until then a
 * phone paired here since the last confirmed sync is still new, so a dropped link cannot lose it.
 */
export interface PhoneMergeReply {
  phones: Phone[]
  receipt: string
}

export async function mergePhonesFile(
  path: string,
  sent: Phone[],
  now: number,
): Promise<PhoneMergeReply> {
  return withFileLock(path, () => {
    const syncFile = `${path}.sync.json`
    const cursor = readSync(syncFile)
    // Phones received from the sender are governed by its list immediately, even if the reply
    // never arrives there. Only a phone paired on this receiver gets the unconfirmed-pairing rule.
    const knownPairs = new Map(Object.entries(cursor.known_pairs ?? {}))
    const receivedPairs = new Map(
      Object.entries(cursor.received_pairs ?? {}).map(([id, pairings]) => [id, new Set(pairings)]),
    )
    const merged = mergePhones(
      sent,
      readPhones(path) ?? [],
      cursor.at,
      cursor.ids === undefined ? undefined : new Set(cursor.ids),
      knownPairs,
      receivedPairs,
    )
    // Received provenance is not an acknowledgement: a failed list write must leave the common
    // baseline unchanged. Decide conflicts first, then remember which generations the sender has.
    for (const phone of sent) {
      const pairings = receivedPairs.get(phone.id) ?? new Set<string | null>()
      pairings.add(phone.pairing_id ?? null)
      receivedPairs.set(phone.id, pairings)
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // Save origin before copying sender phones: a cut between writes must not turn a received
    // phone into a locally paired one when the sender retries with that phone removed.
    const received = {
      ...cursor,
      received_pairs: Object.fromEntries(
        [...receivedPairs].map(([id, pairings]) => [id, [...pairings]]),
      ),
    }
    writeFileDurable(syncFile, JSON.stringify(received), { mode: 0o600 })
    writeFileDurable(path, JSON.stringify(merged), { mode: 0o600 })
    // Older received generations can still be on disk until the list replacement succeeds.
    // Only now can provenance be pruned to the exact received generations in the stored list.
    const storedReceived = Object.fromEntries(
      merged
        .filter((phone) => receivedPairs.get(phone.id)?.has(phone.pairing_id ?? null))
        .map((phone) => [phone.id, [phone.pairing_id ?? null]]),
    )
    // Only a stored list can become a reply awaiting acknowledgement. If either write fails,
    // nothing in the common acknowledged baseline advances and a retry uses that same baseline.
    const receipt = randomUUID()
    writeFileDurable(
      syncFile,
      JSON.stringify({
        ...received,
        received_pairs: storedReceived,
        pending: now,
        pending_receipt: receipt,
        pending_ids: merged.map((phone) => phone.id),
        pending_pairs: Object.fromEntries(
          merged.map((phone) => [phone.id, phone.pairing_id ?? null]),
        ),
      }),
      {
        mode: 0o600,
      },
    )
    return { phones: merged, receipt }
  })
}

/** The sender has the merged list: phones paired here before that merge are now part of it. */
export async function confirmPhonesMerge(path: string, receipt?: string): Promise<void> {
  return withFileLock(path, () => {
    const syncFile = `${path}.sync.json`
    const {
      at,
      pending,
      pending_receipt,
      pending_ids,
      known_pairs,
      pending_pairs,
      received_pairs,
    } = readSync(syncFile)
    // A disconnected exec can finish after another merge. Only that exact reply can be confirmed;
    // old cursors and callers without a receipt remain unconfirmed until a fresh exchange.
    if (!receipt || receipt !== pending_receipt || pending === undefined || pending < at) return
    // Confirm only phones in that reply. A pairing after the merge, even in the same second,
    // stays new until a later reply actually carries it. Old cursors retain their time fallback.
    writeFileDurable(
      syncFile,
      JSON.stringify({
        at: pending,
        ...(pending_ids === undefined ? {} : { ids: pending_ids }),
        ...(received_pairs === undefined ? {} : { received_pairs }),
        ...(known_pairs === undefined && pending_pairs === undefined
          ? {}
          : {
              known_pairs: Object.fromEntries([
                ...Object.entries(known_pairs ?? {}),
                ...Object.entries(pending_pairs ?? {}),
              ]),
            }),
      }),
      { mode: 0o600 },
    )
  })
}

interface PhoneSync {
  at: number
  ids?: string[]
  pending?: number
  pending_receipt?: string
  pending_ids?: string[]
  known_pairs?: Record<string, string | null>
  pending_pairs?: Record<string, string | null>
  received_pairs?: Record<string, (string | null)[]>
}

function readSync(file: string): PhoneSync {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const pending = Number(raw.pending)
    const ids = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((id) => typeof id === 'string')
    const pairs = (value: unknown): value is Record<string, string | null> =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every((pairing) => pairing === null || typeof pairing === 'string')
    const generations = (value: unknown): value is Record<string, (string | null)[]> =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every(
        (pairings) =>
          Array.isArray(pairings) &&
          pairings.every((pairing) => pairing === null || typeof pairing === 'string'),
      )
    // Existing cursors stored only one generation per phone. Treat it as a singleton history.
    const receivedPairs = generations(raw.received_pairs)
      ? raw.received_pairs
      : pairs(raw.received_pairs)
        ? Object.fromEntries(
            Object.entries(raw.received_pairs).map(([id, pairing]) => [id, [pairing]]),
          )
        : undefined
    return {
      at: Number(raw.at) || 0,
      ...(pending > 0 ? { pending } : {}),
      ...(typeof raw.pending_receipt === 'string' ? { pending_receipt: raw.pending_receipt } : {}),
      ...(ids(raw.ids) ? { ids: raw.ids } : {}),
      ...(ids(raw.pending_ids) ? { pending_ids: raw.pending_ids } : {}),
      ...(pairs(raw.known_pairs) ? { known_pairs: raw.known_pairs } : {}),
      ...(pairs(raw.pending_pairs) ? { pending_pairs: raw.pending_pairs } : {}),
      ...(receivedPairs === undefined ? {} : { received_pairs: receivedPairs }),
    }
  } catch {
    /* First sync: nothing has been paired here since. */
    return { at: 0 }
  }
}

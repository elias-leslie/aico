import { effectiveMinutes, parseTimestampMs } from './sessionize'
import type {
  BehindPeer,
  BuildInvoiceInput,
  BuildInvoiceResult,
  InvoiceClientSnapshot,
  InvoiceLineItem,
  InvoicePersonSummary,
  InvoiceSnapshot,
  PeerWatermark,
  WatermarkInput,
} from './types'

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Normalize a hub identifier into a collision-free invoice prefix (e.g. `KG` or `KASADIS-GEM`). */
export function formatHubPrefix(hubId: string): string {
  const cleaned = hubId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'HUB'
}

/** Format a hub-prefixed immutable invoice number: `<HUB>-YYYY-NNN`. */
export function formatInvoiceNumber(hubId: string, year: number, seq: number): string {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new RangeError(`Invalid invoice year: ${String(year)}`)
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new RangeError(`Invoice sequence must be a positive integer (received ${String(seq)})`)
  }
  return `${formatHubPrefix(hubId)}-${year}-${String(seq).padStart(3, '0')}`
}

function normalizeRangeBound(
  raw: string,
  bound: 'start' | 'end',
): { ms: number; iso: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = DATE_ONLY_RE.test(trimmed)
    ? `${trimmed}${bound === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'}`
    : trimmed
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) return null
  return { ms, iso: new Date(ms).toISOString() }
}

function normalizeWatermarks(input: WatermarkInput | undefined): PeerWatermark[] {
  if (!input) return []
  if (Array.isArray(input)) {
    return input.map((item) => ({
      id: item.id.trim().toLowerCase(),
      email: item.email ? item.email.trim().toLowerCase() : null,
      name: item.name ? item.name.trim() : null,
      synced_at: item.synced_at ? item.synced_at.trim() : null,
    }))
  }
  const out: PeerWatermark[] = []
  for (const [key, value] of Object.entries(input)) {
    const id = key.trim().toLowerCase()
    if (!id) continue
    if (value === null || typeof value === 'string') {
      out.push({
        id,
        email: id.includes('@') ? id : null,
        name: null,
        synced_at: value ? value.trim() : null,
      })
    } else {
      out.push({
        id,
        email: value.email ? value.email.trim().toLowerCase() : id.includes('@') ? id : null,
        name: value.name ? value.name.trim() : null,
        synced_at: value.synced_at ? value.synced_at.trim() : null,
      })
    }
  }
  return out
}

function peerMatchesEmail(peer: PeerWatermark, email: string): boolean {
  const target = email.trim().toLowerCase()
  if (!target) return false
  if (peer.email && peer.email.toLowerCase() === target) return true
  if (peer.id === target) return true
  const local = target.split('@')[0]
  if (local && peer.id === local) return true
  const slug = target.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return Boolean(slug && peer.id === slug)
}

/**
 * Verify that every required collaborator's latest sync watermark is at or after `rangeEnd`.
 * Refuses period close if any peer has a missing, malformed, or stale watermark.
 */
export function checkPeriodWatermarks(
  rangeEnd: string,
  peers: readonly PeerWatermark[],
):
  | { ok: true; checked: Record<string, string> }
  | { ok: false; error: 'peer_watermark_behind'; range_end: string; peers: BehindPeer[] } {
  const end = normalizeRangeBound(rangeEnd, 'end')
  if (!end) {
    throw new RangeError(`Invalid rangeEnd timestamp: "${rangeEnd}"`)
  }
  const behind: BehindPeer[] = []
  const checked: Record<string, string> = {}

  for (const peer of peers) {
    const syncedMs = parseTimestampMs(peer.synced_at)
    if (syncedMs === null || syncedMs < end.ms) {
      behind.push({
        id: peer.id,
        email: peer.email ?? null,
        name: peer.name ?? null,
        synced_at: syncedMs === null ? null : new Date(syncedMs).toISOString(),
        required_at: end.iso,
      })
    } else {
      checked[peer.email ?? peer.id] = new Date(syncedMs).toISOString()
    }
  }

  if (behind.length > 0) {
    return {
      ok: false,
      error: 'peer_watermark_behind',
      range_end: end.iso,
      peers: behind,
    }
  }
  return { ok: true, checked }
}

function resolveHourlyRateCents(
  rates: Readonly<Record<string, number>>,
  userEmail: string,
): number {
  const email = userEmail.trim().toLowerCase()
  const local = email.split('@')[0] ?? ''
  const lookup = new Map<string, number>()
  for (const [key, value] of Object.entries(rates)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      lookup.set(key.trim().toLowerCase(), value)
    }
  }
  const dollars = lookup.get(email) ?? lookup.get(local) ?? lookup.get('default') ?? 0
  return Math.round(dollars * 100)
}

function normalizeClient(
  client: string | InvoiceClientSnapshot | null | undefined,
  fallbackName: string,
): InvoiceClientSnapshot {
  if (!client) return { name: fallbackName }
  if (typeof client === 'string') {
    return { name: client.trim() || fallbackName }
  }
  return {
    name: client.name.trim() || fallbackName,
    ...(client.email ? { email: client.email.trim() } : {}),
    ...(client.address ? { address: client.address.trim() } : {}),
    ...(client.notes ? { notes: client.notes.trim() } : {}),
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * Build a numbered, deeply-frozen immutable invoice snapshot with a period-close
 * peer watermark guard.
 *
 * - Refuses to issue/close the period if ANY contributing collaborator's latest sync
 *   watermark is earlier than `range.end` (`{ ok: false, error: 'peer_watermark_behind', peers }`).
 * - Refuses to double-bill entries that are already `invoiced`.
 * - Embeds a cloned, frozen `line_items` JSON snapshot immune to later edits or HLC LWW sync.
 */
export function buildInvoiceSnapshot(input: BuildInvoiceInput): BuildInvoiceResult {
  const start = normalizeRangeBound(input.range.start, 'start')
  const end = normalizeRangeBound(input.range.end, 'end')
  if (!start || !end) {
    return {
      ok: false,
      error: 'invalid_range',
      detail: 'Start and end dates must be valid ISO dates',
    }
  }
  if (end.ms < start.ms) {
    return {
      ok: false,
      error: 'invalid_range',
      detail: 'Period end must be on or after period start',
    }
  }

  const issuerEmail = input.issuerEmail?.trim().toLowerCase() || null
  const watermarkList = normalizeWatermarks(input.watermarks)

  // Every remote peer listed in `watermarks` (excluding the local issuer) PLUS every
  // non-issuer contributor appearing in `entries` must have synced past `range.end`.
  const requiredPeers: PeerWatermark[] = []
  const seenPeerKeys = new Set<string>()
  for (const peer of watermarkList) {
    if (issuerEmail && peerMatchesEmail(peer, issuerEmail)) continue
    const key = peer.email ?? peer.id
    if (seenPeerKeys.has(key)) continue
    seenPeerKeys.add(key)
    requiredPeers.push(peer)
  }

  const alreadyInvoiced: string[] = []
  const eligible = []

  for (const entry of input.entries) {
    if (entry.status === 'invoiced' || entry.invoice_id !== null) {
      alreadyInvoiced.push(entry.id)
      continue
    }
    if (!entry.billable) continue
    const entryStart = parseTimestampMs(entry.started_at)
    if (entryStart === null) continue
    if (entryStart < start.ms || entryStart > end.ms) continue
    const mins = effectiveMinutes(entry)
    if (mins <= 0) continue
    eligible.push(entry)

    const contributor = entry.user_email.trim().toLowerCase()
    if (contributor && contributor !== issuerEmail) {
      const matched = requiredPeers.some((peer) => peerMatchesEmail(peer, contributor))
      if (!matched) {
        requiredPeers.push({
          id: contributor,
          email: contributor,
          name: entry.user_name?.trim() || null,
          synced_at: null,
        })
      }
    }
  }

  // Watermark check runs BEFORE accepting period close so missing collaborator sync always blocks.
  const watermarkCheck = checkPeriodWatermarks(end.iso, requiredPeers)
  if (!watermarkCheck.ok) {
    return watermarkCheck
  }

  if (alreadyInvoiced.length > 0) {
    return {
      ok: false,
      error: 'entries_already_invoiced',
      entry_ids: alreadyInvoiced,
    }
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      error: 'no_billable_entries',
    }
  }

  const nowMs = parseTimestampMs(input.now) ?? Date.now()
  const issuedAt = new Date(nowMs).toISOString()
  const year = new Date(end.ms).getUTCFullYear()
  const invoiceNumber = formatInvoiceNumber(input.hubId, year, input.seq)
  const invoiceId = input.invoiceId?.trim() || invoiceNumber

  const sorted = [...eligible].sort(
    (a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id),
  )

  const lineItems: InvoiceLineItem[] = []
  const byPersonMap = new Map<
    string,
    {
      user_email: string
      user_name: string
      minutes: number
      rate_cents: number
      subtotal_cents: number
      entry_count: number
    }
  >()

  let totalMinutes = 0
  let subtotalCents = 0

  for (const entry of sorted) {
    const email = entry.user_email.trim().toLowerCase()
    const userName = entry.user_name?.trim() || email
    const minutes = effectiveMinutes(entry)
    const rateCents = resolveHourlyRateCents(input.rates, email)
    const amountCents = Math.round((minutes / 60) * rateCents)

    const item: InvoiceLineItem = {
      entry_id: entry.id,
      date: entry.started_at.slice(0, 10),
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      user_email: email,
      user_name: userName,
      source: entry.source,
      note: entry.note.trim(),
      raw_minutes: entry.raw_minutes,
      billable_minutes: entry.billable_minutes,
      adjustment_min: entry.adjustment_min,
      minutes,
      rate_cents: rateCents,
      amount_cents: amountCents,
    }
    lineItems.push(item)
    totalMinutes += minutes
    subtotalCents += amountCents

    const acc = byPersonMap.get(email)
    if (acc) {
      acc.minutes += minutes
      acc.subtotal_cents += amountCents
      acc.entry_count += 1
    } else {
      byPersonMap.set(email, {
        user_email: email,
        user_name: userName,
        minutes,
        rate_cents: rateCents,
        subtotal_cents: amountCents,
        entry_count: 1,
      })
    }
  }

  const clientSnapshot = normalizeClient(input.client, input.project.name)
  const byPerson: InvoicePersonSummary[] = [...byPersonMap.values()].sort((a, b) =>
    a.user_name.localeCompare(b.user_name),
  )

  const snapshot: InvoiceSnapshot = {
    schema_version: 1,
    id: invoiceId,
    number: invoiceNumber,
    hub_id: input.hubId.trim(),
    project_id: input.project.id.trim().toLowerCase(),
    project_name: input.project.name.trim() || input.project.id,
    client: clientSnapshot,
    range_start: start.iso,
    range_end: end.iso,
    line_items: lineItems,
    by_person: byPerson,
    total_minutes: totalMinutes,
    subtotal_cents: subtotalCents,
    currency: (input.currency?.trim() || 'USD').toUpperCase(),
    issued_by: input.issuedBy?.trim() || issuerEmail || 'owner',
    issued_at: issuedAt,
    watermarks_checked: { ...watermarkCheck.checked },
  }

  const lineItemsJson = JSON.stringify(lineItems)
  const clientJson = JSON.stringify(clientSnapshot)

  return {
    ok: true,
    invoice: deepFreeze(snapshot),
    line_items_json: lineItemsJson,
    client_json: clientJson,
  }
}

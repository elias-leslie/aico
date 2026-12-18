// A Plan item is a signed project milestone. Older peers reject unknown fields,
// so keep ordering metadata in the existing optional status string. The title,
// calendar day and completion always remain ordinary, independently editable fields.
export const lanes = ['now', 'next', 'later'] as const
export type Lane = (typeof lanes)[number]
export const laneNames = { now: 'Now', next: 'Next', later: 'Later' }

// The same message or original Git entry can be picked up on two offline hubs.
// Derive a stable v4-shaped record id from the signed version or source digest.
export function draftId(request: { messageId?: string; source?: string }) {
  const hash = request.messageId ?? request.source?.replace(/^roadmap:/, '')
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return crypto.randomUUID()
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-')
}

export interface SharedMilestone {
  title: string
  target: string | null
  confirmed: boolean
  done: boolean
  source?: string
  status?: string
  files?: string[]
  blocker?: string
}

interface Position {
  lane: Lane
  rank: number
  phase: string
  messageId?: string
  priorStatus?: string
}

export type PlanFields = Position & Pick<SharedMilestone, 'title' | 'target' | 'confirmed' | 'done'>
export interface PlanItem extends PlanFields {
  id: string
  version: string
  data: SharedMilestone
  conflict: boolean
}

const prefix = 'plan:'
function decode(data: SharedMilestone): Position | undefined {
  if (data.status?.startsWith(prefix)) {
    try {
      const { lane, rank, phase, messageId, priorStatus } = JSON.parse(
        data.status.slice(prefix.length),
      )
      if (lanes.includes(lane) && Number.isFinite(rank) && typeof phase === 'string') {
        return {
          lane,
          rank,
          phase,
          ...(typeof messageId === 'string' && { messageId }),
          ...(typeof priorStatus === 'string' && { priorStatus }),
        }
      }
    } catch {
      // Free-form status from an older client.
    }
  }
}
export function isPlanStatus(data: SharedMilestone) {
  return !!decode(data)
}

export function planMeta(data: SharedMilestone): Position {
  return decode(data) ?? { lane: 'next', rank: 0, phase: '', priorStatus: data.status }
}

export function planData(item: PlanFields, previous?: SharedMilestone): SharedMilestone {
  const { lane, rank, phase, messageId, title, target, confirmed, done } = item
  const priorStatus = previous && planMeta(previous).priorStatus
  return {
    ...previous,
    title: title.trim(),
    target,
    confirmed: !!target && confirmed,
    done,
    status: prefix + JSON.stringify({ lane, rank, phase: phase.trim(), messageId, priorStatus }),
  }
}

interface RecordView {
  kind: string
  id: string
  heads: readonly { version: string; data: unknown }[]
}

export function planItems(records: readonly RecordView[]): PlanItem[] {
  const items: PlanItem[] = []
  for (const { id, kind, heads } of records) {
    if (kind !== 'milestone') continue
    // A delete/edit fork still needs review. Never pretend one side won.
    const head = heads.find((h) => h.data != null)
    if (!head) continue
    const data = head.data as SharedMilestone
    const { title, target, confirmed, done } = data
    const meta = decode(data)
    // UUID-derived positions keep legacy items stable across insertions, removals and peers.
    const rank = Number.parseInt(id.replaceAll('-', '').slice(0, 12).padEnd(12, '0'), 16) / 16 ** 12
    items.push({
      id,
      version: head.version,
      data,
      conflict: heads.length > 1,
      title,
      target,
      confirmed,
      done,
      ...(meta ?? { ...planMeta(data), rank: rank || 0 }),
    })
  }
  items.sort(
    (a, b) =>
      lanes.indexOf(a.lane) - lanes.indexOf(b.lane) || a.rank - b.rank || a.id.localeCompare(b.id),
  )
  return items
}

/** Insert into the open items in this lane. Reordering signs only the item moved. */
export function planRank(
  items: readonly PlanItem[],
  lane: Lane,
  index?: number,
  excludingId?: string,
) {
  const peers = items.filter((x) => x.lane === lane && !x.done && x.id !== excludingId)
  const at = index ?? peers.length
  // Two offline editors may insert at the same position. Use the middle third
  // of the gap so independent edits still leave room between them.
  const left = peers[at - 1]?.rank ?? (peers[0]?.rank ?? 1) - 1
  const right = peers[at]?.rank ?? left + 1
  return left + (right - left) * ((1 + Math.random()) / 3)
}

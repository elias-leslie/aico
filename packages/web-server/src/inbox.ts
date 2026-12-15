import { type StoredNotice, typeOf } from '@aico/notify'
import type { Approval, Ask } from './asks'

/** A live card replaces its transport notice. If a source is offline, keep the notice as fallback. */
export function liveCardKeys(asks: Ask[] | null, approvals: Approval[] | null) {
  const keys = new Set<string>()
  for (const ask of asks ?? []) keys.add(`ask:${ask.id}`)
  for (const tap of approvals ?? []) keys.add(`approve:elevate:${tap.id}`)
  return keys
}

/** Walk newest first. An end or read mark on the newest copy must not revive an older one. */
export function currentNotices(
  rows: readonly StoredNotice[],
  now: number,
  cards: Set<string>,
  marks: { readAllAt: number; reads: Map<string, number> },
  visible: (row: StoredNotice) => boolean = () => true,
) {
  const seen = new Set<string>()
  const recovered = new Set<string>()
  return rows.filter((row) => {
    const { notice, id, receivedAt, answer } = row
    const { key, source, severity, expires } = notice
    if (source === 'aico' && key && cards.has(key)) return false
    const group = key ? JSON.stringify([source, key]) : null
    if (severity === 'ok') {
      if (group) recovered.add(group)
      return false
    }
    if ((group && recovered.has(group)) || !visible(row)) return false
    const type = typeOf(notice)
    // Each morning's digest supersedes yesterday's. Distinct reminders and alerts stay separate.
    const thread = type === 'digest' ? 'digest' : group ? `${group}/${severity}` : null
    if (thread) {
      if (seen.has(thread)) return false
      seen.add(thread)
    }
    return (
      !answer &&
      !marks.reads.has(id) &&
      receivedAt > marks.readAllAt &&
      (expires === undefined || receivedAt + expires * 1000 > now)
    )
  })
}

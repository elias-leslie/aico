// Inventory only. No deletion plan or list of IDs to pass to a repository writer.
import { statfsSync } from 'node:fs'
import { backupTargetName } from '@aico/shared/backup-targets'
import policy from '../data/project-protection.json' with { type: 'json' }
import { type BackupTarget, driveSpec, homePath } from './backup-plan'
import type { Runtime } from './backup-runtime'

interface Point {
  id: string
  time: string
  paths: string[]
  hostname?: string
  summary?: { data_added_packed?: number }
}
const hour = 3_600_000
const day = 24 * hour

// Match the project preview's UTC buckets. Each host and original path set
// keeps its own history, even after a machine or source moves.
export function previewPoints(points: Point[], target: BackupTarget, now: number) {
  const tiers: {
    recentHours?: number
    hourlyDays?: number
    daily: number
    weekly?: number
    monthly?: number
  } = policy.retention[target]
  const groups = new Map<string, Map<string, Set<string>>>()
  return [...points]
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    .map(({ id, time, hostname, paths }) => {
      const at = Date.parse(time)
      const stamp = new Date(at).toISOString()
      const group = JSON.stringify([hostname, [...paths].sort()])
      const seen = groups.get(group) ?? new Map<string, Set<string>>()
      groups.set(group, seen)
      const keepFor: string[] = []
      const use = (unit: string, bucket: string, limit = 0) => {
        const used = seen.get(unit) ?? new Set<string>()
        if (used.has(bucket) || used.size >= limit) return
        used.add(bucket)
        seen.set(unit, used)
        keepFor.push(unit)
      }
      if (tiers.recentHours && now - at < tiers.recentHours * hour) keepFor.push('recent')
      if (tiers.hourlyDays && now - at < tiers.hourlyDays * day)
        use('hour', stamp.slice(0, 13), tiers.hourlyDays * 24)
      use('day', stamp.slice(0, 10), tiers.daily)
      // The Unix epoch was a Thursday. Weeks start on Monday.
      use('week', String(Math.floor((at / day + 3) / 7)), tiers.weekly)
      use('month', stamp.slice(0, 7), tiers.monthly)
      return { id, time, keepFor }
    })
}

async function capacity(rt: Runtime, target: BackupTarget) {
  try {
    if (target === 'native') {
      // The caller just verified the mounted identity against the capture catalogue.
      const volume = statfsSync(rt.cfg.nativeTarget)
      return { freeBytes: volume.bavail * volume.bsize, totalBytes: volume.blocks * volume.bsize }
    }
    if (target === 'drive') {
      const { repository, rcloneConfig } = driveSpec(rt.cfg)
      const remote = repository.match(/^rclone:([a-zA-Z0-9_][a-zA-Z0-9_.-]*:)/)?.[1]
      if (!remote || !rcloneConfig) return null
      const about = await rt.run(['rclone', 'about', remote, '--json'], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          RCLONE_CONFIG: homePath(rcloneConfig),
        },
      })
      if (about.code !== 0) return null
      const { free, total } = JSON.parse(about.out)
      if (Number.isSafeInteger(free) && free >= 0)
        return {
          freeBytes: free,
          totalBytes: Number.isSafeInteger(total) && total >= free ? total : null,
        }
    }
  } catch {
    // A provider can report snapshots without granting quota access.
  }
  return null
}

export async function retentionPreview(
  rt: Runtime,
  target: BackupTarget,
  source: string,
  points: Point[],
) {
  const now = rt.now()
  const rows = previewPoints(points, target, now.getTime())
  const kept = rows.filter((r) => r.keepFor.length > 0).length
  const space = points.length ? await capacity(rt, target) : null
  const warnings: string[] = []
  if (!points.length) warnings.push('No verified snapshots found for this source.')
  if (!space) warnings.push('Storage capacity was not checked. Available space is unknown.')
  // Independent of total_bytes_processed, which counts shared data over and over.
  const recent = points.filter(
    (p) =>
      Date.parse(p.time) > now.getTime() - policy.sampleDays * day &&
      Date.parse(p.time) <= now.getTime(),
  )
  let packedBytes = 0
  let samples = 0
  for (const point of recent) {
    const added = point.summary?.data_added_packed
    if (added !== undefined && Number.isSafeInteger(added) && added >= 0) {
      packedBytes += added
      samples++
    }
  }
  const fullWindow = points.some(
    (p) => Date.parse(p.time) <= now.getTime() - policy.sampleDays * day,
  )
  if (!fullWindow || !samples || samples !== recent.length)
    warnings.push('Incomplete storage growth history. No projection is available.')
  const projected =
    fullWindow && samples && samples === recent.length
      ? Math.ceil((packedBytes * policy.retention[target].daily) / policy.sampleDays)
      : null
  if (projected !== null && space && projected > space.freeBytes)
    warnings.push('Projected new data exceeds current free space.')
  return {
    dryRun: true,
    source,
    target,
    at: now.toISOString(),
    policy: policy.retention[target],
    calendar: 'UTC',
    count: rows.length,
    kept,
    outsidePolicy: rows.length - kept,
    capacity: space,
    growth: {
      sampleDays: policy.sampleDays,
      samples,
      packedBytes: samples ? packedBytes : null,
      projectionDays: policy.retention[target].daily,
      projectedAddedBytes: projected,
    },
    reclaimableBytes: null,
    notice:
      'No changes. Shared storage means actual space savings are unknown. Growth estimates cover this source’s retained copies only.',
    warnings,
    points: rows,
  }
}

export function retentionLines(report: Awaited<ReturnType<typeof retentionPreview>>) {
  const { source, target, count, kept, outsidePolicy, capacity, growth, points, warnings } = report
  const gib = (bytes: number) =>
    (bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 3 }) + ' GiB'
  const lines = [
    `${source} on ${backupTargetName(target)} · preview only · ${count} snapshots · ${kept} kept · ${outsidePolicy} outside policy`,
    report.notice,
  ]
  if (capacity) lines.push(`${gib(capacity.freeBytes)} free on the destination.`)
  if (growth.projectedAddedBytes !== null)
    lines.push(
      `At the last ${growth.sampleDays} days’ rate, this history could add ${gib(growth.projectedAddedBytes)} over ${growth.projectionDays} days.`,
    )
  lines.push(...warnings)
  for (const p of points)
    lines.push(
      `${p.time}  ${p.id}  ${p.keepFor.length ? 'Keep · ' + p.keepFor.join(', ') : 'Outside policy'}`,
    )
  return lines.join('\n')
}

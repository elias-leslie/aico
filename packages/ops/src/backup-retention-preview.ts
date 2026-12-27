// Inventory only. No deletion plan or list of IDs to pass to a repository writer.
import { lstatSync, mkdtempSync, readFileSync, rmSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupTargetName } from '@aico/shared/backup-targets'
import policy from '../data/project-protection.json' with { type: 'json' }
import { type BackupTarget, driveSpec, homePath } from './backup-plan'
import { copyRootAuth, type Runtime } from './backup-runtime'

interface Point {
  id: string
  time: string
  paths: string[]
  hostname?: string
  summary?: { data_added_packed?: number }
}
const hour = 3_600_000
const day = 24 * hour

// Only report settings used by scheduled writers. A preview must never run a
// writer, and an unrecognized btrbk rule must not be presented as a guarantee.
function configuredRetention(rt: Runtime, target: BackupTarget): Record<string, number> | null {
  const { cfg } = rt
  if (target === 'drive') {
    if (!driveSpec(cfg).pruneQualified || !cfg.retention?.drive) return null
    const { daily, weekly, monthly } = cfg.retention.drive
    return [daily, weekly, monthly].every((n) => Number.isSafeInteger(n) && n >= 0)
      ? { daily, weekly, monthly }
      : null
  }
  if (target !== 'native') return null
  try {
    if (!lstatSync(cfg.btrbkConfig).isFile()) return null
    const lines = readFileSync(cfg.btrbkConfig, 'utf8')
      .split('\n')
      .map((line) => line.trim())
    if (
      lines.some((line) => /^include\s/.test(line)) ||
      cfg.retention.btrbk.some((rule) => !lines.includes(rule))
    )
      return null
    const targets = lines.filter((line) => /^target_preserve(_min)?\s/.test(line))
    if (targets.length !== 2) return null
    const daily = targets
      .find((line) => line.startsWith('target_preserve '))
      ?.match(/^target_preserve (\d+)d$/)
    const recent = targets
      .find((line) => line.startsWith('target_preserve_min '))
      ?.match(/^target_preserve_min (?:latest|(\d+)([hd]))$/)
    if (!daily || !recent) return null
    const recentHours = Number(recent[1] ?? 0) * (recent[2] === 'd' ? 24 : 1)
    return Number.isSafeInteger(recentHours) && Number.isSafeInteger(Number(daily[1]))
      ? { recentHours, daily: Number(daily[1]) }
      : null
  } catch {
    return null
  }
}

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

export interface PreviewAuth {
  rcloneConfig?: string
}

async function capacity(rt: Runtime, target: BackupTarget, { rcloneConfig }: PreviewAuth) {
  try {
    if (target === 'native') {
      // The caller just verified the mounted identity against the capture catalogue.
      const volume = statfsSync(rt.cfg.nativeTarget)
      return { freeBytes: volume.bavail * volume.bsize, totalBytes: volume.blocks * volume.bsize }
    }
    if (target === 'drive') {
      const { repository } = driveSpec(rt.cfg)
      const remote = repository.match(/^rclone:([a-zA-Z0-9_][a-zA-Z0-9_.-]*:)/)?.[1]
      if (!remote || !rcloneConfig) return null
      const about = await rt.run(['rclone', 'about', remote, '--json'], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          RCLONE_CONFIG: rcloneConfig,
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
  read: Point[] | ((auth: PreviewAuth) => Promise<Point[]>),
) {
  // Both restic's rclone subprocess and the quota lookup can refresh OAuth.
  // Share one private copy for this invocation and discard any refreshed tokens.
  const drive = target === 'drive' ? driveSpec(rt.cfg) : null
  const auth: PreviewAuth = {}
  let dir: string | undefined
  try {
    if (drive?.repository.startsWith('rclone:')) {
      if (!drive.rcloneConfig) throw new Error('Drive preview needs a configured rclone file.')
      dir = mkdtempSync(join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'aico-retention-'))
      auth.rcloneConfig = join(dir, 'rclone.conf')
      try {
        copyRootAuth(homePath(drive.rcloneConfig), auth.rcloneConfig)
      } catch {
        throw new Error('Could not prepare the private Drive preview configuration.')
      }
    }
    const points = typeof read === 'function' ? await read(auth) : read
    const space = points.length ? await capacity(rt, target, auth) : null
    return summarize(rt, target, source, points, space)
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

function horizon(target: BackupTarget, now: Date) {
  const tiers = policy.retention[target]
  const months = 'monthly' in tiers ? tiers.monthly : 0
  const end = new Date(now)
  end.setUTCMonth(now.getUTCMonth() + months + 1, 0)
  end.setUTCDate(Math.min(now.getUTCDate(), end.getUTCDate()))
  return Math.max(
    'recentHours' in tiers ? Math.ceil(tiers.recentHours / 24) : 0,
    'hourlyDays' in tiers ? tiers.hourlyDays : 0,
    tiers.daily,
    'weekly' in tiers ? tiers.weekly * 7 : 0,
    (end.getTime() - now.getTime()) / day,
  )
}

function summarize(
  rt: Runtime,
  target: BackupTarget,
  source: string,
  points: Point[],
  space: Awaited<ReturnType<typeof capacity>>,
) {
  const aggregate = source === '--all'
  const repositoryOwner =
    target === 'drive'
      ? (Object.entries(rt.cfg.driveClients).find(
          ([, client]) => client.repository === driveSpec(rt.cfg).repository,
        )?.[0] ?? rt.cfg.workstation)
      : undefined
  const now = rt.now()
  const rows = previewPoints(points, target, now.getTime())
  const kept = rows.filter((r) => r.keepFor.length > 0).length
  const warnings: string[] = []
  const configuredPolicy = configuredRetention(rt, target)
  const meetsPreview = configuredPolicy
    ? Object.entries(policy.retention[target]).every(
        ([key, count]) => configuredPolicy[key] >= count,
      )
    : null
  if (target !== 'append' && !configuredPolicy)
    warnings.push('Could not verify the scheduled retention settings.')
  if (meetsPreview === false)
    warnings.push('Scheduled retention is shorter than the proposal. Counts use the proposal.')
  if (!points.length) warnings.push('No verified snapshots found.')
  if (!space) warnings.push('Storage capacity was not checked. Available space is unknown.')
  // Independent of total_bytes_processed, which counts shared data over and over.
  const recent = points.filter(
    (p) =>
      Date.parse(p.time) > now.getTime() - policy.sampleDays * day &&
      Date.parse(p.time) <= now.getTime(),
  )
  let packedBytes = 0
  let samples = 0
  const days = new Set<number>()
  for (const point of recent) {
    const added = point.summary?.data_added_packed
    if (added !== undefined && Number.isSafeInteger(added) && added >= 0) {
      packedBytes += added
      samples++
      days.add(Math.floor((now.getTime() - Date.parse(point.time)) / day))
    }
  }
  const fullWindow = points.some(
    (p) => Date.parse(p.time) <= now.getTime() - policy.sampleDays * day,
  )
  const projectionDays = horizon(target, now)
  const projected =
    fullWindow && days.size === policy.sampleDays && samples === recent.length
      ? Math.ceil((packedBytes * projectionDays) / policy.sampleDays)
      : null
  if (projected === null)
    warnings.push('Incomplete storage growth history. No projection is available.')
  if (projected !== null && space && projected > space.freeBytes)
    warnings.push('Projected new data exceeds current free space.')
  return {
    dryRun: true,
    scope: aggregate ? 'repository' : 'source',
    repositoryOwner,
    source: aggregate ? null : source,
    target,
    at: now.toISOString(),
    policy: policy.retention[target],
    configuredPolicy,
    meetsPreview,
    calendar: 'UTC',
    count: rows.length,
    kept,
    outsidePolicy: rows.length - kept,
    capacity: space,
    growth: {
      sampleDays: policy.sampleDays,
      samples,
      packedBytes: samples ? packedBytes : null,
      projectionDays,
      projectedAddedBytes: projected,
    },
    reclaimableBytes: null,
    notice:
      'No changes. Shared storage means actual space savings are unknown. ' +
      (aggregate
        ? 'Growth covers only this Drive repository. Other repositories can share the quota.'
        : 'Growth estimates cover this source’s retained copies only.'),
    warnings,
    points: aggregate ? [] : rows,
  }
}

export function retentionLines(report: Awaited<ReturnType<typeof retentionPreview>>) {
  const { source, target, count, kept, outsidePolicy, capacity, growth, points, warnings } = report
  const gib = (bytes: number) =>
    (bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 3 }) + ' GiB'
  const lines = [
    `${source ?? `All sources for ${report.repositoryOwner}`} on ${backupTargetName(target)} · preview only · ${count} snapshots · ${kept} kept · ${outsidePolicy} outside policy`,
    report.notice,
  ]
  const describe = (tiers: Record<string, number>) =>
    Object.entries(tiers)
      .map(([key, n]) => {
        if (key !== 'recentHours') return `${n} ${key}`
        return n ? `all copies for ${n} hours` : 'latest copy'
      })
      .join(', ')
  if (target !== 'append') {
    lines.push(
      `Scheduled retention · ${report.configuredPolicy ? describe(report.configuredPolicy) : 'unknown'}`,
    )
    lines.push(`Proposed retention · ${describe(report.policy)}`)
  }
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

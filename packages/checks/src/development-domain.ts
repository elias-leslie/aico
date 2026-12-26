// Individual Worker keys cannot list account domains. The owner hub uses the
// existing read-only project profile; the guest never supplies a profile or ID.
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import config from '../data/deploy.json' with { type: 'json' }
import { ReviewUnavailable } from './deploy-source'

type Route = { project: string; actor: string; worker: string; hostname: string }
type Read = (project: string, path: string) => Promise<string>
const run = promisify(execFile)
const metadata: Read = async (project, path) => {
  const { stdout } = await run(join(homedir(), '.local/bin/st'), [
    '-P',
    project,
    'cloudflare',
    'api',
    'GET',
    path,
    '--profile',
    project,
    '--raw',
  ])
  return stdout
}

// Opting a project into personal delivery does not migrate all its sites.
// An actor may still have a legacy preview or no installed target at all.
export function matchesDevelopmentTarget(
  project: string,
  actor: string,
  target: Pick<Route, 'hostname' | 'worker'> | undefined,
) {
  const policy = config.personalDomains.find((item) => item.project === project)
  return (
    !policy ||
    (target?.hostname === `${actor}.${policy.zone}` &&
      target.worker === policy.workerPrefix + actor)
  )
}

export async function verifyDevelopmentDomain(route: Route, read: Read = metadata) {
  const { project, actor, worker, hostname } = route
  const policy = config.personalDomains.find((item) => item.project === project)
  if (!policy) return
  const failed = new ReviewUnavailable(
    'Cannot verify the private Worker domain. Check Cloudflare project metadata and hostname assignment.',
  )
  if (!matchesDevelopmentTarget(project, actor, route)) throw failed

  const fetchPage = async (path: string) => {
    try {
      return JSON.parse(await read(project, path))
    } catch {
      // Provider and subprocess errors may contain sensitive diagnostics.
      throw failed
    }
  }
  const page = async (path: string, expected: number) => {
    const data = await fetchPage(path)
    const info = data?.result_info
    const rows = data?.result
    if (
      data?.success !== true ||
      !Array.isArray(rows) ||
      !rows.length ||
      info?.page !== expected ||
      info.count !== rows.length ||
      !Number.isSafeInteger(info.total_count) ||
      info.total_count < rows.length ||
      info.cursor
    )
      throw failed
    return { rows, total: info.total_count as number, pages: info.total_pages }
  }

  const zones = await page(`/zones?name=${encodeURIComponent(policy.zone)}`, 1)
  const zone = zones.rows[0]
  const account = zone?.account?.id
  const id = /^[a-f0-9]{32}$/
  if (
    zones.total !== 1 ||
    (zones.pages !== undefined && zones.pages !== 1) ||
    zone?.name !== policy.zone ||
    zone.status !== 'active' ||
    !id.test(zone.id) ||
    !id.test(account)
  )
    throw failed

  const path = `/accounts/${account}/workers/domains?per_page=100&page=`
  const ids = new Set<string>()
  let total: number | undefined
  let matched = false
  for (let number = 1; ; number++) {
    const current = await page(path + number, number)
    total ??= current.total
    if (current.total !== total || ids.size + current.rows.length > total) throw failed
    for (const row of current.rows) {
      if (
        typeof row?.id !== 'string' ||
        !row.id ||
        ids.has(row.id) ||
        typeof row.hostname !== 'string' ||
        typeof row.service !== 'string'
      )
        throw failed
      ids.add(row.id)
      if (row.service !== worker && row.hostname.toLowerCase() !== hostname) continue
      if (
        matched ||
        row.hostname !== hostname ||
        row.service !== worker ||
        row.zone_id !== zone.id ||
        row.enabled !== true ||
        row.previews_enabled !== false ||
        row.environment !== 'production'
      )
        throw failed
      matched = true
    }
    if (
      current.pages !== undefined &&
      (!Number.isSafeInteger(current.pages) ||
        current.pages < number ||
        (current.pages === number) !== (ids.size === total))
    )
      throw failed
    if (ids.size === total) break
  }
  if (!matched) throw failed
}

import type { AssetKind, StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import type { Project } from '@aico/tasks'
import type { MachinesService } from './machines'
import { identityOf } from './service-identity'
import { siteId } from './site-monitoring'
import { backupInventory, dataCoverage } from './status-inventory-backups'
import { assetLabel, stateDetail, statusAssetState } from './status-inventory-evidence'
import { machineInventory, readHostSteward } from './status-inventory-hosts'
import { isProjectRecoveryCheck } from './status-recovery'

interface InventorySources {
  machine: string
  projects: () => readonly Project[]
  guests: () => ReturnType<MachinesService['guests']>
  running?: () => readonly string[]
  env?: NodeJS.ProcessEnv
  now?: () => number
}

const HARDWARE =
  /\/check-(workstation|storage|perf|pve|ecc|thermal|disk-tests|memory|guests|assets)$/
const HARDWARE_JOB = /\/job-(nvme-|scrub-|space-guard$)/

function groupOf(row: ShownRow): [AssetKind, string] | undefined {
  if (row.kind === 'service') return ['service', 'Services']
  if (row.kind === 'backup') return ['backup', 'Backups']
  if (row.kind === 'repo') return ['repository', 'Repositories']
  if (row.kind === 'vm') return ['machine', 'Machines']
  if (row.kind === 'link') return ['link', 'Connectivity']
  if ((row.kind === 'check' && HARDWARE.test(row.id)) || row.guard || HARDWARE_JOB.test(row.id))
    return ['check', 'Hardware']
  if (row.kind === 'job') return ['check', 'Jobs']
  if (row.kind === 'check' && row.id.startsWith(`${row.machine}/check-`)) return ['check', 'Checks']
}

function fromRow(
  row: ShownRow,
  kind: AssetKind,
  group: string,
  running: ReadonlySet<string>,
  machineId?: string,
): StatusAsset {
  const state = statusAssetState(row, running)
  return {
    id: `status:${row.id}`,
    label: assetLabel(row.what, `${group} report`),
    kind,
    group,
    project: row.project,
    source: 'Status',
    state,
    detail: stateDetail[state],
    reportedAt: row.last_run ?? (state === 'pending' ? undefined : row.updated_at),
    expected: state !== 'off' ? row.next_run : undefined,
    dependsOn: machineId ? [machineId] : undefined,
    lastFailure: row.state === 'failed' ? (row.last_run ?? row.updated_at) : undefined,
  }
}

function read<T>(source: () => T): T | undefined {
  try {
    return source()
  } catch {
    return undefined
  }
}

/** Called only for the owner audience. All sources are declarations, local receipts or cached reports. */
export async function discoverInventory(
  rows: readonly ShownRow[],
  { machine, projects, guests, running, env = process.env, now = Date.now }: InventorySources,
): Promise<StatusAsset[]> {
  const steward = await readHostSteward(env)
  const registered = read(projects) ?? []
  const byProject = new Map(registered.map((project) => [project.id, project]))
  const current = new Set(running ? read(running) : undefined)
  const topology = machineInventory(steward, read(guests), rows, registered, machine)
  const getMachine = (name: string) => topology.assets.get(topology.aliases.get(name) ?? '')
  const backups = backupInventory(
    rows,
    machine,
    getMachine,
    current,
    env,
    now(),
    steward.remoteDrive,
  )
  const assets = new Map([...topology.assets, ...backups.assets])
  const repositories = new Map<string, StatusAsset[]>()
  const deploymentReports = new Map<string, StatusAsset>()

  for (const row of rows) {
    if (
      backups.handledRows.has(row.id) ||
      siteId(row) ||
      row.id.startsWith('site:') ||
      isProjectRecoveryCheck(row)
    )
      continue
    const type = groupOf(row)
    if (!type) continue
    const host = getMachine(row.machine)
    const asset = fromRow(row, ...type, current, host?.id)
    if (row.project && byProject.has(row.project) && row.kind === 'repo') {
      const prior = repositories.get(row.project) ?? []
      repositories.set(row.project, [...prior, asset])
    } else if (row.project && byProject.has(row.project) && row.id === `deploy:${row.project}`) {
      deploymentReports.set(row.project, asset)
    } else assets.set(asset.id, asset)
  }

  for (const project of registered) {
    const name = assetLabel(project.name, project.id)
    const identity = read(() => identityOf(project))
    const repo = repositories.get(project.id)
    if (project.root_path || repo?.length) {
      const latest = repo?.sort((a, b) => (b.reportedAt ?? '').localeCompare(a.reportedAt ?? ''))
      const issue =
        latest?.find((report) => report.state === 'failed') ??
        latest?.find((report) => report.state === 'warn' || report.state === 'late')
      const report = issue ?? latest?.[0]
      const id = `repository:${project.id}`
      assets.set(id, {
        ...report,
        id,
        label: `${name} repository`,
        kind: 'repository',
        group: 'Repositories',
        project: project.id,
        source: report ? 'Repository Status report' : 'Project registry',
        state: report?.state ?? 'unknown',
        detail: report?.detail ?? 'No repository health report is available.',
      })
    }
    const deploy = deploymentReports.get(project.id)
    const declaration = identity && !identity.invalid && !identity.retired ? identity : undefined
    const placements = [
      ...new Set(
        [
          ...(deploy?.dependsOn ?? []),
          ...project.runtime.map((place) =>
            place.id ? topology.vmids.get(place.id) : getMachine(place.machine ?? machine)?.id,
          ),
          ...(declaration?.guestId ? [topology.vmids.get(declaration.guestId)] : []),
        ].filter((id): id is string => !!id),
      ),
    ]
    if (
      deploy ||
      project.runtime.length ||
      declaration?.declarations.length ||
      project.environments?.length ||
      project.public_url
    ) {
      const id = `status:deploy:${project.id}`
      assets.set(id, {
        ...deploy,
        id,
        label: `${name} deployment`,
        kind: 'service',
        group: 'Deployments',
        project: project.id,
        source: deploy ? 'Deployment Status report' : 'Project registry',
        state: deploy?.state ?? 'unknown',
        detail: deploy?.detail ?? 'Deployment declared. No deployment result has been reported.',
        dependsOn: placements.length ? placements : undefined,
      })
    }
  }
  for (const asset of dataCoverage(steward.declared, backups.bySource)) assets.set(asset.id, asset)
  return [...assets.values()]
}

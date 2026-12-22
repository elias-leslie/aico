import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AssetState, RecoveryStep, StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import {
  defaultRecoveryRoot,
  type RecoveryCheck,
  recoveryChecks,
  recoveryProject,
  recoveryRoutes,
} from './status-recovery-config'

type Audience = 'owner' | 'project'
type Evidence = NonNullable<NonNullable<StatusAsset['recovery']>['evidence']>[number]
type Reading = { state: AssetState; at?: string; passedAt?: string; failedAt?: string }

const checkIds = Object.keys(recoveryChecks) as RecoveryCheck[]
const rowIds = new Map(checkIds.map((check) => [`jobs/${recoveryProject}-${check}`, check]))

export function isProjectRecoveryCheck(row: ShownRow): boolean {
  return row.project === recoveryProject && row.kind === 'job' && rowIds.has(row.id)
}

const stateDetail: Record<AssetState, string> = {
  ok: 'Check passed',
  failed: 'Latest check failed',
  warn: 'Latest check needs attention',
  off: 'Check is offline',
  late: 'Check is overdue',
  pending: 'Waiting for a report',
  unknown: 'Current report unavailable',
  running: 'Check is in progress',
  uncovered: 'Evidence is missing',
}

function iso(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

async function readRecord(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return object(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    return undefined
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readCheck(row: ShownRow | undefined, running: Set<string>): Reading {
  if (!row) return { state: 'pending' }
  const at = iso(row.last_run)
  // These routines sometimes exit successfully without taking or testing a copy.
  const skipped =
    row.meaning ===
      'Recovery disk is offline. Existing copies retained, no new verification claimed.' ||
    row.meaning === 'SeeYouSunday coverage offline'
  const retrying = row.shown === 'failed' && row.meaning.startsWith('Retrying. Last run failed: ')
  const waiting =
    (row.shown === 'unknown' && row.unknown_why === 'back') || (row.shown === 'ok' && !at)
  let state: AssetState = row.shown
  if (running.has(row.id) || retrying) state = 'running'
  else if (row.shown === 'off' || (row.shown === 'ok' && skipped)) state = 'off'
  else if (waiting) state = 'pending'
  return {
    state,
    at,
    passedAt: row.state === 'ok' && !skipped ? at : undefined,
    failedAt: row.state === 'failed' ? at : undefined,
  }
}

function asset(
  id: string,
  label: string,
  kind: StatusAsset['kind'],
  reading: Reading,
  check?: RecoveryCheck,
): StatusAsset {
  return {
    id: `${recoveryProject}/${id}`,
    label,
    kind,
    project: recoveryProject,
    group: 'SeeYouSunday',
    source: check ? 'Project routine' : 'Recovery inventory',
    state: reading.state,
    detail: stateDetail[reading.state],
    reportedAt: reading.at,
    lastFailure: reading.failedAt,
    expected: check && recoveryChecks[check].expected,
  }
}

function evidence(label: string, reading: Reading, passed: string): Evidence[] {
  const current = {
    label: reading.state === 'ok' ? passed : `${label} · ${stateDetail[reading.state]}`,
    state: reading.state,
    at: reading.at,
  }
  return reading.passedAt && reading.state !== 'ok'
    ? [current, { label: `${passed} earlier`, state: 'ok', at: reading.passedAt }]
    : [current]
}

const coverageGaps: Readonly<Record<string, string>> = {
  'uncovered-ignored-inputs': 'Ignored project inputs need coverage',
  'uncovered-guest-inputs': 'Ignored workspace inputs need coverage',
  'database-needs-checkpoint': 'An additional database needs a checkpoint',
  'uncovered-worker-storage': 'Additional Worker storage needs coverage',
  'uncovered-worker-d1-binding': 'Additional Worker database binding needs coverage',
  'uncovered-d1-database': 'An additional database needs coverage',
  'uncovered-r2-storage': 'Additional object storage needs coverage',
  'missing-online-workspace': 'A connected workspace needs a verified receipt',
}

function uncovered(row: ShownRow | undefined): Evidence[] {
  const line = /(?:^|: )SeeYouSunday coverage attention ([a-z0-9-]+(?: [a-z0-9-]+)*)$/.exec(
    row?.meaning ?? '',
  )?.[1]
  const codes = new Set(line?.split(' '))
  return Object.entries(coverageGaps)
    .filter(([code]) => codes.has(code))
    .map(([, label]) => ({ label, state: 'uncovered', at: iso(row?.last_run) }))
}

function pointTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const point = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{6})Z$/.exec(value)
  if (!point) return undefined
  return iso(`${point[1]}-${point[2]}-${point[3]}T${point[4]}:${point[5]}:${point[6]}.${point[7]}Z`)
}

async function workspaceEvidence(
  root: string,
  audience: Audience,
  allowed: ReadonlySet<string>,
  machinesOff: ReadonlySet<string>,
) {
  if (audience === 'project' && !allowed.size) return undefined
  const directory = join(root, 'workspaces')
  const devices = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const receipts = await Promise.all(
    devices
      .filter((d) => d.isDirectory() && (audience === 'owner' || allowed.has(d.name)))
      .map(async ({ name }) => {
        const receipt = await readRecord(join(directory, name, 'latest.json'))
        const checkouts = Object.keys(object(receipt?.checkouts) ?? {}).length
        const captured = pointTime(receipt?.captured)
        const verified = iso(receipt?.verified)
        if (
          receipt?.version !== 1 ||
          receipt.device !== name ||
          !checkouts ||
          !captured ||
          !verified ||
          verified < captured
        )
          return undefined
        return { name, checkouts, captured, verified, off: machinesOff.has(name) }
      }),
  )
  const points = receipts.filter((r) => r !== undefined)
  const captured = points
    .map((point) => point.captured)
    .sort()
    .at(-1)
  const verified = points
    .map((point) => point.verified)
    .sort()
    .at(-1)
  const evidence: Evidence[] = []
  for (const off of [false, true]) {
    const group = points.filter((point) => point.off === off)
    const checkouts = group.reduce((sum, point) => sum + point.checkouts, 0)
    if (!checkouts) continue
    evidence.push({
      label: `${checkouts} ${off ? 'previously ' : ''}restored checkout${checkouts === 1 ? '' : 's'}`,
      state: 'ok',
      at: group
        .map((point) => point.verified)
        .sort()
        .at(-1),
    })
  }
  if (audience === 'owner') {
    for (const point of points) {
      if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(point.name)) continue
      evidence.push({
        label: `${point.name} · ${point.checkouts} checkout${point.checkouts === 1 ? '' : 's'} verified`,
        state: point.off ? 'off' : 'ok',
        at: point.verified,
      })
    }
  }
  if (!verified) {
    const off = audience === 'project' && [...allowed].every((name) => machinesOff.has(name))
    evidence.push({
      label: 'Workspace restore receipt unavailable',
      state: off ? 'off' : 'pending',
    })
  }
  return {
    captured,
    verified,
    evidence,
  }
}

function retention(target: 'native' | 'drive', metrics: Record<string, unknown> | undefined) {
  const points = count(metrics?.[`${target}Retained`])
  return points === undefined
    ? 'No verified retention preview'
    : `${points} retained point${points === 1 ? '' : 's'} at the last verified retention preview`
}

/** Reads project-local receipts and allows only fixed copy, states, times and aggregate counts out. */
export async function projectRecovery(
  project: string,
  rows: readonly ShownRow[],
  audience: Audience,
  active: readonly string[] = [],
  allowedHosts: readonly string[] = [],
): Promise<StatusAsset[]> {
  if (project !== recoveryProject) return []
  const running = new Set(active)
  const jobs = new Map<RecoveryCheck, ShownRow>()
  for (const row of rows) {
    const check = rowIds.get(row.id)
    if (check && isProjectRecoveryCheck(row)) jobs.set(check, row)
  }
  if (!jobs.size && !rows.some((row) => row.project === recoveryProject)) return []
  const reading = (check: RecoveryCheck) => readCheck(jobs.get(check), running)
  const root = process.env.AICO_STATUS_SEEYOUSUNDAY_RECOVERY_ROOT?.trim() || defaultRecoveryRoot
  const [report, workspace] = await Promise.all([
    readRecord(join(root, 'coverage.json')),
    workspaceEvidence(
      root,
      audience,
      new Set(allowedHosts),
      new Set(rows.filter((r) => r.kind === 'machine' && r.shown === 'off').map((r) => r.machine)),
    ),
  ])
  // An audit only replaces this receipt when healthy. Its time stays attached to those results.
  const auditAt =
    report?.state === 'ok' && Array.isArray(report.gaps) && !report.gaps.length
      ? iso(report.captured)
      : undefined
  const metrics = auditAt ? object(report?.metrics) : undefined
  const disk = reading('disk-checkpoint')
  const drive = reading('drive-proof')
  const auditCheck = reading('coverage')
  const receiptMissing =
    auditCheck.state === 'ok' && (!auditAt || (auditCheck.at && auditAt < auditCheck.at))
  const audit: Reading = receiptMissing
    ? { ...auditCheck, state: 'unknown', passedAt: undefined }
    : auditCheck
  const diskStep: RecoveryStep = { label: 'T7 disk', state: disk.state, at: disk.at }
  const driveStep: RecoveryStep = drive.passedAt
    ? { label: 'Drive', state: drive.state, at: drive.passedAt, earlier: true }
    : { label: 'Drive', state: drive.state, at: drive.at }
  const diskId = `${recoveryProject}/disk`
  const driveId = `${recoveryProject}/drive`

  const paths = recoveryRoutes
    .filter((route) => audience === 'owner' || !route.owner)
    .map((route) => {
      const report = reading(route.check)
      const isWorkspace = route.id === 'workspaces'
      const steps = route.path.map<RecoveryStep>((label, index) =>
        index === route.path.length - 1 ? { label, state: report.state, at: report.at } : { label },
      )
      if (route.diskAndDrive) steps.push(diskStep, driveStep)
      return {
        ...asset(route.id, route.label, route.kind, report, route.check),
        detail: report.state === 'ok' ? route.evidence : stateDetail[report.state],
        ...(route.diskAndDrive ? { dependsOn: [diskId, driveId] } : {}),
        lastCapture: isWorkspace ? workspace?.captured : undefined,
        lastRestore: isWorkspace
          ? workspace?.verified
          : route.restored
            ? report.passedAt
            : undefined,
        retention:
          route.id === 'forms' ? 'Backblaze form copies have separate retention' : undefined,
        recovery: {
          description: route.description,
          path: { label: route.route[0], description: route.route[1] },
          steps,
          evidence: [
            ...evidence(route.label, report, route.evidence),
            ...(isWorkspace ? (workspace?.evidence ?? []) : []),
          ],
        },
      } satisfies StatusAsset
    })

  return [
    ...paths,
    {
      ...asset('disk', 'Shared disk checkpoint', 'backup', disk, 'disk-checkpoint'),
      detail: disk.state === 'ok' ? 'Project checkpoint passed' : stateDetail[disk.state],
      retention: retention('native', metrics),
      recovery: {
        summary: true,
        description:
          'The shared disk checkpoint checks that required project captures are on disk. Individual files and later changes have their own evidence.',
        steps: [{ label: 'Office copy' }, { label: 'T7 disk', state: disk.state, at: disk.at }],
        evidence: evidence('Disk checkpoint', disk, 'Disk checkpoint passed'),
      },
    },
    {
      ...asset('drive', 'Offsite workspace copy', 'backup', drive, 'drive-proof'),
      detail:
        drive.state === 'ok' ? 'Restore matched an earlier disk copy' : stateDetail[drive.state],
      lastRestore: drive.passedAt,
      dependsOn: [diskId],
      retention: retention('drive', metrics),
      recovery: {
        summary: true,
        description:
          'The Drive restore test compares Drive with the disk copy it used. Later changes await a separate comparison.',
        steps: [diskStep, driveStep],
        evidence: evidence('Drive restore', drive, 'Drive restore matched an earlier disk copy'),
      },
    },
    {
      ...asset('recovery-access', 'Independent recovery access', 'backup', { state: 'uncovered' }),
      detail: 'Access unconfirmed',
      recovery: {
        summary: true,
        description: 'Independent access to the project recovery account still needs confirmation.',
        steps: [{ label: 'Project leads' }, { label: 'Recovery account', state: 'uncovered' }],
      },
    },
    {
      ...asset('coverage', 'Coverage and retention', 'backup', audit, 'coverage'),
      recovery: {
        summary: true,
        description: 'The daily audit checks recovery inventories and previews retained points.',
        steps: [],
        evidence: [
          ...(receiptMissing
            ? [{ label: 'Verified audit receipt unavailable', state: 'unknown' as const }]
            : evidence('Coverage audit', audit, 'Coverage audit passed')),
          ...uncovered(jobs.get('coverage')),
          ...(auditAt
            ? [{ label: 'Last verified retention preview', state: 'ok' as const, at: auditAt }]
            : []),
        ],
      },
    },
    ...checkIds.flatMap((check) => {
      const spec: { label: string; owner?: true } = recoveryChecks[check]
      return jobs.has(check) && (audience === 'owner' || !spec.owner)
        ? [asset(`check/${check}`, spec.label, 'check', reading(check), check)]
        : []
    }),
  ]
}

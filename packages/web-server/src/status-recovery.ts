import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { AssetState, RecoveryStep, StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import {
  type RecoveryCheck,
  recoveryChecks,
  recoveryProject,
  recoveryRoutes,
} from './status-recovery-config'

type Audience = 'owner' | 'project'
type Evidence = NonNullable<NonNullable<StatusAsset['recovery']>['evidence']>[number]

import {
  checkIds,
  iso,
  object,
  type Reading,
  readRecord,
  recoveryEvidence,
} from './status-recovery-evidence'

export { isProjectRecoveryCheck } from './status-recovery-evidence'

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

const driveGenerationGaps: Readonly<Record<string, string>> = {
  'drive-generation-not-verified': 'Latest Drive generation needs verification',
  'drive-generation-evidence-unavailable': 'Latest Drive generation evidence unavailable',
}

const coverageGaps: Readonly<Record<string, string>> = {
  ...driveGenerationGaps,
  'uncovered-ignored-inputs': 'Ignored project inputs need coverage',
  'uncovered-guest-inputs': 'Ignored workspace inputs need coverage',
  'recovery-recipient-mismatch': 'Backup encryption recipients need verification',
  'database-needs-checkpoint': 'An additional database needs a checkpoint',
  'uncovered-worker-storage': 'Additional Worker storage needs coverage',
  'uncovered-worker-d1-binding': 'Additional Worker database binding needs coverage',
  'uncovered-d1-database': 'An additional database needs coverage',
  'uncovered-r2-storage': 'Additional object storage needs coverage',
  'worker-inventory-changed': 'The Worker inventory changed',
  'unrecognized-d1-identifier': 'A database identity needs verification',
  'seeyousunday-production-d1-not-verified': 'Production backup job needs verification',
  'production-export-mismatch': 'Production backup and receipt differ',
  'production-evidence-unavailable': 'Production backup evidence unavailable',
  'seeyousunday-d1-not-verified': 'Shared database backup job needs verification',
  'review-master-inventory-incomplete': 'Review database selection needs verification',
  'review-master-export-stale': 'Review master backup is overdue',
  'review-master-export-mismatch': 'Review master backup and receipt differ',
  'review-master-evidence-unavailable': 'Review master backup evidence is missing',
  'review-master-invalid-schema': 'Review master schema needs verification',
  'review-master-stage-mismatch': 'Review master and prepared release differ',
  'development-inventory-incomplete': 'Development database inventory is incomplete',
  'development-source-missing': 'Development source is missing from the archive',
  'development-route-worker-missing': 'A development site has no matching Worker',
  'development-directory-route-shadowed': 'Another route conflicts with a development directory',
  'development-hunt-export-stale': 'Hunt’s original accounts backup is overdue',
  'development-hunt-export-mismatch': 'Hunt’s original accounts backup and receipt differ',
  'development-hunt-evidence-unavailable': 'Hunt’s original accounts backup evidence is missing',
  'development-hunt-invalid-schema': 'Hunt’s original accounts schema needs verification',
  'development-hunt-master-export-stale': 'Hunt’s master backup is overdue',
  'development-hunt-master-export-mismatch': 'Hunt’s master backup and receipt differ',
  'development-hunt-master-evidence-unavailable': 'Hunt’s master backup evidence is missing',
  'development-hunt-master-invalid-schema': 'Hunt’s master schema needs verification',
  'development-hunt-migration-export-stale': 'Hunt’s migration backup is overdue',
  'development-hunt-migration-export-mismatch': 'Hunt’s migration backup and receipt differ',
  'development-hunt-migration-evidence-unavailable': 'Hunt’s migration backup evidence is missing',
  'development-hunt-migration-invalid-schema': 'Hunt’s migration schema needs verification',
  'native-retention-shortened': 'Disk retention is below the project minimum',
  'drive-retention-shortened': 'Drive retention is below the project minimum',
  'native-retention-preview-shortened': 'The proposed disk retention is below the project target',
  'drive-retention-preview-shortened': 'The proposed Drive retention is below the project target',
  'native-retention-evidence-unavailable': 'Disk retention settings need verification',
  'drive-retention-evidence-unavailable': 'Drive retention settings need verification',
  'missing-online-workspace': 'A connected workspace needs a verified receipt',
}

function uncovered(row: ShownRow | undefined, labels = coverageGaps): Evidence[] {
  const line = /(?:^|: )SeeYouSunday coverage attention ([a-z0-9-]+(?: [a-z0-9-]+)*)$/.exec(
    row?.meaning ?? '',
  )?.[1]
  const codes = new Set(line?.split(' '))
  return Object.entries(labels)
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

function retention(points: number | undefined, state: unknown, at?: string) {
  if (points === undefined) return 'No verified retention preview'
  const preview = `The ${at?.slice(0, 10) ?? 'last'} preview would keep ${points} restore point${points === 1 ? '' : 's'}.`
  if (state === 'pending-capacity')
    return preview + ' The current policy stays in place pending a capacity check.'
  if (state === 'met') return preview + ' The current policy meets the target.'
  if (state === 'shortened') return preview + ' The current policy is below the project minimum.'
  if (state === 'proposal-shortened') return preview + ' The proposal is below the project target.'
  return preview + ' The current policy is unconfirmed.'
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
  const source = await recoveryEvidence(rows, active, true)
  if (!source) return []
  const { root, jobs, reading, elias, db, production, coverage, git, sites, development } = source
  const workspace = await workspaceEvidence(
    root,
    audience,
    new Set(allowedHosts),
    new Set(rows.filter((r) => r.kind === 'machine' && r.shown === 'off').map((r) => r.machine)),
  )
  // An audit only replaces this receipt when healthy. Its time stays attached to those results.
  const auditAt = coverage?.verifiedAt
  const disk = reading('disk-checkpoint')
  const driveCheck = reading('drive-proof')
  const coverageRow = jobs.get('coverage')
  const auditCheck = reading('coverage')
  // A newer successful rehearsal can supersede an audit finding about the earlier pair.
  const driveGaps =
    !driveCheck.at || !auditCheck.at || auditCheck.at >= driveCheck.at
      ? uncovered(coverageRow, driveGenerationGaps)
      : []
  const drive: Reading =
    driveCheck.state === 'ok' && driveGaps.length ? { ...driveCheck, state: 'warn' } : driveCheck
  const receiptMissing =
    auditCheck.state === 'ok' && (!auditAt || (auditCheck.at && auditAt < auditCheck.at))
  const productionPending = jobs.has('production-d1') && !coverage?.includesProduction
  const huntPending = development && !coverage?.includesHunt
  const migrationPending = development?.hasMigration && !coverage?.includesMigration
  const audit: Reading =
    receiptMissing ||
    (auditCheck.state === 'ok' &&
      (productionPending || huntPending || migrationPending || source.reviewCoveragePending))
      ? { ...auditCheck, state: 'unknown', passedAt: undefined }
      : auditCheck
  const diskStep: RecoveryStep = { label: 'T7 disk', state: disk.state, at: disk.at }
  const driveStep: RecoveryStep = drive.passedAt
    ? { label: 'Drive', state: drive.state, at: drive.passedAt, earlier: true }
    : { label: 'Drive', state: drive.state, at: drive.at }
  const diskId = `${recoveryProject}/disk`
  const driveId = `${recoveryProject}/drive`

  const captures: Record<string, string | undefined> = {
    workspaces: workspace?.captured,
    'directory-d1': elias?.capturedAt,
    'review-d1': db?.capturedAt,
    'production-d1': production?.capturedAt,
    'development-hunt': development?.original?.capturedAt,
    'development-hunt-master': development?.combined?.capturedAt,
    'development-hunt-migration': development?.migration?.capturedAt,
    source: git?.capturedAt,
    sites,
  }
  function databaseEvidence(copy: typeof db): Evidence[] {
    return copy
      ? [
          {
            label: `${copy.tables} table${copy.tables === 1 ? '' : 's'} in verified encrypted copy`,
            state: 'ok',
            at: copy.capturedAt,
          },
        ]
      : []
  }
  const hosted = source.hosted
  const productionEvidence = databaseEvidence(production)
  if (hosted) {
    productionEvidence.push({
      label:
        hosted.timerHealthy === true
          ? 'Automatic B2 backup verified'
          : hosted.timerHealthy === false
            ? 'Automatic B2 backup needs attention'
            : 'Automatic B2 check unavailable',
      state: hosted.timerHealthy === true ? 'ok' : hosted.state,
      at: hosted.lastAutomaticUtc ?? hosted.checkedAt,
    })
    if (hosted.lastVerifiedUtc)
      productionEvidence.push({
        label:
          hosted.trigger === 'workflow_dispatch'
            ? 'Manual B2 readback and search edition'
            : 'B2 readback and search edition',
        state: hosted.readbackVerified && hosted.editionVerified ? 'ok' : 'warn',
        at: hosted.lastVerifiedUtc,
      })
  }
  if (source.productionPair)
    productionEvidence.push({
      label: 'Staged production master · separate from the directory and search pair',
      state: reading('d1', 'production-master').state,
      at: source.staged?.capturedAt,
    })
  const receipts: Record<string, Evidence[]> = {
    workspaces: workspace?.evidence ?? [],
    'directory-d1': databaseEvidence(elias),
    'review-d1': databaseEvidence(db),
    'production-d1': productionEvidence,
    'development-hunt': databaseEvidence(development?.original),
    'development-hunt-master': databaseEvidence(development?.combined),
    'development-hunt-migration': databaseEvidence(development?.migration),
    source: git
      ? [
          {
            label: [
              git.changes + ' managed Review changes',
              ...(git.builds === undefined ? [] : [git.builds + ' builds']),
              git.unverified + ' unverified attempts',
            ].join(', '),
            state: git.unverified ? 'warn' : 'ok',
            at: git.capturedAt,
          },
        ]
      : [],
  }
  const paths = recoveryRoutes
    .filter((route) => audience === 'owner' || !route.owner)
    .filter((route) => development || !route.id.startsWith('development-'))
    .filter((route) => route.id !== 'development-hunt-migration' || development?.hasMigration)
    .map((route) => {
      const report =
        route.id === 'review-d1' ? source.reviewReading() : reading(route.check, route.id)
      const isWorkspace = route.id === 'workspaces'
      const steps = route.path.map<RecoveryStep>((label, index) =>
        index === route.path.length - 1 ? { label, state: report.state, at: report.at } : { label },
      )
      if (route.diskAndDrive) steps.push(diskStep, driveStep)
      return {
        ...asset(route.id, route.label, route.kind, report, route.check),
        detail: report.state === 'ok' ? route.evidence : stateDetail[report.state],
        ...(route.diskAndDrive ? { dependsOn: [diskId, driveId] } : {}),
        lastCapture: captures[route.id],
        lastRestore: isWorkspace
          ? workspace?.verified
          : route.restored
            ? report.passedAt
            : undefined,
        retention:
          route.id === 'forms'
            ? 'Legacy signup copies have separate Backblaze retention'
            : undefined,
        recovery: {
          description: route.description,
          path: { label: route.route[0], description: route.route[1] },
          steps,
          evidence: [
            ...evidence(route.label, report, route.evidence),
            ...(receipts[route.id] ?? []),
          ],
        },
      } satisfies StatusAsset
    })

  return [
    ...paths,
    {
      ...asset('disk', 'Shared disk checkpoint', 'backup', disk, 'disk-checkpoint'),
      detail: disk.state === 'ok' ? 'Project checkpoint passed' : stateDetail[disk.state],
      retention: retention(
        coverage?.retention?.nativeRetained,
        audit.state === 'ok' ? coverage?.retention?.nativeState : undefined,
        auditAt,
      ),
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
        drive.state === 'ok'
          ? 'Restore matched an earlier disk copy'
          : drive.state === 'warn' && driveGaps.length
            ? driveGaps[0].label
            : stateDetail[drive.state],
      lastRestore: drive.passedAt,
      dependsOn: [diskId],
      retention: retention(
        coverage?.retention?.driveRetained,
        audit.state === 'ok' ? coverage?.retention?.driveState : undefined,
        auditAt,
      ),
      recovery: {
        summary: true,
        description:
          'The Drive restore test compares Drive with the disk copy it used. Later changes await a separate comparison.',
        steps: [diskStep, driveStep],
        evidence: [
          ...evidence('Drive restore', drive, 'Drive restore matched an earlier disk copy'),
          ...driveGaps,
        ],
      },
    },
    {
      ...asset('recovery-access', 'Independent restore rehearsal', 'backup', {
        state: 'uncovered',
      }),
      detail: 'Independent restore unverified',
      recovery: {
        summary: true,
        description:
          'A project lead still needs to verify a restore using the project recovery account.',
        steps: [{ label: 'Project leads' }, { label: 'Independent restore', state: 'uncovered' }],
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
          ...uncovered(coverageRow),
          ...(source.reviewCoveragePending
            ? [{ label: 'Active Review coverage audit pending', state: 'pending' as const }]
            : []),
          ...(productionPending
            ? [{ label: 'Production coverage audit pending', state: 'pending' as const }]
            : []),
          ...(huntPending
            ? [{ label: 'Hunt development coverage audit pending', state: 'pending' as const }]
            : []),
          ...(migrationPending
            ? [{ label: 'Hunt migration coverage audit pending', state: 'pending' as const }]
            : []),
          ...(coverage?.retention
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

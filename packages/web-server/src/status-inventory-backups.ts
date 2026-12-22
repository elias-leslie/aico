import {
  type BackupConfig,
  type BackupEntry,
  type BackupState,
  config as backupConfig,
  driveSpec,
  emptyState,
  entries,
  localBackupCoverage,
  migrated,
  readBackupState,
} from '@aico/ops'
import { BACKUP_TARGET_NAMES, type BackupTargetId } from '@aico/shared/backup-targets'
import type { AssetState, StatusAsset } from '@aico/shared/status-assets'
import type { ShownRow } from '@aico/status'
import { assetLabel, stateDetail, statusAssetState } from './status-inventory-evidence'
import type { DeclaredAsset } from './status-inventory-hosts'

const COPY = /^(native|drive|append|external)\/(\.?[a-z0-9][a-z0-9._-]*)$/
const sourceById = new Map(migrated.sources.map((source) => [source.id, source]))

interface CopyReport {
  machine: string
  source: string
  target: BackupTargetId
  row?: ShownRow
  entry?: BackupEntry
  retained?: boolean
}

const copyId = ({ machine, target, source }: CopyReport) => `backup:${machine}/${target}/${source}`

function retention(cfg: BackupConfig | undefined, target: BackupTargetId, retained: boolean) {
  if (!cfg || retained) return
  if (target === 'drive') {
    if (!driveSpec(cfg).pruneQualified) return 'Automatic retention paused'
    const { daily, weekly, monthly } = cfg.retention.drive
    return `${daily} daily, ${weekly} weekly, ${monthly} monthly`
  }
  if (target === 'native') {
    const minimum = cfg.retention.btrbk.includes('target_preserve_min latest')
    const days = cfg.retention.btrbk
      .map((rule) => /^target_preserve (\d+)d$/.exec(rule)?.[1])
      .find(Boolean)
    if (minimum && days) return `Latest copy and ${days} days of history`
  }
}

function assetForCopy(
  copy: CopyReport,
  state: AssetState,
  machine: string | undefined,
  job: ShownRow | undefined,
  cfg: BackupConfig | undefined,
  verification: BackupState['runs']['verify'],
): StatusAsset {
  const { row, entry, target, source, retained } = copy
  const targetName = BACKUP_TARGET_NAMES[target]
  const capture = [entry?.dataAt, row?.last_run].filter(Boolean).sort().at(-1) ?? undefined
  const detail = retained
    ? 'A copy remains in its former repository.'
    : state === 'ok'
      ? 'A current backup copy was reported.'
      : state === 'off' && capture
        ? 'Backup paused. The last captured copy is shown.'
        : state === 'late'
          ? 'The last copy or scheduled backup is overdue.'
          : stateDetail[state]
  const captureLabel = capture ? 'Copy captured' : 'Capture pending'
  const expected = state !== 'off' ? (row?.next_run ?? job?.next_run) : undefined
  return {
    id: copyId(copy),
    kind: 'backup',
    label: assetLabel(row?.what, `${assetLabel(entry?.name, source)} · ${targetName}`),
    project: row?.project ?? entry?.project,
    group: 'Backups',
    source: retained
      ? 'Retained backup receipt'
      : row && !entry
        ? 'Backup Status report'
        : 'Backup plan and receipts',
    state,
    detail,
    reportedAt: row?.updated_at ?? capture,
    expected,
    lastCapture: capture,
    lastFailure: state === 'failed' ? row?.updated_at : undefined,
    retention: retention(cfg, target, retained === true),
    dependsOn: machine ? [machine] : undefined,
    backup: { destination: targetName, ...(retained && { retained: true }) },
    recovery: {
      description: 'Backup capture evidence',
      steps: [
        {
          label: captureLabel,
          state: capture ? 'ok' : state,
          at: capture,
          earlier: !!capture && (state === 'failed' || state === 'late'),
        },
        { label: targetName, state },
      ],
      evidence: verification?.finished
        ? [
            {
              label: 'Drive repository read-back check',
              state: verification.ok ? 'ok' : 'failed',
              at: verification.finished,
            },
          ]
        : undefined,
    },
  }
}

function copyState(
  copy: CopyReport,
  running: ReadonlySet<string>,
  ownerOff: boolean,
  local: boolean,
  saved: BackupState | undefined,
  now: number,
): AssetState {
  const { row, entry, target, retained } = copy
  if (
    retained ||
    ownerOff ||
    row?.shown === 'off' ||
    (local && target === 'native' && saved?.runs.native?.unpluggedAt)
  )
    return 'off'
  if (row && running.has(row.id)) return 'running'
  if (row?.shown === 'unknown') return 'unknown'
  const newerCopy = entry?.dataAt && row && entry.dataAt > row.updated_at
  const reported = newerCopy
    ? entry?.state
    : (row?.shown ?? (local && saved ? entry?.state : undefined))
  if (reported === 'warn') {
    const captured = newerCopy ? entry?.dataAt : (row?.last_run ?? entry?.dataAt)
    if (!captured) return 'pending'
    if (entry?.limitHours && now - Date.parse(captured) > entry.limitHours * 3_600_000)
      return 'late'
  }
  return reported ?? 'unknown'
}

type LookupMachine = (name: string) => StatusAsset | undefined

export function backupInventory(
  rows: readonly ShownRow[],
  machine: string,
  getMachine: LookupMachine,
  running: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  now: number,
  remoteDrive: readonly Record<string, unknown>[],
) {
  const copies = new Map<string, CopyReport>()
  const jobs = new Map(rows.filter((row) => row.kind === 'job').map((row) => [row.id, row]))
  const handledRows = new Set<string>()
  const configs = new Map<string, BackupConfig>()
  let saved: BackupState | undefined
  for (const row of rows) {
    if (row.kind !== 'backup') continue
    const prefix = `${row.machine}/backup/`
    const match = row.id.startsWith(prefix) && COPY.exec(row.id.slice(prefix.length))
    if (!match) continue
    const copy = { machine: row.machine, target: match[1] as BackupTargetId, source: match[2], row }
    copies.set(copyId(copy), copy)
    handledRows.add(row.id)
  }

  // Status supplies the observed reports from other owners. Their local plans tell us what is
  // expected even before the first report arrives. No backup listing command or peer probe runs.
  try {
    const local = backupConfig({ ...env, AICO_BACKUP_MACHINE: machine })
    try {
      saved = readBackupState(local)
    } catch {
      // An unreadable receipt must not hide the plan or an independently published report.
    }
    for (const owner of new Set([machine, local.workstation, ...Object.keys(local.driveClients)])) {
      const cfg = { ...local, drive: local.driveClients[owner as keyof typeof local.driveClients] }
      const receipts = (owner === machine && saved) || emptyState()
      configs.set(owner, cfg)
      for (const entry of entries(receipts, cfg, owner, now)) {
        const copy = { machine: owner, target: entry.target, source: entry.source, entry }
        if (!COPY.test(entry.id)) continue
        const key = copyId(copy)
        const row = copies.get(key)?.row
        const inactive = sourceById.get(entry.source)?.enabled === false
        if (inactive && !row && !entry.dataAt) continue
        copies.set(key, { ...copy, row, retained: inactive && !row })
      }
      if (owner === machine && saved)
        for (const entry of localBackupCoverage(saved, cfg, owner, now).retained) {
          const copy = {
            machine: owner,
            target: entry.target,
            source: entry.source,
            entry,
            retained: true,
          }
          if (COPY.test(entry.id) && !copies.has(copyId(copy))) copies.set(copyId(copy), copy)
        }
    }
  } catch {
    // An invalid local configuration leaves existing reports usable.
  }
  // The native backup check already reads every Drive owner. Only join a
  // sanitized observation to its declared owner and never revive a stale one.
  const check = rows.find((row) => row.id === machine + '/check-backups')
  const remote = new Map<string, { state: AssetState; at?: string }>()
  if (check && !['off', 'late', 'unknown'].includes(check.shown)) {
    for (const { machine: peer, source, state, captured } of remoteDrive) {
      if (
        typeof peer !== 'string' ||
        typeof source !== 'string' ||
        peer === machine ||
        (state !== 'ok' &&
          state !== 'off' &&
          state !== 'failed' &&
          state !== 'warn' &&
          state !== 'unknown')
      )
        continue
      const at =
        typeof captured === 'number' && captured > 0 && captured * 1000 <= now
          ? new Date(captured * 1000).toISOString()
          : undefined
      remote.set(copyId({ machine: peer, source, target: 'drive' }), {
        state: state === 'ok' && !at ? 'unknown' : state,
        at,
      })
    }
  }
  const assets = new Map<string, StatusAsset>()
  const bySource = new Map<string, StatusAsset[]>()
  for (const copy of copies.values()) {
    const host = getMachine(copy.machine)
    const cfg = configs.get(copy.machine)
    const job = jobs.get(
      `jobs/backups-${copy.target}${cfg && copy.machine !== cfg.workstation ? `-${copy.machine}` : ''}`,
    )
    const local = copy.machine === machine
    const observed = remote.get(copyId(copy))
    const newer =
      observed &&
      check &&
      !copy.retained &&
      copy.entry &&
      (!copy.row || check.updated_at > copy.row.updated_at)
    const state =
      newer && host?.state !== 'off'
        ? observed.state
        : copyState(copy, running, host?.state === 'off', local, saved, now)
    const verification = local && copy.target === 'drive' ? saved?.runs.verify : undefined
    const asset = assetForCopy(
      newer
        ? {
            ...copy,
            row: undefined,
            entry: { ...copy.entry!, dataAt: observed.at ?? null },
          }
        : copy,
      state,
      host?.id,
      job,
      cfg,
      verification,
    )
    if (newer) {
      asset.source = 'Fleet backup check'
      asset.reportedAt = check.updated_at
      if (state === 'failed') asset.lastFailure = check.updated_at
    }
    assets.set(asset.id, asset)
    if (!copy.retained) bySource.set(copy.source, [...(bySource.get(copy.source) ?? []), asset])
  }
  for (const row of rows) {
    if (row.kind !== 'backup' || row.id !== `${row.machine}/backup/restore-drill`) continue
    const state = statusAssetState(row, running)
    const host = getMachine(row.machine)
    const id = `status:${row.id}`
    handledRows.add(row.id)
    assets.set(id, {
      id,
      kind: 'check',
      label: 'Aico restore drill',
      group: 'Backups',
      project: row.project,
      source: 'Restore drill report',
      state,
      detail: row.state === 'ok' && row.last_run ? 'The restore drill passed.' : stateDetail[state],
      reportedAt: row.last_run,
      expected: state === 'off' ? undefined : row.next_run,
      lastRestore: row.state === 'ok' ? row.last_run : undefined,
      lastFailure: row.state === 'failed' ? row.last_run : undefined,
      dependsOn: host ? [host.id] : undefined,
    })
  }
  return { assets, bySource, handledRows }
}

export function dataCoverage(
  declared: readonly DeclaredAsset[],
  sources: ReadonlyMap<string, StatusAsset[]>,
): StatusAsset[] {
  return declared
    .filter((asset) => asset.holdsData && !asset.isBackup)
    .map((asset) => {
      const copies = asset.backupSources.flatMap((source) => sources.get(source) ?? [])
      const someAbsent = asset.backupSources.some((source) => !sources.has(source))
      const worst = (['failed', 'late', 'warn', 'unknown', 'pending', 'running'] as const).find(
        (state) => copies.some((copy) => copy.state === state),
      )
      const state = !asset.backupSources.length
        ? 'unknown'
        : someAbsent
          ? 'uncovered'
          : (worst ?? (copies.every((copy) => copy.state === 'off') ? 'off' : 'ok'))
      return {
        id: `data:${asset.id}`,
        kind: 'data',
        label: `${asset.id} data`,
        group: 'Data',
        source: 'host-steward backup coverage',
        state,
        detail: !asset.backupSources.length
          ? 'No backup sources linked in the host inventory. Check the individual backup plans.'
          : someAbsent
            ? 'A declared backup source has no inventory entry.'
            : state === 'ok'
              ? 'All declared backup sources have a current copy.'
              : stateDetail[state],
        lastCapture: copies
          .map((copy) => copy.lastCapture)
          .filter(Boolean)
          .sort()
          .at(-1),
        dependsOn: [`machine:${asset.id}`, ...copies.map((copy) => copy.id)],
      }
    })
}

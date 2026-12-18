// The live state records the newest capture only. Older receipts travel with the T7.
// Join them to the read-only subvolumes still present before offering a recovery.
import { basename, dirname, join, resolve } from 'node:path'
import type { BackupPoint } from './backup-plan'
import { checked, type Runtime } from './backup-runtime'

export async function checkNativeMount(rt: Runtime, path: string): Promise<void> {
  const { nativeDriveUuid, nativeTarget } = rt.cfg
  if (!nativeDriveUuid || !nativeTarget.startsWith('/') || resolve(nativeTarget) !== nativeTarget)
    throw new Error('No native backup drive is configured.')
  const mounts: {
    filesystems: { target: string; fstype: string; uuid: string; fsroot: string }[]
  } = JSON.parse(
    await checked(rt.run, [
      'sudo',
      '-n',
      'findmnt',
      '--json',
      '-T',
      path,
      '-o',
      'TARGET,FSTYPE,UUID,FSROOT',
    ]),
  )
  // The mount can include an autofs entry alongside the actual Btrfs filesystem.
  const disk = mounts.filesystems.at(-1)
  if (
    disk?.fstype !== 'btrfs' ||
    disk.uuid !== nativeDriveUuid ||
    disk.target !== dirname(nativeTarget) ||
    disk.fsroot !== '/'
  )
    throw new Error('Connect the configured T7 backup drive to read its snapshots.')
}

export async function nativeHistory(rt: Runtime, source: string): Promise<BackupPoint[]> {
  const { nativeTarget, nativeDriveUuid, nativeSources } = rt.cfg
  if (!nativeSources.includes(source)) return []
  await checkNativeMount(rt, nativeTarget)
  const [volumes, receipts] = await Promise.all([
    checked(rt.run, [
      'sudo',
      '-n',
      'btrfs',
      'subvolume',
      'list',
      '-R',
      '-r',
      '-o',
      '--',
      nativeTarget,
    ]),
    // Read compact metadata in a single batch instead of a privileged process per
    // capture. Skip links, nested mounts, unfinished runs and unrelated files.
    checked(rt.run, [
      'sudo',
      '-n',
      'find',
      '-P',
      join(dirname(nativeTarget), 'summitflow-host-recovery', 'captures'),
      '-xdev',
      '-mindepth',
      '2',
      '-maxdepth',
      '2',
      '-type',
      'f',
      '-name',
      'capture.json',
      '-exec',
      'jq',
      '-c',
      '--arg',
      'source',
      source,
      `select(.adapter == "summitflow-btrbk-v1" and .status == "completed" and .capture_complete == true)
        | {run_id, file: input_filename, target, target_filesystem_uuid, started_at,
           points: [.points[] | select(.source == $source)]}`,
      '{}',
      '+',
    ]),
  ])
  const present = new Map<string, string>()
  for (const row of volumes.split('\n')) {
    if (!row) continue
    const match = /^ID \d+ gen \d+ top level \d+ received_uuid (\S+) path (.+)$/.exec(row)
    if (!match) throw new Error('Could not verify the read-only T7 subvolume list.')
    const [, uuid, path] = match
    if (
      dirname(path) === basename(nativeTarget) &&
      /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(uuid)
    )
      present.set(join(nativeTarget, basename(path)), uuid)
  }
  const found = new Map<string, BackupPoint>()
  for (const line of receipts.split('\n')) {
    if (!line) continue
    const receipt = JSON.parse(line) as {
      run_id: string
      file: string
      target: string
      target_filesystem_uuid: string
      started_at: string
      points: BackupPoint[]
    }
    if (
      receipt.target !== nativeTarget ||
      receipt.target_filesystem_uuid !== nativeDriveUuid ||
      !/^\d{8}T\d{6}Z-[a-f\d]{8}$/.test(receipt.run_id) ||
      basename(dirname(receipt.file)) !== receipt.run_id ||
      receipt.points.length !== 1
    )
      continue
    const point = receipt.points[0]
    const dataAt = point.dataAt ?? receipt.started_at
    if (
      point.source !== source ||
      !point.source_uuid ||
      point.source_uuid !== point.received_uuid ||
      present.get(point.target) !== point.source_uuid ||
      typeof dataAt !== 'string' ||
      !Number.isFinite(Date.parse(dataAt))
    )
      continue
    found.set(point.target, { ...point, dataAt })
  }
  return [...found.values()].sort((a, b) => Date.parse(b.dataAt) - Date.parse(a.dataAt))
}

// What the owner calls each backup target, in Status rows, the Backups page and the CLI alike.

export const BACKUP_TARGET_NAMES = {
  native: 'T7',
  drive: 'Drive',
  append: 'CT 160',
  external: 'Owner backup',
} as const

export type BackupTargetId = keyof typeof BACKUP_TARGET_NAMES

/** The target's name, or the id itself for a target this list does not know. */
export function backupTargetName(target: string): string {
  return (BACKUP_TARGET_NAMES as Record<string, string>)[target] ?? target
}

/** Explicit project copies only. A synchronized record or a staged local export
 * does not imply that another machine can recover the project. */
export interface ProjectCopy {
  state: 'protected' | 'replicated' | 'pending' | 'failed' | 'local'
  capturedAt: number | null
  /** Snapshot time covered by a second copy. Its location may be unknown. */
  replicaAt?: number
  /** Completion time only on new receipts with separate replica coverage. */
  uploadedAt: number | null
  verifiedAt: number | null
  verifiedTarget?: 'local' | 'replica'
  checkedAt?: number
  intervalMinutes?: number
  targetMinutes?: number
  oldestPendingAt?: number
  pending: number
}

export interface ProjectHealth {
  project: string
  observedAt: number
  pending: number | null
  lastSyncAt: number | null
  lastPublishedAt: number | null
  lastReceivedAt: number | null
  backup: ProjectCopy | null
}

export interface MachineHealth<Release> {
  observedAt: number
  release: Release
  platform: 'mac' | 'lima' | 'windows' | 'wsl' | 'linux'
  agents: string[]
  skills: Record<string, number>
  toolkit: boolean
  projects: ProjectHealth[]
}

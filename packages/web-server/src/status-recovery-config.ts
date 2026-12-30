import type { StatusAsset } from '@aico/shared/status-assets'

export const recoveryProject = 'seeyousunday'
// SeeYouSunday coverage policy allows two missed 15-minute watcher intervals.
export const hostedReportMaxAgeMs = 2 * 15 * 60_000
export const defaultRecoveryRoot = '/srv/workspaces/backups/seeyousunday'

/** Display defaults for the registered routines documented in SeeYouSunday ops/backups.md. */
export const recoveryChecks = {
  workspaces: { label: 'Workspace restore check', expected: 'Every 5 minutes' },
  'git-recovery': { label: 'Git and installer recovery', expected: 'Every 15 minutes' },
  sites: { label: 'Hosting settings and sites', expected: 'Daily' },
  d1: { label: 'Shared database backups', expected: 'Hourly' },
  'review-d1': { label: 'Original Review database', expected: 'Hourly' },
  'production-d1': { label: 'Production database', expected: 'Hourly' },
  'national-restore': { label: 'National search restore', expected: 'Weekly' },
  'backup-receipts': { label: 'Backblaze upload receipts', expected: 'Every 15 minutes' },
  private: { label: 'Private inputs', expected: 'Daily', owner: true },
  'disk-checkpoint': { label: 'Project disk checkpoint', expected: 'Daily' },
  'drive-proof': { label: 'Drive restore comparison', expected: 'Daily' },
  coverage: { label: 'Coverage audit', expected: 'Daily', owner: true },
  'launch-check': { label: 'Public site and forms', expected: 'Every 5 minutes' },
} satisfies Record<string, { label: string; expected: string; owner?: true }>

export type RecoveryCheck = keyof typeof recoveryChecks

interface Route {
  id: string
  label: string
  kind: StatusAsset['kind']
  check: RecoveryCheck
  description: string
  evidence: string
  route: [label: string, description: string]
  path: [string, ...string[]]
  diskAndDrive?: true
  owner?: true
  restored?: true
}

const writable = {
  kind: 'data',
  check: 'd1',
  route: ['Writable databases', 'Production, Review and development databases'],
  path: ['Cloudflare D1', 'Encrypted copy'],
  diskAndDrive: true,
} satisfies Partial<Route>

export const recoveryRoutes: readonly Route[] = [
  {
    id: 'workspaces',
    label: 'Code and uncommitted edits',
    kind: 'repository',
    check: 'workspaces',
    description:
      'The office collects encrypted copies from connected machines and restores changed checkouts. Powered-off machines keep their last verified copy.',
    evidence: 'Workspace collection checked',
    route: ['Working copies', 'Git and uncommitted changes'],
    path: ['Office and VMs', 'Office copy'],
    diskAndDrive: true,
  },
  {
    id: 'source',
    label: 'Source and Team history',
    kind: 'repository',
    check: 'git-recovery',
    description:
      'The office checks Git histories, including shared project records. Unpublished workspace edits have their own recovery path.',
    evidence: 'Git mirror verified',
    route: ['Source and installer', 'Repositories and signed guest setup'],
    path: ['Git history', 'Office mirror'],
    diskAndDrive: true,
  },
  {
    id: 'installer',
    label: 'Signed guest installer',
    kind: 'data',
    check: 'git-recovery',
    description: 'The project recovery job verifies the release signature and saves the installer.',
    evidence: 'Signed installer verified',
    route: ['Source and installer', 'Repositories and signed guest setup'],
    path: ['Signed release', 'Recovery mirror'],
    diskAndDrive: true,
  },
  {
    id: 'sites',
    label: 'Sites and hosting settings',
    kind: 'data',
    check: 'sites',
    description:
      'The office archives site files, release branches and hosting settings. Website uptime is tracked separately.',
    evidence: 'Hosting capture verified',
    route: ['Sites and settings', 'Hosting configuration and files'],
    path: ['Hosting', 'Office copy'],
    diskAndDrive: true,
  },
  {
    ...writable,
    id: 'production-d1',
    label: 'Production · writable D1',
    check: 'production-d1',
    description:
      'The production export includes church accounts, activity, attachments and current signup lists. The backup job encrypts and checks a separate copy in memory.',
    evidence: 'Encrypted production export verified',
  },
  {
    ...writable,
    id: 'review-d1',
    label: 'Review · writable D1',
    check: 'review-d1',
    description:
      'The encrypted Review database export is checked along with its schema. Recovery includes writable Review records and the change ledger.',
    evidence: 'Encrypted Review export verified',
  },
  {
    ...writable,
    id: 'directory-d1',
    label: 'Elias · writable D1',
    description: 'The directory’s writable database has its own encrypted export and schema check.',
    evidence: 'Encrypted directory export verified',
  },
  {
    ...writable,
    id: 'development-hunt',
    label: 'Hunt · original accounts',
    description: 'The original development accounts are kept separately for rollback.',
    evidence: 'Encrypted development accounts verified',
  },
  {
    ...writable,
    id: 'development-hunt-master',
    label: 'Hunt · development master',
    description:
      'Hunt’s combined development database has its own encrypted copy and release checks.',
    evidence: 'Encrypted development master verified',
  },
  {
    ...writable,
    id: 'development-hunt-migration',
    label: 'Hunt · migration database',
    description: 'Hunt’s isolated migration database has its own encrypted copy and schema check.',
    evidence: 'Encrypted migration database verified',
  },
  {
    id: 'national-search',
    label: 'National search edition',
    kind: 'data',
    check: 'national-restore',
    description:
      'The pinned search edition is rebuilt offline and its output compared byte for byte. Writable databases have separate recovery paths.',
    evidence: 'Search rebuild verified',
    route: ['National search', 'Rebuildable search edition'],
    path: ['Search edition', 'Test restore', 'Validation'],
    restored: true,
  },
  {
    id: 'forms',
    label: 'Legacy Vercel signup copies',
    kind: 'data',
    check: 'backup-receipts',
    description:
      'The hosted writer copies the legacy Vercel Blob signup lists to Backblaze B2. The scheduled check verifies the upload receipt. A download and restore requires separate evidence. Current signups are covered by the production D1 export.',
    evidence: 'Backblaze upload receipt verified',
    route: ['Legacy signup lists', 'Vercel Blob copies'],
    path: ['Vercel Blob', 'Scheduled copy', 'Backblaze B2'],
  },
  {
    id: 'private',
    label: 'Private inputs and Team files',
    kind: 'data',
    check: 'private',
    description: 'The office captures local records and Team attachments in an encrypted archive.',
    evidence: 'Encrypted capture verified',
    route: ['Private inputs', 'Local records and Team files'],
    path: ['Private inputs', 'Encrypted copy'],
    diskAndDrive: true,
    owner: true,
  },
]

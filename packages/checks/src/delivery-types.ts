import type { DeployTarget } from './deploy-source'
import type { ReviewProjection } from './review-source'

export type ReviewComponent = 'directory' | 'schema' | 'data'
type ReviewRoute = {
  op: 'review-preview'
  project: string
  source: string
}
export type ReviewBackupRequest = ReviewRoute & { action: 'backup' | 'backup-status' }
export type ReviewPreviewRequest = ReviewRoute &
  (
    | { action: 'status' }
    | { action: 'check' | 'preview'; revision: string; component?: ReviewComponent }
  )
export type ReviewPrepareRequest = ReviewRoute & {
  action: 'prepare'
  revision: string
  session?: string
}
export type ReviewRequest = ReviewPreviewRequest | ReviewBackupRequest | ReviewPrepareRequest

export interface DispatchExecutor {
  /** Explicit opt-in to the private personal preview executor. */
  development?: { workflow: 'development.yml' }
  production?: {
    branch: 'release/public'
    worker: string
    hostname: string
    workflow: string
    actors: string[]
    sources: Record<string, ReviewProjection>
    live: boolean
  }
  sourceGithubCli?: false
  repository: string
  workflow: string
  ref: string
  source: string
  login: string
  sourceLogin?: string
  ownerLogin?: string
  stageFromReview?: boolean
  githubTokenFile: string
  sourceTokenFile?: string
  reviewPeers?: Record<string, string>
  /** Dedicated Review guests also pin their actor to an active collaborator. */
  reviewMembers?: Record<string, string>
  reviewSources?: Record<string, ReviewProjection>
  /** Full-checkout Team editors explicitly paired for directory changes and backups. */
  reviewDirectoryPeers?: Record<
    string,
    { actor: string; identity: 'team' | 'dedicated'; transport?: 'hub' }
  >
  /** Opt in a directory actor to live, aggregate-only Review status. */
  reviewInspections?: Record<string, string>
  targets: Record<string, DeployTarget>
}

/** A signed-in guest can use its own push-triggered preview without an executor account. */
export type DeployExecutor =
  | DispatchExecutor
  | {
      sourceGithubCli: true
      sourceLogin: string
      source: string
      sourceTokenFile?: never
      targets: Record<string, DeployTarget>
    }

export interface DeployContext {
  actor: string
  project: string
  root: string
  executor: DeployExecutor
  out?: (line: string) => void
  err?: (line: string) => void
  registeredRoot?: string
  reviewDataDir?: string
  recheck?: () => void
  reviewRecovery?: (recheck: () => void) => Promise<Record<string, unknown> | undefined>
}

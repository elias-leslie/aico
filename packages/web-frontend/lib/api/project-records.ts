import type { WorkflowContent } from '@aico/shared/project-workflow'
import type { TeamDelivery } from '@aico/shared/team-work'
import { apiFetch } from '../api-fetch'

export const recordKinds = {
  handoff: 'Handoff',
  work: 'Work',
  decision: 'Decision',
  review: 'Review',
  milestone: 'Milestone',
  workflow: 'Workflow',
  knowledge: 'Knowledge',
  reference: 'Reference',
  comment: 'Comment',
  delivery: 'Delivery',
  incident: 'Incident',
  standard: 'Standard',
}

export type Kind = keyof typeof recordKinds
export interface SharedMilestone extends RecordFields {
  title: string
  target: string | null
  confirmed: boolean
  done: boolean
}

interface RecordFields {
  source?: string
  assignee?: string
  branch?: string
  commit?: string
  next?: string
  blocker?: string
  url?: string
  revision?: string
  status?: string
  timeZone?: string
  estimate?: string
  environment?: string
  rollback?: string
  deployment?: string
  rationale?: string
  role?: string
  constraint?: string
  question?: string
  resolution?: string
  risk?: string
  owner?: string
  base?: string
  preview?: string
  dependencies?: string[]
  files?: string[]
  checks?: string[]
}

export interface RecordNote extends RecordFields {
  title: string
  body: string
  target?: string | null
}

export type Content = RecordNote | SharedMilestone | WorkflowContent

export interface Head {
  version: string
  parents: string[]
  author: string
  at: number
  data: Content | null
  state: 'saved' | 'published' | 'applied'
}

export interface SharedRecord {
  kind: Kind
  id: string
  heads: Head[]
  history?: Head[]
}

// Sharing a commit review assigns a new record ID, unrelated to the change key.
export function sharedReview(
  records: SharedRecord[],
  author: string | undefined,
  data: Content,
) {
  if (!('revision' in data) || !data.revision) return
  const matches = (head: Head) =>
    head.author === author &&
    head.data &&
    'revision' in head.data &&
    head.data.revision === data.revision
  // Removed copies keep their revision only in history. Prefer a live review
  // if the reviewer has since created another one.
  return (
    records.find((r) => r.kind === 'review' && r.heads.some(matches)) ??
    records.find((r) => r.kind === 'review' && r.history?.some(matches))
  )
}

export interface RecordsSnapshot {
  deliveries?: TeamDelivery[]
  deliveryUnavailable?: boolean
  author?: string
  canReview?: boolean
  enabled: boolean
  canEdit: boolean
  state: Head['state'] | 'off' | 'conflict' | 'blocked'
  detail: string
  lastSyncAt: number | null
  pending: number
  records: SharedRecord[]
}

export type RecordAction =
  | {
      action: 'save'
      kind: Kind
      id?: string
      parents?: string[]
      data: Content
    }
  | { action: 'remove'; kind: Kind; id: string; parents: string[] }
  | {
      action: 'share'
      kind: 'workflow' | 'review'
      id: string
      version: string
    }
  | { action: 'sync' }

export function projectRecords(
  project: string,
  action?: RecordAction,
  signal?: AbortSignal,
) {
  return apiFetch<RecordsSnapshot>(
    `/api/projects/${encodeURIComponent(project)}/records`,
    action
      ? {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action),
        }
      : { signal, cache: 'no-store' },
    action
      ? 'Couldn’t update shared records.'
      : 'Couldn’t load shared records.',
  )
}

interface PairingInfo {
  device: { name: string; publicKey: string }
  code: string
  login: string
  editors: Array<{ email: string; author: string; name: string }>
}
type PairingLogin = { login: string } | { githubCli: true }
export type PairingAction =
  | (PairingLogin & {
      action: 'start'
      author: string
      repoUrl: string
      hubUrl: string
    })
  | (PairingLogin & { action: 'enroll'; file: string; code: string })
  | {
      action: 'invite'
      file: string
      code: string
      author: string
      email: string
    }

interface RecordsInvitation {
  file: object
  code: string
}

const pairingPath = (project: string) =>
  `/api/projects/${encodeURIComponent(project)}/records/pairing`

export function pairingInfo(project: string) {
  return apiFetch<PairingInfo>(
    pairingPath(project),
    { cache: 'no-store' },
    'Couldn’t load this device.',
  )
}

export function pairRecords(project: string, action: PairingAction) {
  return apiFetch<RecordsInvitation | RecordsSnapshot>(
    pairingPath(project),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
    },
    'Couldn’t connect this device.',
  )
}

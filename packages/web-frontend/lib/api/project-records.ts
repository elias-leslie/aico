import type { WorkflowContent } from '@aico/shared/project-workflow'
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

export interface RecordsSnapshot {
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
      kind: 'workflow' | 'milestone' | 'review'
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

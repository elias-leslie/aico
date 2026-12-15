export interface WorkflowStep {
  title: string
  detail: string
  /** Destinations use the same one-based step numbers shown in the editor. */
  branches: { label: string; to: number }[]
}

export interface WorkflowContent {
  title: string
  summary: string
  steps: WorkflowStep[]
  questions: string[]
}

export interface ProjectWorkflow extends WorkflowContent {
  id: string
  version: string
  source: string
  notes: string
  /** Present only in the project owner's view. */
  editors?: string[]
  updatedAt: number
  updatedBy: string
}

export interface WorkflowList {
  owner: boolean
  availableEditors: { name: string; email: string }[]
  workflows: ProjectWorkflow[]
}

export interface WorkflowReview {
  findings: string[]
  model: string
}

export interface WorkflowStep {
  title: string
  detail: string
  /** Diagram pixels. Omit for automatic layout. */
  position?: { x: number; y: number }
  /** A marked end never continues to an adjacent step. Omitted on older drafts. */
  terminal?: boolean
  /** Destinations use the same one-based step numbers shown in the editor. */
  branches: { label: string; to: number }[]
}

// Older workflows have no end marker. Resolve their adjacent outcomes before
// editing so appending or moving a step cannot join two independent exits.
export function workflowTerminals(steps: readonly WorkflowStep[]): boolean[] {
  const targeted = new Set<number>()
  const reachedFromEarlier = new Set<number>()
  steps.forEach(({ branches }, index) => {
    for (const { to } of branches) {
      targeted.add(to - 1)
      if (to - 1 > index) reachedFromEarlier.add(to - 1)
    }
  })
  const ends = steps.map((step) => step.terminal === true)
  for (let i = steps.length - 2; i > 0; i--) {
    const step = steps[i]
    const next = steps[i + 1]
    if (step.branches.length || step.terminal !== undefined || next.terminal !== undefined) continue
    const reached = targeted.has(i) || !steps[i - 1].branches.length
    const nextContinues = next.branches.length
      ? next.branches.some(({ to }) => to > i + 2)
      : i + 1 < steps.length - 1 && !ends[i + 1]
    if (reached && reachedFromEarlier.has(i + 1) && !nextContinues) {
      ends[i] = true
      if (!next.branches.length) ends[i + 1] = true
    }
  }
  return ends
}

/** Which steps lead to the following step without an explicit choice. */
export function implicitWorkflowSteps(steps: readonly WorkflowStep[]): boolean[] {
  const ends = workflowTerminals(steps)
  return steps.map((step, i) => !step.branches.length && !ends[i] && i + 1 < steps.length)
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

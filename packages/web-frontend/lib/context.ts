// Read-only shapes of /api/context. The browser never imports server packages.
export interface ContextPrompt {
  id: number
  slug: string
  name: string
  content: string
  description: string
  version: number
  updatedAt: string
  contextPolicy: Record<string, unknown> | null
}
export interface ContextRole {
  name: string
  workRoles?: string[]
  label: string
  description: string
  context: string | null
  updatedAt: string
  prompts: number[]
}
export interface ContextDelivery {
  id: number
  at: string
  tool: string
  role: string | null
  project: string | null
  session: string | null
  channel: string
  bytes: number
  budgetBytes: number
  overBudget: boolean
  cutBytes: number
  cutCount: number
  tokens: number
  budget: number | null
  observed: boolean
  /** The session's context fill at its latest reply, from the provider's usage; null: unknown. */
  contextTokens: number | null
  missing: { id: string; reason: string }[]
  items: {
    id: string
    title: string
    type: string
    tokens: number
    cut: boolean
    use: 'used' | 'unused' | 'unknown'
    observedSessions: number
  }[]
}
export interface ContextView {
  roles: ContextRole[]
  prompts: ContextPrompt[]
  deliveries: ContextDelivery[]
  recentDays: number
  minObservedSessions: number
  bytesPerToken: number
  at: string
}

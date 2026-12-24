// Pure project-level policy checks for owner-issued, time-limited human approvals.
// Callers read the active owner record freshly and verify Cloudflare membership.

export type ProjectDelegationScope = {
  project: string
  action: string
  targetDigest: string
  startsAt: string
  expiresAt: string
  approvers: Record<string, unknown>
}
export type ProjectDecisionRequest = {
  project: string
  action: string
  targetDigest: string
  member: string
  email: string
  at: string
}

const digest = /^[a-f0-9]{64}$/
const alias = /^[a-z0-9][a-z0-9_-]{0,62}$/
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.trim() === v
const addr = (v: unknown): v is string =>
  typeof v === 'string' && v === v.trim().toLowerCase() && email.test(v)
const isoMs = (v: unknown) => {
  if (typeof v !== 'string') return Number.NaN
  const ms = Date.parse(v)
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : Number.NaN
}

export function validProjectDelegation(scope: ProjectDelegationScope): boolean {
  if (!isObj(scope) || !isObj(scope.approvers)) return false
  const entries = Object.entries(scope.approvers)
  return (
    text(scope.project) &&
    text(scope.action) &&
    typeof scope.targetDigest === 'string' &&
    digest.test(scope.targetDigest) &&
    isoMs(scope.startsAt) < isoMs(scope.expiresAt) &&
    entries.length > 0 &&
    entries.every(([m, e]) => alias.test(m) && addr(e)) &&
    new Set(entries.map(([, e]) => e)).size === entries.length
  )
}

export function allowsProjectDecision(
  scope: ProjectDelegationScope,
  request: ProjectDecisionRequest,
): boolean {
  if (!validProjectDelegation(scope) || !isObj(request)) return false
  const at = isoMs(request.at)
  return (
    request.project === scope.project &&
    request.action === scope.action &&
    request.targetDigest === scope.targetDigest &&
    typeof request.member === 'string' &&
    Object.hasOwn(scope.approvers, request.member) &&
    scope.approvers[request.member] === request.email &&
    isoMs(scope.startsAt) <= at &&
    at < isoMs(scope.expiresAt)
  )
}

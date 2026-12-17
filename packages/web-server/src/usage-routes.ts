// The Quota page: what each subscription has left and what was spent per day.
//
//   GET /api/usage   per provider: windows (or pools for Antigravity), separate bonus
//                    allowance metadata (Google AI Ultra 3rd-party harness pilot in Pi),
//                    credits and days left, spend per day for the last 14 days (credits or
//                    tokens, whichever the provider has), by_project (Claude, Codex,
//                    Antigravity, and Pi: the last 7 days by registered project), and when
//                    usage was last collected. Owner-only on multi-user hubs. 503 when
//                    nothing was collected yet or usage.db cannot be read; the page says so.
import { InvalidAutomaticAi, modelActivity, saveAutomaticAi } from '@aico/agent'
import { type ProjectRef, projectActivityDays, usageReport } from '@aico/usage'
import { POLICY } from './caretaker'
import type { Router } from './http'
import { HttpError } from './tether'

export interface UsageRouteDeps {
  dataDir: string
  now?: () => Date
  /** The registered projects, to name the folders usage is filed under. */
  projects?: () => ProjectRef[]
}

export function registerUsageRoutes(router: Router, deps: UsageRouteDeps): void {
  const path = '/api/usage/automation'
  function activity() {
    const now = deps.now?.() ?? new Date()
    const since = new Date(now)
    since.setDate(since.getDate() - projectActivityDays + 1)
    since.setHours(0, 0, 0, 0)
    return {
      ...modelActivity(deps.dataDir, since.getTime(), now.getTime()),
      days: projectActivityDays,
      repairLimit: POLICY.fix_agent.max_wakes_per_day,
    }
  }
  router.on(
    'GET',
    path,
    () => {
      try {
        return activity()
      } catch {
        throw new HttpError(503, 'Can’t read automatic AI activity.')
      }
    },
    { ownerOnly: true },
  )
  router.on(
    'PATCH',
    path,
    async ({ body }) => {
      const patch = await body()
      try {
        saveAutomaticAi(deps.dataDir, patch)
        return activity()
      } catch (error) {
        if (error instanceof InvalidAutomaticAi) throw new HttpError(400, error.message)
        throw new HttpError(503, 'Can’t confirm the automatic AI settings. Refresh to check.')
      }
    },
    { ownerOnly: true },
  )
  router.on(
    'GET',
    '/api/usage',
    () => {
      const report = usageReport(
        deps.dataDir,
        (deps.now?.() ?? new Date()).toISOString(),
        deps.projects?.(),
      )
      if ('error' in report) throw new HttpError(503, report.error)
      return report
    },
    { ownerOnly: true },
  )
}

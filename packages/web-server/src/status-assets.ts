import { LAUNCH_SITE } from '@aico/notify'
import type { AssetHistory, StatusAsset, StatusAssets } from '@aico/shared/status-assets'
import type { ShownRow, StatusStore } from '@aico/status'
import type { TetherClient } from '@aico/tether-client'
import { fromThisMachine } from './guard'
import type { Router } from './http'
import type { Monitors } from './monitors'
import { AssetAnnotations } from './status-annotations'
import { endpoints, fleetAssets } from './status-connections'
import { projectRecovery } from './status-recovery'
import { HttpError } from './tether'
import type { RequestUser } from './users'

interface Sources {
  machine: string
  dataDir: string
  status: Pick<StatusStore, 'read'>
  monitors: Pick<Monitors, 'list' | 'action'>
  tether: Pick<TetherClient, 'hostRoster'>
  running(): readonly string[]
  projectHosts(project: string): string[]
  access(user: RequestUser): Map<string, string[]>
  inventory(rows: readonly ShownRow[]): Promise<StatusAsset[]>
  recovery?: typeof projectRecovery
}

export function registerStatusAssets(router: Router, deps: Sources) {
  const notes = new AssetAnnotations(deps.dataDir)
  function audience(query: URLSearchParams, user?: RequestUser) {
    const project = query.get('project') || undefined
    if (user?.role !== 'collaborator') return { project, shared: false, hosts: undefined }
    const hosts = project && deps.access(user).get(project)
    if (!hosts || query.getAll('project').length !== 1)
      throw new HttpError(403, 'This project status is not available.')
    return { project, shared: true, hosts }
  }

  async function collect({ project, shared, hosts }: ReturnType<typeof audience>) {
    const rows = deps.status.read().rows
    const [links, inventory, recovery] = await Promise.all([
      fleetAssets(deps.tether, shared ? project : undefined, hosts),
      shared ? [] : deps.inventory(rows),
      (deps.recovery ?? projectRecovery)(
        project ?? LAUNCH_SITE.source,
        rows,
        shared ? 'project' : 'owner',
        deps.running(),
        hosts,
      ),
    ])
    if (project && !shared) {
      const names = new Set(deps.projectHosts(project))
      for (const link of links) if (names.has(link.label)) link.project = project
    }
    return [
      ...links,
      ...endpoints(deps.monitors.list(), shared ? project : undefined, shared),
      ...recovery,
      ...inventory,
    ]
  }

  // Never filter a raw owner response for a teammate. Only the published
  // builders run, even when an owner has annotated an asset with this project.
  router.on(
    'GET',
    '/api/status/assets',
    async (ctx) => {
      const scope = audience(ctx.query, ctx.user)
      const assets = await collect(scope)
      const { shared, project } = scope
      return {
        scope: shared ? 'project' : 'owner',
        project,
        generatedAt: new Date().toISOString(),
        hub: shared ? (project === LAUNCH_SITE.source ? 'SeeYouSunday' : project!) : deps.machine,
        assets: shared
          ? assets
          : notes.apply(assets).filter((a) => !project || a.project === project),
      } satisfies StatusAssets
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/status/assets/history',
    async (ctx) => {
      const { project, shared } = audience(ctx.query, ctx.user)
      const id = ctx.query.get('id')
      const allowed = endpoints(deps.monitors.list(), project, shared)
      if (!id || !allowed.some((a) => a.id === id && a.network?.type !== 'unmonitored'))
        throw new HttpError(404, 'No history for this endpoint.')
      const data = await deps.monitors.action({ op: 'history', id, days: 1 })
      if (!('points' in data)) throw new HttpError(503, 'History is unavailable.')
      return {
        count: data.count,
        uptime: data.uptime,
        points: data.points.map(({ at, state, ms }) => ({ at, state, ms })),
        medianMs: data.diagnostics?.medianMs,
        p95Ms: data.diagnostics?.p95Ms,
        peakMs: data.diagnostics?.peakMs,
      } satisfies AssetHistory
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/status/assets',
    async (ctx) => {
      if (!fromThisMachine(ctx.req))
        throw new HttpError(403, 'Use st on this hub to edit the inventory.')
      const input = await ctx.body()
      return notes.update(input, await collect(audience(new URLSearchParams(), ctx.user)))
    },
    { ownerOnly: true },
  )
}

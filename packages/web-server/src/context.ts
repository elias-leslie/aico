// The agents/prompts page and its nightly check. Context owns its DB and
// inventory; Tether alone reads native transcripts. We ask only for sessions
// with a delivery, and retain markers rather than conversation text.
import {
  COST,
  ContextEditError,
  type CostDelivery,
  contextCatalog,
  contextDbPath,
  type Database,
  editPrompt,
  editRole,
  observeDelivery,
  openContext,
  recentDeliveries,
  recordContextFill,
  type UseEvent,
  unusedItems,
} from '@aico/context'
import type { Notifier } from '@aico/notify'
import type { StatusRow, StatusStore } from '@aico/status'
import type { TetherClient } from '@aico/tether-client'
import { fromThisMachine } from './guard'
import { objectBody, type Router } from './http'
import { HttpError } from './tether'
import { canViewSession, type RequestUser, resolvePermissions } from './users'

export interface ContextDeps {
  dataDir: string
  machine: string
  publicHost: string | null
  tether: Pick<TetherClient, 'getSession' | 'history' | 'historySession' | 'historyEvents'>
  status: Pick<StatusStore, 'upsert' | 'read'>
  notifier: Pick<Notifier, 'receive'>
  /** Optional lookup of the session owner recorded by web-server, for collaborator delivery scoping. */
  sessionOwner?: (sessionId: string) => { email: string; name: string } | null
  now?: () => Date
}

/** Where a delivery's conversation lives in Tether's history, when that is known.
 * A hook delivery carries the tool's own id; a launch delivery carries Tether's
 * session id, linked to the tool's id by the startup hook's bind, by Tether's own
 * record of the conversations a session owned (kept after it ends), or by a live
 * session's resumeId. Never guess: older passes saved `tool:<Tether id>` (and
 * `tool:aico-widget-…`, from before ids were normalized) when Tether no longer knew
 * the session, which matches no transcript; such a saved source is ignored. */
function knownSource(d: CostDelivery, saved: string | undefined): string | null {
  if (d.channel.startsWith('hook:') && d.session) return `${d.tool}:${d.session}`
  if (!saved) return null
  const id = saved.slice(saved.indexOf(':') + 1)
  if (id === d.session || id.startsWith('aico-widget-')) return null
  return saved
}

/** The conversation Tether bound to this launch's session that was open at or after
 * the delivery (the earliest such, so a later cleared conversation does not take it). */
async function ownedConversation(
  tether: ContextDeps['tether'],
  d: CostDelivery,
): Promise<string | null> {
  const at = Date.parse(d.at)
  const { items } = await tether.history({ session: d.session as string, tool: d.tool })
  // A Tether before api 30 ignores `session` (and has no contextTokens): its list is not this session's.
  if (items.some((i) => i.contextTokens === undefined)) return null
  const open = items
    .filter((i) => i.tool === d.tool && (i.endedAt === null || i.endedAt >= at))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  return open[0]?.id ?? null
}

/** Missing, clipped, changing or unfinished evidence leaves absence unknown. */
export async function observeContext(
  db: Database,
  tether: ContextDeps['tether'],
  now: Date,
): Promise<number> {
  const deliveries = recentDeliveries(db, now)
  const candidateIds = deliveries
    .filter((d) => d.session && d.tool !== 'aico-agent')
    .map((d) => d.id)
  const savedByDelivery = new Map<number, string>()
  if (candidateIds.length > 0) {
    const savedRows = db
      .prepare(
        'SELECT delivery_id, source FROM context_observations WHERE delivery_id IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(candidateIds)) as unknown as { delivery_id: number; source: string }[]
    for (const row of savedRows) savedByDelivery.set(row.delivery_id, row.source)
  }
  const groups = new Map<string, { source: string | null; deliveries: CostDelivery[] }>()
  for (const d of deliveries)
    if (d.session && d.tool !== 'aico-agent') {
      const source = knownSource(d, savedByDelivery.get(d.id))
      const key = JSON.stringify([d.tool, d.session, source])
      const group = groups.get(key) ?? { source, deliveries: [] }
      group.deliveries.push(d)
      groups.set(key, group)
    }
  let unavailable = 0
  for (const { source, deliveries: group } of groups.values()) {
    const d = group[0] as CostDelivery
    let historyId = source
    try {
      if (!historyId) historyId = await ownedConversation(tether, d)
      if (!historyId) {
        let live: Awaited<ReturnType<ContextDeps['tether']['getSession']>>
        try {
          live = await tether.getSession(d.session as string)
        } catch (error) {
          if (error instanceof Error && 'status' in error && error.status === 404)
            throw new Error('session ended before its conversation was linked')
          throw error
        }
        if (live.projectId !== d.project) throw new Error('session project changed')
        if (!live.resumeId) throw new Error('native conversation unknown')
        historyId = `${d.tool}:${live.resumeId}`
      }
      const id = historyId
      const detail = await tether.historySession(id)
      if (detail.project !== d.project || COST.excludedProjects.includes(detail.project ?? ''))
        throw new Error('session project differs')
      let from = 0
      let size: number | null = null
      // A finished record: completed, or stopped by an interrupt or error. null: a turn runs.
      let complete = Boolean(detail.outcome)
      const events: UseEvent[] = []
      for (;;) {
        const page = await tether.historyEvents(id, { from, limit: 500 })
        if (size !== null && size !== page.size) complete = false
        size = page.size
        for (const event of page.items)
          if (event.role === 'assistant') {
            events.push(event)
            // Tool calls are clipped after their command or path, which is what a load
            // marker matches; clipped answer text may hide a citation.
            if ((event.kind !== 'tool_call' && event.text.endsWith('…')) || event.at === null)
              complete = false
          }
        if (page.newer === null) break
        if (page.newer <= from) throw new Error('transcript cursor did not advance')
        from = page.newer
      }
      complete &&= events.length > 0
      for (const delivery of group) {
        const scoped = events.filter((e) => e.at !== null && e.at >= Date.parse(delivery.at))
        observeDelivery(
          db,
          delivery,
          scoped,
          complete && scoped.some((e) => e.kind === 'text' && e.text.trim()),
          id,
          now,
        )
        recordContextFill(db, delivery.id, detail.contextTokens ?? null)
      }
    } catch {
      unavailable++
      // Clear a formerly complete observation when its evidence cannot be checked.
      for (const delivery of group) observeDelivery(db, delivery, [], false, historyId ?? '', now)
    }
  }
  return unavailable
}

/** Both the scheduler and manual runs replace this same Status row. */
export function nightlyRow(
  deliveries: CostDelivery[],
  unavailable: number,
  machine: string,
  now: Date,
  nextRun?: string,
): StatusRow {
  const unused = unusedItems(deliveries)
  const observed = deliveries.filter((d) => d.observed).length
  const meaning = !deliveries.length
    ? 'No recent deliveries. Usage is unknown.'
    : `${unused.length} items have no recorded use across at least ${COST.minObservedSessions} observed sessions. ${observed}/${deliveries.length} deliveries fully observed${unavailable ? `; ${unavailable} sessions unavailable` : ''}.`
  return {
    id: 'jobs/context-unused',
    what: 'Loaded context use',
    kind: 'job',
    machine,
    project: 'aico',
    // Partial coverage is normal (ended, long or running sessions) and stays in the meaning.
    // Items nobody used are housekeeping candidates for the Agents page, not a problem for the
    // owner; amber is for a check that could observe nothing at all (unknown is not OK).
    state: !deliveries.length || !observed ? 'warn' : 'ok',
    meaning,
    last_run: now.toISOString(),
    ...(nextRun ? { next_run: nextRun } : {}),
    actions: [{ kind: 'detail', ref: '/agents' }],
  }
}

export async function checkContext(db: Database, deps: ContextDeps) {
  const now = deps.now?.() ?? new Date()
  const unavailable = await observeContext(db, deps.tether, now)
  const deliveries = recentDeliveries(db, now)
  // The jobs scheduler owns the schedule, including the next run after a manual pass.
  const nextRun = deps.status.read().rows.find((r) => r.id === 'jobs/context-unused')?.next_run
  const row = nightlyRow(deliveries, unavailable, deps.machine, now, nextRun)
  deps.status.upsert([row])
  const unused = unusedItems(deliveries)
  if (unused.length)
    deps.notifier.receive(
      {
        v: 1,
        source: 'aico',
        kind: 'info',
        severity: 'info',
        push: 'tray',
        key: 'context-unused',
        title: `${unused.length} context items have no recorded use`,
        body: unused
          .map(
            (i) => `${i.title} (${i.tool}, ${i.role ?? 'no role'}, ${i.project ?? 'no project'})`,
          )
          .join('; ')
          .slice(0, 1000),
        detail: `Last ${COST.recentDays} days; at least ${COST.minObservedSessions} fully observed sessions per item. Citations and recorded loads only; this does not measure influence on a model.`,
        ...(deps.publicHost
          ? {
              open: `https://${deps.publicHost}/agents`,
              actions: ['open', 'mark-read'],
              primary: 'open',
            }
          : { actions: ['mark-read'], primary: 'mark-read' }),
        cooldown: COST.nightly.noticeCooldownSeconds,
      },
      'local',
    )
  return { state: row.state, message: row.meaning }
}

const PRIVATE_VISIBILITIES = new Set(['private', 'owner', 'owner-only', 'personal'])
const PRIVATE_TAGS = new Set([
  'private',
  'owner',
  'owner-only',
  'personal',
  'visibility:private',
  'visibility:owner',
])
const EXCLUDED_PROJECTS = new Set(COST.excludedProjects.map((p) => p.toLowerCase()))

function stringTags(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase())
    : []
}

function isPrivateMeta(
  meta: unknown,
  callerEmail: string | null,
  extraTags: readonly string[] = [],
): boolean {
  if (extraTags.some((t) => PRIVATE_TAGS.has(t))) return true
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  const record = meta as Record<string, unknown>
  if (stringTags(record.tags).some((t) => PRIVATE_TAGS.has(t))) return true
  if (record.private === true || record.owner_only === true || record.ownerOnly === true) {
    return true
  }
  const vis = typeof record.visibility === 'string' ? record.visibility.trim().toLowerCase() : ''
  if (PRIVATE_VISIBILITIES.has(vis)) return true
  const owner =
    typeof record.owner_email === 'string'
      ? record.owner_email.trim().toLowerCase()
      : typeof record.ownerEmail === 'string'
        ? record.ownerEmail.trim().toLowerCase()
        : ''
  if (owner && owner !== callerEmail) return true
  return false
}

function visibleMemoryIdsForCollaborator(
  db: Database,
  memoryIds: readonly string[],
  callerEmail: string | null,
  allowedSet: ReadonlySet<string> | null,
): Set<string> {
  const visible = new Set<string>()
  if (memoryIds.length === 0) return visible
  const rows = db
    .prepare(
      'SELECT id, scope, scope_id, tags, applicability FROM memories WHERE id IN (SELECT value FROM json_each(?))',
    )
    .all(JSON.stringify(memoryIds)) as unknown as {
    id: string
    scope: string
    scope_id: string
    tags: string
    applicability: string
  }[]
  for (const row of rows) {
    let tags: string[] = []
    let applicability: unknown = null
    try {
      tags = stringTags(JSON.parse(row.tags))
      applicability = JSON.parse(row.applicability)
    } catch {
      continue
    }
    if (isPrivateMeta(applicability, callerEmail, tags)) continue
    if (row.scope === 'project') {
      const project = row.scope_id.trim().toLowerCase()
      if (!project || EXCLUDED_PROJECTS.has(project)) continue
      if (allowedSet && !allowedSet.has(project)) continue
    }
    visible.add(`memory:${row.id}`)
  }
  return visible
}

function scrubCollaboratorDeliveries(
  db: Database,
  deliveries: CostDelivery[],
  visiblePromptIds: ReadonlySet<string>,
  callerEmail: string | null,
  allowedProjects: readonly string[] | null,
): CostDelivery[] {
  const memoryIds = new Set<string>()
  for (const delivery of deliveries) {
    for (const item of delivery.items) {
      if (item.type === 'memory' || item.id.startsWith('memory:')) {
        memoryIds.add(item.id.replace(/^memory:/, ''))
      }
    }
    for (const m of delivery.missing) {
      if (m.id.startsWith('memory:')) memoryIds.add(m.id.replace(/^memory:/, ''))
    }
  }
  const allowedSet = allowedProjects ? new Set(allowedProjects.map((p) => p.toLowerCase())) : null
  const visibleMemories = visibleMemoryIdsForCollaborator(
    db,
    [...memoryIds],
    callerEmail,
    allowedSet,
  )
  const itemVisible = (id: string, type?: string): boolean => {
    if (type === 'prompt' || id.startsWith('prompt:')) return visiblePromptIds.has(id)
    if (type === 'memory' || id.startsWith('memory:')) return visibleMemories.has(id)
    return true
  }
  return deliveries.map((delivery) => {
    const items = delivery.items.filter((item) => itemVisible(item.id, item.type))
    const missing = delivery.missing.filter((entry) => itemVisible(entry.id))
    const cutItems = items.filter((item) => item.cut)
    return {
      ...delivery,
      items,
      missing,
      cutCount: cutItems.length,
      cutBytes: cutItems.reduce((sum, item) => sum + item.bytes, 0),
    }
  })
}

function scopeCatalogForUser(
  catalog: ReturnType<typeof contextCatalog>,
  user: RequestUser | undefined,
  allowedProjects: readonly string[] | null,
): ReturnType<typeof contextCatalog> {
  if (!user?.multiUser || user.role === 'owner') return catalog
  const callerEmail = user.email?.trim().toLowerCase() || null
  const allowedSet = allowedProjects ? new Set(allowedProjects.map((p) => p.toLowerCase())) : null
  const visiblePrompts: ReturnType<typeof contextCatalog>['prompts'] = []
  const visibleIds = new Set<number>()
  for (const prompt of catalog.prompts) {
    const policy =
      prompt.contextPolicy &&
      typeof prompt.contextPolicy === 'object' &&
      !Array.isArray(prompt.contextPolicy)
        ? (prompt.contextPolicy as Record<string, unknown>)
        : null
    if (isPrivateMeta(policy, callerEmail)) continue
    if (isPrivateMeta(policy?.applicability, callerEmail)) continue
    const scope = typeof policy?.scope === 'string' ? policy.scope : prompt.isGlobal ? 'global' : ''
    if (scope === 'project') {
      const rawTargets = Array.isArray(policy?.targets)
        ? policy.targets.filter((t): t is string => typeof t === 'string')
        : []
      const permittedTargets = rawTargets.filter((target) => {
        const lower = target.trim().toLowerCase()
        if (!lower || EXCLUDED_PROJECTS.has(lower)) return false
        return allowedSet ? allowedSet.has(lower) : true
      })
      if (permittedTargets.length === 0) continue
      visibleIds.add(prompt.id)
      visiblePrompts.push({
        ...prompt,
        contextPolicy: { ...(policy ?? {}), targets: permittedTargets },
      })
      continue
    }
    visibleIds.add(prompt.id)
    visiblePrompts.push(prompt)
  }
  return {
    prompts: visiblePrompts,
    roles: catalog.roles.map((role) => ({
      ...role,
      prompts: role.prompts.filter((id) => visibleIds.has(id)),
    })),
  }
}

export function registerContextRoutes(router: Router, deps: ContextDeps): void {
  const withDb = async <T>(work: (db: Database) => T | Promise<T>): Promise<T> => {
    const db = openContext(contextDbPath(deps.dataDir))
    try {
      return await work(db)
    } catch (error) {
      if (error instanceof ContextEditError) throw new HttpError(error.status, error.message)
      throw error
    } finally {
      db.close()
    }
  }
  router.on(
    'GET',
    '/api/context',
    (ctx) =>
      withDb((db) => {
        const user = ctx.user
        const isCollab = Boolean(user?.multiUser && user.role !== 'owner')
        const perms = isCollab
          ? resolvePermissions(user?.role ?? 'collaborator', user?.permissions)
          : null
        const allowedProjects = perms && Array.isArray(perms.projects) ? perms.projects : null
        const catalog = scopeCatalogForUser(contextCatalog(db), user, allowedProjects)
        let deliveries = recentDeliveries(
          db,
          deps.now?.(),
          isCollab && allowedProjects !== null ? { allowedProjects } : undefined,
        )
        if (isCollab) {
          deliveries = deliveries.filter((delivery) => {
            if (!delivery.project) return false
            if (!deps.sessionOwner || !delivery.session || !delivery.channel.startsWith('launch')) {
              return canViewSession(user, delivery.project, null)
            }
            const owner = deps.sessionOwner(delivery.session)
            return canViewSession(user, delivery.project, owner?.email ?? null)
          })
          const visiblePromptIds = new Set(catalog.prompts.map((p) => `prompt:${p.slug}`))
          const callerEmail = user?.email?.trim().toLowerCase() || null
          deliveries = scrubCollaboratorDeliveries(
            db,
            deliveries,
            visiblePromptIds,
            callerEmail,
            allowedProjects,
          )
        }
        return {
          ...catalog,
          deliveries,
          recentDays: COST.recentDays,
          minObservedSessions: COST.minObservedSessions,
          bytesPerToken: COST.bytesPerToken,
          at: (deps.now?.() ?? new Date()).toISOString(),
        }
      }),
    { collaborator: true },
  )
  router.on(
    'PUT',
    '/api/context/prompts/:slug',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      return withDb((db) => {
        editPrompt(db, ctx.params.slug, body, (deps.now?.() ?? new Date()).toISOString())
        return { saved: true }
      })
    },
    { ownerOnly: true },
  )
  router.on(
    'PUT',
    '/api/context/roles/:name',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      return withDb((db) => {
        editRole(db, ctx.params.name, body, (deps.now?.() ?? new Date()).toISOString())
        return { saved: true }
      })
    },
    { ownerOnly: true },
  )
  router.on(
    'POST',
    '/api/context/check',
    (ctx) => {
      if (!fromThisMachine(ctx.req)) throw new HttpError(403, 'Run this check on the Aico host.')
      return withDb((db) => checkContext(db, deps))
    },
    { ownerOnly: true },
  )
}

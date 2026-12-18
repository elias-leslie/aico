// Per-delivery inventory and evidence of use. No transcript text is retained:
// only item ids and the marker that matched. Missing evidence stays unknown.
import config from '../data/cost.json' with { type: 'json' }
import { type Database, json } from './db'

export const COST = config
export const estimatedTokens = (bytes: number) => Math.ceil(bytes / config.bytesPerToken)
/** The environment keeps Tether's legacy internal id; its API takes the widget id. */
export const contextSessionId = (session: string | null) =>
  session?.replace(/^aico-widget-/, '') ?? null
export function bindContextSession(
  db: Database,
  tool: string,
  session: string,
  nativeId: string,
): void {
  db.prepare(`INSERT INTO context_observations (delivery_id, observed_at, complete, source)
    SELECT id, at, 0, ? FROM deliveries WHERE tool = ? AND session IN (?, ?) ORDER BY id DESC LIMIT 1
    ON CONFLICT(delivery_id) DO UPDATE SET source = excluded.source, complete = 0
    WHERE context_observations.source != excluded.source`).run(
    `${tool}:${nativeId}`,
    tool,
    session,
    contextSessionId(session),
  )
}
export type ItemType = 'prompt' | 'memory' | 'skill' | 'rule' | 'file' | 'computed'
export interface InventoryItem {
  id: string
  title: string
  type: ItemType
  bytes: number
  tokens: number
  cut: boolean
  use: 'used' | 'unused' | 'unknown'
  observedSessions: number
  hash: string | null
}
export interface CostDelivery {
  id: number
  at: string
  tool: string
  role: string | null
  project: string | null
  session: string | null
  /** `launch` (session is Tether's id) or `hook:<tool>` (session is the tool's own id). */
  channel: string
  bytes: number
  tokens: number
  budget: number | null
  /** Delivery byte budget enforced when this context was rendered. */
  budgetBytes: number
  /** True when required/NEVER_CUT sections exceeded budgetBytes. */
  overBudget: boolean
  /** Total bytes cut by budget fitting across all cut items in this delivery. */
  cutBytes: number
  /** Number of items cut by budget fitting in this delivery. */
  cutCount: number
  missing: { id: string; reason: string }[]
  observed: boolean
  /** The session's context fill as last observed (prompt tokens of its latest model
   * call, from the provider's usage); null: unknown. */
  contextTokens: number | null
  items: InventoryItem[]
}
interface DeliveryRow {
  id: number
  at: string
  tool: string
  role: string | null
  project: string | null
  session: string | null
  channel: string
  bytes: number
  budget: number
  over: number
  missing: string
}
interface ItemRow {
  delivery_id: number
  item: string
  title: string | null
  item_type: ItemType | null
  bytes: number
  cut: number
  kind: string
  content_hash: string | null
}
const itemType = (id: string, kind: string): ItemType =>
  id.startsWith('prompt:')
    ? 'prompt'
    : id.startsWith('memory:')
      ? 'memory'
      : id.startsWith('skill:')
        ? 'skill'
        : id.startsWith('file:')
          ? 'file'
          : id.startsWith('rule:') || kind === 'guardrail'
            ? 'rule'
            : 'computed'

function loadBudgetMap(db: Database): Map<string, number> {
  const rows = db
    .prepare('SELECT harness, role, warn_tokens FROM context_budgets')
    .all() as unknown as { harness: string; role: string; warn_tokens: number }[]
  const map = new Map<string, number>()
  for (const row of rows) map.set(`${row.harness}\0${row.role}`, row.warn_tokens)
  return map
}

function resolveTokenBudget(
  budgets: ReadonlyMap<string, number>,
  tool: string,
  role: string | null,
): number | null {
  const harnesses = [
    tool,
    ...(tool === 'claude-code'
      ? ['claude']
      : tool === 'agy'
        ? ['antigravity']
        : tool === 'antigravity'
          ? ['agy']
          : []),
    '*',
  ]
  const roles = [role ?? 'unknown']
  if (
    role &&
    !['blank', 'coordinator', 'unknown'].includes(role) &&
    !/^(subagent:|agent:|exec:)/.test(role)
  )
    roles.push('lane')
  for (const h of harnesses) {
    for (const r of roles) {
      const value = budgets.get(`${h}\0${r}`)
      if (value !== undefined) return value
    }
  }
  for (const h of harnesses) {
    const value = budgets.get(`${h}\0*`)
    if (value !== undefined) return value
  }
  return null
}

/** Same specificity as Agent Hub: role, lane group, harness, then global. */
export function tokenBudget(db: Database, tool: string, role: string | null): number | null {
  return resolveTokenBudget(loadBudgetMap(db), tool, role)
}

/** One sentence for operator telemetry/logs naming the delivery's biggest loaded items
 * (kept out of agent prompts so unenforced token hints never distort agent pacing). */
export function budgetHint(
  db: Database,
  delivery: {
    tool: string
    role: string | null
    bytes: number
    sections: { items: { bytes: number; id: string; title?: string }[] }[]
  },
): string | null {
  const budget = tokenBudget(db, delivery.tool, delivery.role)
  if (budget === null || estimatedTokens(delivery.bytes) <= budget) return null
  const biggest = delivery.sections
    .flatMap((s) => s.items.map((item) => ({ ...item, title: item.title ?? item.id })))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, config.biggestItems)
  return `Context is about ${estimatedTokens(delivery.bytes).toLocaleString('en-US')} tokens (budget ${budget.toLocaleString('en-US')}); biggest: ${biggest.map((i) => `${i.title.replace(/[\r\n]+/g, ' ')} (~${estimatedTokens(i.bytes).toLocaleString('en-US')})`).join(', ')}.`
}

/** Recent rows only, excluding projects this observer must never read, with optional
 * fail-closed project allow-list for collaborator visibility filtering. */
export function recentDeliveries(
  db: Database,
  now = new Date(),
  options?: {
    allowedProjects?: readonly string[] | null
    excludedProjects?: readonly string[]
  },
): CostDelivery[] {
  const since = new Date(now.getTime() - config.recentDays * 86400_000).toISOString()
  const excluded = [
    ...new Set([
      ...config.excludedProjects.map((p) => p.toLowerCase()),
      ...(options?.excludedProjects ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
    ]),
  ]
  const allowed =
    options?.allowedProjects !== undefined && options?.allowedProjects !== null
      ? [...new Set(options.allowedProjects.map((p) => p.trim().toLowerCase()).filter(Boolean))]
      : null
  if (allowed && allowed.length === 0) return []
  const rows = (allowed
    ? db
        .prepare(
          `SELECT id, at, tool, role, project, session, channel, bytes, budget, over, missing
             FROM deliveries
             WHERE at >= ? AND at <= ?
               AND lower(coalesce(project, '')) NOT IN (SELECT value FROM json_each(?))
               AND project IS NOT NULL
               AND lower(project) IN (SELECT value FROM json_each(?))
             ORDER BY at DESC, id DESC`,
        )
        .all(since, now.toISOString(), JSON.stringify(excluded), JSON.stringify(allowed))
    : db
        .prepare(
          `SELECT id, at, tool, role, project, session, channel, bytes, budget, over, missing
             FROM deliveries
             WHERE at >= ? AND at <= ?
               AND lower(coalesce(project, '')) NOT IN (SELECT value FROM json_each(?))
             ORDER BY at DESC, id DESC`,
        )
        .all(since, now.toISOString(), JSON.stringify(excluded))) as unknown as DeliveryRow[]
  if (!rows.length) return []

  const idsJson = JSON.stringify(rows.map((r) => r.id))
  const budgets = loadBudgetMap(db)

  const itemsByDelivery = new Map<number, ItemRow[]>()
  const itemRows = db
    .prepare(
      `SELECT delivery_id, item, title, item_type, bytes, cut, kind, content_hash
       FROM delivery_items
       WHERE delivery_id IN (SELECT value FROM json_each(?))
       ORDER BY delivery_id, position`,
    )
    .all(idsJson) as unknown as ItemRow[]
  for (const item of itemRows) {
    let list = itemsByDelivery.get(item.delivery_id)
    if (!list) {
      list = []
      itemsByDelivery.set(item.delivery_id, list)
    }
    list.push(item)
  }

  const obsByDelivery = new Map<number, { complete: number; context_tokens: number | null }>()
  const obsRows = db
    .prepare(
      `SELECT delivery_id, complete, context_tokens
       FROM context_observations
       WHERE delivery_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idsJson) as unknown as {
    delivery_id: number
    complete: number
    context_tokens: number | null
  }[]
  for (const obs of obsRows) obsByDelivery.set(obs.delivery_id, obs)

  const usesByDelivery = new Map<number, Set<string>>()
  const useRows = db
    .prepare(
      `SELECT delivery_id, item
       FROM context_uses
       WHERE delivery_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idsJson) as unknown as { delivery_id: number; item: string }[]
  for (const use of useRows) {
    let set = usesByDelivery.get(use.delivery_id)
    if (!set) {
      set = new Set<string>()
      usesByDelivery.set(use.delivery_id, set)
    }
    set.add(use.item)
  }

  const result = rows.map((row): CostDelivery => {
    const uses = usesByDelivery.get(row.id)
    const seen = obsByDelivery.get(row.id)
    const rawItems = itemsByDelivery.get(row.id) ?? []
    let cutBytes = 0
    let cutCount = 0
    const items: InventoryItem[] = rawItems.map((i) => {
      const cut = Boolean(i.cut)
      if (cut) {
        cutBytes += i.bytes
        cutCount++
      }
      return {
        id: i.item,
        title: i.title ?? i.item,
        type: i.item_type ?? itemType(i.item, i.kind),
        bytes: i.bytes,
        tokens: estimatedTokens(i.bytes),
        cut,
        use: uses?.has(i.item) ? 'used' : 'unknown',
        observedSessions: 0,
        hash: i.content_hash,
      }
    })
    return {
      id: row.id,
      at: row.at,
      tool: row.tool,
      role: row.role,
      project: row.project,
      session: contextSessionId(row.session),
      channel: row.channel,
      bytes: row.bytes,
      tokens: estimatedTokens(row.bytes),
      budget: resolveTokenBudget(budgets, row.tool, row.role),
      budgetBytes: row.budget,
      overBudget: Boolean(row.over),
      cutBytes,
      cutCount,
      missing: json(row.missing, []),
      observed: seen?.complete === 1,
      contextTokens: seen?.context_tokens ?? null,
      items,
    }
  })
  // Each session counts once, even if a hook delivered again. Keep role/project/tool
  // boundaries: use in another role cannot hide a candidate in this one. Only fully
  // observed sessions count toward absence; an unobserved one neither proves use nor
  // blocks the verdict of the others. A citation is positive evidence for a
  // prompt or memory, but silence tells us nothing about its influence.
  const groups = new Map<string, { items: InventoryItem[]; sessions: Set<string>; used: boolean }>()
  for (const delivery of result)
    for (const item of delivery.items) {
      if (item.cut || item.type === 'computed' || item.type === 'rule' || !item.hash) continue
      const key = JSON.stringify([
        delivery.tool,
        delivery.role,
        delivery.project,
        item.id,
        item.hash,
      ])
      const stats = groups.get(key) ?? { items: [], sessions: new Set<string>(), used: false }
      stats.items.push(item)
      if (delivery.observed && delivery.session) stats.sessions.add(delivery.session)
      stats.used ||= item.use === 'used'
      groups.set(key, stats)
    }
  for (const stats of groups.values())
    for (const item of stats.items) {
      item.observedSessions = stats.sessions.size
      item.use = stats.used
        ? 'used'
        : (item.type === 'skill' || item.type === 'file') &&
            stats.sessions.size >= config.minObservedSessions
          ? 'unused'
          : 'unknown'
    }
  return result
}

export interface UseEvent {
  role: string
  kind: string
  text: string
  at: number | null
  tool?: string
}
/** Explicit memory citations, prompt identifiers, or actual file/skill load calls.
 * User/system/tool-result text never counts as evidence that the agent used it. */
export function observeDelivery(
  db: Database,
  delivery: CostDelivery,
  events: UseEvent[],
  complete: boolean,
  source: string,
  now = new Date(),
): void {
  const mark = db.prepare(
    'INSERT OR IGNORE INTO context_uses (delivery_id, item, at, evidence) VALUES (?, ?, ?, ?)',
  )
  for (const item of delivery.items.filter((i) => !i.cut && i.type !== 'computed')) {
    const event = events.find((event) => {
      if (event.role !== 'assistant') return false
      if (item.type === 'memory') {
        const id = item.id.slice(7)
        return [id, id.slice(0, 8)].some(
          (id) => event.text.includes(`[M:${id}]`) || event.text.includes(`[G:${id}]`),
        )
      }
      if (item.type === 'prompt' || item.type === 'rule') return event.text.includes(item.id)
      return (
        event.kind === 'tool_call' &&
        /read|view|load|skill|exec|bash|shell|run_command/i.test(event.tool ?? '') &&
        event.text.includes(item.id.slice(item.id.indexOf(':') + 1))
      )
    })
    if (event) mark.run(delivery.id, item.id, now.toISOString(), `${event.kind}:${item.type}`)
  }
  db.prepare(`INSERT INTO context_observations (delivery_id, observed_at, complete, source) VALUES (?, ?, ?, ?)
    ON CONFLICT(delivery_id) DO UPDATE SET observed_at = excluded.observed_at, complete = excluded.complete, source = excluded.source`).run(
    delivery.id,
    now.toISOString(),
    complete ? 1 : 0,
    source,
  )
}

/** The session's context fill as Tether last read it; kept even when use evidence is partial. */
export function recordContextFill(db: Database, deliveryId: number, tokens: number | null): void {
  db.prepare('UPDATE context_observations SET context_tokens = ? WHERE delivery_id = ?').run(
    tokens,
    deliveryId,
  )
}

export function unusedItems(
  deliveries: CostDelivery[],
): { title: string; id: string; tool: string; role: string | null; project: string | null }[] {
  const found = new Map<string, ReturnType<typeof unusedItems>[number]>()
  const latest = new Map<string, CostDelivery>()
  for (const d of deliveries) {
    const key = JSON.stringify([d.tool, d.role, d.project])
    const before = latest.get(key)
    if (!before || d.at > before.at || (d.at === before.at && d.id > before.id)) latest.set(key, d)
  }
  for (const d of latest.values())
    for (const i of d.items)
      if (i.use === 'unused')
        found.set(JSON.stringify([d.tool, d.role, d.project, i.id]), {
          title: i.title,
          id: i.id,
          tool: d.tool,
          role: d.role,
          project: d.project,
        })
  return [...found.values()]
}

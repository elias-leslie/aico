// The models Aico knows: static curated entries (data/models.json) plus an optional
// `models.discovered.json` overlay written by CLI probes (7-day `new` badge).
// Static entries always win on id/alias collisions, and `st models route` reads
// explicit launch-policy rows so it never auto-adopts unrouted discovered models.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import data from '../data/models.json' with { type: 'json' }

export const NEW_MODEL_BADGE_DAYS = 7
export const NEW_MODEL_BADGE_MS = NEW_MODEL_BADGE_DAYS * 24 * 60 * 60 * 1000
export const DISCOVERED_MODELS_FILENAME = 'models.discovered.json'

const SIBLING_DISCOVERED_PATH = fileURLToPath(
  new URL(`../data/${DISCOVERED_MODELS_FILENAME}`, import.meta.url),
)

export interface Model {
  id: string
  name: string
  /** Whose subscription or CLI serves it: claude, codex, opencode-go. */
  provider: string
  family: string
  aliases: string[]
  context_window?: number
  max_output_tokens?: number
  /** True when loaded from a `models.discovered.json` overlay rather than static `models.json`. */
  discovered?: boolean
  /** ISO timestamp when this model was first discovered by a CLI probe. */
  firstSeenAt?: string
  /** Tool slug that discovered this model (e.g. `pi`). */
  discoveredBy?: string
}

export interface DiscoveredModelEntry {
  id: string
  name: string
  provider: string
  family: string
  aliases?: string[]
  context_window?: number
  max_output_tokens?: number
  firstSeenAt: string
  lastSeenAt?: string
  discoveredBy?: string
}

export interface DiscoveredModelInput {
  id: string
  name?: string
  provider: string
  family?: string
  aliases?: string[]
  context_window?: number
  max_output_tokens?: number
  discoveredBy?: string
}

export interface DiscoveredModelsFile {
  version: 1
  updatedAt: string
  models: DiscoveredModelEntry[]
  /** IDs from each successful picker probe, keyed by tool or remote/tool. */
  listed?: Record<string, string[]>
}

export interface CatalogModel extends Model {
  /** True when discovered via overlay and within the 7-day `new` badge window. */
  isNew: boolean
  listed?: Record<string, boolean>
}

export interface CatalogOptions {
  /** Tool picker snapshots, independent of whether discovered IDs may be resolved. */
  listed?: Record<string, string[]>
  /** Explicit discovered overlay entries (takes precedence over reading disk). */
  discovered?: readonly DiscoveredModelEntry[]
  /** Explicit path to `models.discovered.json`; `null` disables disk overlay reads. */
  overlayPath?: string | null
  /** Aico data directory containing `models.discovered.json`. */
  dataDir?: string | null
}

export const MODELS: readonly Model[] = data.models

/** Path of the discovered-models overlay in Aico's data directory. */
export function discoveredModelsPath(dataDir: string): string {
  return join(dataDir, DISCOVERED_MODELS_FILENAME)
}

/** No listing, including after a failed probe, is not evidence of removal. */
export function readModelListings(dataDir: string): Record<string, string[]> {
  try {
    const { listed } = JSON.parse(readFileSync(discoveredModelsPath(dataDir), 'utf8'))
    return Object.fromEntries(
      Object.entries(listed).filter(
        ([, ids]) =>
          Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === 'string'),
      ),
    ) as Record<string, string[]>
  } catch {
    return {}
  }
}

/** True iff this model came from a discovered overlay and is within the 7-day `new` badge window. */
export function isModelNew(
  model: Pick<Model, 'discovered' | 'firstSeenAt'>,
  now: Date = new Date(),
): boolean {
  if (!model.discovered || typeof model.firstSeenAt !== 'string') return false
  const seenMs = Date.parse(model.firstSeenAt)
  if (Number.isNaN(seenMs)) return false
  return now.getTime() - seenMs <= NEW_MODEL_BADGE_MS
}

function inferFamily(id: string): string {
  const leaf = id.includes('/') ? (id.split('/').pop() ?? id) : id
  const parts = leaf.split('-').filter(Boolean)
  return parts.slice(0, 2).join('-') || leaf
}

function validDiscoveredEntry(raw: unknown): DiscoveredModelEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id.trim()) return null
  if (typeof item.provider !== 'string' || !item.provider.trim()) return null
  if (typeof item.firstSeenAt !== 'string' || Number.isNaN(Date.parse(item.firstSeenAt)))
    return null
  const id = item.id.trim()
  const provider = item.provider.trim()
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
  const family =
    typeof item.family === 'string' && item.family.trim() ? item.family.trim() : inferFamily(id)
  const aliases = Array.isArray(item.aliases)
    ? item.aliases.filter((alias): alias is string => typeof alias === 'string' && alias.length > 0)
    : undefined
  const context_window =
    typeof item.context_window === 'number' && item.context_window > 0
      ? item.context_window
      : undefined
  const max_output_tokens =
    typeof item.max_output_tokens === 'number' && item.max_output_tokens > 0
      ? item.max_output_tokens
      : undefined
  const lastSeenAt =
    typeof item.lastSeenAt === 'string' && !Number.isNaN(Date.parse(item.lastSeenAt))
      ? item.lastSeenAt
      : undefined
  const discoveredBy =
    typeof item.discoveredBy === 'string' && item.discoveredBy.trim()
      ? item.discoveredBy.trim()
      : undefined
  return {
    id,
    name,
    provider,
    family,
    ...(aliases?.length ? { aliases } : {}),
    ...(context_window !== undefined ? { context_window } : {}),
    ...(max_output_tokens !== undefined ? { max_output_tokens } : {}),
    firstSeenAt: item.firstSeenAt,
    ...(lastSeenAt ? { lastSeenAt } : {}),
    ...(discoveredBy ? { discoveredBy } : {}),
  }
}

/** Read a `models.discovered.json` overlay file; missing or malformed files yield `[]`. */
export function readDiscoveredModels(filePath: string): DiscoveredModelEntry[] {
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
        : []
    const entries: DiscoveredModelEntry[] = []
    const seen = new Set<string>()
    for (const raw of rawList) {
      const entry = validDiscoveredEntry(raw)
      if (!entry || seen.has(entry.id)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
    return entries
  } catch {
    return []
  }
}

/** Merge newly probed models with existing overlay entries, preserving original `firstSeenAt`
 * timestamps and omitting models already curated in static `models.json`. */
export function mergeDiscoveredModels(
  existing: readonly DiscoveredModelEntry[],
  incoming: readonly DiscoveredModelInput[],
  staticModels: readonly Model[] = MODELS,
  nowIso: string = new Date().toISOString(),
): DiscoveredModelEntry[] {
  const staticIds = new Set(staticModels.map((model) => model.id.toLowerCase()))
  const byId = new Map<string, DiscoveredModelEntry>()
  for (const entry of existing) {
    if (staticIds.has(entry.id.toLowerCase())) continue
    byId.set(entry.id, entry)
  }
  for (const item of incoming) {
    const id = item.id.trim()
    const provider = item.provider.trim()
    if (!id || !provider || staticIds.has(id.toLowerCase())) continue
    const prev = byId.get(id)
    const merged: DiscoveredModelEntry = {
      id,
      name: item.name?.trim() || prev?.name || id,
      provider,
      family: item.family?.trim() || prev?.family || inferFamily(id),
      ...(item.aliases?.length
        ? { aliases: item.aliases }
        : prev?.aliases?.length
          ? { aliases: prev.aliases }
          : {}),
      ...(item.context_window !== undefined
        ? { context_window: item.context_window }
        : prev?.context_window !== undefined
          ? { context_window: prev.context_window }
          : {}),
      ...(item.max_output_tokens !== undefined
        ? { max_output_tokens: item.max_output_tokens }
        : prev?.max_output_tokens !== undefined
          ? { max_output_tokens: prev.max_output_tokens }
          : {}),
      firstSeenAt: prev?.firstSeenAt ?? nowIso,
      lastSeenAt: nowIso,
      ...(item.discoveredBy
        ? { discoveredBy: item.discoveredBy }
        : prev?.discoveredBy
          ? { discoveredBy: prev.discoveredBy }
          : {}),
    }
    byId.set(id, merged)
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** Atomically persist `models.discovered.json`. */
export function writeDiscoveredModels(
  filePath: string,
  models: readonly DiscoveredModelEntry[],
  nowIso: string = new Date().toISOString(),
  listed?: Record<string, string[]>,
): DiscoveredModelsFile {
  const payload: DiscoveredModelsFile = {
    version: 1,
    updatedAt: nowIso,
    models: [...models],
    ...(listed && { listed }),
  }
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(tempPath, filePath)
  return payload
}

function overlayEntriesFor(
  models: readonly Model[],
  options?: CatalogOptions,
): readonly DiscoveredModelEntry[] {
  if (options?.discovered) return options.discovered
  if (options?.overlayPath === null) return []
  if (typeof options?.overlayPath === 'string') return readDiscoveredModels(options.overlayPath)
  if (typeof options?.dataDir === 'string' && options.dataDir.trim()) {
    const primary = readDiscoveredModels(discoveredModelsPath(options.dataDir))
    const sibling = models === MODELS ? readDiscoveredModels(SIBLING_DISCOVERED_PATH) : []
    return [...primary, ...sibling]
  }
  if (options === undefined && models === MODELS) {
    return readDiscoveredModels(SIBLING_DISCOVERED_PATH)
  }
  return []
}

export class Catalog {
  private readonly byId = new Map<string, Model>()
  private readonly aliases = new Map<string, string>()
  private readonly listings = new Map<string, Set<string>>()

  constructor(models: readonly Model[] = MODELS, options?: CatalogOptions) {
    const listed = options?.listed ?? (options?.dataDir ? readModelListings(options.dataDir) : {})
    for (const [tool, ids] of Object.entries(listed))
      if (ids.length) this.listings.set(tool, new Set(ids))
    for (const model of models) {
      this.byId.set(model.id, model)
      for (const alias of model.aliases) this.aliases.set(alias.toLowerCase(), model.id)
    }
    for (const entry of overlayEntriesFor(models, options)) {
      if (this.byId.has(entry.id)) continue
      const overlayModel: Model = {
        id: entry.id,
        name: entry.name,
        provider: entry.provider,
        family: entry.family,
        aliases: entry.aliases ?? [],
        ...(entry.context_window !== undefined ? { context_window: entry.context_window } : {}),
        ...(entry.max_output_tokens !== undefined
          ? { max_output_tokens: entry.max_output_tokens }
          : {}),
        discovered: true,
        firstSeenAt: entry.firstSeenAt,
        ...(entry.discoveredBy ? { discoveredBy: entry.discoveredBy } : {}),
      }
      this.byId.set(overlayModel.id, overlayModel)
      for (const alias of overlayModel.aliases) {
        const key = alias.toLowerCase()
        if (!this.aliases.has(key)) this.aliases.set(key, overlayModel.id)
      }
    }
  }

  /** The canonical id of an alias; any other name passes through. */
  resolve(name: string): string {
    return this.aliases.get(name.toLowerCase()) ?? name
  }

  /** The entry for an id or alias, if Aico knows the model. */
  get(name: string): Model | undefined {
    return this.byId.get(this.resolve(name))
  }

  all(): readonly Model[] {
    return [...this.byId.values()]
  }

  /** An omitted model can still be an accepted alias or a special access program. */
  listed(tool: string, name: string): boolean | undefined {
    return this.listings.get(tool)?.has(this.resolve(name))
  }

  /** All models annotated with their 7-day `isNew` badge state. */
  listWithMeta(now: Date = new Date()): readonly CatalogModel[] {
    return [...this.byId.values()].map((model) => ({
      ...model,
      isNew: isModelNew(model, now),
      ...(this.listings.size && {
        listed: Object.fromEntries(
          [...this.listings].map(([tool, ids]) => [tool, ids.has(model.id)]),
        ),
      }),
    }))
  }
}

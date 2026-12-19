// Typed client and pure state machine for provider CLI updates and the merged
// model catalog overlay (`models.discovered.json`).

import { apiFetch } from '../api-fetch'

export type NormalizedHostState =
  | 'connected'
  | 'off'
  | 'connecting'
  | 'identity_changed'

export interface ProviderToolUpdateStatus {
  host: string
  hostname: string
  tool: string
  name: string
  installedVersion: string | null
  latestVersion: string | null
  behind: boolean
  liveSessions: number
  installPath: string | null
  updateCommand: string[] | null
  inPlaceNpm: boolean
  warnInPlaceNpm: boolean
  latestPackage: string | null
  configSource: 'host-config' | 'discovered' | 'none'
  canUpdate: boolean
  hostOnline: boolean
  hostState: NormalizedHostState
}

export interface ProviderHostStatus {
  host: string
  hostname: string
  owned: boolean
  online: boolean
  state: NormalizedHostState
  rawState: string
  versionsUnavailable?: boolean
  sessionsUnavailable?: boolean
  liveSessions: number
  tools: ProviderToolUpdateStatus[]
}

export type UpdateTargetOutcome =
  | 'pending'
  | 'running'
  | 'updated'
  | 'unchanged'
  | 'failed'
  | 'unverified'
  | 'skipped_off'

export type UpdateRunOutcome =
  | 'running'
  | 'updated'
  | 'unchanged'
  | 'failed'
  | 'unverified'
  | 'skipped'

export interface ProviderUpdateRunTarget {
  host: string
  hostname: string
  tool: string
  name: string
  beforeVersion: string | null
  afterVersion: string | null
  latestVersion: string | null
  outcome: UpdateTargetOutcome
  error: string | null
  startedAt: number | null
  finishedAt: number | null
}

export interface ProviderUpdateRun {
  runId: string
  status: 'running' | 'done'
  outcome: UpdateRunOutcome
  completed: number
  total: number
  startedAt: number
  finishedAt: number | null
  targets: ProviderUpdateRunTarget[]
}

export interface ProviderUpdatesSnapshot {
  sessionsUnavailable?: boolean
  checkedAt: number | null
  checking: boolean
  behindCount: number
  hosts: ProviderHostStatus[]
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  models: {
    total: number
    discoveredCount: number
    newCount: number
    byProvider: Record<string, { total: number; newCount: number }>
  }
}

export interface CatalogModelItem {
  id: string
  name: string
  provider: string
  family: string
  aliases: string[]
  context_window?: number
  max_output_tokens?: number
  discovered?: boolean
  firstSeenAt?: string
  discoveredBy?: string
  listed?: Record<string, boolean>
  isNew: boolean
}

export interface ModelCatalogResponse {
  updatedAt: string | null
  models: CatalogModelItem[]
}

export interface UpdateTargetSelection {
  host: string
  tool: string
}

export type UpdateIndicatorState =
  | { kind: 'hidden' }
  | { kind: 'running'; completed: number; total: number; label: string }
  | { kind: 'success'; label: string }
  | { kind: 'unavailable'; label: string }
  | {
      kind: 'attention'
      outcome: 'failed' | 'unchanged'
      label: string
      fingerprint: string
    }
  | { kind: 'available'; behindCount: number; label: string }

/** Duration the brief success indicator stays visible before clearing cleanly. */
export const UPDATE_SUCCESS_CLEAR_MS = 3000

export const DISMISSED_FINGERPRINT_KEY = 'aico:provider-updates-dismissed'

const TOOL_MODEL_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
  'claude-code': ['claude'],
  codex: ['codex', 'openai'],
  agy: ['gemini', 'antigravity-3p'],
  pi: [
    'google-ai-ultra',
    'opencode-go',
    'openai',
    'claude',
    'gemini',
    'codex',
    'kimi-code',
    'minimax',
    'xai',
    'cloudflare',
  ],
}

/** Deterministic fingerprint of current behind-version state across owned hubs.
 * Dismissing a failed/unchanged ring persists this fingerprint so the sticky ember
 * ring stays dismissed until the version state actually changes. */
export function computeVersionFingerprint(
  status: ProviderUpdatesSnapshot | null,
): string {
  if (!status) return ''
  const parts: string[] = []
  for (const tool of behindToolsOf(status)) {
    parts.push(
      `${tool.host}:${tool.tool}:${tool.installedVersion ?? ''}->${tool.latestVersion ?? ''}`,
    )
  }
  return parts.sort().join('|')
}

export function behindToolsOf(
  status: ProviderUpdatesSnapshot | null,
): ProviderToolUpdateStatus[] {
  if (!status) return []
  const items: ProviderToolUpdateStatus[] = []
  for (const host of status.hosts) {
    if (!host.owned || !host.online || host.versionsUnavailable) continue
    for (const tool of host.tools) {
      if (tool.behind && tool.canUpdate) items.push(tool)
    }
  }
  return items
}

export function retryableToolsOf(
  status: ProviderUpdatesSnapshot | null,
  run: ProviderUpdateRun | null,
): ProviderToolUpdateStatus[] {
  if (run?.status !== 'done') return []
  return behindToolsOf(status).filter((tool) =>
    run.targets.some(
      (target) =>
        target.host === tool.host &&
        target.tool === tool.tool &&
        (target.outcome === 'failed' || target.outcome === 'unchanged'),
    ),
  )
}

export function offHostsOf(
  status: ProviderUpdatesSnapshot | null,
): ProviderHostStatus[] {
  if (!status) return []
  return status.hosts.filter((host) => host.owned && !host.online)
}

export function formatLiveSessionsLabel(count: number): string {
  if (count <= 0) return 'no sessions'
  return count === 1 ? '1 live session' : `${count} live sessions`
}

/** Derive the single footer `↑` indicator visual state from snapshot + run + dismiss state. */
export function deriveIndicatorState(input: {
  status: ProviderUpdatesSnapshot | null
  activeRun: ProviderUpdateRun | null
  lastRun: ProviderUpdateRun | null
  successVisible: boolean
  dismissedFingerprint: string | null
}): UpdateIndicatorState {
  const { status, activeRun, lastRun, successVisible, dismissedFingerprint } =
    input
  if (activeRun && activeRun.status === 'running') {
    const done = Math.min(activeRun.completed, activeRun.total)
    const total = Math.max(activeRun.total, 1)
    return {
      kind: 'running',
      completed: done,
      total,
      label: `Updating tools (${done} of ${total})`,
    }
  }
  if (successVisible) {
    return {
      kind: 'success',
      label: 'Tools updated',
    }
  }
  const fingerprint = computeVersionFingerprint(status)
  if (
    lastRun &&
    lastRun.status === 'done' &&
    (lastRun.outcome === 'failed' || lastRun.outcome === 'unchanged') &&
    retryableToolsOf(status, lastRun).length > 0
  ) {
    const attentionKey = `${lastRun.runId}:${fingerprint}`
    const dismissed =
      dismissedFingerprint !== null &&
      (dismissedFingerprint === fingerprint ||
        dismissedFingerprint === attentionKey)
    if (!dismissed) {
      return {
        kind: 'attention',
        outcome: lastRun.outcome,
        label:
          lastRun.outcome === 'failed'
            ? 'Tool update failed · open to retry or dismiss'
            : 'Tool update finished unchanged · open to retry or dismiss',
        fingerprint: fingerprint || attentionKey,
      }
    }
  }
  const behind = behindToolsOf(status)
  if (behind.length > 0) {
    const names = [...new Set(behind.map((item) => item.name))]
    const list =
      names.length <= 2
        ? names.join(' and ')
        : `${names.slice(0, 2).join(', ')} +${names.length - 2}`
    return {
      kind: 'available',
      behindCount: behind.length,
      label: `Updates ready · ${list}`,
    }
  }
  if (
    status?.hosts.some(
      (host) =>
        host.owned &&
        host.online &&
        (host.versionsUnavailable ||
          host.tools.some((tool) => tool.latestPackage && !tool.latestVersion)),
    )
  ) {
    return { kind: 'unavailable', label: 'Some tool versions are unavailable' }
  }
  return { kind: 'hidden' }
}

/** Return models relevant to a tool slug, placing newly discovered (`isNew`) entries first. */
export function modelsForTool(
  models: readonly CatalogModelItem[],
  toolSlug: string,
  host = 'local',
): CatalogModelItem[] {
  const providers = TOOL_MODEL_PROVIDERS[toolSlug] ?? []
  const picker = host === 'local' ? toolSlug : `${host}/${toolSlug}`
  const matched = models.filter(
    (model) =>
      model.listed?.[picker] ??
      (model.discoveredBy === toolSlug || providers.includes(model.provider)),
  )
  return [...matched].sort((a, b) => {
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1
    if (Boolean(a.discovered) !== Boolean(b.discovered)) {
      return a.discovered ? -1 : 1
    }
    return a.name.localeCompare(b.name)
  })
}

export async function fetchProviderUpdates(): Promise<ProviderUpdatesSnapshot> {
  return apiFetch<ProviderUpdatesSnapshot>(
    '/api/provider-updates',
    undefined,
    'Couldn’t check tool updates',
  )
}

export async function checkProviderUpdates(): Promise<ProviderUpdatesSnapshot> {
  return apiFetch<ProviderUpdatesSnapshot>(
    '/api/provider-updates/check',
    { method: 'POST' },
    'Couldn’t check tool updates',
  )
}

export async function runProviderUpdates(
  targets?: UpdateTargetSelection[],
): Promise<{ runId: string; run: ProviderUpdateRun }> {
  return apiFetch<{ runId: string; run: ProviderUpdateRun }>(
    '/api/provider-updates/run',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(targets ? { targets } : {}),
    },
    'Couldn’t start tool update',
  )
}

async function fetchProviderUpdateLog(runId: string): Promise<{
  runId: string
  run: ProviderUpdateRun
  lines: string[]
  text: string
}> {
  return apiFetch(
    `/api/provider-updates/log/${encodeURIComponent(runId)}`,
    undefined,
    'Couldn’t read update log',
  )
}

export async function fetchModelCatalog(): Promise<ModelCatalogResponse> {
  return apiFetch<ModelCatalogResponse>(
    '/api/models',
    undefined,
    'Couldn’t load models',
  )
}

export interface StreamHandlers {
  onLog: (line: string) => void
  onProgress: (run: ProviderUpdateRun) => void
  onDone: (run: ProviderUpdateRun) => void
  onError?: () => void
}

/** Stream live logs & progress from `GET /api/provider-updates/log/:runId?stream=1`.
 * Falls back to periodic JSON polling when `EventSource` is unavailable. */
export function streamProviderUpdateLog(
  runId: string,
  handlers: StreamHandlers,
): () => void {
  if (typeof globalThis.EventSource === 'function') {
    const source = new EventSource(
      `/api/provider-updates/log/${encodeURIComponent(runId)}?stream=1`,
    )
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      source.close()
    }
    source.addEventListener('log', (event) => {
      if (closed) return
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as {
          line?: string
        }
        if (typeof parsed.line === 'string') handlers.onLog(parsed.line)
      } catch {
        // Ignore malformed SSE event.
      }
    })
    source.addEventListener('progress', (event) => {
      if (closed) return
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as {
          run?: ProviderUpdateRun
        }
        if (parsed.run) handlers.onProgress(parsed.run)
      } catch {
        // Ignore malformed SSE event.
      }
    })
    source.addEventListener('done', (event) => {
      if (closed) return
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as {
          run?: ProviderUpdateRun
        }
        if (parsed.run) handlers.onDone(parsed.run)
      } catch {
        // Ignore malformed SSE event.
      } finally {
        close()
      }
    })
    source.onerror = () => {
      if (closed) return
      close()
      handlers.onError?.()
    }
    return close
  }

  // Fallback polling when EventSource is absent (e.g. unit-test DOM).
  let stopped = false
  let seenCount = 0
  const poll = async () => {
    if (stopped) return
    try {
      const data = await fetchProviderUpdateLog(runId)
      if (stopped) return
      for (const line of data.lines.slice(seenCount)) handlers.onLog(line)
      seenCount = data.lines.length
      if (data.run.status === 'done') {
        stopped = true
        handlers.onDone(data.run)
        return
      }
      handlers.onProgress(data.run)
    } catch {
      if (!stopped) handlers.onError?.()
      stopped = true
      return
    }
    if (!stopped) setTimeout(() => void poll(), 750)
  }
  void poll()
  return () => {
    stopped = true
  }
}

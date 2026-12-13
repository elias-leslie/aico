// Probing an installed tool's version and model catalog the way a pane would
// launch it (same command, PATH and environment), so a bad model is refused
// before a root starts and update/model discovery reads live host facts.

import { execFile } from 'node:child_process'
import { effectiveTuiPath } from './launch'
import type { TuiSpec } from './spec'

const LIST_TIMEOUT_MS = 20_000
const VERSION_TIMEOUT_MS = 10_000
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/

export interface DiscoveredToolModel {
  id: string
  provider: string
  model: string
  contextWindow?: number
  maxOutputTokens?: number
}

export interface ToolVersionProbe {
  version: string | null
  raw: string | null
}

function parseTokenCount(token: string | undefined): number | undefined {
  if (!token) return undefined
  const match = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(token.trim())
  if (!match) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const unit = match[2]?.toLowerCase()
  if (unit === 'm') return Math.round(base * 1_000_000)
  if (unit === 'k') return Math.round(base * 1_000)
  return Math.round(base)
}

/** Extract a semver version from CLI `--version` output (e.g. `codex-cli 0.174.0` -> `0.174.0`). */
export function parseVersionOutput(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = SEMVER_RE.exec(trimmed)
    if (match?.[1]) return match[1]
  }
  return null
}

/** Detailed rows from a `provider  model  [context  max-out …]` table, or null
 * when the output has no such header. */
export function parseModelTableEntries(text: string): DiscoveredToolModel[] | null {
  const rows = text.split('\n').map((line) => line.trim().split(/\s+/))
  const header = rows.findIndex(([provider, model]) => provider === 'provider' && model === 'model')
  if (header < 0) return null
  const headerCols = rows[header] ?? []
  const ctxIdx = headerCols.findIndex((col) => col.toLowerCase().startsWith('context'))
  const maxOutIdx = headerCols.findIndex((col) => col.toLowerCase().startsWith('max-out'))
  const seen = new Set<string>()
  const entries: DiscoveredToolModel[] = []
  for (const cols of rows.slice(header + 1)) {
    const [provider, model] = cols
    if (!provider || !model) continue
    const id = `${provider}/${model}`
    if (seen.has(id)) continue
    seen.add(id)
    const contextWindow = ctxIdx >= 0 ? parseTokenCount(cols[ctxIdx]) : undefined
    const maxOutputTokens = maxOutIdx >= 0 ? parseTokenCount(cols[maxOutIdx]) : undefined
    entries.push({
      id,
      provider,
      model,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    })
  }
  return entries
}

/** Provider/model pairs from a `provider  model  …` table, or null when the
 * output has no such header. */
export function parseModelTable(text: string): Set<string> | null {
  const entries = parseModelTableEntries(text)
  if (entries === null) return null
  return new Set(entries.map((entry) => entry.id))
}

/** Agy's tab-separated picker includes a progress line and a separate third-party pool. */
function agyModels(text: string): DiscoveredToolModel[] {
  const models = new Map<string, DiscoveredToolModel>()
  for (const line of text.split('\n')) {
    const [id, label] = line.trim().split('\t')
    if (!id || !label || !/^[a-z0-9][a-z0-9._-]+$/i.test(id)) continue
    const provider = id.startsWith('gemini-') ? 'gemini' : 'antigravity-3p'
    models.set(id, { id, model: label, provider })
  }
  return [...models.values()]
}

/** Run the tool's declared `versionArgs` on the pane PATH and parse its version. */
export function probeToolVersion(
  spec: TuiSpec,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<ToolVersionProbe> {
  const args = spec.versionArgs
  const command = spec.command[0]
  if (!args?.length || !command) return Promise.resolve({ version: null, raw: null })
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', 'exec "$@"', 'aico-tool-version', command, ...args],
      {
        env: { ...baseEnv, ...(spec.env ?? {}), PATH: effectiveTuiPath(spec, baseEnv) },
        timeout: VERSION_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ version: null, raw: null })
          return
        }
        const combined = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim()
        const firstLine =
          combined
            .split('\n')
            .map((line) => line.trim())
            .find(Boolean) ?? null
        resolve({ version: parseVersionOutput(combined), raw: firstLine })
      },
    )
  })
}

/** Run the tool's declared `listModels` flags on the pane PATH and return parsed rows,
 * or null when the tool has no list command or probing fails. */
export function probeToolModels(
  spec: TuiSpec,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredToolModel[] | null> {
  const list = spec.modelSelection?.listModels
  const command = spec.command[0]
  if (!list?.length || !command) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', 'exec "$@"', 'aico-list-models', command, ...list],
      {
        env: { ...baseEnv, ...(spec.env ?? {}), PATH: effectiveTuiPath(spec, baseEnv) },
        timeout: LIST_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        const parse = spec.modelSelection?.listFormat === 'agy' ? agyModels : parseModelTableEntries
        const models = error ? null : parse(String(stdout))
        resolve(models && models.length > 0 ? models : null)
      },
    )
  })
}

/** True or false when the tool listed its models; null when it has no list
 * command or the list could not be read (the launch then goes ahead). */
export async function listsModel(spec: TuiSpec, model: string): Promise<boolean | null> {
  // Agy accepts aliases such as gemini-4-neon that its picker doesn't include.
  if (spec.modelSelection?.listFormat === 'agy') return null
  const models = await probeToolModels(spec)
  return models ? models.some((entry) => entry.id === model) : null
}

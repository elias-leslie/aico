// Per-host provider CLI version, install-path, update-config, and model probes.
// Host-specific install paths and update commands come from per-host JSON config
// rows (`provider-updates.json`) or live binary resolution on this host — never
// hardcoded inside TUI adapters.

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, hostname as osHostname } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { launcherAvailable } from '@aico/session-engine/engine'
import type { AgentTool } from '@aico/session-engine/tools'
import { effectiveTuiPath } from '@aico/session-engine/tui/launch'
import {
  type DiscoveredToolModel,
  probeToolModels,
  probeToolVersion,
  type ToolVersionProbe,
} from '@aico/session-engine/tui/models'
import { toolSpec } from '@aico/session-engine/tui/registry'
import type { TuiSpec } from '@aico/session-engine/tui/spec'

export interface HostToolUpdateRow {
  installPath: string | null
  updateCommand: string[] | null
  inPlaceNpm: boolean
  latestPackage: string | null
  source: 'host-config' | 'discovered' | 'none'
}

export interface ToolUpdateConfigOverride {
  installPath?: string | null
  updateCommand?: string[] | null
  inPlaceNpm?: boolean
  latestPackage?: string | null
}

export interface ProviderUpdatesConfigFile {
  defaults?: Record<string, ToolUpdateConfigOverride>
  tools?: Record<string, ToolUpdateConfigOverride>
  hosts?: Record<string, Record<string, ToolUpdateConfigOverride>>
}

export interface ToolVersionSnapshot {
  slug: string
  name: string
  enabled: boolean
  aliases: string[]
  launchable: boolean | null
  installedVersion: string | null
  rawVersion: string | null
  installPath: string | null
  resolvedPath: string | null
  updateConfig: HostToolUpdateRow
  discoveredModels?: DiscoveredToolModel[]
}

export interface HostToolVersionsResponse {
  hostname: string
  checkedAt: number
  items: ToolVersionSnapshot[]
}

const NPM_LIB_RE = /^(.*)\/lib\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/
const CLAUDE_VERSIONS_RE = /\/\.local\/share\/claude\/versions\//
const PI_MANAGED_RE = /\/\.pi\/agent\/(?:bin\/pi|install\/)/

function providerUpdatesConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.TETHER_TOOL_UPDATES_FILE?.trim() || env.AICO_PROVIDER_UPDATES_CONFIG?.trim()
  if (explicit) return explicit
  const configRoot = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), '.config')
  return join(configRoot, 'aico', 'provider-updates.json')
}

function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  if (value === '~') return env.HOME || homedir()
  if (value.startsWith('~/')) return join(env.HOME || homedir(), value.slice(2))
  return value
}

function parseOverride(raw: unknown, env: NodeJS.ProcessEnv): ToolUpdateConfigOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: ToolUpdateConfigOverride = {}
  if (typeof obj.installPath === 'string' && obj.installPath.trim()) {
    out.installPath = expandHome(obj.installPath.trim(), env)
  } else if (obj.installPath === null) {
    out.installPath = null
  }
  if (Array.isArray(obj.updateCommand)) {
    const argv = obj.updateCommand.filter(
      (word): word is string => typeof word === 'string' && word.length > 0,
    )
    out.updateCommand = argv.length > 0 ? argv : null
  } else if (obj.updateCommand === null) {
    out.updateCommand = null
  }
  if (typeof obj.inPlaceNpm === 'boolean') out.inPlaceNpm = obj.inPlaceNpm
  if (typeof obj.latestPackage === 'string' && obj.latestPackage.trim()) {
    out.latestPackage = obj.latestPackage.trim()
  } else if (obj.latestPackage === null) {
    out.latestPackage = null
  }
  return out
}

function parseSection(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): Record<string, ToolUpdateConfigOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, ToolUpdateConfigOverride> = {}
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseOverride(value, env)
    if (parsed) result[slug] = parsed
  }
  return result
}

/** Read per-host tool update overrides from JSON; missing or malformed files return empty maps. */
export function loadToolUpdateOverrides(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = providerUpdatesConfigPath(env),
): ProviderUpdatesConfigFile {
  if (!existsSync(configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const obj = parsed as Record<string, unknown>
    const hosts: Record<string, Record<string, ToolUpdateConfigOverride>> = {}
    if (obj.hosts && typeof obj.hosts === 'object' && !Array.isArray(obj.hosts)) {
      for (const [hostKey, hostVal] of Object.entries(obj.hosts as Record<string, unknown>)) {
        hosts[hostKey.toLowerCase()] = parseSection(hostVal, env)
      }
    }
    return {
      defaults: parseSection(obj.defaults, env),
      tools: parseSection(obj.tools, env),
      hosts,
    }
  } catch {
    return {}
  }
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function safeRealpath(filePath: string): string | null {
  try {
    return realpathSync(filePath)
  } catch {
    return null
  }
}

/** Locate the executable on the pane PATH and resolve symlinks + native wrapper targets. */
function resolveToolPaths(
  spec: TuiSpec,
  env: NodeJS.ProcessEnv = process.env,
): { installPath: string | null; resolvedPath: string | null; underlyingPath: string | null } {
  const command = spec.command[0]
  if (!command) return { installPath: null, resolvedPath: null, underlyingPath: null }
  let installPath: string | null = null
  if (isAbsolute(command)) {
    if (isExecutable(command)) installPath = command
  } else if (!command.includes('/')) {
    const pathEnv = effectiveTuiPath(spec, env)
    for (const dir of pathEnv.split(':')) {
      if (!dir) continue
      const candidate = join(dir, command)
      if (isExecutable(candidate)) {
        installPath = candidate
        break
      }
    }
  }
  const resolvedPath = installPath ? safeRealpath(installPath) : null
  let underlyingPath: string | null = null
  if (spec.blankSlateNative?.kind === 'home') {
    const home = env.HOME || homedir()
    const nativeCandidate = env[spec.blankSlateNative.variable]?.trim()
      ? expandHome(env[spec.blankSlateNative.variable]!.trim(), env)
      : join(home, spec.blankSlateNative.path)
    if (isExecutable(nativeCandidate)) {
      underlyingPath = safeRealpath(nativeCandidate) ?? nativeCandidate
    }
  }
  return { installPath, resolvedPath, underlyingPath }
}

/** Derive per-host tool update config from explicit host JSON rows, else from live binary layout. */
export function deriveHostToolUpdateConfig(
  slug: string,
  host: string,
  paths: { installPath: string | null; resolvedPath: string | null; underlyingPath: string | null },
  overrides: ProviderUpdatesConfigFile,
): HostToolUpdateRow {
  const hostRow = overrides.hosts?.[host.toLowerCase()]?.[slug]
  const defaultRow = overrides.defaults?.[slug] ?? overrides.tools?.[slug]
  const discovered = discoverFromPaths(slug, paths)
  const merged = hostRow ?? defaultRow
  if (merged) {
    return {
      installPath: merged.installPath !== undefined ? merged.installPath : discovered.installPath,
      updateCommand:
        merged.updateCommand !== undefined ? merged.updateCommand : discovered.updateCommand,
      inPlaceNpm: merged.inPlaceNpm !== undefined ? merged.inPlaceNpm : discovered.inPlaceNpm,
      latestPackage:
        merged.latestPackage !== undefined ? merged.latestPackage : discovered.latestPackage,
      source: 'host-config',
    }
  }
  return discovered
}

function discoverFromPaths(
  slug: string,
  paths: { installPath: string | null; resolvedPath: string | null; underlyingPath: string | null },
): HostToolUpdateRow {
  const installPath = paths.installPath ?? paths.underlyingPath
  const candidates = [paths.resolvedPath, paths.underlyingPath, paths.installPath].filter(
    (item): item is string => Boolean(item),
  )

  for (const candidate of candidates) {
    if (PI_MANAGED_RE.test(candidate)) {
      return {
        installPath,
        updateCommand: [paths.installPath ?? 'pi', 'update'],
        inPlaceNpm: false,
        latestPackage: '@earendil-works/pi-coding-agent',
        source: 'discovered',
      }
    }
  }

  for (const candidate of candidates) {
    if (CLAUDE_VERSIONS_RE.test(candidate)) {
      return {
        installPath,
        updateCommand: [paths.installPath ?? 'claude', 'update'],
        inPlaceNpm: false,
        latestPackage: '@anthropic-ai/claude-code',
        source: 'discovered',
      }
    }
  }

  for (const candidate of candidates) {
    const npmMatch = NPM_LIB_RE.exec(candidate)
    if (npmMatch?.[1] && npmMatch[2]) {
      const prefix = npmMatch[1]
      const pkg = npmMatch[2]
      return {
        installPath,
        updateCommand: ['npm', 'install', '-g', '--prefix', prefix, `${pkg}@latest`],
        inPlaceNpm: true,
        latestPackage: pkg,
        source: 'discovered',
      }
    }
  }

  return {
    installPath,
    updateCommand: null,
    inPlaceNpm: false,
    latestPackage: null,
    source: 'none',
  }
}

export interface ProbeHostToolsOptions {
  hostname?: string
  env?: NodeJS.ProcessEnv
  configPath?: string
  includeModels?: boolean
  now?: () => number
  checkAvailable?: (spec: TuiSpec) => Promise<boolean | null>
  probeVersion?: (spec: TuiSpec, env: NodeJS.ProcessEnv) => Promise<ToolVersionProbe>
  probeModels?: (spec: TuiSpec, env: NodeJS.ProcessEnv) => Promise<DiscoveredToolModel[] | null>
  resolvePaths?: (
    spec: TuiSpec,
    env: NodeJS.ProcessEnv,
  ) => { installPath: string | null; resolvedPath: string | null; underlyingPath: string | null }
}

/** Probe installed versions, resolved paths, update configs, and optional models for all tools on this host. */
export async function probeHostToolVersions(
  tools: readonly AgentTool[],
  options: ProbeHostToolsOptions = {},
): Promise<HostToolVersionsResponse> {
  const env = options.env ?? process.env
  const host = options.hostname ?? osHostname()
  const overrides = loadToolUpdateOverrides(env, options.configPath)
  const checkAvailable = options.checkAvailable ?? launcherAvailable
  const probeVersion = options.probeVersion ?? probeToolVersion
  const probeModels = options.probeModels ?? probeToolModels
  const resolvePaths = options.resolvePaths ?? resolveToolPaths
  const includeModels = options.includeModels === true

  const agentTools = tools.filter((tool) => tool.argv.length > 0)
  const items = await Promise.all(
    agentTools.map(async (tool): Promise<ToolVersionSnapshot> => {
      const spec = toolSpec(tool)
      const launchable = tool.enabled ? await checkAvailable(spec) : null
      const paths = resolvePaths(spec, env)
      const updateConfig = deriveHostToolUpdateConfig(tool.slug, host, paths, overrides)
      const canProbe = launchable !== false && Boolean(paths.installPath || launchable === true)
      const version =
        canProbe && spec.versionArgs?.length
          ? await probeVersion(spec, env)
          : { version: null, raw: null }
      const discoveredModels =
        includeModels && canProbe && spec.modelSelection?.listModels?.length
          ? ((await probeModels(spec, env)) ?? undefined)
          : undefined
      return {
        slug: tool.slug,
        name: tool.name,
        enabled: tool.enabled,
        aliases: tool.aliases,
        launchable,
        installedVersion: version.version,
        rawVersion: version.raw,
        installPath: updateConfig.installPath ?? paths.installPath,
        resolvedPath: paths.resolvedPath ?? paths.underlyingPath,
        updateConfig,
        ...(discoveredModels ? { discoveredModels } : {}),
      }
    }),
  )

  return {
    hostname: host,
    checkedAt: (options.now ?? Date.now)(),
    items,
  }
}

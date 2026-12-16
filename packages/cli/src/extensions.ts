import { spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

export interface Binding {
  id: string
  owner: string
  namespace: string
  manifest: string
  owner_manifest?: string
  /** Projects whose startup tool-usage block lists this extension; absent: every project. */
  projects?: string[]
  executable: string
  execution_source?: string
  /** Only the installed catalog may opt a tool into an offline startup check. */
  probe?: '--help' | '--version'
  collab?: {
    source: 'accepted_runtime' | 'bundled'
    help?: string
    usage?: Manifest['usage']
  }
  grant: { enabled: boolean; effects: string[] }
  arguments?: string[]
  environment?: string[]
  owner_help?: boolean
}
export interface Manifest {
  id: string
  owner: string
  namespace: string
  version: string
  st_contract_versions: number[]
  effects: string[]
  summary: string
  help: Record<string, string>
  help_options?: Record<string, Record<string, number>>
  usage: Record<string, unknown>[]
}
export interface Extension {
  binding: Binding
  manifest: Manifest
  status: string
}
interface Installation {
  state: string
  root: string
  collab: boolean
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((x) => typeof x === 'string')
function inside(root: string, path: string): string {
  if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').includes('..'))
    throw new Error('Expected a project-relative path')
  const target = realpathSync(join(root, path))
  if (relative(realpathSync(root), target).startsWith('..'))
    throw new Error('Extension path escapes its registered root')
  return target
}
export function parseBinding(value: unknown): Binding {
  if (
    !object(value) ||
    !['id', 'owner', 'namespace', 'manifest', 'executable'].every(
      (k) => typeof value[k] === 'string' && value[k],
    )
  )
    throw new Error('Invalid extension binding')
  if (
    !/^[a-z][a-z0-9-]*$/.test(String(value.namespace)) ||
    !/^[a-z0-9][a-z0-9-]*$/.test(String(value.owner))
  )
    throw new Error('Invalid extension namespace or owner')
  if (
    !object(value.grant) ||
    typeof value.grant.enabled !== 'boolean' ||
    !strings(value.grant.effects)
  )
    throw new Error('Invalid extension grant')
  if (
    value.environment !== undefined &&
    (!strings(value.environment) ||
      value.environment.some(
        (k) =>
          !/^[A-Z][A-Z0-9_]*$/.test(k) ||
          [
            'PYTHONPATH',
            'PYTHONHOME',
            'ST_EXTENSION_CONTEXT',
            'LD_PRELOAD',
            'LD_LIBRARY_PATH',
          ].includes(k),
      ))
  )
    throw new Error('Invalid extension environment')
  if (value.projects !== undefined && !strings(value.projects))
    throw new Error('Invalid extension projects')
  if (value.arguments !== undefined && !strings(value.arguments))
    throw new Error('Invalid extension arguments')
  if (value.probe !== undefined && value.probe !== '--help' && value.probe !== '--version')
    throw new Error('Invalid extension probe')
  if (value.collab !== undefined) {
    const c = value.collab
    if (
      !object(c) ||
      !(c.source === 'accepted_runtime' || (c.source === 'bundled' && value.owner === 'aico')) ||
      (c.help !== undefined && typeof c.help !== 'string') ||
      (c.usage !== undefined && (!Array.isArray(c.usage) || !c.usage.every(object)))
    )
      throw new Error('Invalid collaborator extension')
  }
  if (
    value.execution_source !== undefined &&
    !['checkout', 'accepted_runtime'].includes(String(value.execution_source))
  )
    throw new Error('Invalid execution source')
  for (const name of ['manifest', 'executable', 'owner_manifest']) {
    const path = value[name]
    if (
      path !== undefined &&
      (typeof path !== 'string' ||
        !path ||
        isAbsolute(path) ||
        path.includes('\\') ||
        path.split('/').includes('..'))
    )
      throw new Error('Invalid relative extension path')
  }
  return value as unknown as Binding
}
function parseManifest(value: unknown, binding: Binding): Manifest {
  if (
    !object(value) ||
    value.id !== binding.id ||
    value.owner !== binding.owner ||
    value.namespace !== binding.namespace ||
    !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(String(value.version)) ||
    !Array.isArray(value.st_contract_versions) ||
    !value.st_contract_versions.every((n) => Number.isInteger(n) && Number(n) > 0) ||
    !strings(value.effects) ||
    !object(value.help) ||
    typeof value.help[''] !== 'string' ||
    !Array.isArray(value.usage)
  )
    throw new Error('Invalid extension manifest')
  if (!Object.values(value.help).every((x) => typeof x === 'string'))
    throw new Error('Invalid help')
  return value as unknown as Manifest
}
function acceptedRuntime(b: Binding, state: string): string {
  const owner = join(state, 'projects', b.owner)
  try {
    const source = realpathSync(join(owner, 'current/source'))
    if (relative(realpathSync(join(owner, 'releases')), source).startsWith('..'))
      throw new Error('Owner runtime is outside its accepted releases')
    return source
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new Error(
      `Extension ${b.namespace}: ${b.owner} has no accepted runtime on this host (${join(owner, 'current/source')} is missing)`,
    )
  }
}

export function catalog(
  data: string,
  state: string,
  core: Set<string>,
  collab = false,
): Extension[] {
  const registry = JSON.parse(readFileSync(join(data, 'extensions.json'), 'utf8'))
  if (registry.contractVersion !== 1 || !Array.isArray(registry.bindings))
    throw new Error('Unsupported extension registry version')
  const bindings = registry.bindings.map(parseBinding) as Binding[]
  const relevant = collab ? bindings.filter((b) => b.collab) : bindings
  return relevant.map((binding) => {
    let manifest = parseManifest(
      JSON.parse(
        readFileSync(
          inside(join(data, 'extensions'), binding.manifest.replace(/^extensions\//, '')),
          'utf8',
        ),
      ),
      binding,
    )
    if (binding.owner_manifest) {
      try {
        manifest = parseManifest(
          JSON.parse(
            readFileSync(
              inside(
                collab
                  ? acceptedRuntime(binding, state)
                  : join(state, 'projects', binding.owner, 'current/source'),
                binding.owner_manifest,
              ),
              'utf8',
            ),
          ),
          binding,
        )
      } catch {
        /* Bundled manifest is the passive fallback. */
      }
    }
    // The guest has no workstation desktop, project-specific profiles or private checkout paths.
    if (collab && binding.collab) {
      if (binding.collab.help) manifest.help = { '': binding.collab.help }
      if (binding.collab.usage) manifest.usage = binding.collab.usage
    }
    const collision =
      core.has(binding.namespace) ||
      bindings.filter((b) => b.id === binding.id || b.namespace === binding.namespace).length > 1
    return {
      binding,
      manifest,
      status: collision
        ? 'collision'
        : !manifest.st_contract_versions.includes(1)
          ? 'incompatible'
          : !binding.grant.enabled ||
              manifest.effects.some((x) => !binding.grant.effects.includes(x))
            ? 'denied'
            : 'unverified',
    }
  })
}
export function executable(
  extension: Extension,
  projectRoot: string | undefined,
  installation: Installation,
): string {
  if (extension.status !== 'unverified')
    throw new Error(`Extension ${extension.binding.namespace}: ${extension.status}`)
  const b = extension.binding
  const source = installation.collab ? b.collab?.source : b.execution_source
  let root = projectRoot
  if (source === 'accepted_runtime') root = acceptedRuntime(b, installation.state)
  else if (source === 'bundled' || (!root && b.collab?.source === 'bundled'))
    root = installation.root
  if (!root) throw new Error(`Owner ${b.owner} has no registered root`)
  let path: string
  try {
    path = inside(root, b.executable)
    accessSync(path, constants.X_OK)
  } catch (error) {
    if (!['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    throw new Error(`Install executable for ${b.owner}: ${b.executable}`)
  }
  if (!statSync(path).isFile())
    throw new Error(`Install executable for ${b.owner}: ${b.executable}`)
  return path
}

/** Static discovery never runs an owner. Missing packages stay visible in tools extensions. */
export function discoverable(extensions: Extension[], installation: Installation): Extension[] {
  if (!installation.collab) return extensions
  return extensions.filter((extension) => {
    try {
      executable(extension, undefined, installation)
      return true
    } catch {
      return false
    }
  })
}

/** Probe the resolved entry point itself, bypassing passive help. No login lookup or child output. */
export function checkExtension(
  extension: Extension,
  projectRoot: string | undefined,
  installation: Installation,
  env: NodeJS.ProcessEnv,
  context: unknown,
) {
  const { binding, status } = extension
  if (status !== 'unverified') return { status, diagnostic: 'Blocked by the extension contract' }
  const missing = installation.collab ? 'missing-runtime' : 'missing-dependency'
  let path: string
  try {
    path = executable(extension, projectRoot, installation)
  } catch (error) {
    return {
      status: missing,
      diagnostic: (error as NodeJS.ErrnoException).code
        ? `Cannot access the runtime for ${binding.owner}`
        : (error as Error).message,
    }
  }
  if (!binding.probe)
    return {
      status: 'prerequisites-present',
      diagnostic: 'Executable exists. No startup check defined.',
    }
  const probeEnv = extensionEnvironment(binding, env, context)
  delete probeEnv.GH_TOKEN
  delete probeEnv.GITHUB_TOKEN
  const result = spawnSync(path, [...(binding.arguments ?? []), binding.probe], {
    env: { ...probeEnv, PYTHONDONTWRITEBYTECODE: '1' },
    stdio: 'ignore',
  })
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT')
    return { status: missing, diagnostic: 'The launcher or its interpreter is missing' }
  if (result.status !== 0)
    return { status: 'runtime-error', diagnostic: `Local ${binding.probe} check failed` }
  if (extension.manifest.effects.includes('credentials'))
    return {
      status: 'auth-unknown',
      diagnostic: 'Runtime available. Authentication was not checked.',
    }
  return { status: 'available', diagnostic: `Local ${binding.probe} check passed` }
}
export function passiveHelp(extension: Extension, argv: string[]): string | null {
  if (!argv.length) return extension.manifest.help['']
  if (!argv.includes('--help') && !argv.includes('-h')) return null
  const path: string[] = []
  let route = '',
    nearest = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') return null
    if (arg === '--help' || arg === '-h')
      return (
        extension.manifest.help[route] ??
        (extension.binding.owner_help ? null : extension.manifest.help[nearest])
      )
    if (arg.startsWith('-')) {
      const arity = extension.manifest.help_options?.[route]?.[arg.split('=')[0]]
      if (arity === undefined)
        return extension.binding.owner_help ? null : extension.manifest.help[nearest]
      i += arg.includes('=') ? Math.max(0, arity - 1) : arity
    } else {
      path.push(arg)
      route = path.join(' ')
      if (extension.manifest.help[route]) nearest = route
    }
  }
  return null
}
export const extensionEnvironment = (
  binding: Binding,
  env: NodeJS.ProcessEnv,
  context: unknown,
): NodeJS.ProcessEnv => {
  const allowed = new Set([
    'HOME',
    'USER',
    'LOGNAME',
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TERM',
    'COLORTERM',
    'NO_COLOR',
    'TMPDIR',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    ...(binding.environment ?? []),
  ])
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key))),
    ST_EXTENSION_CONTEXT: JSON.stringify(context),
  }
}

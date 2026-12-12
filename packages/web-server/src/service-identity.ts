// Only project-owned declarations can authorize a unit. Discovered names are for display only.
import {
  environmentAddress,
  isLocalAddress,
  type ProjectEnvironment,
} from '@aico/shared/project-environment'
import type { Project } from '@aico/tasks'
import { readIdentityFile } from './projects'

export type Scope = 'user' | 'system'
export type Kind =
  | 'web'
  | 'api'
  | 'worker'
  | 'socket'
  | 'schedule'
  | 'tunnel'
  | 'supporting'
  | 'local'
export interface Declaration {
  unit: string
  scope: Scope
  kind: Kind
  optional: boolean
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const string = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
export const UNIT = /^[A-Za-z0-9][A-Za-z0-9@_.-]*\.(service|socket|timer)$/

export function kindOf(unit: string, fallback: Kind = 'supporting'): Kind {
  if (unit.endsWith('.socket')) return 'socket'
  if (unit.endsWith('.timer')) return 'schedule'
  if (/cloudflared|tunnel/.test(unit)) return 'tunnel'
  if (/[-.](web|frontend)\./.test(unit)) return 'web'
  if (/[-.](api|backend)\./.test(unit)) return 'api'
  if (/[-.](worker|jobs)\./.test(unit)) return 'worker'
  return fallback
}

export function identityOf(project: Project) {
  const data = readIdentityFile(project.root_path)
  const meta = record(data?.project)
  const valid = !meta.id || meta.id === project.id
  const runtime = record(valid && data?.runtime)
  const deployment = record(runtime.deployment)
  const config = record(valid && (data?.services ?? data?.service))
  const hosts = record(valid && data?.hosts)
  const declarations = new Map<string, Declaration>()
  const add = (value: unknown, kind: Kind, optional = false) => {
    const row = record(value)
    const name = string(row.unit ?? value)
    if (!name) return
    const unit = name.includes('.') ? name : `${name}.service`
    const scope = row.scope ?? config.scope ?? deployment.manager ?? 'user'
    if (!UNIT.test(unit) || unit.includes('@.') || (scope !== 'system' && scope !== 'user')) return
    if (!declarations.has(unit))
      declarations.set(unit, { unit, kind: kindOf(unit, kind), scope, optional })
  }
  add(config.frontend, 'web')
  add(config.backend, 'api')
  for (const key of ['units', 'default_workers', 'manual_workers', 'manual', 'optional_workers']) {
    const group = config[key]
    if (Array.isArray(group))
      for (const unit of group) add(unit, 'worker', key === 'optional_workers')
  }
  const guestId = Number.isInteger(deployment.vmid) ? Number(deployment.vmid) : undefined
  const ports = [
    runtime.frontend_port,
    runtime.backend_port,
    ...(Array.isArray(config.ports) ? config.ports : []),
  ].filter((p): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p <= 65535)
  const health = string(
    config.health_endpoint ?? runtime.health_endpoint ?? project.health_endpoint,
  )
  return {
    declarations: [...declarations.values()],
    guestId,
    guestUser:
      deployment.manager !== 'system' &&
      typeof deployment.user === 'string' &&
      /^[a-z_][a-z0-9_-]*$/.test(deployment.user) &&
      typeof deployment.uid === 'number' &&
      Number.isSafeInteger(deployment.uid) &&
      deployment.uid > 0
        ? { name: deployment.user, uid: deployment.uid }
        : undefined,
    guestKind: deployment.guest_type === 'lxc' ? ('ct' as const) : ('vm' as const),
    invalid:
      meta.id !== project.id ||
      (runtime.deployment != null && (deployment.kind !== 'proxmox' || !guestId)) ||
      !!runtime.runtime_user,
    retired: ['retired', 'archived'].includes(string(meta.lifecycle)),
    ports: [...new Set(ports)],
    healthEndpoint: /^\/(?!\/)[^\s?#]*$/.test(health) ? health : undefined,
    url: string(config.url ?? runtime.url),
    external: config.externallyManaged === true || config.externally_managed === true,
    frontend: string(hosts.production_frontend ?? hosts.browser_frontend),
    local: string(hosts.local_frontend),
  }
}

export type Identity = ReturnType<typeof identityOf>
export function addressOf(
  project: Project,
  env: ProjectEnvironment | undefined,
  identity: Identity,
) {
  const { frontend } = identity
  const host = /^(?:[\w.-]+|\[::1\])(?::\d+)?$/.test(frontend) ? frontend : ''
  const parsed = host && environmentAddress(`http://${host}`)
  const proxy = parsed ? `${isLocalAddress(parsed) ? 'http' : 'https'}://${host}` : frontend
  const candidates: [string | undefined | null, 'environment' | 'identity' | 'proxy'][] = [
    [env?.url, 'environment'],
  ]
  if (!env || env.tier === 'prod')
    candidates.push(
      [project.public_url, 'proxy'],
      [identity.url, 'identity'],
      [proxy, 'identity'],
      [project.base_url, 'proxy'],
      [identity.local, 'identity'],
    )
  for (const [value, source] of candidates) {
    const url = value && environmentAddress(value)
    if (!url || url.search || url.hash) continue
    return {
      url: value,
      display: url.host + (url.pathname === '/' ? '' : url.pathname),
      localOnly: isLocalAddress(url),
      source,
      ...(identity.external ? { externallyManaged: true } : {}),
    }
  }
}

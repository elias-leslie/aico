import { apiFetch } from '../api-fetch'

export type ServiceState =
  | 'running'
  | 'partial'
  | 'on-demand'
  | 'stopped'
  | 'machine-off'
  | 'setup-needed'
  | 'failed'
  | 'unknown'
  | 'stale'
  | 'starting'
  | 'stopping'
  | 'none'
export type ServiceTier = 'live' | 'test' | 'dev' | 'staging' | 'unspecified'

interface UnitTarget {
  machine: string
  unit: string
  unitScope: 'user' | 'system'
}

export interface ServiceComponent extends Partial<UnitTarget> {
  id: string
  label: string
  kind:
    | 'web'
    | 'api'
    | 'worker'
    | 'socket'
    | 'schedule'
    | 'tunnel'
    | 'supporting'
    | 'local'
  state:
    | 'running'
    | 'listening'
    | 'waiting'
    | 'idle'
    | 'stopped'
    | 'disabled'
    | 'machine-off'
    | 'failed'
    | 'unconfirmed'
    | 'unknown'
    | 'starting'
    | 'stopping'
  stateDetail?: string
  autostart?: boolean | null
  controls: {
    start: boolean
    stop: boolean
    restart: boolean
    autostart: boolean
    reason?: string
  }
}

export interface ServiceEntry {
  id: string
  projectId: string
  projectName: string
  environmentId?: string
  environmentName?: string
  tier: ServiceTier
  address?: {
    url: string
    display: string
    localOnly: boolean
    source: 'environment' | 'identity' | 'proxy'
    externallyManaged?: boolean
  }
  machine?: {
    id: string
    label: string
    kind: 'host' | 'vm' | 'ct'
    guestId?: number
    power: 'on' | 'off' | 'unknown'
    machineLink: string
    autostart?: boolean | null
  }
  state: ServiceState
  summary: string
  note: string
  components: ServiceComponent[]
  ports: number[]
  healthEndpoint?: string
  canControl: boolean
  links: {
    status: string
    machine?: string
    routines: string
    backups: string
    project: string
    environments: string
  }
}

export interface Services {
  updatedAt: string
  stale: boolean
  projects: ServiceEntry[]
  summary: { total: number; counts: Partial<Record<ServiceState, number>> }
  canControl: boolean
}

interface Options {
  project?: string
  fresh?: boolean
  all?: boolean
}

function read(path: string, { project, fresh, all }: Options) {
  const params = new URLSearchParams()
  if (project) params.set('project', project)
  if (fresh) params.set('fresh', '1')
  if (all) params.set('all', '1')
  return apiFetch<Services>(
    params.size ? `${path}?${params}` : path,
    undefined,
    'Couldn’t load services.',
  )
}

export const fetchServices = (options: Options = {}) =>
  read('/api/services', options)
export const fetchProjectServices = (
  id: string,
  options: Omit<Options, 'project'> = {},
) => read(`/api/projects/${encodeURIComponent(id)}/services`, options)

export type ServiceChange = UnitTarget &
  ({ action: 'start' | 'stop' | 'restart' } | { enabled: boolean })

// Only the live unit endpoints accept these targets. Never route through a deployment.
export function changeService(id: string, change: ServiceChange) {
  const endpoint = 'action' in change ? 'action' : 'autostart'
  return apiFetch<Services & { message: string }>(
    `/api/services/${encodeURIComponent(id)}/${endpoint}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    },
    'Couldn’t confirm the change. Check the service state.',
  )
}

// Built-ins track a specialized Status source. Only the server assigns its identity.
export interface BuiltinSource {
  source: 'launch' | 'public' | 'access' | 'group'
  description: string
  intervalMin: number
  paused?: boolean
  phone: boolean
}
export interface MonitorConfig {
  id: string // '' for a new check
  title: string
  target: string // https://example.org/path, host or IP (including IPv6)
  kind: 'web' | 'tcp' | 'tls'
  port: number | null // for non-web
  project: string // optional label
  homeMin: number
  phoneMin: number // 0 disables fallback
  private: boolean // private network, home only
  enabled: boolean
  alerts: boolean // mirrored from Settings > Notifications
  recovery: boolean
  failures: number
  slowMs: number // 0 disables
  certDays: number // 0 disables
  contains: string // optional, web only
}

export const homeMinutes = [1, 5, 15, 30, 60]
export const phoneMinutes = [0, 15, 30, 60]
export const newMonitor: MonitorConfig = {
  id: '',
  title: '',
  target: '',
  kind: 'web',
  port: null,
  project: '',
  homeMin: 5,
  phoneMin: 30,
  private: false,
  enabled: true,
  alerts: false,
  recovery: true,
  failures: 2,
  slowMs: 2000,
  certDays: 14,
  contains: '',
}
export interface Observation {
  at: number // epoch seconds
  state: 'ok' | 'warn' | 'failed' | 'unknown'
  detail: string
  ms: number | null
  days: number | null
}
export interface Monitor extends MonitorConfig {
  builtin?: BuiltinSource
  latest: Observation | null
  next: number | null
}
export interface MonitorList {
  monitors: Monitor[]
  builtins?: Monitor[]
  removedBuiltins?: Monitor[]
}
export interface MonitorHistory {
  start?: number
  columns?: number
  uptime: number | null // percent successful availability, includes reachable but slow
  count: number
  points: { at: number; ms: number | null; state: Observation['state'] }[]
  // Scheduled observations before interval grouping. Failed and unconfirmed
  // checks can have no response time. Older hubs only return the plot.
  diagnostics?: {
    timed: number
    medianMs: number | null
    p95Ms: number | null
    peakMs: number | null
    peakAt: number | null
    failed: number
    warnings: number
    unknown: number
    recent: (Pick<Observation, 'at' | 'detail' | 'ms'> & {
      state: Exclude<Observation['state'], 'ok'>
    })[]
  }
  incidents: { start: number; end: number | null; detail: string }[]
}
export type MonitorAction =
  | { op: 'list' }
  // Existing monitors send the settings shown when editing began. Omitted by older clients.
  | { op: 'save'; monitor: MonitorConfig; previous?: MonitorConfig }
  | { op: 'delete'; id: string; previous?: MonitorConfig }
  | { op: 'check' | 'restore'; id: string }
  | { op: 'history'; id: string; days: 1 | 7 }
// POST /api/monitors or signed POST /api/app/act/monitoring with the above action.
// All return MonitorList except history (MonitorHistory). On Android /items
// and /health also include monitors. Errors {error: string}. No raw HTML or credentials.

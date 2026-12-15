import type {
  Monitor,
  MonitorAction,
  MonitorConfig,
  MonitorHistory,
  MonitorList,
} from '@aico/shared/monitors'
import { apiFetch } from '@/lib/api-fetch'

export type ListAction = Exclude<MonitorAction, { op: 'history' }>

// Never write observations back with configuration.
export function configuration({
  latest,
  next,
  builtin,
  ...config
}: Monitor): MonitorConfig {
  return config
}

export function checkLabel(item: Monitor) {
  if (item.builtin) {
    return {
      launch: 'Launch check',
      public: 'Public page',
      group: 'Shared connection',
      access: 'Sign-in check',
    }[item.builtin.source]
  }
  return { web: 'Website', tcp: 'TCP', tls: 'TLS' }[item.kind]
}

export function request(
  action: ListAction,
  signal?: AbortSignal,
): Promise<MonitorList>
export function request(
  action: Extract<MonitorAction, { op: 'history' }>,
  signal?: AbortSignal,
): Promise<MonitorHistory>
export function request(action: MonitorAction, signal?: AbortSignal) {
  return apiFetch<MonitorList | MonitorHistory>(
    '/api/monitors',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
      signal,
    },
    'Couldn’t reach Monitoring. Try again.',
  )
}

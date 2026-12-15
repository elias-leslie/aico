import { LAUNCH_SITE, type NoticeChannel } from '@aico/notify'
import { monitoredSites as summitflow } from '@aico/ops/monitored-sites'
import {
  type BuiltinSource,
  type Monitor,
  type MonitorConfig,
  newMonitor,
} from '@aico/shared/monitors'
import { siteChecks } from '@aico/shared/site-checks'
import type { WebStore } from './db'
import type { Site } from './site-monitoring'
import { HttpError } from './tether'

const { intervalMin, fallbackMin, groupId, groupTitle } = siteChecks.tracking
function source(
  id: string,
  title: string,
  target: string,
  kind: BuiltinSource['source'],
  description: string,
) {
  const builtin: BuiltinSource = {
    source: kind,
    description,
    intervalMin,
    phone: kind === 'launch' || kind === 'public',
  }
  const config: MonitorConfig = {
    ...newMonitor,
    id,
    title,
    target,
    homeMin: intervalMin,
    phoneMin: 0,
    certDays: 0,
    slowMs: 0,
  }
  return { config, builtin }
}
const sources = new Map(
  [
    source(LAUNCH_SITE.id, LAUNCH_SITE.title, LAUNCH_SITE.title, 'launch', LAUNCH_SITE.detail),
    source(
      groupId,
      groupTitle,
      groupTitle,
      'group',
      'Reports shared problems across the SummitFlow sites. Each site has its own check.',
    ),
    ...summitflow.map((s) =>
      s.public
        ? source(
            s.id,
            s.title,
            s.target,
            'public',
            'Checks that the public homepage responds over HTTPS.',
          )
        : source(
            s.id,
            s.title,
            s.target,
            'access',
            'Checks that visitors reach the expected sign-in page. It does not sign in.',
          ),
    ),
  ].map((s) => [s.config.id, s]),
)

export function builtinSource(id: string) {
  return sources.get(id)?.builtin
}

// Legacy public fallback followed the alert switch. Resolve it at read time
// until the owner explicitly saves a rule, including after a peer first syncs.
export function effectiveBuiltin<T extends MonitorConfig>(
  config: T,
  unedited: boolean,
  builtin: BuiltinSource,
): T {
  if (unedited && config.alerts && builtin.phone) return { ...config, phoneMin: fallbackMin }
  return config
}

export function removedBuiltins(active: { id: string }[]): Monitor[] {
  const ids = new Set(active.map((row) => row.id))
  return Array.from(sources.values())
    .filter(({ config }) => !ids.has(config.id))
    .map(({ config, builtin }) => ({
      ...config,
      enabled: false,
      builtin,
      latest: null,
      next: null,
    }))
}

export function restoreBuiltin(store: WebStore, id: unknown) {
  const found = typeof id === 'string' && sources.get(id)
  if (!found) throw new HttpError(404, 'Choose a removed built-in monitor.')
  store.restoreBuiltinMonitor(found.config)
}

/** Record existing diagnostics once. Tracking never requests a URL or starts another scheduler. */
export class BuiltinMonitors {
  private readonly schedules = new Map<string, { paused: boolean; next: number | null }>()
  constructor(
    private readonly store: WebStore,
    initial: Site[] = [],
  ) {
    store.initBuiltinMonitors(Array.from(sources.values(), ({ config }) => config))
    for (const site of initial) this.record(site)
  }

  source(id: string) {
    const builtin = builtinSource(id)
    if (!builtin) return
    const schedule = this.schedules.get(id)
    return {
      builtin: schedule?.paused ? { ...builtin, paused: true } : builtin,
      next: schedule?.next,
    }
  }

  choice = (id: string, channel: NoticeChannel) => {
    if (sources.has(id) && !this.store.monitorSetting(id)?.enabled) return false
    return this.store.noticeChoice(id, channel)
  }

  settings(m: MonitorConfig): MonitorConfig {
    const found = sources.get(m.id)
    if (!found) throw new HttpError(404, 'Unknown built-in monitor.')
    const { config, builtin } = found
    if (m.target !== config.target || m.kind !== config.kind || m.port !== null || m.private)
      throw new HttpError(422, 'This check has a fixed address. Add a monitor for another address.')
    if (m.homeMin < builtin.intervalMin || (!builtin.phone && m.phoneMin))
      throw new HttpError(422, 'Choose an interval supported by this check.')
    return {
      ...config,
      title: m.title || config.title,
      project: m.project,
      homeMin: m.homeMin,
      phoneMin: m.phoneMin,
      enabled: m.enabled,
      alerts: m.alerts,
      recovery: m.recovery,
    }
  }

  record(site: Site) {
    if (!sources.has(site.id)) return
    this.schedules.set(site.id, { paused: site.state === 'off', next: site.next_at })
    const config = this.store.monitorSetting(site.id)
    if (!config) return { enabled: false, recovery: false, title: site.title }
    const at = site.checked_at
    if (
      !config.enabled ||
      at === null ||
      !Number.isFinite(at) ||
      site.state === 'late' ||
      site.state === 'off'
    )
      return config
    const previous = this.store.latestMonitorSample(site.id, true, true)
    if (
      previous &&
      (at < previous.at ||
        (at === previous.at &&
          (previous.reset || previous.state !== 'unknown' || site.state === 'unknown')))
    )
      return config
    // These diagnostics call a missing sign-in redirect or unreachable page
    // a warning. For the tracked service that is a failed availability test.
    const state = site.state === 'ok' ? 'ok' : site.state === 'unknown' ? 'unknown' : 'failed'
    const incident = state === 'failed' || (state === 'unknown' && previous?.incident === true)
    this.store.appendMonitorSample(site.id, {
      at,
      state,
      detail: site.detail,
      ms: site.responseMs ?? null,
      days: null,
      manual: false,
      incident,
      outage: incident,
      streak: incident ? (previous?.streak ?? 0) + 1 : 0,
    })
    return config
  }
}

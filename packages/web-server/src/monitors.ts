import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { LAUNCH_SITE, type Notifier, type NotifyStore } from '@aico/notify'
import {
  homeMinutes,
  type Monitor,
  type MonitorConfig,
  type MonitorHistory,
  type MonitorList,
  type Observation,
  phoneMinutes,
} from '@aico/shared/monitors'
import { maskKnownSecrets } from '@aico/shared/secrets'
import { siteChecks } from '@aico/shared/site-checks'
import {
  type BuiltinMonitors,
  effectiveBuiltin,
  removedBuiltins,
  restoreBuiltin,
} from './builtin-monitors'
import type { MonitorSample, WebStore } from './db'
import { fromThisMachine } from './guard'
import { objectBody, type Router } from './http'
import { normalizeTarget, probeMonitor } from './monitor-probe'
import { HttpError } from './tether'

const DAY = 86400
const chartColumns = 144
const parallelChecks = 6
export interface MonitorNotices {
  store: Pick<NotifyStore, 'latestForKey'>
  notifier: Pick<Notifier, 'receive'>
}

function invalid(message: string): never {
  throw new HttpError(422, message)
}

function validated(input: unknown, builtins?: BuiltinMonitors): MonitorConfig {
  const raw = objectBody(input)
  const text = (key: string, max: number) => {
    const value = raw[key]
    if (typeof value !== 'string' || value.length > max || /[\r\n\0]/.test(value))
      invalid(`Use up to ${max} characters for ${key}.`)
    if (maskKnownSecrets(value) !== value) invalid('Remove credentials from the monitor.')
    return value
  }
  const number = (key: string, min: number, max: number) => {
    const value = raw[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      invalid(`Enter a whole number from ${min} to ${max} for ${key}.`)
    return value
  }
  const flag = (key: string) => {
    if (typeof raw[key] !== 'boolean') invalid(`Choose on or off for ${key}.`)
    return raw[key]
  }
  const { kind } = raw
  if (kind !== 'web' && kind !== 'tcp' && kind !== 'tls')
    invalid('Choose a website, port or TLS check.')
  const homeMin = number('homeMin', 1, 60)
  const phoneMin = number('phoneMin', 0, 60)
  if (!homeMinutes.includes(homeMin) || !phoneMinutes.includes(phoneMin))
    invalid('Choose a listed check interval.')
  const config: MonitorConfig = {
    id: text('id', 64),
    title: text('title', 80).trim(),
    target: text('target', 1024),
    project: text('project', 100).trim(),
    kind,
    port: kind === 'web' ? null : number('port', 1, 65535),
    homeMin,
    phoneMin,
    private: flag('private'),
    enabled: flag('enabled'),
    alerts: flag('alerts'),
    recovery: flag('recovery'),
    failures: number('failures', 1, 10),
    slowMs: number('slowMs', 0, 60000),
    certDays: number('certDays', 0, 365),
    contains: kind === 'web' ? text('contains', 128) : '',
  }
  if (builtins?.source(config.id)) return builtins.settings(config)
  try {
    const normalized = normalizeTarget(config)
    if (!normalized.title)
      normalized.title = (
        kind === 'web' ? new URL(normalized.target).hostname : normalized.target
      ).slice(0, 80)
    return normalized
  } catch (error) {
    invalid(
      error instanceof Error && !(error instanceof TypeError)
        ? error.message
        : 'Enter a valid address.',
    )
  }
}

function sameService(a: MonitorConfig, b: MonitorConfig) {
  return a.target === b.target && a.port === b.port && a.kind === b.kind && a.private === b.private
}

function visible(sample: Observation | null): Observation | null {
  if (!sample) return null
  const { at, state, detail, ms, days } = sample
  return { at, state, detail, ms, days }
}

// Compact the plotted points only. Compute the percentage and the incident
// boundaries from all actual rounds. Never fill gaps with invented successes.
export function summarize(
  samples: MonitorSample[],
  start: number,
  span: number,
  intervalMin?: number,
): MonitorHistory {
  // Keep every source observation in the denominator. The owner's history
  // interval groups the display only. A brief failure survives even in a long interval.
  const columns = intervalMin
    ? Math.ceil(span / (Math.max(intervalMin, span > DAY ? 30 : 0) * 60))
    : chartColumns
  let count = 0
  let down = 0
  let warnings = 0
  let unknown = 0
  const recent: NonNullable<MonitorHistory['diagnostics']>['recent'] = []
  const times: number[] = []
  let peakAt: number | null = null
  let peakMs: number | null = null
  const points = new Map<number, MonitorHistory['points'][number]>()
  let wasDown = false
  const incidents: MonitorHistory['incidents'] = []
  const rank = { ok: 0, unknown: 1, warn: 2, failed: 3 }
  for (let i = 0; i < samples.length; i++) {
    let sample = samples[i]!
    // Shared results are sorted by time. Resolve provisional readings and
    // duplicates from both hubs before combining different rounds in one bar.
    if (intervalMin && !sample.reset) {
      while (samples[i + 1]?.at === sample.at && !samples[i + 1]?.reset) {
        const other = samples[++i]!
        if (
          sample.state === 'unknown' ||
          (other.state !== 'unknown' && rank[other.state] > rank[sample.state])
        )
          sample = other
      }
    }
    const { at, ms, state } = sample
    if (at < start || at > start + span) continue
    if (sample.reset) {
      const open = incidents.at(-1)
      if (open?.end === null) open.end = at
      continue
    }
    const column = Math.min(columns - 1, Math.floor(((at - start) * columns) / span))
    const earlier = points.get(column)
    const worst = earlier && rank[earlier.state] > rank[state] ? earlier.state : state
    const peak = earlier?.ms != null && (ms == null || ms < earlier.ms) ? earlier.ms : ms
    points.set(column, { at, ms: peak, state: worst })
    if (sample.manual) continue
    if (state !== 'unknown') {
      count++
      if (state === 'failed') down++
      if (state === 'warn') warnings++
      if (ms !== null) {
        times.push(ms)
        if (peakMs === null || ms >= peakMs) {
          peakMs = ms
          peakAt = at
        }
      }
    } else unknown++
    if (state !== 'ok') {
      recent.unshift({ at, ms, state, detail: sample.detail })
      if (recent.length > siteChecks.tracking.recentIssues) recent.pop()
    }
    const open = incidents.at(-1)
    if (sample.outage && !wasDown && open?.end === null) open.end = at
    wasDown = sample.outage === true
    if (sample.incident && (!open || open.end !== null))
      incidents.push({ start: at, end: null, detail: sample.detail })
    if (!sample.incident && state === 'ok' && open?.end === null) open.end = at
  }
  times.sort((a, b) => a - b)
  const timed = times.length
  const center = Math.floor(timed / 2)
  const medianMs = !timed
    ? null
    : timed % 2
      ? times[center]!
      : Math.round((times[center - 1]! + times[center]!) / 2)
  return {
    start,
    diagnostics: {
      timed,
      medianMs,
      p95Ms: times[Math.ceil(timed * 0.95) - 1] ?? null,
      peakAt,
      peakMs,
      failed: down,
      warnings,
      unknown,
      recent,
    },
    columns,
    points: [...points.values()],
    uptime: count ? (100 * (count - down)) / count : null,
    count,
    incidents: incidents.reverse(),
  }
}

export class Monitors {
  private readonly running = new Map<string, { task: Promise<void>; manual: boolean }>()
  constructor(
    private readonly store: WebStore,
    private readonly notify: MonitorNotices,
    private readonly probe: (config: MonitorConfig) => Promise<Observation> = probeMonitor,
    private readonly now: () => number = Date.now,
    readonly builtins?: BuiltinMonitors,
  ) {}

  // The alarm needs configuration, not a copy of the live inbox or response timings.
  preferences(choices = this.store.noticeChoices()) {
    const monitors: MonitorConfig[] = []
    const builtins = []
    for (const { config: row, unedited } of this.store.monitorRules()) {
      const config = { ...row, alerts: choices.get(row.id)?.phone === true }
      const builtin = this.builtins?.source(row.id)?.builtin
      if (builtin) builtins.push({ ...effectiveBuiltin(config, unedited, builtin), builtin })
      else if (row.id.startsWith('site:custom-')) monitors.push(config)
    }
    return { monitors, ...(this.builtins && { builtins }) }
  }

  list(choices = this.store.noticeChoices()): MonitorList {
    const monitors: Monitor[] = []
    const builtins: Monitor[] = []
    const now = Math.floor(this.now() / 1000)
    for (const { config, latest, last, unedited } of this.store.monitorHeads()) {
      const source = this.builtins?.source(config.id)
      const interval = (source?.builtin.intervalMin ?? config.homeMin) * 60
      const m = {
        ...config,
        alerts: choices.get(config.id)?.phone === true,
        latest: visible(latest),
        next:
          config.enabled && !source?.builtin.paused && last
            ? source?.next && source.next > last.at
              ? source.next
              : last.at + interval
            : null,
      }
      // A manual result refreshes the displayed reading without moving the scheduled check.
      const expected = source ? m.next : latest && latest.at + interval
      if (m.enabled && m.latest && expected && now >= expected + interval) {
        m.latest = {
          at: m.latest.at,
          state: 'unknown',
          detail: 'No recent result from the source check.',
          days: null,
          ms: null,
        }
        m.next = null
      }
      if (source) {
        const { builtin } = source
        builtins.push({ ...effectiveBuiltin(m, unedited, builtin), builtin })
      } else if (m.id.startsWith('site:custom-')) monitors.push(m)
    }
    return {
      monitors,
      ...(this.builtins && { builtins, removedBuiltins: removedBuiltins(builtins) }),
    }
  }

  private get(id: unknown) {
    const m = typeof id === 'string' ? this.store.monitorSetting(id) : null
    if (!m) throw new HttpError(404, 'This monitor no longer exists.')
    return { ...m, alerts: this.store.noticeChoice(m.id, 'phone') === true }
  }

  // Compare the same effective settings both clients see, including changes
  // from Notifications and legacy phone fallback. Observations never conflict.
  private forEdit(id: unknown, previous: unknown, rules = this.preferences()) {
    const current =
      rules.monitors.find((m) => m.id === id) ?? rules.builtins?.find((m) => m.id === id)
    if (
      previous !== undefined &&
      (!current ||
        !isDeepStrictEqual(validated(previous, this.builtins), validated(current, this.builtins)))
    )
      throw new HttpError(
        409,
        'This monitor changed or was removed. Refresh Monitoring and try again.',
      )
    if (!current) throw new HttpError(404, 'This monitor no longer exists.')
    return current
  }

  async action(body: Record<string, unknown>): Promise<MonitorList | MonitorHistory> {
    if (body.op === 'list') return this.list()
    if (body.op === 'restore' && this.builtins) {
      restoreBuiltin(this.store, body.id)
      return this.list()
    }
    if (body.op === 'save') {
      const m = validated(body.monitor, this.builtins)
      const rules = this.preferences()
      const previous =
        m.id || body.previous !== undefined ? this.forEdit(m.id, body.previous, rules) : null
      if (!previous) m.id = `site:custom-${randomBytes(10).toString('hex')}`
      if (
        rules.monitors.some(
          (other) => other.id !== m.id && sameService(m, other) && other.contains === m.contains,
        )
      )
        throw new HttpError(409, 'This check is already in Monitoring. Edit it there.')
      const reset = !!previous && !sameService(m, previous)
      const restart =
        !!previous &&
        (previous.enabled !== m.enabled ||
          previous.contains !== m.contains ||
          previous.certDays !== m.certDays ||
          previous.slowMs !== m.slowMs ||
          previous.failures !== m.failures)
      this.store.saveMonitor(m, reset, false, restart)
      if (previous && (reset || restart)) this.retire(previous)
      return this.list()
    }
    const m = body.op === 'delete' ? this.forEdit(body.id, body.previous) : this.get(body.id)
    switch (body.op) {
      case 'history': {
        if (body.days !== 1 && body.days !== 7) invalid('Choose one day or seven days.')
        const span = body.days * DAY
        const start = Math.floor(this.now() / 1000) - span
        return summarize(
          this.store.monitorSamples(m.id, start),
          start,
          span,
          this.builtins?.source(m.id) ? m.homeMin : undefined,
        )
      }
      case 'delete':
        this.store.saveMonitor(m, false, true)
        this.retire(m)
        break
      case 'check':
        if (this.builtins?.source(m.id)) invalid('This diagnostic runs on its own schedule.')
        await this.run(m, true)
        break
      default:
        invalid('Choose a monitor action.')
    }
    return this.list()
  }

  async due() {
    const now = Math.floor(this.now() / 1000)
    const due = this.list().monitors.filter((m) => m.enabled && (m.next ?? 0) <= now)
    const queue = due.values()
    let errors = 0
    const worker = async () => {
      for (const task of queue) {
        try {
          // A queued task may have been edited or paused while another service was slow.
          const current = this.store.monitorSetting(task.id)
          if (current?.enabled) await this.run(current, false)
        } catch {
          errors++
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(due.length, parallelChecks) }, worker))
    if (errors)
      return {
        state: 'warn',
        message: `Aico could not complete ${errors} of ${due.length} service checks.`,
      }
    return {
      message: due.length ? `Checked ${due.length} scheduled services.` : 'No service checks due.',
    }
  }

  private run(m: MonitorConfig, manual: boolean) {
    const policy = this.store.monitorPolicy(m.id)
    if (!policy) return
    const current = this.running.get(policy)
    if (current) {
      if (!manual) current.manual = false
      return current.task
    }
    const run = { manual, task: Promise.resolve() }
    run.task = this.observe(m, policy, run).finally(() => this.running.delete(policy))
    this.running.set(policy, run)
    return run.task
  }

  private async observe(m: MonitorConfig, policy: string, run: { manual: boolean }) {
    const result = await this.probe(m)
    const { manual } = run
    if (this.store.monitorPolicy(m.id) !== policy) return
    const active = this.get(m.id)
    const last = this.store.latestMonitorSample(m.id, true)
    const bad = result.state === 'warn' || result.state === 'failed'
    const streak = bad ? (last?.state === result.state ? last.streak : 0) + 1 : 0
    const confirmed = streak >= active.failures
    const incident = result.state !== 'ok' && (last?.incident === true || confirmed)
    // A slow response or expiring certificate must never mask a later outage.
    const outage = incident && (confirmed ? result.state === 'failed' : last?.outage === true)
    this.store.appendMonitorSample(m.id, { ...result, manual, streak, incident, outage })
    if (!manual && result.state !== 'unknown')
      this.report(active, result, incident, outage && !last?.outage)
  }

  private send(
    key: string,
    severity: 'ok' | 'warning' | 'info',
    title: string,
    body: string,
    source = 'aico',
  ) {
    this.notify.notifier.receive(
      {
        v: 1,
        source,
        key,
        severity,
        title: title.replaceAll('{', '(').replaceAll('}', ')'),
        body,
        kind: severity === 'warning' ? 'alert' : 'info',
        cooldown: 0,
      },
      'local',
    )
  }

  private retire(m: MonitorConfig) {
    const { source, key: base } =
      m.id === LAUNCH_SITE.id ? LAUNCH_SITE : { source: 'aico', key: m.id }
    for (const key of [base, base + ':recovered']) {
      const last = this.notify.store.latestForKey(source, key)
      if (last && last.notice.severity !== 'ok')
        this.send(
          key,
          'ok',
          `Monitoring changed · ${m.title}`,
          'This check changed or stopped.',
          source,
        )
    }
  }

  private report(m: MonitorConfig, sample: Observation, incident: boolean, escalate: boolean) {
    const previous = this.notify.store.latestForKey('aico', m.id)
    const wasOpen = previous?.notice.severity === 'warning'
    const recovered = m.id + ':recovered'
    if (incident && (!wasOpen || escalate)) {
      if (this.notify.store.latestForKey('aico', recovered)?.notice.severity === 'info')
        this.send(recovered, 'ok', `Check restarted · ${m.title}`, 'A new incident started.')
      this.send(
        m.id,
        'warning',
        sample.state === 'failed' ? `Check failed · ${m.title}` : `Service warning · ${m.title}`,
        sample.detail,
      )
    } else if (sample.state === 'ok' && wasOpen) {
      const title = `Service recovered · ${m.title}`
      this.send(m.id, 'ok', title, sample.detail)
      if (
        m.recovery &&
        (m.alerts
          ? previous.pushed
          : previous.notice.desktop_card && this.store.noticeChoice(m.id, 'desktop'))
      )
        this.send(recovered, 'info', title, sample.detail)
    }
  }
}

export function registerMonitorRoutes(router: Router, monitors: Monitors, changed: () => void) {
  router.on(
    'POST',
    '/api/monitors',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const result = await monitors.action(body)
      if (body.op !== 'history' && body.op !== 'list') changed()
      return result
    },
    { ownerOnly: true },
  )
  router.on(
    'POST',
    '/api/monitors/run',
    async (ctx) => {
      if (!fromThisMachine(ctx.req))
        throw new HttpError(403, 'Only the local scheduler can start this check.')
      return monitors.due()
    },
    { ownerOnly: true },
  )
}

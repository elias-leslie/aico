import { randomBytes } from 'node:crypto'
import type { Notifier, NotifyStore } from '@aico/notify'
import {
  homeMinutes,
  type MonitorConfig,
  type MonitorHistory,
  type MonitorList,
  type Observation,
  phoneMinutes,
} from '@aico/shared/monitors'
import { maskKnownSecrets } from '@aico/shared/secrets'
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

function validated(input: unknown): MonitorConfig {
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

function visible(sample: MonitorSample | null): Observation | null {
  if (!sample) return null
  const { at, state, detail, ms, days } = sample
  return { at, state, detail, ms, days }
}

// Compact the plotted points only. Compute the percentage and the incident
// boundaries from all actual rounds. Never fill gaps with invented successes.
export function summarize(samples: MonitorSample[], start: number, span: number): MonitorHistory {
  let count = 0
  let down = 0
  const points = new Map<number, MonitorHistory['points'][number]>()
  let wasDown = false
  const incidents: MonitorHistory['incidents'] = []
  const rank = { ok: 0, unknown: 1, warn: 2, failed: 3 }
  for (const sample of samples) {
    const { at, ms, state } = sample
    if (at < start || at > start + span) continue
    if (sample.reset) {
      const open = incidents.at(-1)
      if (open?.end === null) open.end = at
      continue
    }
    const column = Math.min(chartColumns - 1, Math.floor(((at - start) * chartColumns) / span))
    const earlier = points.get(column)
    const worst = earlier && rank[earlier.state] > rank[state] ? earlier.state : state
    const peak = earlier?.ms != null && (ms == null || ms < earlier.ms) ? earlier.ms : ms
    points.set(column, { at, ms: peak, state: worst })
    if (sample.manual) continue
    if (state !== 'unknown') {
      count++
      if (state === 'failed') down++
    }
    const open = incidents.at(-1)
    if (sample.outage && !wasDown && open?.end === null) open.end = at
    wasDown = sample.outage === true
    if (sample.incident && (!open || open.end !== null))
      incidents.push({ start: at, end: null, detail: sample.detail })
    if (!sample.incident && state === 'ok' && open?.end === null) open.end = at
  }
  return {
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
  ) {}

  // The alarm needs configuration, not a copy of the live inbox or response timings.
  preferences(choices = this.store.noticeChoices()) {
    return this.store
      .monitorSettings()
      .map((m) => ({ ...m, alerts: choices.get(m.id)?.phone === true }))
  }

  list(choices = this.store.noticeChoices()): MonitorList {
    return {
      monitors: this.store.monitorHeads().map(({ config, latest, last }) => ({
        ...config,
        alerts: choices.get(config.id)?.phone === true,
        latest: visible(latest),
        next: config.enabled && last ? last.at + config.homeMin * 60 : null,
      })),
    }
  }

  private get(id: unknown) {
    const m = typeof id === 'string' ? this.store.monitorSetting(id) : null
    if (!m) throw new HttpError(404, 'This monitor no longer exists.')
    return { ...m, alerts: this.store.noticeChoice(m.id, 'phone') === true }
  }

  async action(body: Record<string, unknown>): Promise<MonitorList | MonitorHistory> {
    if (body.op === 'list') return this.list()
    if (body.op === 'save') {
      const m = validated(body.monitor)
      const previous = m.id ? this.get(m.id) : null
      if (!previous) m.id = `site:custom-${randomBytes(10).toString('hex')}`
      if (
        this.preferences().some(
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
    const m = this.get(body.id)
    switch (body.op) {
      case 'history': {
        if (body.days !== 1 && body.days !== 7) invalid('Choose one day or seven days.')
        const span = body.days * DAY
        const start = Math.floor(this.now() / 1000) - span
        return summarize(this.store.monitorSamples(m.id, start), start, span)
      }
      case 'delete':
        this.store.saveMonitor(m, false, true)
        this.retire(m)
        break
      case 'check':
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

  private send(key: string, severity: 'ok' | 'warning' | 'info', title: string, body: string) {
    this.notify.notifier.receive(
      {
        v: 1,
        source: 'aico',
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
    for (const key of [m.id, m.id + ':recovered']) {
      const last = this.notify.store.latestForKey('aico', key)
      if (last && last.notice.severity !== 'ok')
        this.send(key, 'ok', `Monitoring changed · ${m.title}`, 'This check changed or stopped.')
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

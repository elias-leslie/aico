// A phone reads the same observations as Status. Opening the app never probes
// a site, follows a URL supplied by a phone, or starts another polling loop.
import { LAUNCH_SITE, type Notifier, type NotifyStore, siteType } from '@aico/notify'
import { siteChecks } from '@aico/shared/site-checks'
import type { Shown, ShownRow, StatusRow, StatusStore } from '@aico/status'
import type { WebStore } from './db'

export interface Site {
  id: string
  title: string
  detail: string
  state: Shown
  checked_at: number | null
  next_at: number | null
  alerts: boolean
  responseMs?: number
}

const GROUP = siteChecks.tracking.groupId
const JOB = `jobs/${siteChecks.job}`

/** The worker may change. Settings and the open incident follow the site. */
export function siteId(row: StatusRow): string | null {
  if (row.id === LAUNCH_SITE.row) return LAUNCH_SITE.id
  const prefix = `${row.machine}/site-`
  if (row.kind !== 'check' || !row.id.startsWith(prefix)) return null
  const id = `site:${row.id.slice(prefix.length)}`
  return siteType(id) && id !== LAUNCH_SITE.id ? id : null
}

const seconds = (time?: string) => (time ? Math.floor(Date.parse(time) / 1000) : null)

// The launch job reports first byte time on the last line. Never forward
// arbitrary command output, request logs or the duration of the entire job.
function launchResult(row: ShownRow, state: Shown) {
  const match = / Homepage response (\d+) ms\.$/.exec(row.meaning)
  const ms = match ? Number(match[1]) : null
  const issue =
    state === 'failed' || state === 'warn'
      ? Object.entries(siteChecks.launchIssues).find(([message]) => row.meaning.includes(message))
      : undefined
  return {
    detail: issue?.[1] ?? LAUNCH_SITE.detail,
    ...(ms !== null && Number.isSafeInteger(ms) && { responseMs: ms }),
  }
}

export function monitoredSites(
  rows: readonly ShownRow[],
  settings: ReturnType<WebStore['noticeChoices']>,
): Site[] {
  const latest = new Map<string, ShownRow>()
  for (const row of rows) {
    const id = siteId(row)
    if (!id) continue
    const previous = latest.get(id)
    if (
      !previous ||
      Date.parse(row.last_run ?? row.updated_at) >
        Date.parse(previous.last_run ?? previous.updated_at)
    )
      latest.set(id, row)
  }
  const job = rows.find((row) => row.id === JOB)
  const sites: Site[] = []
  for (const [id, row] of latest) {
    const launch = id === LAUNCH_SITE.id
    // Stand-in workers don't own the schedule. Only use the shared job's
    // deadline when its latest run still matches this worker's observation.
    const owner = launch ? undefined : job
    const next = row.next_run ?? owner?.next_run
    let state = row.shown
    if (state !== 'off') {
      if (!row.last_run || !next) state = 'unknown'
      if (owner && (owner.shown === 'late' || owner.shown === 'unknown' || owner.shown === 'off'))
        state = owner.shown
      else if (
        !row.next_run &&
        owner?.last_run &&
        row.last_run &&
        Date.parse(owner.last_run) > Date.parse(row.last_run)
      )
        state = 'unknown'
    }
    sites.push({
      id,
      title: launch ? LAUNCH_SITE.title : row.what,
      detail:
        state === 'unknown' || state === 'late' || row.machine_off || owner?.shown === 'off'
          ? 'No current result is available.'
          : row.meaning,
      ...(launch && launchResult(row, state)),
      state,
      checked_at: seconds(row.last_run),
      next_at: state === 'off' ? null : seconds(next),
      alerts: settings.get(id)?.phone === true,
      ...(row.response_ms === undefined ? {} : { responseMs: row.response_ms }),
    })
  }
  const shared = sites.find((site) => site.id === GROUP)
  if (shared?.state === 'warn') {
    for (const site of sites) {
      if (
        site.id !== LAUNCH_SITE.id &&
        site.state === 'off' &&
        site.checked_at === shared.checked_at
      ) {
        site.state = 'unknown'
        site.next_at = shared.next_at
      }
    }
  }
  const order = (site: Site) => (site.id === LAUNCH_SITE.id ? 0 : site.id === GROUP ? 1 : 2)
  return sites.sort((a, b) => order(a) - order(b) || a.title.localeCompare(b.title))
}

/** Run on local Status writes. Only an observed failure or success can change
 * the incident. A paused worker or stale result says nothing about a site. */
export function reportSiteChanges(
  written: readonly StatusRow[],
  status: Pick<StatusStore, 'read'>,
  choices: Pick<WebStore, 'noticeChoices'>,
  notify: { store: NotifyStore; notifier: Notifier },
  tracking?: {
    record(site: Site): { enabled: boolean; title: string; recovery: boolean } | undefined
  },
) {
  const affected = new Set(written.map(siteId).filter(Boolean))
  const scheduled = written.some((row) => row.id === JOB)
  if (!affected.size && !scheduled) return
  const rows = status.read().rows
  const settings = choices.noticeChoices()
  const sites = monitoredSites(rows, settings)
  const paused = new Set<string>()
  const recoveryOff = new Set<string>()
  if (tracking)
    for (const site of sites) {
      const rule = tracking.record(site)
      if (!rule) continue
      if (!rule.enabled) {
        paused.add(site.id)
        site.alerts = false
      }
      site.title = rule.title
      if (!rule.recovery) recoveryOff.add(site.id)
    }
  // If only individual sites are selected, report a shared connection problem
  // once under an affected subscription. It clears when that site passes again.
  const shared = sites.find((site) => site.id === GROUP)
  if (shared?.state === 'warn' && !shared.alerts && (scheduled || affected.has(GROUP))) {
    const subscriber = sites.find(
      (site) =>
        site.id !== LAUNCH_SITE.id &&
        site.alerts &&
        site.state === 'unknown' &&
        site.checked_at === shared.checked_at,
    )
    if (subscriber) {
      subscriber.state = 'warn'
      subscriber.detail = `${shared.title} · ${shared.detail}`
        .replaceAll('{', '(')
        .replaceAll('}', ')')
      affected.add(subscriber.id)
      if (!settings.get(GROUP)?.desktop) shared.state = 'unknown'
    }
  }
  for (const site of sites) {
    if (paused.has(site.id)) continue
    if (!affected.has(site.id) && (!scheduled || site.id === LAUNCH_SITE.id)) continue
    if (!['ok', 'failed', 'warn'].includes(site.state)) continue
    const { source, key } =
      site.id === LAUNCH_SITE.id ? LAUNCH_SITE : { source: 'aico', key: site.id }
    const open = notify.store.latestForKey(source, key)
    const problem = open && open.notice.severity !== 'ok'
    const recovery = `${key}:recovered`
    const send = (key: string, severity: 'ok' | 'warning' | 'info', title: string) =>
      notify.notifier.receive(
        {
          v: 1,
          source,
          key,
          severity,
          title: title.replaceAll('{', '(').replaceAll('}', ')'),
          body: site.detail,
          kind: severity === 'warning' ? 'alert' : 'info',
          cooldown: 0,
        },
        'local',
      )
    if (site.state === 'ok') {
      if (!problem) continue
      const title = `${site.title} passed its check again`
      // An ok retires the warning and cancels a queued push. Only subscribers
      // receive a separate recovery notification through the normal outbox.
      send(key, 'ok', title)
      if (
        !recoveryOff.has(site.id) &&
        (site.alerts ? open.pushed : open.notice.desktop_card && settings.get(site.id)?.desktop)
      )
        send(recovery, 'info', title)
    } else {
      if (notify.store.latestForKey(source, recovery)?.notice.severity === 'info')
        send(recovery, 'ok', `${site.title} needs another check`)
      if (!problem) send(key, 'warning', `${site.title} check reported a problem`)
    }
  }
}

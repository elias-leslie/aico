import { request } from 'node:https'
import { siteChecks } from '@aico/shared/site-checks'
import { jobSchedule, machineId, postStatusRows, type StatusRow } from '@aico/status'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { config } from './backup-plan'
import { type MonitoredSite, monitoredSites } from './monitored-sites'

interface Reply {
  status: number
  location?: string
}

// Use the same public address as the certificate check, even on split DNS.
// Verify the site's name, send no credentials, and never follow a sign-in link.
export function readSiteHeaders(name: string, address: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: address,
        port: settings.tls.port,
        servername: name,
        headers: { host: name },
        method: 'HEAD',
        agent: false,
        signal: AbortSignal.timeout(settings.readTimeoutMs),
      },
      (response) => {
        response.resume()
        resolve({ status: response.statusCode ?? 0, location: response.headers.location })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

const access = settings.baseline.apps.find((app) => app.type === 'app_launcher')?.domains ?? []

type Result = Pick<StatusRow, 'state' | 'meaning' | 'response_ms'>

function result(site: MonitoredSite, { status, location }: Reply): Result {
  if (site.public) {
    if (status >= 200 && status < 300)
      return { state: 'ok', meaning: `The public homepage answered over HTTPS (HTTP ${status}).` }
    return { state: 'warn', meaning: `The public homepage returned HTTP ${status}.` }
  }
  if (location && [301, 302, 303, 307, 308].includes(status) && URL.canParse(location)) {
    const url = new URL(location)
    if (url.protocol === 'https:' && access.includes(url.host))
      return { state: 'ok', meaning: 'Cloudflare requested sign-in. App health was not checked.' }
  }
  // An arbitrary 403 can be a block page. Only a redirect to our Access
  // domain confirms that visitors can get to the expected sign-in.
  return { state: 'warn', meaning: `Expected sign-in but received HTTP ${status}.` }
}

interface IO {
  now: () => Date
  http: typeof fetch
  probe: (name: string) => Promise<Reply>
}

export async function checkSites(
  env: NodeJS.ProcessEnv,
  scheduled: boolean,
  json: boolean,
  io: IO,
): Promise<number> {
  const checks = await Promise.all(
    monitoredSites.map(async (site): Promise<Result & { site: MonitoredSite }> => {
      try {
        // Each call includes its own DNS lookup, TLS handshake and wait for headers.
        const start = performance.now()
        const reply = await io.probe(site.target)
        const response_ms = Math.round(performance.now() - start)
        return { site, ...result(site, reply), ...(reply.status > 0 && { response_ms }) }
      } catch {
        return { site, state: 'warn', meaning: 'Could not connect over HTTPS.' }
      }
    }),
  )
  const now = io.now()
  const machine = machineId()
  const statusId = (id: string) => `${machine}/site-${id.slice('site:'.length)}`
  const common = {
    machine,
    kind: 'check' as const,
    project: settings.project,
    last_run: now.toISOString(),
    ...jobSchedule(siteChecks.job, env, now.getTime()),
  }
  // A lost connection should create one warning. Keep the individual results
  // available and let the next normal run clear the warning on recovery.
  const signIns = checks.filter((check) => !check.site.public)
  const sharedProblem = checks.every((check) => check.state !== 'ok')
    ? 'No SummitFlow site passed its check. The connection may be down.'
    : signIns.length > 1 && signIns.every((check) => check.state !== 'ok')
      ? 'All SummitFlow sign-in checks failed. The public website still answers.'
      : null
  const rows: StatusRow[] = [
    {
      ...common,
      id: statusId(siteChecks.tracking.groupId),
      what: siteChecks.tracking.groupTitle,
      state: sharedProblem ? 'warn' : 'ok',
      meaning: sharedProblem ?? 'The shared connection is working. See each site for its result.',
    },
    ...checks.map(({ site, state, meaning, response_ms }): StatusRow => {
      const grouped = sharedProblem && state !== 'ok'
      return {
        ...common,
        id: statusId(site.id),
        what: site.title,
        ...(response_ms !== undefined && { response_ms }),
        state: grouped ? 'off' : state,
        meaning: grouped ? `Shared check issue. ${meaning}` : meaning,
      }
    }),
  ]
  if (scheduled) {
    const cfg = config(env)
    const post = (batch: StatusRow[]) =>
      postStatusRows(env.AICO_WEB_URL || cfg.webUrl, batch, {
        timeoutMs: cfg.statusPublish.timeoutMs,
        fetch: io.http,
      }).catch(() => null)
    let response = await post(rows)
    // Older Status versions reject unknown fields atomically with 422. Preserve
    // the health report during a rolling update without repeating any probes.
    if (response?.status === 422 && rows.some((row) => row.response_ms !== undefined))
      response = await post(rows.map(({ response_ms: _ms, ...row }) => row))
    if (!response?.ok) {
      console.error('Could not publish the SummitFlow site checks to Status.')
      return 1
    }
  }
  if (json) console.log(JSON.stringify(rows))
  else if (scheduled)
    console.log(`Published checks for ${checks.length} SummitFlow sites to Status.`)
  else console.log(rows.map((r) => `${r.what} — ${r.meaning}`).join('\n'))
  // The scheduler tracks publication. Site warnings belong on their own Status rows.
  return scheduled || rows.every((r) => r.state === 'ok') ? 0 : 1
}

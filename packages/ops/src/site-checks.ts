import { request } from 'node:https'
import { siteChecks } from '@aico/shared/site-checks'
import { jobSchedule, machineId, postStatusRows, type StatusRow } from '@aico/status'
import settings from '../data/cloudflare-guard.json' with { type: 'json' }
import { config } from './backup-plan'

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
const label = (name: string) => name.split('.')[0]
const titles: Record<string, string> = siteChecks.titles
const sites = settings.tls.hosts.filter(
  (name) => settings.publicPages.includes(name) || siteChecks.accessLabels.includes(label(name)),
)

type Result = Pick<StatusRow, 'state' | 'meaning'>

function result(name: string, { status, location }: Reply): Result {
  if (settings.publicPages.includes(name)) {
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
    sites.map(async (name) => {
      try {
        return { name, ...result(name, await io.probe(name)) }
      } catch {
        return { name, state: 'warn' as const, meaning: 'Could not connect over HTTPS.' }
      }
    }),
  )
  const now = io.now()
  const machine = machineId()
  const common = {
    machine,
    kind: 'check' as const,
    project: settings.project,
    last_run: now.toISOString(),
    ...jobSchedule(siteChecks.job, env, now.getTime()),
  }
  // A lost connection should create one warning. Keep the individual results
  // available and let the next normal run clear the warning on recovery.
  const signIns = checks.filter((check) => !settings.publicPages.includes(check.name))
  const sharedProblem = checks.every((check) => check.state !== 'ok')
    ? 'No SummitFlow site passed its check. The connection may be down.'
    : signIns.length > 1 && signIns.every((check) => check.state !== 'ok')
      ? 'All SummitFlow sign-in checks failed. The public website still answers.'
      : null
  const rows: StatusRow[] = [
    {
      ...common,
      id: `${machine}/site-summitflow`,
      what: 'SummitFlow sites',
      state: sharedProblem ? 'warn' : 'ok',
      meaning: sharedProblem ?? 'The shared connection is working. See each site for its result.',
    },
    ...checks.map(({ name, state, meaning }): StatusRow => {
      const grouped = sharedProblem && state !== 'ok'
      return {
        ...common,
        id: `${machine}/site-${label(name)}`,
        what: titles[label(name)] ?? name,
        state: grouped ? 'off' : state,
        meaning: grouped ? `Shared check issue. ${meaning}` : meaning,
      }
    }),
  ]
  if (scheduled) {
    const cfg = config(env)
    const response = await postStatusRows(env.AICO_WEB_URL || cfg.webUrl, rows, {
      timeoutMs: cfg.statusPublish.timeoutMs,
      fetch: io.http,
    }).catch(() => null)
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

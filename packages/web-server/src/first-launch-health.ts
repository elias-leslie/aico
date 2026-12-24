import { resolve4 } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { get } from 'node:https'

type Page = { code: number; headers: IncomingHttpHeaders; body: string }

// The previous site's DNS TTL is an hour. Reach the existing proxied address
// for this zone while validating TLS, SNI and Host for the real public names.
// Only fixed, anonymous GETs. Never follow the staff login redirect.
function edgeReader(signal: AbortSignal, edge: string) {
  return (path: string, www = false) =>
    new Promise<Page>((resolve, reject) => {
      const name = www ? 'www.seeyousunday.com' : 'seeyousunday.com'
      const req = get(
        {
          hostname: edge,
          servername: name,
          path,
          agent: false,
          signal,
          headers: { Host: name, Accept: 'text/html,application/json,text/plain' },
        },
        (response) => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            body += chunk
          })
          response.on('error', reject)
          response.on('end', () =>
            resolve({ code: response.statusCode ?? 0, headers: response.headers, body }),
          )
        },
      )
      req.on('error', reject)
    })
}

const redirectPath = '/about/?check=launch'
const canonical = 'https://seeyousunday.com' + redirectPath

// A selected Worker with the wrong build, security headers or Access policy
// must never be hidden by a healthy answer from a different address.
function oldSite(path: string, { code, headers, body }: Page) {
  if (!headers['x-vercel-id'] || headers['set-cookie'] || body.includes('data-release'))
    return false
  switch (path) {
    case '/':
      return (
        code === 200 &&
        headers['content-type']?.startsWith('text/html') &&
        headers['cache-control']?.includes('public') &&
        headers['cache-control']?.includes('must-revalidate')
      )
    case redirectPath:
      return code === 307 && headers.location === canonical
    case '/about/':
    case '/directory/session':
    case '/robots.txt':
      return code === 404
    default:
      return false
  }
}

function networkFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return (
    code &&
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ECONNABORTED',
      'ETIMEDOUT',
      'EPIPE',
      'EHOSTUNREACH',
      'EHOSTDOWN',
      'ENETUNREACH',
      'ENETDOWN',
      'ENETRESET',
      'ERR_STREAM_PREMATURE_CLOSE',
    ].includes(code)
  )
}

export async function firstLaunchHealth(
  revision: string,
  signal: AbortSignal,
  connect = edgeReader,
  addresses: (host: string) => Promise<string[]> = resolve4,
) {
  const html = ({ code, headers, body }: Page) =>
    code === 200 &&
    headers['content-type']?.startsWith('text/html') &&
    body.includes('data-release="' + revision + '"') &&
    headers['referrer-policy'] === 'no-referrer' &&
    headers['x-content-type-options'] === 'nosniff' &&
    headers['content-security-policy']?.includes("frame-ancestors 'none'") &&
    headers['cache-control']?.includes('no-store')

  signal.throwIfAborted()
  for (const edge of new Set(await addresses('launch.seeyousunday.com'))) {
    signal.throwIfAborted()
    const read = connect(signal, edge)
    async function probe(path: string, matches: (page: Page) => boolean | undefined, www = false) {
      let page: Page
      try {
        page = await read(path, www)
      } catch (error) {
        if (networkFailure(error)) return 'unavailable'
        throw error
      }
      if (matches(page)) return 'ok'
      return oldSite(path, page) ? 'unavailable' : 'mismatch'
    }
    // All six probes must pass at the same address. Wait for the entire
    // group so a transport failure cannot mask a conclusive mismatch.
    const results = await Promise.all([
      probe('/', html),
      probe('/about/', html),
      probe(
        redirectPath,
        ({ code, headers }) => code === 308 && headers.location === canonical,
        true,
      ),
      probe(
        '/directory/session',
        ({ code, headers }) =>
          code === 200 && headers['content-type']?.startsWith('application/json'),
      ),
      probe(
        '/directory/staff',
        ({ code, headers }) =>
          [302, 303].includes(code) &&
          headers.location?.startsWith(
            'https://seeyousunday.cloudflareaccess.com/cdn-cgi/access/login/',
          ),
      ),
      probe(
        '/robots.txt',
        ({ code, body }) =>
          code === 200 && body.includes('Disallow: /directory/') && !body.includes('Disallow: /\n'),
      ),
    ])
    signal.throwIfAborted()
    if (results.includes('mismatch')) return false
    if (!results.includes('unavailable')) return true
  }
  return false
}

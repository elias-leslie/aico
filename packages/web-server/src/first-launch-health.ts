import { resolve4 } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { get } from 'node:https'

type Page = { code: number; headers: IncomingHttpHeaders; body: string }

// The previous site's DNS TTL is an hour. Reach the existing proxied address
// for this zone while validating TLS, SNI and Host for the real public names.
// Only fixed, anonymous GETs. Never follow the staff login redirect.
async function edgeReader(signal: AbortSignal) {
  const [edge] = await resolve4('launch.seeyousunday.com')
  if (!edge) throw new Error('No active edge')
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

export async function firstLaunchHealth(
  revision: string,
  signal: AbortSignal,
  connect = edgeReader,
) {
  const read = await connect(signal)
  const redirectPath = '/about/?check=launch'
  const [home, about, redirect, session, staff, robots] = await Promise.all([
    read('/'),
    read('/about/'),
    read(redirectPath, true),
    read('/directory/session'),
    read('/directory/staff'),
    read('/robots.txt'),
  ])
  return (
    [home, about].every(
      ({ code, headers, body }) =>
        code === 200 &&
        headers['content-type']?.startsWith('text/html') &&
        body.includes('data-release="' + revision + '"') &&
        headers['referrer-policy'] === 'no-referrer' &&
        headers['x-content-type-options'] === 'nosniff' &&
        headers['content-security-policy']?.includes("frame-ancestors 'none'") &&
        headers['cache-control']?.includes('no-store'),
    ) &&
    redirect.code === 308 &&
    redirect.headers.location === 'https://seeyousunday.com' + redirectPath &&
    session.code === 200 &&
    !!session.headers['content-type']?.startsWith('application/json') &&
    [302, 303].includes(staff.code) &&
    !!staff.headers.location?.startsWith(
      'https://seeyousunday.cloudflareaccess.com/cdn-cgi/access/login/',
    ) &&
    robots.code === 200 &&
    robots.body.includes('Disallow: /directory/') &&
    !robots.body.includes('Disallow: /\n')
  )
}

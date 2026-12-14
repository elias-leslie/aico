import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { privateFile, secretsDir, writePrivate } from '@aico/fleet/secrets'
import { objectBody, RAW, type Router, requiredString } from './http'
import { HttpError } from './tether'

const sendScope = 'https://www.googleapis.com/auth/gmail.send'
const identityScope = 'https://www.googleapis.com/auth/userinfo.email'
class GrantError extends Error {
  constructor(
    readonly reason:
      | 'missing'
      | 'permissions'
      | 'exchange'
      | 'client'
      | 'identity'
      | 'account'
      | 'offline'
      | 'storage'
      | 'network',
  ) {
    super('Google permissions or connection failed: ' + reason)
  }
}
const callback = '/api/mail/google/callback'
const emailPattern = /^[a-z0-9_+.-]+@[a-z0-9.-]+\.[a-z]{2,}$/i
const random = () => randomBytes(32).toString('base64url')
interface Client {
  client_id: string
  client_secret: string
}
interface Connection extends Client {
  sender: string
  refresh_token: string
}
export interface Attachment {
  subject: string
  message: string
  pdf: Buffer
  filename: string
}
type TextMessage = Pick<Attachment, 'subject' | 'message'>
export interface Mail {
  sender: () => string | null
  sendText?: (to: string, content: TextMessage) => Promise<void>
  send: (to: string, content: Attachment) => Promise<void>
}

function address(s: string) {
  const [local, domain] = s.split('@')
  if (
    !emailPattern.test(s) ||
    s.length > 254 ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    domain
      .split('.')
      .some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))
  )
    throw new HttpError(422, 'Check each email address.')
  return s
}
export function recipients(input: string) {
  const addresses = input
    .split(/[,;\r\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  return [...new Set(addresses.map(address))].join(', ')
}
const encoded = (data: Buffer) =>
  data
    .toString('base64')
    .match(/.{1,76}/g)
    ?.join('\r\n') ?? ''
export function compose(sender: string, to: string, content: Attachment | TextMessage) {
  const headers = [
    'From: ' + address(sender),
    'To: ' + to.split(', ').map(address).join(',\r\n '),
    'Subject: =?utf-8?B?' + Buffer.from(content.subject).toString('base64') + '?=',
    'MIME-Version: 1.0',
  ]
  const text = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encoded(Buffer.from(content.message)),
  ]
  if (!('pdf' in content))
    return Buffer.from([...headers, ...text, ''].join('\r\n')).toString('base64url')
  const { pdf, filename } = content
  if (!/^[a-z\d_-]+\.pdf$/i.test(filename)) throw new Error('Invalid attachment name')
  const boundary = random()
  return Buffer.from(
    [
      ...headers,
      'Content-Type: multipart/mixed; boundary="' + boundary + '"',
      '',
      '--' + boundary,
      ...text,
      '--' + boundary,
      'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename="' + filename + '"',
      'Content-Transfer-Encoding: base64',
      '',
      encoded(pdf),
      '--' + boundary + '--',
      '',
    ].join('\r\n'),
  ).toString('base64url')
}
async function exchange(client: Client, params: Record<string, string>) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({
      client_id: client.client_id,
      client_secret: client.client_secret,
      ...params,
    }),
  })
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { error?: string } | null
    throw new GrantError(result?.error === 'invalid_client' ? 'client' : 'exchange')
  }
  const token = (await response.json()) as {
    access_token: string
    refresh_token?: string
    scope: string
  }
  if (!token.access_token || typeof token.scope !== 'string') throw new GrantError('exchange')
  const scopes = token.scope.trim().split(/\s+/)
  if (!scopes.includes(sendScope)) throw new GrantError('missing')
  if (scopes.some((s) => ![sendScope, identityScope, 'openid', 'email'].includes(s)))
    throw new GrantError('permissions')
  return token
}

export function registerMail(router: Router, host: string | null, env = process.env): Mail {
  const path = join(secretsDir(env), 'aico-mail.json')
  function saved(): Connection | null {
    try {
      return JSON.parse(privateFile(path).toString())
    } catch {
      return null
    }
  }
  const redirect = host ? 'https://' + host + callback : ''
  let pending:
    | {
        state: string
        cookie: string
        verifier: string
        client: Client
        expected: string
        project: string
        expires: number
      }
    | undefined
  router.on(
    'POST',
    '/api/mail/google/start',
    async (ctx) => {
      if (!host || ctx.req.headers.host !== host)
        throw new HttpError(422, 'Connect from the main Aico website.')
      ctx.res.setHeader('Cache-Control', 'no-store')
      const body = objectBody(await ctx.body())
      const expected = address(requiredString(body, 'sender').toLowerCase())
      if (!ctx.user?.email || expected !== ctx.user.email.trim().toLowerCase())
        throw new HttpError(403, 'Connect the Gmail address you use to sign in to Aico.')
      const project = requiredString(body, 'project', { max: 200 })
      const existing = saved()
      const web = body.web ? objectBody(body.web) : existing
      if (
        !web ||
        typeof web.client_id !== 'string' ||
        typeof web.client_secret !== 'string' ||
        !web.client_id.endsWith('.apps.googleusercontent.com') ||
        !web.client_secret
      )
        throw new HttpError(422, 'Choose the Google web client JSON file.')
      if (
        body.web &&
        (!('redirect_uris' in web) ||
          !Array.isArray(web.redirect_uris) ||
          !web.redirect_uris.includes(redirect))
      )
        throw new HttpError(
          422,
          'The Google web client must list ' + redirect + ' as a redirect URI.',
        )
      const state = random(),
        verifier = random(),
        cookie = random()
      pending = {
        state,
        verifier,
        cookie,
        expected,
        project,
        client: { client_id: web.client_id, client_secret: web.client_secret },
        expires: Date.now() + 600_000,
      }
      ctx.res.setHeader(
        'Set-Cookie',
        '__Host-aico-mail=' + cookie + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600',
      )
      const params = new URLSearchParams({
        client_id: web.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        state,
        scope: 'openid email ' + sendScope,
        access_type: 'offline',
        prompt: 'consent',
        login_hint: expected,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      })
      return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params }
    },
    { ownerOnly: true },
  )
  router.on(
    'GET',
    callback,
    async (ctx) => {
      const grant = pending
      const code = ctx.query.get('code')
      if (
        !grant ||
        !host ||
        ctx.req.headers.host !== host ||
        ctx.user?.email?.trim().toLowerCase() !== grant.expected ||
        grant.expires < Date.now() ||
        ctx.query.get('state') !== grant.state ||
        !ctx.req.headers.cookie?.split(/;\s*/).includes('__Host-aico-mail=' + grant.cookie)
      )
        throw new HttpError(
          400,
          'Connection cancelled or expired. Return to Billing settings to reconnect.',
        )
      pending = undefined
      ctx.res.setHeader(
        'Set-Cookie',
        '__Host-aico-mail=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
      )
      ctx.res.setHeader('Referrer-Policy', 'no-referrer')
      ctx.res.setHeader('Cache-Control', 'no-store')
      // Only a fixed outcome crosses back into the app. Never forward the code,
      // account or provider text to the browser, a referrer or the service logs.
      const finish = (status: GrantError['reason'] | 'connected' | 'cancelled'): typeof RAW => {
        ctx.res.statusCode = 303
        ctx.res.setHeader(
          'Location',
          '/projects?id=' + encodeURIComponent(grant.project) + '&tab=time#mail-' + status,
        )
        ctx.res.end()
        return RAW
      }
      if (!code || ctx.query.has('error')) return finish('cancelled')
      let phase: GrantError['reason'] = 'network'
      try {
        const token = await exchange(grant.client, {
          code,
          redirect_uri: redirect,
          code_verifier: grant.verifier,
          grant_type: 'authorization_code',
        })
        if (!token.refresh_token) return finish('offline')
        phase = 'identity'
        const identity = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: 'Bearer ' + token.access_token },
          redirect: 'error',
        })
        const info = (await identity.json()) as { email: string; email_verified: boolean }
        if (!identity.ok || !info.email_verified || !info.email) return finish('identity')
        if (info.email.toLowerCase() !== grant.expected) return finish('account')
        phase = 'storage'
        writePrivate(
          path,
          JSON.stringify({
            ...grant.client,
            refresh_token: token.refresh_token,
            sender: grant.expected,
          }),
        )
      } catch (error) {
        return finish(error instanceof GrantError ? error.reason : phase)
      }
      return finish('connected')
    },
    { ownerOnly: true },
  )
  async function send(to: string, content: Attachment | TextMessage) {
    const connection = saved()
    if (!connection) throw new HttpError(409, 'Connect your Gmail account in Settings.')
    const { access_token } = await exchange(connection, {
      refresh_token: connection.refresh_token,
      grant_type: 'refresh_token',
    })
    const sent = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: compose(connection.sender, to, content) }),
    })
    if (!sent.ok) throw new HttpError(502, 'Gmail did not accept the email. Check the connection.')
  }
  return { sender: () => saved()?.sender ?? null, send, sendText: send }
}

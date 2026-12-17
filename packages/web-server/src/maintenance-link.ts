// Separate Access application for exactly one POST. The application has no
// browser identity, phone privileges, Fleet role, session access or API fallback.
import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { AccessVerifier } from './access'
import { objectBody, Router, sendJson } from './http'
import { HttpError } from './tether'

export const MAINTENANCE_API = '/api/collab/maintenance'
export const EXCHANGE = MAINTENANCE_API + '/exchange'
export const GUEST = /^collab-[a-z0-9][a-z0-9-]{0,24}$/
const LABEL = /^[a-z0-9][a-z0-9._-]{0,79}$/
const DOMAIN = 'aico-guest-maintenance-v1'
export const VALID_MS = 60_000

export type Operation = {
  action: 'status' | 'check' | 'tools' | 'install'
  digest?: string
  receipt?: string
}
export type Intent = Operation & {
  id: string
  at: number
  guest: string
  hub: string
  project: string
}
export interface Target {
  host: string
  origin: string
  project: string
}
export interface Manager {
  guest: string
  hub: string
  project: string
  email: string
  publicKey: string
  audience: string
}

export function operation(body: Record<string, unknown>): Operation {
  const { action, digest } = body
  if (action === 'install' && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
    return { action, digest }
  if ((action === 'status' || action === 'tools' || action === 'check') && digest === undefined)
    return { action }
  throw new HttpError(422, 'Choose a supported action and an exact release for installation.')
}

function privateFile(file: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new HttpError(503, 'Check the permissions on the maintenance settings.')
  return readFileSync(file, 'utf8')
}

export function readManager(dir: string, guest: string): Manager | null {
  const path = join(dir, 'manager.json')
  if (!GUEST.test(guest) || !existsSync(path)) return null
  const value = JSON.parse(privateFile(path)) as Manager
  if (
    value.guest !== guest ||
    !LABEL.test(value.hub) ||
    !LABEL.test(value.project) ||
    !value.email?.includes('@') ||
    !value.audience ||
    !/^[A-Za-z0-9+/]{59}=$/.test(value.publicKey)
  )
    throw new HttpError(503, 'Check the manager settings on this VM.')
  const key = createPublicKey({
    key: Buffer.from(value.publicKey, 'base64'),
    type: 'spki',
    format: 'der',
  })
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ type: 'spki', format: 'der' }).toString('base64') !== value.publicKey
  )
    throw new HttpError(503, 'Check the manager key.')
  return { ...value, email: value.email.trim().toLowerCase() }
}

function target({ host, origin, project }: Target): Target {
  const url = new URL(origin)
  if (
    typeof host !== 'string' ||
    !GUEST.test(host) ||
    typeof project !== 'string' ||
    !LABEL.test(project) ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    url.port ||
    !url.hostname.startsWith(host + '.')
  )
    throw new HttpError(503, 'Check the VM address.')
  return { host, origin, project }
}

// Bookmarks only. Deliberately kept out of the maintenance targets, which
// are used to send signed requests. No account identifiers leave this hub.
export function browserHubs(path: string, email: string): Target[] {
  try {
    if (!existsSync(path)) return []
    const entries = JSON.parse(privateFile(path)) as (Target & { accounts: string[] })[]
    const id = createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
    const seen = new Set<string>()
    return entries.flatMap((row) => {
      if (
        !Array.isArray(row?.accounts) ||
        !row.accounts.some((account) => typeof account === 'string' && account.toLowerCase() === id)
      )
        return []
      try {
        const link = target(row)
        const key = link.origin + '/' + link.project
        if (seen.has(key)) return []
        seen.add(key)
        return [link]
      } catch {
        return []
      }
    })
  } catch {
    // Unavailable bookmarks must not break local or Fleet launches.
    return []
  }
}

export function readTargets(dir: string): Target[] {
  const path = join(dir, 'targets.json')
  if (!existsSync(path)) return []
  const targets = JSON.parse(privateFile(path)) as Target[]
  if (!Array.isArray(targets)) throw new HttpError(503, 'Check your VM connections.')
  return targets.map(target)
}

export function pin(manager: Manager) {
  return createHash('sha256').update(Buffer.from(manager.publicKey, 'base64')).digest('hex')
}
function input(i: Intent) {
  return Buffer.from(
    JSON.stringify([
      DOMAIN,
      i.hub,
      i.guest,
      i.project,
      i.at,
      i.id,
      i.action,
      i.digest ?? null,
      i.receipt ?? null,
    ]),
  )
}

export function verifyIntent(manager: Manager, raw: unknown, now: number): Intent {
  const body = objectBody(raw)
  const { id, at, guest, hub, project, signature } = body
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    Math.abs(now - at) > VALID_MS ||
    guest !== manager.guest ||
    hub !== manager.hub ||
    project !== manager.project ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature)
  )
    throw new HttpError(403, 'Invalid maintenance request.')
  const { receipt } = body
  if (
    receipt !== undefined &&
    (body.action !== 'status' || typeof receipt !== 'string' || !/^[a-f0-9-]{36}$/.test(receipt))
  )
    throw new HttpError(403, 'Invalid request id.')
  const i = { id, at, guest, hub, project, ...operation(body), receipt }
  if (
    !verify(
      null,
      input(i),
      { key: Buffer.from(manager.publicKey, 'base64'), format: 'der', type: 'spki' },
      Buffer.from(signature, 'base64url'),
    )
  )
    throw new HttpError(403, 'Invalid maintenance signature.')
  return i
}

export async function sendIntent(
  dir: string,
  hub: string,
  target: Target,
  op: Operation,
  now: number,
) {
  const i: Intent = {
    ...op,
    hub,
    guest: target.host,
    project: target.project,
    at: now,
    id: randomUUID(),
  }
  try {
    const { clientId, clientSecret } = JSON.parse(
      privateFile(join(dir, target.host + '.credentials.json')),
    )
    if (!clientId || !clientSecret) throw new Error('Missing Access connection')
    const signature = sign(null, input(i), privateFile(join(dir, 'signing.pem'))).toString(
      'base64url',
    )
    const response = await fetch(target.origin + EXCHANGE, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'CF-Access-Client-Id': clientId,
        'CF-Access-Client-Secret': clientSecret,
      },
      body: JSON.stringify({ ...i, signature }),
    })
    if (response.status === 403)
      throw new HttpError(
        403,
        'The VM refused access. Check the guest’s maintenance permissions and connection.',
      )
    if (response.status === 409)
      throw new HttpError(
        409,
        'Check for an active session, pending request, pin or changed release on the VM.',
      )
    if (!response.ok) throw new Error('Guest unavailable')
    const result = objectBody(await response.json())
    if (
      result.id !== i.id ||
      !['pending', 'started', 'completed', 'denied', 'failed'].includes(String(result.state))
    )
      throw new Error('Unexpected response')
    return {
      id: i.id,
      state: result.state,
      ...(i.action === 'status' && result.state === 'completed' ? { status: result.status } : {}),
    }
  } catch (error) {
    if (error instanceof HttpError && [403, 409].includes(error.status)) throw error
    throw new HttpError(
      502,
      'No confirmation from the VM. Check the guest history before repeating an action.',
    )
  }
}

export type Exchange = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>
export function exchange(
  host: string,
  teamDomain: string,
  audience: string,
  receive: (raw: unknown) => Promise<unknown>,
  access = new AccessVerifier({ teamDomain, audiences: { [host]: audience } }),
): Exchange {
  const router = new Router(4096)
  router.on('POST', EXCHANGE, async (ctx) => receive(await ctx.body()))
  return async (req, res) => {
    const result = await access.verify(req.headers)
    if (
      req.method !== 'POST' ||
      req.url !== EXCHANGE ||
      req.headers.host !== host ||
      req.headers.origin !== undefined ||
      !result.ok ||
      !result.identity.viaCloudflare ||
      result.identity.email !== null
    ) {
      sendJson(res, 403, { error: 'maintenance_denied' })
      return true
    }
    return router.handle(req, res, new URL(EXCHANGE, 'https://' + host))
  }
}

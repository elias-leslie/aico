// One JSON line to root. The web API reads metadata and revokes access; remote decisions require a separately enrolled authenticator.
import { createConnection } from 'node:net'
import { objectBody, type Router, requiredString } from './http'
import { HttpError } from './tether'

interface GrantRequest {
  id: string
  grant: string
  title: string
  reason: string
  agent: string
  state: string
  approval_tier?: 'routine' | 'hardware_key' | 'desktop_only'
  mobile_approval?: boolean
  minutes: number
  created: number
  expires: number
}
interface GrantView {
  public_url: string
  requests: GrantRequest[]
  grants: { id: string; kind: string; expires: number }[]
  uses: { at: number; event: string; id: string; kind: string; uid: number }[]
  labels: Record<string, string>
}
export type GrantCall = (msg: Record<string, unknown>) => Promise<unknown>
export const grantCall: GrantCall = (msg) =>
  new Promise((resolve, reject) => {
    const socket = createConnection(
      process.env.AICO_GRANTS_SOCKET || '/run/host-steward/grants.sock',
    )
    let buffer = ''
    const failed = () =>
      reject(new HttpError(503, 'Grants are unavailable on this machine. Try again.'))
    socket.setTimeout(10_000, () => socket.destroy(new Error('timeout')))
    socket.on('error', failed)
    socket.on('connect', () => socket.write(`${JSON.stringify(msg)}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk.toString()
      if (buffer.length > 1 << 20) socket.destroy(new Error('too large'))
      if (!buffer.includes('\n')) return
      socket.end()
      try {
        const result = JSON.parse(buffer.split('\n')[0] ?? '')
        if (result.error) reject(new HttpError(409, String(result.error)))
        else resolve(result)
      } catch {
        failed()
      }
    })
    socket.on('end', () => {
      if (!buffer.includes('\n')) failed()
    })
  })

export async function pendingGrants(run: GrantCall = grantCall) {
  try {
    const result = (await run({ op: 'list' })) as GrantView
    return result.requests
      .filter(
        (r) => r.state === 'pending' || (r.grant === 'cloudflare-backups' && r.state === 'signed'),
      )
      .map((r) => ({
        id: r.id,
        title: r.state === 'signed' ? 'Backup access approved. Finish setup.' : r.title,
        ...(r.state === 'signed' ? { finishBackup: true } : {}),
        reason: r.reason,
        requester: r.agent,
        grant: r.grant,
        minutes: r.minutes,
        expires: Math.floor(r.expires),
        approval_tier: r.approval_tier,
        mobile_approval: r.state === 'pending' && r.mobile_approval === true,
        url: `${result.public_url}?request=${r.id}`,
        expiresInS: Math.max(0, Math.ceil(r.expires - Date.now() / 1000)),
      }))
  } catch {
    return null
  }
}

// Watch only outstanding phone and tray decisions until the signed
// request's redemption window closes. No polling when nothing is pending.
export function watchConsent(
  request: { expires: number; minutes: number },
  waiting: () => boolean,
  check: () => Promise<void>,
  expired: () => Promise<void>,
  intervalMs = 2000,
) {
  const lastClaim = (request.expires + request.minutes * 60) * 1000
  let timer: NodeJS.Timeout | undefined
  function observe() {
    if (!waiting()) return
    if (Date.now() >= lastClaim) {
      void expired().catch(() => undefined)
      return
    }
    timer = setTimeout(() => {
      void check()
        .catch(() => undefined)
        .then(observe)
    }, intervalMs)
    timer.unref()
  }
  observe()
  return () => clearTimeout(timer)
}

export function syncPhoneApprovals(pairings: Record<string, string>) {
  return grantCall({ op: 'phone-sync', pairings })
}

function revokePhoneApproval(phone: string, run: GrantCall = grantCall) {
  return run({ op: 'phone-revoke', phone })
}

// Only these operations can cross either bridge. The host always verifies the
// signed decision. Never forward arbitrary JSON to the local grant socket.
export const APPROVAL_OPERATIONS = ['status', 'enroll', 'revoke', 'challenge', 'answer'] as const
export async function remoteApproval(
  operation: (typeof APPROVAL_OPERATIONS)[number],
  input: Record<string, unknown>,
  phone: { id: string; pairing_id?: string } | null,
  run: GrantCall = grantCall,
) {
  const binary = (obj: Record<string, unknown>, key: string) =>
    requiredString(obj, key, { pattern: /^[a-zA-Z0-9_-]+$/, max: 8192 })
  const multi =
    phone === null && input.v === 2 && (operation === 'challenge' || operation === 'answer')
  const request = multi
    ? { op: 'browser-' + operation, v: 2 }
    : {
        op: (phone === null ? 'browser-' : 'phone-') + operation,
        ...(phone === null
          ? { credential_id: binary(input, 'credential_id') }
          : { phone: phone.id, pairing_id: phone.pairing_id ?? 'legacy' }),
        public_key: binary(input, 'public_key'),
      }
  if (operation === 'enroll' && phone === null && input.attestation !== undefined)
    return run({
      ...request,
      attestation: binary(input, 'attestation'),
      client_data: binary(input, 'client_data'),
      challenge: binary(input, 'challenge'),
    })
  if (operation !== 'answer' && operation !== 'challenge') return run(request)
  const id = requiredString(input, 'id', { pattern: /^[a-f0-9]{32}$/ })
  const decision = requiredString(input, 'decision', { pattern: /^(approve|deny)$/ })
  const challenge = { ...request, id, decision }
  if (operation === 'challenge') return run(challenge)
  if (phone !== null) return run({ ...challenge, signature: binary(input, 'signature') })
  const assertion = objectBody(input.assertion)
  return run({
    ...challenge,
    assertion: {
      credentialId: binary(assertion, 'credentialId'),
      authenticatorData: binary(assertion, 'authenticatorData'),
      clientDataJSON: binary(assertion, 'clientDataJSON'),
      signature: binary(assertion, 'signature'),
    },
  })
}

export function registerGrantRoutes(
  router: Router,
  run: GrantCall = grantCall,
  coordination?: {
    tick(): Promise<void>
    active(): { id: string; reason: string }[]
    revoke(id: string): Promise<boolean>
  },
  actions?: { revoke(id: string): Promise<boolean> },
): void {
  router.on(
    'POST',
    '/api/grants/keys/name',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const fingerprint = requiredString(body, 'fingerprint', { pattern: /^[A-F0-9]{16}$/ })
      const name = requiredString(body, 'name', { max: 40 })
      return run({ op: 'key-name', fingerprint, name })
    },
    { ownerOnly: true },
  )
  router.on(
    'GET',
    '/api/grants/keys',
    async () => {
      const [browser, phones] = await Promise.all([
        run({ op: 'browser-keys' }),
        run({ op: 'phone-keys' }),
      ])
      return { browser, phones }
    },
    { ownerOnly: true },
  )
  router.on(
    'POST',
    '/api/grants/phones/revoke',
    async (ctx) => {
      const phone = requiredString(objectBody(await ctx.body()), 'phone', {
        pattern: /^[a-zA-Z0-9_-]{22}$/,
      })
      return revokePhoneApproval(phone, run)
    },
    { ownerOnly: true },
  )
  // The URL selects a no-access drill. Never forward client-supplied privileges.
  for (const [kind, reason] of [
    ['test', 'Practice approving on a phone or security key. This test gives no access.'],
    [
      'test-yubikey',
      'Practice using your verified YubiKey on your phone. This test gives no access.',
    ],
  ] as const)
    router.on(
      'POST',
      '/api/grants/' + kind,
      () => run({ op: 'request', kind, requester: 'Aico', reason }),
      { ownerOnly: true },
    )
  router.on('POST', '/api/grants/browser/register', () => run({ op: 'browser-register' }), {
    ownerOnly: true,
  })
  for (const operation of APPROVAL_OPERATIONS) {
    router.on(
      'POST',
      `/api/grants/browser/${operation}`,
      async (ctx) => remoteApproval(operation, objectBody(await ctx.body()), null, run),
      { ownerOnly: true },
    )
  }
  router.on(
    'GET',
    '/api/grants',
    async () => {
      await coordination?.tick()
      const view = (await run({ op: 'list' })) as GrantView
      const active = coordination?.active()
      if (!active?.length) return view
      // One-use signed consents can be consumed or leave the host's recent
      // requests while the approved pair is still open. Always keep Stop visible.
      return {
        ...view,
        requests: [
          ...active.map(({ id, reason }) => ({
            id,
            reason,
            agent: 'Aico',
            title: 'Agent coordination',
            grant: 'agent-coordination',
            state: 'coordinating',
            expires: 0,
          })),
          ...view.requests.filter((row) => !active.some((a) => a.id === row.id)),
        ],
      }
    },
    { ownerOnly: true },
  )
  router.on(
    'POST',
    '/api/grants/revoke',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const id = requiredString(body, 'id', { pattern: /^[a-f0-9]{32}$/ })
      if ((await actions?.revoke(id)) || (await coordination?.revoke(id))) return { stopped: true }
      return run({ op: 'revoke', id })
    },
    { ownerOnly: true },
  )
}

// The Hosts and AI Provider sign-in API: each host's state, power, per-tool
// sign-in status (both local workstation and remote fleet peers), OAuth link +
// device-code inspection, and headless callback code/URL delivery.
//
// Security: every route here is owner-only (default-deny for collaborators in
// http.ts), never exposes credential values, and restricts sign-in input
// injection strictly to `Sign in: <tool>` sessions.

import { hostname } from 'node:os'
import {
  buildSignInCommand,
  buildSignOutAction,
  DEFAULT_PROVIDER_LOGINS,
  probeLocalProviders,
  type Runner,
  resolveProfileSignInEnv,
  runCommand,
} from '@aico/fleet/hub/host-admin'
import {
  extractDeviceCode,
  extractSignInLink,
  SIGN_IN_TITLE,
  signInToolOf,
} from '@aico/shared/tool-login'
import {
  HOST_CREATE_TIMEOUT_MS,
  type HostSignInAnswer,
  hostLogins,
  hostPower,
  sessionSignInLink,
  type TetherClient,
  TetherError,
  trustHost,
} from '@aico/tether-client'
import { objectBody, optionalString, type Router, requiredString } from './http'
import { tetherCall } from './lifecycle'
import { fromTether } from './sessions'
import { createSession, findSession, HttpError, WEB_ORIGIN } from './tether'

/** A hosts.json host name, as Tether names it. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TOOL = /^[a-z0-9][a-z0-9-]{0,39}$/
const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const LOCAL_SIGN_OUT_TIMEOUT_MS = 30_000

function hostName(value: string): string {
  if (!HOST_NAME.test(value)) throw new HttpError(422, 'Unknown host')
  return value
}

/** Tether's plain-words reason, kept as the detail; its status stays. */
export async function hostCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof TetherError && error.reason) {
      const status = error.status >= 500 || error.status === 0 ? 502 : error.status
      throw new HttpError(status, error.reason, error)
    }
    return tetherCall(() => Promise.reject(error))
  }
}

export interface HostRouteOptions {
  env?: NodeJS.ProcessEnv
  localHostName?: string
  run?: Runner
}

function isLocalHost(host: string, localHostName: string): boolean {
  return host === 'local' || host.toLowerCase() === localHostName.toLowerCase()
}

export function registerHostRoutes(
  router: Router,
  tether: TetherClient,
  options: HostRouteOptions = {},
) {
  const env = options.env ?? process.env
  const localName = options.localHostName ?? hostname()
  const run = options.run ?? runCommand

  // The remote hosts ("This computer" is implied), with their link state, the
  // sessions running there, and a start in progress or its failure.
  router.on('GET', '/api/hosts', async () => {
    const roster = await tetherCall(() => tether.hostRoster())
    return {
      hostname: roster.hostname ?? localName,
      items: roster.items.map((host) => ({
        name: host.name,
        ...(host.hostname ? { hostname: host.hostname } : {}),
        state: host.state,
        since: host.since ?? null,
        sessions: host.sessions ?? 0,
        error: host.error ?? null,
        wake: host.wake ?? null,
        ...(host.canWake === undefined ? {} : { canWake: host.canWake }),
        ...('peerHub' in host && host.peerHub === true ? { peerHub: true } : {}),
        ...(host.canSleep === undefined ? {} : { canSleep: host.canSleep }),
      })),
    }
  })

  router.on('GET', '/api/hosts/:host/logins', async (ctx) => {
    const host = hostName(ctx.params.host)
    if (isLocalHost(host, localName)) {
      const probed = await probeLocalProviders({
        env,
        hostName: localName,
        run,
        localActions: true,
      })
      return {
        ...probed,
        host: 'local',
        hostname: localName,
      }
    }
    return hostCall(() => hostLogins(tether, host))
  })

  router.on(
    'POST',
    '/api/hosts/:host/power',
    async (ctx) => {
      const host = hostName(ctx.params.host)
      const body = objectBody(await ctx.body())
      if (body.action !== 'on' && body.action !== 'off')
        throw new HttpError(400, 'action must be on or off')
      return hostCall(() =>
        hostPower(tether, host, body.action as 'on' | 'off', body.force === true),
      )
    },
    { ownerOnly: true },
  )

  router.on(
    'POST',
    '/api/hosts/:host/trust',
    async (ctx) => {
      const host = hostName(ctx.params.host)
      await hostCall(() => trustHost(tether, host))
      return { trusted: true }
    },
    { ownerOnly: true },
  )

  // Sign in or out of one tool on this computer (`local`) or a remote host.
  // A sign-in (and a sign-out done inside the tool) answers with the session opened.
  router.on('POST', '/api/hosts/:host/logins/:tool', async (ctx) => {
    const host = hostName(ctx.params.host)
    const tool = ctx.params.tool
    if (!TOOL.test(tool)) throw new HttpError(422, 'Unknown tool')
    const body = objectBody(await ctx.body())
    if (body.action !== 'sign_in' && body.action !== 'sign_out')
      throw new HttpError(400, 'action must be sign_in or sign_out')
    const provider = optionalString(body, 'provider', { max: 40, pattern: TOOL })
    const accountId = optionalString(body, 'accountId', { max: 64, pattern: ACCOUNT_ID })
    const mode = optionalString(body, 'mode', { max: 20 })
    if (mode !== undefined && mode !== 'interactive')
      throw new HttpError(400, 'mode must be interactive')

    if (isLocalHost(host, localName)) {
      const login = DEFAULT_PROVIDER_LOGINS[tool]
      if (!login) throw new HttpError(404, 'Unknown tool')

      if (body.action === 'sign_in') {
        let envPrefix: Record<string, string> | undefined
        if (accountId) {
          const resolved = resolveProfileSignInEnv(tool, accountId, env)
          if (resolved === null) throw new HttpError(404, `Unknown account profile ${accountId}`)
          envPrefix = resolved
        }
        const line = buildSignInCommand(tool, login, { provider, envPrefix })
        if (!line) throw new HttpError(409, `Sign-in is not supported for ${tool}`)
        const session = await hostCall(() =>
          createSession(tether, {
            tool: 'shell',
            name: `${SIGN_IN_TITLE}${tool}`,
            size: { cols: 100, rows: 30 },
          }),
        )
        await hostCall(() =>
          tether.request('POST', `/v1/sessions/${encodeURIComponent(session.id)}/inject`, {
            generation: session.generation,
            text: `${line} && exit`,
            mode: 'paste',
            submit: true,
          }),
        )
        return { host: 'local', session: fromTether(session, null) }
      }

      const signOut = buildSignOutAction(tool, login, { provider, local: true })
      if (!signOut) throw new HttpError(409, `Sign-out is not supported for ${tool}`)
      if (signOut.kind === 'session') {
        const session = await hostCall(() =>
          createSession(tether, {
            tool: 'shell',
            name: `Sign out: ${tool}`,
            size: { cols: 100, rows: 30 },
          }),
        )
        await hostCall(() =>
          tether.request('POST', `/v1/sessions/${encodeURIComponent(session.id)}/inject`, {
            generation: session.generation,
            text: `${signOut.line} && exit`,
            mode: 'paste',
            submit: true,
          }),
        )
        return { host: 'local', session: fromTether(session, null) }
      }
      if (signOut.kind === 'command') {
        const result = await run(['bash', '-lc', signOut.line], LOCAL_SIGN_OUT_TIMEOUT_MS)
        if (result.code !== 0) {
          throw new HttpError(502, result.output || `Couldn’t sign out of ${tool}`)
        }
        return { host: 'local', tool, signedOut: true }
      }
      throw new HttpError(409, `Sign-out is not supported for ${tool}`)
    }

    const answer = await hostCall(async () => {
      const payload: Record<string, unknown> = {
        action: body.action,
        origin: WEB_ORIGIN,
        ...(provider ? { provider } : {}),
        ...(mode ? { mode } : {}),
      }
      return (
        await tether.request<HostSignInAnswer>(
          'POST',
          `/v1/hosts/${encodeURIComponent(host)}/logins/${encodeURIComponent(tool)}`,
          payload,
          { timeoutMs: HOST_CREATE_TIMEOUT_MS },
        )
      ).body
    })
    return answer.session ? { ...answer, session: fromTether(answer.session, null) } : answer
  })

  // The OAuth link and optional device code a sign-in session printed, joined
  // into one URL (null until it shows). Also reads scrollback as fallback for
  // remote hosts on an older Tether or to extract one-time device codes.
  router.on('GET', '/api/sessions/:id/sign-in-link', async (ctx) => {
    const id = ctx.params.id
    if (!/^[0-9a-f]{8}$/.test(id)) throw new HttpError(422, 'Unknown session')

    let tool: string | null = null
    let url: string | null = null
    let alive = true

    const session = await findSession(tether, id).catch(() => null)
    if (session) {
      tool = signInToolOf(session.name)
      alive = session.status === 'running' || session.status === 'pending'
    }

    if (alive) {
      try {
        const direct = await sessionSignInLink(tether, id)
        tool = direct.tool || tool
        url = direct.url
      } catch (error) {
        if (!(error instanceof TetherError && (error.status === 404 || error.status === 409))) {
          throw error
        }
        if (error.status === 409) alive = false
        if (!tool) throw new HttpError(404, 'Not a sign-in session')
      }
    }

    const loginMeta = tool ? DEFAULT_PROVIDER_LOGINS[tool]?.signInLink : undefined
    let deviceCode: string | null = null
    if (alive && tool && (url === null || tool === 'codex' || tool === 'pi')) {
      try {
        const page = await tether.request<{ lines?: string[]; text?: string }>(
          'GET',
          `/v1/sessions/${encodeURIComponent(id)}/scrollback?count=60`,
        )
        const screen = Array.isArray(page.body?.lines)
          ? page.body.lines.join('\n')
          : typeof page.body?.text === 'string'
            ? page.body.text
            : ''
        if (screen) {
          if (!url && loginMeta?.host) {
            url = extractSignInLink(screen, loginMeta.host)
          }
          deviceCode = extractDeviceCode(screen)
        }
      } catch {
        // Older Tether or unavailable scrollback: keep what direct lookup found.
      }
    }

    return {
      tool: tool ?? '',
      url,
      deviceCode,
      acceptsCallback: loginMeta?.acceptsCallback === true,
      alive,
    }
  })

  // Paste an authorization code or localhost callback URL into an active
  // `Sign in: <tool>` session (for headless/remote OAuth flows like agy, claude, pi).
  router.on('POST', '/api/sessions/:id/sign-in-input', async (ctx) => {
    const id = ctx.params.id
    if (!/^[0-9a-f]{8}$/.test(id)) throw new HttpError(422, 'Unknown session')
    const body = objectBody(await ctx.body())
    const raw = requiredString(body, 'text', { max: 4096 })
    const text = raw.trim()
    if (!text) throw new HttpError(422, 'Paste a code or redirect URL')
    if (
      [...text].some((ch) => {
        const code = ch.charCodeAt(0)
        return code < 0x20 || code === 0x7f
      })
    )
      throw new HttpError(422, 'Code or redirect URL must be a single line')

    const session = await hostCall(() => tether.getSession(id))
    if (!signInToolOf(session.name)) {
      throw new HttpError(409, 'Only active sign-in sessions accept a pasted code or redirect URL')
    }
    if (session.status !== 'running' && session.status !== 'pending') {
      throw new HttpError(409, 'The sign-in session has already ended')
    }
    await hostCall(() =>
      tether.request('POST', `/v1/sessions/${encodeURIComponent(id)}/inject`, {
        generation: session.generation,
        text,
        mode: 'paste',
        submit: true,
      }),
    )
    return { delivered: true }
  })
}

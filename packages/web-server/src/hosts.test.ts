import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SessionDescriptor, type TetherClient, TetherError } from '@aico/tether-client'
import { afterEach, describe, expect, it } from 'vitest'
import { registerHostRoutes } from './hosts'
import { Router } from './http'
import type { RequestUser } from './users'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aico-hosts-api-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function fakeSession(over: Partial<SessionDescriptor> = {}): SessionDescriptor {
  return {
    id: 'abcd1234',
    generation: 'g1',
    status: 'running',
    tool: 'shell',
    name: 'Sign in: agy',
    projectId: null,
    origin: 'a-term',
    rootRequestId: null,
    tmux: null,
    createdAt: 1,
    wakes: [],
    ...over,
  } as SessionDescriptor
}

async function startTestServer(options: {
  user?: RequestUser
  home?: string
  requests?: Array<{ method: string; path: string; body: unknown }>
  sessions?: Map<string, SessionDescriptor>
  scrollback?: Record<string, string>
  signInLinks?: Record<string, { tool: string; url: string | null } | '404'>
  run?: (argv: string[]) => Promise<{ code: number | null; stdout: string; output: string }>
}) {
  const requests = options.requests ?? []
  const sessions = options.sessions ?? new Map<string, SessionDescriptor>()
  const tether = {
    hostRoster: async () => ({
      hostname: 'davion-sidarli',
      items: [{ name: 'collab-kasadis-gem', state: 'connected', sessions: 0 }],
    }),
    getSession: async (id: string) => {
      const s = sessions.get(id)
      if (!s) throw new TetherError(404, 'not_found', {})
      return s
    },
    request: async (method: string, path: string, body?: unknown) => {
      requests.push({ method, path, body })
      if (method === 'POST' && path === '/v1/sessions') {
        const created = fakeSession({
          id: 'cafe1234',
          name: String((body as { name?: string })?.name ?? 'Sign in: agy'),
        })
        sessions.set(created.id, created)
        return { status: 201, body: created }
      }
      if (method === 'POST' && path.endsWith('/inject')) {
        return { status: 200, body: { delivered: true } }
      }
      if (method === 'GET' && path.endsWith('/sign-in-link')) {
        const id = path.split('/')[3] ?? ''
        const hit = options.signInLinks?.[id]
        if (hit === '404' || !hit) throw new TetherError(404, 'no_sign_in_link', {})
        return { status: 200, body: hit }
      }
      if (method === 'GET' && path.includes('/scrollback')) {
        const id = path.split('/')[3] ?? ''
        return { status: 200, body: { text: options.scrollback?.[id] ?? '' } }
      }
      if (method === 'POST' && path.startsWith('/v1/hosts/')) {
        return { status: 200, body: { host: 'collab-kasadis-gem', signedIn: true } }
      }
      return { status: 200, body: {} }
    },
  } as unknown as TetherClient

  const router = new Router()
  registerHostRoutes(router, tether, {
    env: options.home ? { HOME: options.home, PATH: '' } : { HOME: tempDir(), PATH: '' },
    localHostName: 'davion-sidarli',
    run: options.run ?? (async () => ({ code: 0, stdout: '', output: '' })),
  })

  const server: Server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url ?? '/', 'http://localhost'), options.user)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  const base = `http://127.0.0.1:${address.port}`
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  return {
    call,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('host and provider login routes', () => {
  it('probes local workstation providers including Pi google-ai-ultra without leaking secrets', async () => {
    const home = tempDir()
    const binDir = join(home, '.local', 'bin')
    mkdirSync(binDir, { recursive: true })
    for (const bin of ['agy', 'pi']) {
      const p = join(binDir, bin)
      writeFileSync(p, '#!/bin/sh\n')
      chmodSync(p, 0o755)
    }
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'auth.json'),
      JSON.stringify({
        'google-ai-ultra': {
          type: 'oauth',
          access: 'TOP-SECRET-ACCESS',
          refresh: 'TOP-SECRET-REFRESH',
          expires: Date.now() + 3600_000,
          dpopKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'TOP-SECRET-D' },
        },
      }),
    )

    const srv = await startTestServer({
      home,
      run: async (argv) =>
        argv[0]?.endsWith('/agy')
          ? { code: 0, stdout: 'Signed in as owner@example.com (Google OAuth).\n', output: '' }
          : { code: 1, stdout: '', output: '' },
    })
    try {
      const { status, body } = await srv.call('GET', '/api/hosts/local/logins')
      expect(status).toBe(200)
      expect(body.host).toBe('local')
      expect(body.hostname).toBe('davion-sidarli')
      expect(JSON.stringify(body)).not.toContain('TOP-SECRET')
      const tools = Object.fromEntries(
        (body.tools as Array<{ tool: string }>).map((t) => [t.tool, t]),
      )
      expect(tools.agy).toMatchObject({ state: 'signed_in', account: 'owner@example.com' })
      expect(tools.codex).toMatchObject({ state: 'not_installed' })
      expect(tools.pi).toMatchObject({
        state: 'signed_in',
        credentials: [
          expect.objectContaining({
            name: 'google-ai-ultra',
            label: 'Google AI Ultra',
            state: 'signed_in',
          }),
        ],
      })
    } finally {
      await srv.close()
    }
  })

  it('starts local Pi google-ai-ultra sign-in and runs local sign-out commands', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const ran: string[][] = []
    const srv = await startTestServer({
      requests,
      run: async (argv) => {
        ran.push(argv)
        return { code: 0, stdout: '', output: '' }
      },
    })
    try {
      const signIn = await srv.call('POST', '/api/hosts/local/logins/pi', {
        action: 'sign_in',
        provider: 'google-ai-ultra',
      })
      expect(signIn.status).toBe(200)
      expect(signIn.body.host).toBe('local')
      expect(requests.find((r) => r.path.endsWith('/inject'))?.body).toMatchObject({
        text: "pi auth login 'google-ai-ultra' --no-browser && exit",
      })

      const signOut = await srv.call('POST', '/api/hosts/local/logins/pi', {
        action: 'sign_out',
        provider: 'google-ai-ultra',
      })
      expect(signOut.status).toBe(200)
      expect(signOut.body).toEqual({ host: 'local', tool: 'pi', signedOut: true })
      expect(ran[0]).toEqual(['bash', '-lc', "pi auth logout 'google-ai-ultra'"])
    } finally {
      await srv.close()
    }
  })

  it('extracts OAuth link and device code from sign-in sessions and injects pasted callback input safely', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const sessions = new Map<string, SessionDescriptor>([
      ['abcd1234', fakeSession({ id: 'abcd1234', name: 'Sign in: codex' })],
      ['bbbb2222', fakeSession({ id: 'bbbb2222', name: 'Regular shell' })],
      ['cccc3333', fakeSession({ id: 'cccc3333', name: 'Sign in: agy' })],
    ])
    const srv = await startTestServer({
      requests,
      sessions,
      signInLinks: { abcd1234: '404' },
      scrollback: {
        abcd1234: [
          'Open https://auth.openai.com/codex/device',
          'Enter this one-time code:',
          '  ABCD-98765',
        ].join('\n'),
      },
    })
    try {
      const link = await srv.call('GET', '/api/sessions/abcd1234/sign-in-link')
      expect(link.status).toBe(200)
      expect(link.body).toEqual({
        tool: 'codex',
        url: 'https://auth.openai.com/codex/device',
        deviceCode: 'ABCD-98765',
        acceptsCallback: false,
        alive: true,
      })

      // Non-sign-in session refused!
      const badTarget = await srv.call('POST', '/api/sessions/bbbb2222/sign-in-input', {
        text: 'code-123',
      })
      expect(badTarget.status).toBe(409)

      // Multiline / control-char injection refused!
      const badInput = await srv.call('POST', '/api/sessions/cccc3333/sign-in-input', {
        text: 'code-123\nrm -rf /',
      })
      expect(badInput.status).toBe(422)

      // Valid code/URL accepted for active sign-in session!
      const ok = await srv.call('POST', '/api/sessions/cccc3333/sign-in-input', {
        text: 'http://127.0.0.1:43210/oauth2callback?code=abc&state=xyz',
      })
      expect(ok.status).toBe(200)
      expect(ok.body).toEqual({ delivered: true })
      expect(requests.at(-1)).toEqual({
        method: 'POST',
        path: '/v1/sessions/cccc3333/inject',
        body: {
          generation: 'g1',
          text: 'http://127.0.0.1:43210/oauth2callback?code=abc&state=xyz',
          mode: 'paste',
          submit: true,
        },
      })
    } finally {
      await srv.close()
    }
  })

  it('refuses collaborators with 403 owner_required across all host and provider sign-in routes', async () => {
    const collaborator: RequestUser = {
      email: 'partner@example.com',
      name: 'Partner',
      role: 'collaborator',
      mode: 'cloudflare-access',
      multiUser: true,
      permissions: {
        projects: ['seeyousunday'],
        hosts: ['collab-kasadis-gem'],
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: false,
      },
    }
    const srv = await startTestServer({ user: collaborator })
    try {
      for (const [method, path, body] of [
        ['GET', '/api/hosts'],
        ['GET', '/api/hosts/local/logins'],
        ['GET', '/api/hosts/collab-kasadis-gem/logins'],
        ['POST', '/api/hosts/local/logins/agy', { action: 'sign_in' }],
        ['GET', '/api/sessions/abcd1234/sign-in-link'],
        ['POST', '/api/sessions/abcd1234/sign-in-input', { text: 'abc' }],
      ] as const) {
        const res = await srv.call(method, path, body)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(res.body.error).toBe('owner_required')
      }
    } finally {
      await srv.close()
    }
  })
})

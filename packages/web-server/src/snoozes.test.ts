// Local ask-only snooze routes: GET /api/snoozes, POST /api/snoozes, DELETE /api/snoozes/:askId.
// Strictly asks only: sessions, notices, FIDO grant approvals, closed asks, and collaborators
// are refused; Tether's ask.state is never mutated and snoozes never sync across hubs.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { NotifyStore, parseNotice } from '@aico/notify'
import { TetherError } from '@aico/tether-client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Approval, type Ask, Asks } from './asks'
import { WebStore } from './db'
import { Router } from './http'
import { MAX_SNOOZE_MS, registerSnoozeRoutes } from './snoozes'
import { changesSince } from './sync/engine'
import { QUIET } from './testing-notices'
import type { RequestUser } from './users'

const T0 = 1_700_000_000_000
const HOUR = 3_600_000

const OPEN_ASK: Ask = {
  id: 'abcdef123456',
  session: '0123abcd',
  requester: 'harness-trim',
  question: 'Drop the 9 unused roles?',
  options: ['Drop them', 'Keep'],
  recommended: 0,
  body: null,
  command: null,
  share: null,
  attached: [],
  wantsFiles: null,
  files: [],
  blocking: true,
  state: 'open',
  answer: null,
  note: null,
  delivery: null,
  createdAt: T0 - 60_000,
  updatedAt: T0 - 60_000,
  answeredAt: null,
}

describe('snooze routes (asks only, local only)', () => {
  let wall: number
  let store: WebStore
  let notify: NotifyStore
  let tetherCalls: { method: string; path: string; body?: unknown }[]
  let tetherAsks: Record<string, Ask>
  let pendingApprovals: Approval[]
  let activeUser: RequestUser | undefined
  let baseUrl: string
  let closeServer: () => Promise<void>

  beforeEach(async () => {
    wall = T0
    store = new WebStore(':memory:', { hostName: 'davion-sidarli', now: () => wall })
    notify = new NotifyStore(':memory:')
    tetherCalls = []
    tetherAsks = {
      [OPEN_ASK.id]: OPEN_ASK,
      '111122223333': { ...OPEN_ASK, id: '111122223333', state: 'answered', answer: 'Keep' },
      '444455556666': { ...OPEN_ASK, id: '444455556666', origin: 'notice', session: null },
    }
    pendingApprovals = [
      {
        id: '999988887777',
        title: 'GitHub admin grant',
        url: 'https://aico.example/grants?request=999988887777',
        expiresInS: 300,
      },
    ]
    activeUser = undefined

    const tether = {
      request: async <T>(method: string, path: string, body?: unknown) => {
        tetherCalls.push({ method, path, body })
        const match = /^\/v1\/asks\/([0-9a-f]{12})$/.exec(path)
        if (method === 'GET' && match) {
          const found = tetherAsks[match[1] as string]
          if (found) return { status: 200, body: found as T }
          throw new TetherError(404, 'not_found', {})
        }
        return { status: 200, body: { items: Object.values(tetherAsks) } as T }
      },
    }
    const asks = new Asks({
      tether: tether as never,
      publicHost: null,
      notices: QUIET,
      pendingGrants: async () => pendingApprovals,
      snoozes: store,
      now: () => wall,
    })

    const router = new Router()
    registerSnoozeRoutes(router, {
      store,
      asks,
      notify,
      now: () => wall,
    })
    const server = createServer((req, res) => {
      void router.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), activeUser)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${port}`
    closeServer = async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  afterEach(async () => {
    await closeServer()
    store.close()
    notify.close()
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      ...(body !== undefined
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
    })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  it('creates, lists, updates, expires and deletes snoozes without mutating Tether or syncing', async () => {
    expect(await call('GET', '/api/snoozes')).toEqual({ status: 200, body: { snoozes: [] } })

    const created = await call('POST', '/api/snoozes', {
      askId: OPEN_ASK.id,
      until: T0 + HOUR,
    })
    expect(created).toEqual({
      status: 200,
      body: { snooze: { askId: OPEN_ASK.id, until: T0 + HOUR, createdAt: T0 } },
    })

    // Tether was only read (GET) — ask.state was NEVER mutated.
    expect(tetherCalls).toEqual([
      { method: 'GET', path: `/v1/asks/${OPEN_ASK.id}`, body: undefined },
    ])
    expect(tetherAsks[OPEN_ASK.id]?.state).toBe('open')

    // Local only: zero sync rows emitted.
    expect(changesSince(store.syncHandle(), 0, 100).rows).toEqual([])

    expect(await call('GET', '/api/snoozes')).toEqual({
      status: 200,
      body: { snoozes: [{ askId: OPEN_ASK.id, until: T0 + HOUR, createdAt: T0 }] },
    })

    // Also accepts an ISO-8601 timestamp and updates the deadline in place.
    const isoUntil = new Date(T0 + 2 * HOUR).toISOString()
    const updated = await call('POST', '/api/snoozes', { askId: OPEN_ASK.id, until: isoUntil })
    expect(updated).toEqual({
      status: 200,
      body: { snooze: { askId: OPEN_ASK.id, until: T0 + 2 * HOUR, createdAt: T0 } },
    })

    // Manual Wake deletes the snooze idempotently.
    expect(await call('DELETE', `/api/snoozes/${OPEN_ASK.id}`)).toEqual({
      status: 200,
      body: { deleted: true, askId: OPEN_ASK.id },
    })
    expect(await call('DELETE', `/api/snoozes/${OPEN_ASK.id}`)).toEqual({
      status: 200,
      body: { deleted: false, askId: OPEN_ASK.id },
    })
    expect(await call('GET', '/api/snoozes')).toEqual({ status: 200, body: { snoozes: [] } })
  })

  it('refuses sessions, FIDO grant approvals, notices, and closed asks', async () => {
    const notice = notify.accept(
      parseNotice({
        v: 1,
        source: 'ominull',
        kind: 'alert',
        severity: 'warning',
        title: 'Security alert',
        body: 'Check this',
      }),
      'local',
      [],
      T0,
    )

    // Sessions (8-hex id or sessionId field) -> refused.
    expect(
      await call('POST', '/api/snoozes', { askId: '0123abcd', until: T0 + HOUR }),
    ).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/Sessions cannot be snoozed/) },
    })
    expect(
      await call('POST', '/api/snoozes', {
        askId: OPEN_ASK.id,
        sessionId: '0123abcd',
        until: T0 + HOUR,
      }),
    ).toMatchObject({ status: 400 })
    expect(
      await call('POST', '/api/snoozes', { askId: OPEN_ASK.id, kind: 'session', until: T0 + HOUR }),
    ).toMatchObject({ status: 400 })

    // FIDO grant approvals (32-hex id, prefixed id, or matching pending approval) -> refused.
    expect(
      await call('POST', '/api/snoozes', { askId: 'a'.repeat(32), until: T0 + HOUR }),
    ).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/Security-key approvals/) },
    })
    expect(
      await call('POST', '/api/snoozes', { askId: 'grant:abc', until: T0 + HOUR }),
    ).toMatchObject({ status: 400 })
    expect(
      await call('POST', '/api/snoozes', { askId: '999988887777', until: T0 + HOUR }),
    ).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/Security-key approvals/) },
    })

    // Notices (notify.db 12-hex id, prefixed id, or notice-originated ask) -> refused.
    expect(
      await call('POST', '/api/snoozes', { askId: notice.id, until: T0 + HOUR }),
    ).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/Notices cannot be snoozed/) },
    })
    expect(
      await call('POST', '/api/snoozes', { askId: '444455556666', until: T0 + HOUR }),
    ).toMatchObject({
      status: 400,
      body: { detail: expect.stringMatching(/Notices cannot be snoozed/) },
    })
    expect(
      await call('POST', '/api/snoozes', { askId: OPEN_ASK.id, kind: 'notice', until: T0 + HOUR }),
    ).toMatchObject({ status: 400 })

    // Closed/answered asks -> 409 conflict.
    expect(
      await call('POST', '/api/snoozes', { askId: '111122223333', until: T0 + HOUR }),
    ).toMatchObject({ status: 409 })

    // Past or out-of-range deadlines -> 400.
    for (const badUntil of [T0, T0 - 1000, T0 + MAX_SNOOZE_MS + 1, 'not-a-date', null]) {
      expect(
        await call('POST', '/api/snoozes', { askId: OPEN_ASK.id, until: badUntil }),
        String(badUntil),
      ).toMatchObject({ status: 400 })
    }

    // Nothing was stored.
    expect(store.listActiveSnoozes(T0)).toEqual([])
  })

  it('refuses collaborators on multi-user hubs (owner-only)', async () => {
    activeUser = {
      multiUser: true,
      mode: 'cloudflare-access',
      email: 'nate@example.com',
      name: 'Nate',
      role: 'collaborator',
      permissions: {
        projects: ['aico'],
        hosts: ['nate-mbp'],
        interactiveTerminals: true,
        managePreviews: true,
        linkPeerHub: false,
        viewChanges: true,
        reviewChanges: true,
        yourSessions: 'hidden',
        yourSessionsByProject: {},
      },
    }
    expect((await call('GET', '/api/snoozes')).status).toBe(403)
    expect(
      (await call('POST', '/api/snoozes', { askId: OPEN_ASK.id, until: T0 + HOUR })).status,
    ).toBe(403)
    expect((await call('DELETE', `/api/snoozes/${OPEN_ASK.id}`)).status).toBe(403)
  })
})

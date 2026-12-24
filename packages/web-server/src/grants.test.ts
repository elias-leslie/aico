import { describe, expect, it } from 'vitest'
import { pendingGrants, registerGrantRoutes, remoteApproval } from './grants'
import { serveRoutes } from './testing'

it('only forwards the complete key fingerprint and display name when renaming', async () => {
  const calls: unknown[] = []
  const api = await serveRoutes((router) =>
    registerGrantRoutes(router, async (msg) => {
      calls.push(msg)
      return { ok: true }
    }),
  )
  const fingerprint = 'ABCDEF1234567890'
  const post = (body: unknown) =>
    fetch(api.base + '/api/grants/keys/name', { method: 'POST', body: JSON.stringify(body) })
  try {
    expect((await post({ fingerprint: fingerprint.slice(-6), name: 'Travel' })).status).toBe(422)
    expect((await post({ fingerprint, name: 'x'.repeat(41) })).status).toBe(422)
    expect(
      (await post({ fingerprint, op: 'use', name: 'Travel', decision: 'approve' })).status,
    ).toBe(200)
    expect((await post({ fingerprint, name: '' })).status).toBe(200)
    expect(calls).toEqual([
      { op: 'key-name', fingerprint, name: 'Travel' },
      { op: 'key-name', fingerprint, name: '' },
    ])
  } finally {
    await api.close()
  }
})

describe('grant taps', () => {
  it('lists only pending requests using the root-owned link', async () => {
    const result = await pendingGrants(async () => ({
      public_url: 'https://aico.example.test/grants',
      requests: [
        {
          id: 'a'.repeat(32),
          state: 'pending',
          title: 'Open test access?',
          expires: Date.now() / 1000 + 60,
        },
        { id: 'b'.repeat(32), state: 'revoked' },
      ],
    }))
    expect(result).toHaveLength(1)
    expect(result?.[0]?.url).toBe(`https://aico.example.test/grants?request=${'a'.repeat(32)}`)
  })
  it('offers setup instead of signing an approved backup twice on the phone', async () => {
    const result = await pendingGrants(async () => ({
      public_url: 'https://aico.example.test/grants',
      requests: [
        {
          id: 'c'.repeat(32),
          grant: 'cloudflare-backups',
          state: 'signed',
          expires: Date.now() / 1000 + 60,
          mobile_approval: true,
        },
      ],
    }))
    expect(result).toMatchObject([{ finishBackup: true, mobile_approval: false }])
  })
  it('reports unavailable separately from no pending taps', async () => {
    expect(
      await pendingGrants(async () => {
        throw new Error('offline')
      }),
    ).toBeNull()
    expect(await pendingGrants(async () => ({ requests: [] }))).toEqual([])
  })
})

describe('browser decision bridge', () => {
  it('passes a single WebAuthn assertion without forwarding extra request fields', async () => {
    const id = 'e'.repeat(32)
    const body = {
      op: 'use',
      phone: 'other',
      decision: 'approve',
      id,
      public_key: 'AQ',
      credential_id: 'aw',
      assertion: {
        credentialId: 'aw',
        authenticatorData: 'AA',
        clientDataJSON: 'e30',
        signature: 'Yg',
      },
    }
    const result = await remoteApproval('answer', body, null, async (msg) => msg)
    expect(result).toEqual({
      op: 'browser-answer',
      decision: 'approve',
      id,
      public_key: 'AQ',
      credential_id: 'aw',
      assertion: body.assertion,
    })
    await expect(
      remoteApproval('answer', { ...body, decision: 'use' }, null, async (msg) => msg),
    ).rejects.toThrow()
  })
})

it('takes the browser key set and assurance level only from the service', async () => {
  const id = 'f'.repeat(32)
  const body = {
    v: 2,
    id,
    decision: 'approve',
    hardware: true,
    credential_id: 'abc',
    public_key: 'def',
    op: 'use',
  }
  expect(await remoteApproval('challenge', body, null, async (msg) => msg)).toEqual({
    op: 'browser-challenge',
    v: 2,
    id,
    decision: 'approve',
  })
  expect(
    await remoteApproval(
      'enroll',
      { ...body, challenge: 'aa', client_data: 'bb', attestation: 'cc' },
      null,
      async (msg) => msg,
    ),
  ).toEqual({
    op: 'browser-enroll',
    credential_id: 'abc',
    public_key: 'def',
    challenge: 'aa',
    client_data: 'bb',
    attestation: 'cc',
  })
  expect(await remoteApproval('challenge', body, { id: 'paired' }, async (msg) => msg)).toEqual({
    op: 'phone-challenge',
    phone: 'paired',
    pairing_id: 'legacy',
    public_key: 'def',
    id,
    decision: 'approve',
  })
})

it('keeps each approval drill separate from real access requests', async () => {
  const api = await serveRoutes((router) => registerGrantRoutes(router, async (msg) => msg))
  try {
    for (const kind of ['test', 'test-yubikey']) {
      const response = await fetch(api.base + '/api/grants/' + kind, {
        method: 'POST',
        body: JSON.stringify({ kind: 'github-admin', minutes: 60 }),
      })
      expect(await response.json()).toEqual({
        op: 'request',
        kind,
        requester: 'Aico',
        reason: expect.stringContaining('no access'),
      })
    }
  } finally {
    await api.close()
  }
})

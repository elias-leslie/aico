import { describe, expect, it } from 'vitest'
import { pendingGrants, remoteApproval } from './grants'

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

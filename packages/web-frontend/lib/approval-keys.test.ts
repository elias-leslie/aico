// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decideInBrowser, enrollBrowser } from './approval-keys'

const rp = 'aico.example'
const key = { public_key: 'AQID', credential_id: 'YQ', fingerprint: 'ABC' }
const prompt = {
  id: '1'.repeat(32),
  reason: 'Review the site',
  grant: 'owner-chrome',
  minutes: 10,
  agent: 'worker',
  title: 'Open Chrome?',
  expires: Date.now() / 1000 + 120,
}
const request = {
  ...prompt,
  expires: Math.floor(prompt.expires),
  hardware: false,
  purpose: 'aico-browser-grant',
  decision: 'approve',
  v: 2,
  nonce: 'random',
}
function mock(data: object) {
  const get = vi.fn().mockResolvedValue({
    rawId: Uint8Array.of(97).buffer,
    response: {
      authenticatorData: new ArrayBuffer(1),
      clientDataJSON: new ArrayBuffer(1),
      signature: new ArrayBuffer(1),
    },
  })
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        credentials: [key.credential_id, 'Yg'],
        challenge: Buffer.from(JSON.stringify(data)).toString('base64url'),
      }),
    )
    .mockResolvedValueOnce(Response.json({ state: 'approved' }))
  vi.stubGlobal('location', { protocol: 'https:', hostname: rp })
  vi.stubGlobal('window', { PublicKeyCredential: true })
  vi.stubGlobal('navigator', { credentials: { get } })
  vi.stubGlobal('fetch', fetch)
  return { get, fetch }
}
describe('portable security key', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  it('uses a portable key and rejects a mismatched enrollment code', async () => {
    const { fetch } = mock(request)
    const create = vi.fn().mockResolvedValue({
      rawId: Uint8Array.of(97).buffer,
      response: { getPublicKey: () => Uint8Array.of(1, 2, 3).buffer },
    })
    vi.stubGlobal('navigator', { credentials: { create } })
    fetch
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({ state: 'pending', fingerprint: 'DIFFERENT' }),
      )
    await expect(
      enrollBrowser({ browser: { rp, keys: [] }, phones: { keys: [] } }),
    ).rejects.toThrow(/codes differ/)
    expect(
      create.mock.calls[0]?.[0].publicKey.authenticatorSelection,
    ).toMatchObject({
      userVerification: 'required',
      authenticatorAttachment: 'cross-platform',
      residentKey: 'discouraged',
    })
  })
  it('binds a denial to the selected key and request', async () => {
    const { fetch } = mock(request)
    fetch
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({
          credentials: [key.credential_id, 'Yg'],
          challenge: Buffer.from(
            JSON.stringify({ ...request, decision: 'deny' }),
          ).toString('base64url'),
        }),
      )
      .mockResolvedValueOnce(Response.json({ state: 'denied' }))
    await decideInBrowser(rp, [key], prompt, 'deny')
    expect(JSON.parse(fetch.mock.calls[1][1].body).decision).toBe('deny')
  })
  it('requests user verification for the registered credential on a fresh browser', async () => {
    const { get, fetch } = mock(request)
    await decideInBrowser(rp, [key], prompt, 'approve')
    expect(get.mock.calls[0]?.[0].publicKey).toMatchObject({
      rpId: rp,
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: Uint8Array.of(97) }],
    })
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/grants/browser/answer')
  })
  it('lets the returned credential choose between multiple registered keys', async () => {
    const { get, fetch } = mock(request)
    await decideInBrowser(
      rp,
      [{ ...key, credential_id: 'Yg' }, key],
      prompt,
      'approve',
    )
    expect(get.mock.calls[0][0].publicKey.allowCredentials).toHaveLength(2)
    expect(JSON.parse(fetch.mock.calls[1][1].body).assertion.credentialId).toBe(
      key.credential_id,
    )
  })
  it('requests direct proof only for hardware and permits a new registration on a legacy key', async () => {
    const { fetch } = mock(request)
    fetch
      .mockReset()
      .mockResolvedValueOnce(Response.json({ challenge: 'AQID' }))
    const create = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('navigator', { credentials: { create } })
    const data = { browser: { rp, keys: [key] }, phones: { keys: [] } }
    await expect(enrollBrowser(data, 'hardware')).rejects.toThrow()
    expect(create.mock.calls[0][0].publicKey).toMatchObject({
      attestation: 'direct',
      excludeCredentials: [],
      challenge: Uint8Array.of(1, 2, 3),
    })
    await expect(enrollBrowser(data, 'passkey')).rejects.toThrow()
    expect(create.mock.calls[1][0].publicKey).toMatchObject({
      attestation: 'none',
      authenticatorSelection: { authenticatorAttachment: 'platform' },
    })
  })
  it.each([
    { decision: 'deny' },
    { minutes: 15 },
    { agent: 'another' },
    { reason: 'Other purpose' },
    { hardware: true },
    { grant: 'github-admin' },
  ])('refuses changed fields before touching the key %j', async (changed) => {
    const { get, fetch } = mock({ ...request, ...changed })
    await expect(decideInBrowser(rp, [key], prompt, 'approve')).rejects.toThrow(
      /changed/,
    )
    expect(get).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

import { apiFetch } from './api-fetch'

export interface ApprovalKey {
  fingerprint: string
  name?: string
}

export interface BrowserKey extends ApprovalKey {
  hardware?: boolean
  credential_id: string
  public_key: string
}

export interface ApprovalKeys {
  browser: { rp: string; keys: BrowserKey[] }
  phones: { keys: Array<ApprovalKey & { phone: string }> }
}

export interface GrantPrompt {
  id: string
  title: string
  reason: string
  agent: string
  grant: string
  minutes: number
  hardware?: boolean
  expires: number
}

export function requestApproval<T>(path: string, body: object) {
  return apiFetch<T>(
    `/api/grants/${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    'Aico could not reach the approval service.',
  )
}

function encode(value: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
function bytes(value: string) {
  return Uint8Array.from(
    atob(value.replaceAll('-', '+').replaceAll('_', '/')),
    (c) => c.charCodeAt(0),
  )
}

function checkHost(rp: string) {
  if (
    location.protocol !== 'https:' ||
    location.hostname !== rp ||
    !window.PublicKeyCredential
  )
    throw new Error(
      'Open Aico at its secure web address in a browser with security key support.',
    )
}

export async function enrollBrowser(
  { browser: { rp, keys } }: ApprovalKeys,
  mode: 'key' | 'passkey' | 'hardware' = 'key',
) {
  checkHost(rp)
  const hardware = mode === 'hardware'
  const passkey = mode === 'passkey'
  const registration = hardware
    ? await requestApproval<{ challenge: string }>('browser/register', {})
    : null
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { id: rp, name: 'Aico' },
      user: {
        id: crypto.getRandomValues(new Uint8Array(32)),
        name: 'Aico owner',
        displayName: 'Aico approvals',
      },
      challenge: registration
        ? bytes(registration.challenge)
        : crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: {
        userVerification: 'required',
        authenticatorAttachment: passkey ? 'platform' : 'cross-platform',
        residentKey: passkey ? 'preferred' : 'discouraged',
      },
      // A routine registration lacks attestation. Let the same physical key create a verified credential.
      excludeCredentials: keys
        .filter((k) => !hardware || k.hardware)
        .map((k) => ({
          type: 'public-key',
          id: bytes(k.credential_id),
        })),
      attestation: hardware ? 'direct' : 'none',
    },
  })) as PublicKeyCredential | null
  const key = (
    credential?.response as AuthenticatorAttestationResponse | undefined
  )?.getPublicKey?.()
  if (!credential || !key)
    throw new Error(
      'No key was added. Try a browser that supports registering a security key.',
    )
  const fingerprint = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', key)).slice(0, 8),
    (n) => n.toString(16).padStart(2, '0'),
  )
    .join('')
    .toUpperCase()
  const enrollment = {
    credential_id: encode(credential.rawId),
    public_key: encode(key),
  }
  const response = credential.response as AuthenticatorAttestationResponse
  const result = await requestApproval<{ state: string; fingerprint: string }>(
    'browser/enroll',
    registration
      ? {
          ...enrollment,
          challenge: registration.challenge,
          attestation: encode(response.attestationObject),
          client_data: encode(response.clientDataJSON),
        }
      : enrollment,
  )
  if (result.fingerprint !== fingerprint)
    throw new Error(
      'The key codes differ. Decline this enrollment on your desktop.',
    )
  return { ...enrollment, fingerprint }
}

export async function decideInBrowser(
  rp: string,
  keys: BrowserKey[],
  prompt: GrantPrompt,
  decision: 'approve' | 'deny',
) {
  checkHost(rp)
  const input = { v: 2, id: prompt.id, decision }
  const { challenge, credentials } = await requestApproval<{
    challenge: string
    credentials: string[]
  }>('browser/challenge', input)
  const allowed = credentials.filter((id) =>
    keys.some(
      (key) => key.credential_id === id && (!prompt.hardware || key.hardware),
    ),
  )
  if (!allowed.length)
    throw new Error('The available keys changed. Refresh and try again.')
  const raw = bytes(challenge)
  const bound = JSON.parse(new TextDecoder().decode(raw))
  const expected = {
    ...input,
    hardware: prompt.hardware === true,
    purpose: 'aico-browser-grant',
    agent: prompt.agent,
    grant: prompt.grant,
    minutes: prompt.minutes,
    title: prompt.title,
    reason: prompt.reason,
    expires: Math.floor(prompt.expires),
  }
  if (
    !bound?.nonce ||
    expected.expires <= Date.now() / 1000 ||
    Object.entries(expected).some(([k, v]) => bound[k] !== v)
  )
    throw new Error(
      'The request changed or expired. Refresh and check the details again.',
    )
  const credential = (await navigator.credentials.get({
    publicKey: {
      rpId: rp,
      challenge: raw,
      userVerification: 'required',
      allowCredentials: allowed.map((id) => ({
        type: 'public-key',
        id: bytes(id),
      })),
    },
  })) as PublicKeyCredential | null
  if (!credential || !allowed.includes(encode(credential.rawId)))
    throw new Error('Use a registered key for this request.')
  const result = credential.response as AuthenticatorAssertionResponse
  const answer = await requestApproval<{ state: string }>('browser/answer', {
    ...input,
    assertion: {
      credentialId: encode(credential.rawId),
      authenticatorData: encode(result.authenticatorData),
      clientDataJSON: encode(result.clientDataJSON),
      signature: encode(result.signature),
    },
  })
  if (answer.state !== (decision === 'approve' ? 'approved' : 'denied'))
    throw new Error('Check the current request before trying again.')
}

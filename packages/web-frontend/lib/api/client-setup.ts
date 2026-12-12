import { maskSecrets } from '@aico/shared/secrets'
import { apiFetch } from '@/lib/api-fetch'

export type Step =
  | 'agreement'
  | 'w9_completed'
  | 'w9_supplied'
  | 'payment_method'
type Mark = { date: string | null; reference: string }
type Choice = { id: string; name: string; projects: string[] }

export interface Setup {
  today: string
  project: {
    id: string
    name: string
    client: string | null
    payer_id: string | null
  }
  role: string | null
  payee: string
  rates: Record<string, number>
  base_rate_cents: number
  effective_rate_cents: number
  w9: string
  payer: (Choice & { checklist: Record<Step, Mark> }) | null
  choices: Choice[]
}

export type SetupUpdate =
  | { name: string }
  | { payer_id: string | null }
  | (Mark & { payer_id: string; item: Step })

function base(projectId: string) {
  return `/api/time/projects/${encodeURIComponent(projectId)}/onboarding`
}

export function fetchClientSetup(projectId: string, signal: AbortSignal) {
  return apiFetch<Setup>(
    base(projectId),
    { cache: 'no-store', signal },
    'Couldn’t load client setup.',
  )
}

// Catch accidental pastes before sending them. The server enforces its own policy.
function privateText(text: string) {
  return (
    maskSecrets(text) !== text ||
    /(?:\d[ .-]*){9}|\b(?:password|passcode|credentials?|secret|token|bearer|api key|ssh|login|https?|www)\b/iu.test(
      text,
    )
  )
}

export function saveClientSetup(projectId: string, update: SetupUpdate) {
  if ('name' in update) {
    const name = update.name.normalize('NFKC')
    if (
      !/^[\p{L}\p{N} ,.&'’()-]+$/u.test(name) ||
      /[\p{L}\d]\.[\p{L}]{2,}\b/u.test(name) ||
      privateText(name)
    )
      throw new Error('Enter just the payer’s name. Leave out links and IDs.')
  }
  if ('item' in update) {
    const ref = update.reference.normalize('NFKC')
    if (
      !/^[\p{L}\p{N} '’/-]*$/u.test(ref) ||
      ref.startsWith('/') ||
      ref.includes('//') ||
      privateText(ref)
    )
      throw new Error(
        'Use a vault title or folder path without links, IDs or secrets.',
      )
  }
  const action = 'item' in update ? 'step' : 'associate'
  return apiFetch<{ updated: 1 }>(
    `${base(projectId)}/${action}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(update),
    },
    'Couldn’t save client setup.',
  )
}

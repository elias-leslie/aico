// Client API calls for project billing profiles.

import { apiFetch } from '@/lib/api-fetch'
import type { BillingProfile } from './time-types'

function billingProfileUrl(projectId: string) {
  return `/api/time/projects/${encodeURIComponent(projectId)}/billing-profile`
}

export function fetchBillingProfile(projectId: string) {
  return apiFetch<BillingProfile>(
    billingProfileUrl(projectId),
    undefined,
    'Couldn’t load the billing profile.',
  )
}

export function saveBillingProfile(projectId: string, profile: BillingProfile) {
  const { payee, business, contact, instructions, terms, prefix } = profile
  return apiFetch<{ updated: 1 }>(
    billingProfileUrl(projectId),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payee,
        business,
        contact,
        instructions,
        terms,
        prefix,
      }),
    },
    'Couldn’t save the billing profile.',
  )
}

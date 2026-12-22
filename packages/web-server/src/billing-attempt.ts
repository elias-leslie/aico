import { AutomaticBillingPaused } from './automatic-ai'
import type { WebStore } from './db'

type Attempt = { key: string; signature: string }
const active = new WeakMap<WebStore, Set<string>>()

export function billingAttempted(
  store: Pick<WebStore, 'ownerBilling'>,
  { key, signature }: Attempt,
) {
  return store.ownerBilling('attempt:' + key) === JSON.stringify(signature)
}

// Hold each input through validation and persistence. Owner requests can retry
// after an attempt finishes. Automatic requests wait for the evidence to change.
export async function runBillingBatch<T>(
  store: WebStore,
  candidates: T[],
  identify: (candidate: T) => Attempt,
  automatic: boolean,
  run: (batch: T[]) => Promise<void>,
  remember = automatic,
) {
  const claims = active.get(store) ?? new Set<string>()
  active.set(store, claims)
  const attempts: Attempt[] = []
  const batch = candidates.filter((candidate) => {
    const attempt = identify(candidate)
    if (claims.has(attempt.key) || (automatic && billingAttempted(store, attempt))) return false
    claims.add(attempt.key)
    attempts.push(attempt)
    return true
  })
  if (!batch.length) return
  let paused = false
  try {
    await run(batch)
  } catch (error) {
    paused = error instanceof AutomaticBillingPaused
    throw error
  } finally {
    for (const { key } of attempts) claims.delete(key)
    if (remember && !paused)
      for (const { key, signature } of attempts) store.saveOwnerBilling('attempt:' + key, signature)
  }
}

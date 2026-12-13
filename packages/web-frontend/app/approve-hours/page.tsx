'use client'

import { useMutation, useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'
import { formatDateLong, formatHoursDecimal, formatMoney } from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import styles from './page.module.css'

interface HoursRequest {
  project: string
  through: string
  requestedCents: number
  rateCents: number
  usedMinutes: number
  includedMinutes: number
  test?: boolean
  decision?: { cents: number; at: number }
}

function Approval({ endpoint }: { endpoint: string }) {
  const [amount, setAmount] = useState<string>()
  const query = useQuery({
    queryKey: ['hours-request', endpoint],
    queryFn: ({ signal }) =>
      apiFetch<HoursRequest>(endpoint, { cache: 'no-store', signal }),
    retry: false,
    gcTime: 0,
    networkMode: 'always',
  })
  const save = useMutation({
    mutationFn: (cents: number) =>
      apiFetch<HoursRequest>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cents }),
      }),
    retry: false,
    networkMode: 'always',
  })
  const request = save.data ?? query.data
  if (query.isError || save.isError) {
    const error = query.error ?? save.error
    return (
      <>
        <h1>{save.isError ? 'Decision unconfirmed' : 'Request unavailable'}</h1>
        <p role="alert">
          {error instanceof ApiError && error.status < 500
            ? error.message
            : save.isError
              ? 'Check the status to see if your decision was recorded.'
              : 'Check your connection and open the link from the email again.'}
        </p>
        <button
          type="button"
          className="lantern-btn"
          disabled={query.isFetching}
          onClick={async () => {
            await query.refetch()
            save.reset()
          }}
        >
          {save.isError ? 'Check status' : 'Try again'}
        </button>
      </>
    )
  }
  if (!request) return <p role="status">Loading request…</p>
  const { project, through, decision, rateCents } = request
  const test = request.test || query.data?.test
  const dollars = amount ?? String(request.requestedCents / 100)
  const cents = Math.round(Number(dollars) * 100)
  const valid =
    /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(dollars) && Number.isSafeInteger(cents)
  const equivalent = (cents / rateCents).toLocaleString('en-US', {
    maximumFractionDigits: 2,
  })
  const outcome = decision?.cents ? 'Extra hours approved' : 'Request declined'
  return (
    <>
      {test && (
        <p className={styles.test}>
          Test only · Your choice won’t change billing.
        </p>
      )}
      <p className={styles.project}>{project}</p>
      <h1>
        {!decision ? 'Review extra hours' : test ? 'Test result' : outcome}
      </h1>
      <p>For this billing period only, through {formatDateLong(through)}.</p>
      <dl>
        <div>
          <dt>Hours used at request</dt>
          <dd>
            {formatHoursDecimal(request.usedMinutes)} of{' '}
            {formatHoursDecimal(request.includedMinutes)}
          </dd>
        </div>
        <div>
          <dt>Extra time</dt>
          <dd>{formatMoney(rateCents)}/hour</dd>
        </div>
      </dl>
      {decision ? (
        <p role="status">
          {test ? 'Test complete.' : 'Decision recorded.'}{' '}
          {decision.cents
            ? 'The limit for extra work is ' + formatMoney(decision.cents) + '.'
            : 'No extra hours approved.'}
        </p>
      ) : (
        <>
          <label className={styles.amount}>
            Maximum extra spend ($)
            <input
              inputMode="decimal"
              autoComplete="off"
              value={dollars}
              disabled={save.isPending}
              aria-invalid={!valid}
              aria-describedby="hours-hint"
              onChange={(event) => setAmount(event.target.value)}
            />
          </label>
          <p id="hours-hint" aria-live="polite">
            {!valid
              ? 'Enter a dollar amount with up to two decimal places.'
              : cents === 0
                ? 'Declining leaves no approved extra hours.'
                : 'About ' +
                  equivalent +
                  (equivalent === '1' ? ' extra hour.' : ' extra hours.') +
                  ' Enter $0 to decline.'}
          </p>
          <button
            type="button"
            className="lantern-btn primary"
            disabled={save.isPending || !valid}
            onClick={() => save.mutate(cents)}
          >
            {save.isPending
              ? 'Saving…'
              : !valid
                ? 'Confirm amount'
                : cents === 0
                  ? 'Decline extra hours'
                  : 'Approve up to ' + formatMoney(cents)}
          </button>
        </>
      )}
      <p className={styles.note}>
        Only extra hours worked will be billed. No payment is due here.
      </p>
    </>
  )
}

function RequestLink() {
  const params = useSearchParams()
  const project = params.get('project')?.trim()
  const id = params.get('id')?.trim()
  if (
    !project ||
    !id ||
    [project, id].some((part) => part === '.' || part === '..')
  )
    return (
      <p role="alert">
        This link is incomplete. Open the full link from the email.
      </p>
    )
  const endpoint =
    '/api/time/projects/' +
    encodeURIComponent(project) +
    '/requests/' +
    encodeURIComponent(id)
  return <Approval key={endpoint} endpoint={endpoint} />
}

export default function Page() {
  return (
    <main className={styles.page}>
      <section className={styles.panel}>
        <Suspense fallback={<p role="status">Loading request…</p>}>
          <RequestLink />
        </Suspense>
      </section>
    </main>
  )
}

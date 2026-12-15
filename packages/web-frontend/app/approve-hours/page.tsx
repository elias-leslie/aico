'use client'

import { useMutation, useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'
import {
  formatDateLong,
  formatHoursDecimal,
  formatMoney,
  type RefreshOffer,
} from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import styles from './page.module.css'

interface HoursRequest {
  refresh?: RefreshOffer
  project: string
  through: string
  requestedCents: number
  approvedCents?: number
  openChoice?: boolean
  hourOptions?: number[]
  rateCents: number
  usedMinutes: number
  includedMinutes: number
  test?: boolean
  decision?: { cents: number; at: number }
}

const defaultHours = [4, 8, 16, 24]
type Limit = { unit: 'hours' | 'dollars'; value: string }

// The invoice rounds the total once. Find the last whole quarter hour
// that rounds to no more than the cap, even at an odd-cent hourly rate.
function coveredHours(cents: number, rateCents: number) {
  return Math.floor((4 * cents + 1) / rateCents) / 4
}

function convert({ unit, value }: Limit, rateCents: number) {
  if (!value) return { hint: 'Choose a limit above or enter hours or dollars.' }
  const number = Number(value)
  const cents = Math.round(number * (unit === 'hours' ? rateCents : 100))
  if (
    !/^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(value) ||
    !Number.isSafeInteger(4 * cents + 1) ||
    (unit === 'hours' && !Number.isInteger(number * 4))
  ) {
    return {
      hint:
        unit === 'hours'
          ? 'Enter hours in 15-minute increments, such as 1.25.'
          : 'Enter a dollar amount with up to two decimal places.',
    }
  }
  const hours = coveredHours(cents, rateCents)
  if (cents > 0 && hours === 0) {
    return {
      hint:
        'The first 15 minutes cost ' +
        formatMoney(Math.round(rateCents / 4)) +
        '.',
    }
  }
  return {
    hours,
    cents,
    hint:
      cents === 0
        ? 'No extra hours will be approved.'
        : 'Covers ' +
          hours +
          (hours === 1 ? ' extra hour' : ' extra hours') +
          ' (' +
          formatMoney(Math.round(hours * rateCents)) +
          ') in 15-minute increments.',
  }
}

function Approval({ endpoint }: { endpoint: string }) {
  const [entry, setEntry] = useState<Limit>()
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
  const { project, through, decision, rateCents, approvedCents = 0 } = request
  const existing = approvedCents > 0
  const prior = formatMoney(approvedCents)
  const kept = 'The ' + prior + ' limit stays in place.'
  const used = Math.max(0, request.usedMinutes - request.includedMinutes)
  const incurred = Math.round((used * rateCents) / 60)
  const test = request.test || query.data?.test
  if (request.refresh) {
    const price = formatMoney(request.refresh.cents)
    const hours = formatHoursDecimal(request.refresh.minutes)
    return (
      <>
        {test && (
          <p className={styles.test}>
            Test only · Your choice won’t change billing.
          </p>
        )}
        <p className={styles.project}>{project}</p>
        <h1>
          {!decision
            ? 'Review one retainer refresh'
            : test
              ? 'Test result'
              : decision.cents
                ? 'Refresh approved'
                : 'Refresh declined'}
        </h1>
        <dl>
          <div>
            <dt>Additional prepaid time</dt>
            <dd>{hours}</dd>
          </div>
          <div>
            <dt>One-time payment</dt>
            <dd>{price}</dd>
          </div>
        </dl>
        {decision ? (
          <p role="status">
            {test ? 'Test complete.' : 'Decision recorded.'}{' '}
            {decision.cents
              ? 'Approval covers one refresh. Hours are added after payment is confirmed.'
              : 'Your prepaid balance is unchanged.'}
          </p>
        ) : (
          <>
            <p>
              Unused hours carry forward. There’s no automatic renewal. Approval
              here won’t charge you. The hours are added after payment is
              confirmed.
            </p>
            <button
              type="button"
              className="lantern-btn primary"
              disabled={save.isPending}
              onClick={() => save.mutate(request.requestedCents)}
            >
              Approve one refresh · {price}
            </button>
            <button
              type="button"
              className="lantern-btn"
              disabled={save.isPending}
              onClick={() => save.mutate(0)}
            >
              Decline refresh
            </button>
          </>
        )}
      </>
    )
  }
  const limit: Limit = entry ?? {
    unit: 'dollars',
    value: request.openChoice ? '' : String(request.requestedCents / 100),
  }
  const { hours, cents, hint } = convert(limit, rateCents)
  const below = cents !== undefined && cents > 0 && cents < approvedCents
  // Zero declines the requested change. The existing authorization is preserved.
  const choice = below ? undefined : cents === approvedCents ? 0 : cents
  const invalid = Boolean(limit.value) && choice === undefined
  const outcome = decision?.cents
    ? 'Extra hours approved'
    : existing
      ? 'Limit unchanged'
      : 'Request declined'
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
          <dt>Extra time rate</dt>
          <dd>{formatMoney(rateCents)}/hour</dd>
        </div>
        {existing && (
          <div>
            <dt>Previously approved</dt>
            <dd>
              {coveredHours(approvedCents, rateCents)}h · {prior}
            </dd>
          </div>
        )}
        {(existing || used > 0) && (
          <div>
            <dt>Extra work at request</dt>
            <dd>
              {formatHoursDecimal(used)} · {formatMoney(incurred)}
            </dd>
          </div>
        )}
      </dl>
      {decision ? (
        <p role="status">
          {test ? 'Test complete.' : 'Decision recorded.'}{' '}
          {decision.cents
            ? 'The limit for extra work is ' +
              formatMoney(decision.cents) +
              '. ' +
              convert(
                { unit: 'dollars', value: String(decision.cents / 100) },
                rateCents,
              ).hint
            : existing
              ? kept
              : 'No extra hours approved.'}
        </p>
      ) : (
        <>
          {existing && (
            <p className={styles.explanation}>
              Set the total limit for extra work this period. It includes the
              existing approval of {prior}.
            </p>
          )}
          <div className={styles.choices}>
            <button
              type="button"
              className="lantern-btn"
              disabled={save.isPending}
              aria-label={existing ? 'Keep current limit' : 'No extra hours'}
              aria-pressed={choice === 0}
              onClick={() =>
                setEntry({
                  unit: 'dollars',
                  value: String(approvedCents / 100),
                })
              }
            >
              {existing ? 'Keep' : 'None'}
            </button>
            {(request.hourOptions ?? defaultHours)
              .filter((n) => Math.round(n * rateCents) > approvedCents)
              .map((n) => (
                <button
                  key={n}
                  type="button"
                  className="lantern-btn"
                  disabled={save.isPending}
                  aria-label={n + ' hours'}
                  aria-pressed={
                    hours === n && cents === Math.round(n * rateCents)
                  }
                  onClick={() => setEntry({ unit: 'hours', value: String(n) })}
                >
                  {n}h
                </button>
              ))}
          </div>
          <div className={styles.amounts}>
            <label>
              {existing ? 'Total extra hours' : 'Extra hours'}
              <input
                inputMode="decimal"
                autoComplete="off"
                value={limit.unit === 'hours' ? limit.value : (hours ?? '')}
                disabled={save.isPending}
                aria-invalid={invalid && limit.unit === 'hours'}
                aria-describedby="hours-hint"
                onChange={(event) =>
                  setEntry({ unit: 'hours', value: event.target.value })
                }
              />
            </label>
            <label>
              {existing ? 'Total limit ($)' : 'Spend limit ($)'}
              <input
                inputMode="decimal"
                autoComplete="off"
                value={
                  limit.unit === 'dollars'
                    ? limit.value
                    : cents === undefined
                      ? ''
                      : cents / 100
                }
                disabled={save.isPending}
                aria-invalid={invalid && limit.unit === 'dollars'}
                aria-describedby="hours-hint"
                onChange={(event) =>
                  setEntry({ unit: 'dollars', value: event.target.value })
                }
              />
            </label>
          </div>
          <p id="hours-hint" aria-live="polite">
            {below
              ? 'The total cannot be lower than ' +
                prior +
                '. Choose Keep to decline the increase.'
              : existing && choice === 0
                ? kept
                : hint}
            {existing &&
              choice !== undefined &&
              choice > approvedCents &&
              ' That’s a ' + formatMoney(choice - approvedCents) + ' increase.'}
          </p>
          <button
            type="button"
            className="lantern-btn primary"
            disabled={save.isPending || choice === undefined}
            onClick={() => {
              if (choice !== undefined) save.mutate(choice)
            }}
          >
            {save.isPending
              ? 'Saving…'
              : choice === undefined
                ? 'Confirm limit'
                : choice === 0
                  ? existing
                    ? 'Decline increase'
                    : 'Decline extra hours'
                  : 'Approve up to ' + formatMoney(choice)}
          </button>
        </>
      )}
      <p className={styles.note}>
        Approval covers extra time worked up to your limit. It doesn’t guarantee
        completion of any specific task. No payment is due here.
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

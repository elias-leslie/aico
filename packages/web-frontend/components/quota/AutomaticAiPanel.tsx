'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import Link from 'next/link'
import { useState } from 'react'
import { Switch } from '@/components/settings/kit'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { toolName } from '@/lib/history'
import { compact } from '@/lib/quota-usage'
import styles from './AutomaticAiPanel.module.css'

type Controls = {
  billing: boolean
  billingDailyLimit: number
  diagnosis: boolean
  repairs: boolean
  providerChecks: boolean
}

const sources = {
  'automatic-billing': 'Automatic billing review',
  billing: 'Manual billing review',
  caretaker: 'Fault diagnosis',
  'repair-launch': 'Repair agent',
  'provider-check': 'Provider check',
  other: 'Other model request',
}
type Activity = {
  source: keyof typeof sources | `job:${string}`
  project: string
  provider: string
  model: string
  transport: string
  attempts: number
  completed: number
  unfinished: number
  measured: number
  tokens: number | null
  latest: number
}
type Report = {
  days: number
  settings: Controls
  repairLimit: number
  billingUsed: number
  rows: Activity[]
}

const path = '/api/usage/automation'
const queryKey = ['usage', 'automation']

function ActivityEntry({ row }: { row: Activity }) {
  const starts = row.source === 'repair-launch'
  const failed = row.attempts - row.completed - row.unfinished
  return (
    <li className={styles.entry}>
      <div>
        <strong>
          {row.source.startsWith('job:')
            ? `Scheduled · ${row.source.slice(4)}`
            : sources[row.source as keyof typeof sources]}
        </strong>
        {row.project && <> · {row.project}</>}
        <small>
          {[
            ...new Set([
              toolName(row.provider),
              row.model,
              toolName(row.transport),
            ]),
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </div>
      <div>
        {row.attempts.toLocaleString()} {starts ? 'launch' : 'request'}
        {row.attempts === 1 ? '' : 's'}
        {failed > 0 && <> · {failed} failed</>}
        {row.unfinished > 0 && <> · {row.unfinished} unconfirmed</>}
        {!starts && (
          <small>
            {row.tokens === null ? (
              'Tokens unavailable'
            ) : (
              <>
                {compact(row.tokens)} reported tokens
                {row.measured < row.attempts && (
                  <>
                    {' '}
                    from {row.measured} of {row.attempts}
                  </>
                )}
              </>
            )}
          </small>
        )}
      </div>
      <time dateTime={new Date(row.latest).toISOString()}>
        {new Date(row.latest).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })}
      </time>
    </li>
  )
}

export function AutomaticAiPanel() {
  const client = useQueryClient()
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiFetch<Report>(path, { signal }),
    refetchOnWindowFocus: true,
    retry: false,
  })
  const [limit, setLimit] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (patch: Partial<Controls>) =>
      apiFetch<Report>(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }),
    onSuccess: async (data, patch) => {
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData(queryKey, data)
      if (patch.billingDailyLimit !== undefined) setLimit(null)
    },
  })
  if (query.error instanceof ApiError && query.error.status === 403) return null
  const data = query.data
  const settings = data?.settings
  const disabled = save.isPending || query.isError
  const toggle = (
    key: Exclude<keyof Controls, 'billingDailyLimit'>,
    label: string,
    note: string,
  ) => (
    <div className={styles.toggle}>
      <span>
        <strong>{label}</strong>
        <small>{note}</small>
      </span>
      <span className={styles.control}>
        <span aria-hidden="true">{settings?.[key] ? 'On' : 'Off'}</span>
        <Switch
          label={label}
          checked={settings?.[key] ?? false}
          disabled={disabled}
          onChange={(on) => save.mutate({ [key]: on })}
        />
      </span>
    </div>
  )
  const count = data?.billingUsed ?? 0
  const cap = settings?.billingDailyLimit ?? 0
  const draft = limit ?? (cap ? String(cap) : '')
  const valid =
    draft === '' ||
    (/^[1-9]\d*$/.test(draft) && Number.isSafeInteger(Number(draft)))
  const summary = settings
    ? [
        !settings.billing
          ? 'Billing off'
          : cap && count >= cap
            ? 'Billing limit reached'
            : `${count} billing ${count === 1 ? 'request' : 'requests'} today`,
        settings.repairs ? 'Repairs on' : 'Repairs off',
      ].join(' · ')
    : 'Reading settings…'
  return (
    <details
      className={styles.panel}
      onToggle={(event) => {
        if (event.currentTarget.open && !query.isFetching && !save.isPending)
          void query.refetch()
      }}
    >
      <summary>
        Automatic AI{' '}
        <span>{query.isError ? 'Can’t refresh settings' : summary}</span>
      </summary>
      <div className={styles.content}>
        {query.isError && (
          <p role="alert">
            Settings could not be refreshed.{' '}
            <button type="button" onClick={() => void query.refetch()}>
              Try again
            </button>
          </p>
        )}
        {data && settings && (
          <>
            <div className={styles.settings}>
              <div>
                {toggle(
                  'billing',
                  'Automatic billing review',
                  'Review changed work in the background and when Billing opens. Time tracking and manual reviews stay available.',
                )}
                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (valid && !disabled && Number(draft) !== cap)
                      save.mutate({ billingDailyLimit: Number(draft) })
                  }}
                >
                  <label>
                    Daily request limit
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="No limit"
                      value={draft}
                      aria-invalid={!valid}
                      disabled={disabled}
                      onChange={(event) => setLimit(event.target.value)}
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={disabled || !valid || Number(draft) === cap}
                  >
                    Save limit
                  </button>
                </form>
                <small>
                  {valid
                    ? `${count} used today${cap ? ` of ${cap}` : ''}. Each fallback counts. Clear the limit for unlimited review.`
                    : 'Use a positive whole number. To stop requests, turn off automatic billing review.'}
                </small>
              </div>
              <div>
                {toggle(
                  'diagnosis',
                  'Fault diagnosis',
                  'Let Caretaker ask a model about persistent problems. Health monitoring stays on.',
                )}
                {toggle(
                  'repairs',
                  'Repair agents',
                  `Start agents or send follow-ups for repairs. Caretaker can start up to ${data.repairLimit} a day, with separate handling for Shopping. Running agents keep working.`,
                )}
                {toggle(
                  'providerChecks',
                  'Provider checks',
                  'Test subscription and free-tier access daily. Scheduled test suites run separately.',
                )}
              </div>
            </div>
            <div className={styles.links}>
              <Link href="/billing">Billing</Link>
              <Link href="/routines">Scheduled routines</Link>
              <span role="status">
                {save.isPending ? 'Saving…' : save.isSuccess ? 'Saved' : ''}
              </span>
            </div>
            {save.isError && (
              <p role="alert">
                Couldn’t confirm the change.{' '}
                <button
                  type="button"
                  onClick={() => {
                    save.reset()
                    void query.refetch()
                  }}
                >
                  Refresh settings
                </button>
              </p>
            )}
            <h2>Model activity · last {data.days} days</h2>
            <small>
              Temporary requests and repair launches recorded on this system
              since tracking began. Some also appear in provider totals. Token
              counts can include cached input.
            </small>
            {data.rows.length ? (
              <ul>
                {data.rows.map((row) => (
                  <ActivityEntry
                    key={JSON.stringify([
                      row.source,
                      row.project,
                      row.provider,
                      row.model,
                      row.transport,
                    ])}
                    row={row}
                  />
                ))}
              </ul>
            ) : (
              <p>No requests or launches recorded here yet.</p>
            )}
          </>
        )}
      </div>
    </details>
  )
}

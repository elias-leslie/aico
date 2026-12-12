'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  fetchClientSetup,
  type Setup,
  type SetupUpdate,
  type Step,
  saveClientSetup,
} from '@/lib/api/client-setup'
import { formatMoney } from '@/lib/api/time'
import { useOwnerQueries } from '@/lib/hooks/use-auth-session'
import { BillingProfileEditor } from './BillingProfileEditor'
import styles from './ClientSetup.module.css'
import project from './ProjectsPage.module.css'
import time from './ProjectTimeTab.module.css'
import review from './TimeReview.module.css'

const steps: Record<Step, string> = {
  agreement: 'Agreement signed',
  w9_completed: 'W-9 completed',
  w9_supplied: 'W-9 sent to payer',
  payment_method: 'Payment method confirmed',
}

type Save = (update: SetupUpdate, close?: () => void) => void
type Payer = NonNullable<Setup['payer']>

function BillingSettings({ data }: { data: Setup }) {
  const hasRate =
    data.base_rate_cents > 0 ||
    data.rates.default !== undefined ||
    data.effective_rate_cents > 0
  const fields: [string, string | null | false][] = [
    ['Client', data.project.client],
    ['Payee', data.payee],
    ['Billing role', data.role],
    [
      'Standard rate',
      data.base_rate_cents > 0 && `${formatMoney(data.base_rate_cents)}/h`,
    ],
    [
      'Effective rate',
      hasRate && `${formatMoney(data.effective_rate_cents)}/h`,
    ],
  ]
  return (
    <dl
      className={`${review.totals} ${styles.settings}`}
      aria-label="Project billing"
    >
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value || 'Not set'}</dd>
        </div>
      ))}
      {Object.entries(data.rates).map(([person, dollars]) => (
        <div key={person}>
          <dt>{person === 'default' ? 'Fallback rate' : person}</dt>
          <dd>{formatMoney(Math.round(dollars * 100))}/h</dd>
        </div>
      ))}
    </dl>
  )
}

function payerName(payer: Setup['choices'][number], choices: Setup['choices']) {
  const others = choices.filter(
    (p) => p.id !== payer.id && p.name === payer.name,
  )
  if (!others.length) return payer.name
  // Even two payers with no linked projects must remain distinguishable.
  const suffix = payer.id.slice(-8)
  const tag = others.some((p) => p.id.endsWith(suffix)) ? payer.id : suffix
  return `${payer.name} · ${tag}`
}

function PayerPicker({ data, save }: { data: Setup; save: Save }) {
  const choices = data.choices.filter((p) => p.id !== data.payer?.id)
  return (
    <div className={review.form}>
      {choices.length > 0 && (
        <form
          className={styles.fields}
          onSubmit={(event) => {
            event.preventDefault()
            save({
              payer_id: String(new FormData(event.currentTarget).get('payer')),
            })
          }}
        >
          <label>
            Existing payer
            <select
              name="payer"
              required
              defaultValue=""
              className={time.input}
            >
              <option value="" disabled>
                Choose a payer
              </option>
              {choices.map((p) => (
                <option key={p.id} value={p.id}>
                  {payerName(p, data.choices)} ·{' '}
                  {p.projects.join(', ') || 'No linked projects'}
                </option>
              ))}
            </select>
          </label>
          <button className="lantern-btn small" type="submit">
            Link payer
          </button>
        </form>
      )}
      <form
        className={styles.fields}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          save({
            name: String(new FormData(event.currentTarget).get('name')).trim(),
          })
        }}
      >
        <label>
          New payer name
          <input
            className={time.input}
            name="name"
            maxLength={100}
            required
            pattern=".*\S.*"
          />
        </label>
        <button className="lantern-btn small" type="submit">
          Create and link
        </button>
      </form>
      <p className={review.hint}>
        A new payer gets a separate checklist, even if the name matches.
      </p>
    </div>
  )
}

function ChecklistStep({
  payer,
  item,
  today,
  save,
}: {
  payer: Payer
  item: Step
  today: string
  save: Save
}) {
  const [open, setOpen] = useState(false)
  const mark = payer.checklist[item]
  const close = () => setOpen(false)
  const record = (date: string | null, reference: string) =>
    save({ payer_id: payer.id, item, date, reference }, close)
  return (
    <details
      className={review.row}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <strong>{steps[item]}</strong> · {mark.date ?? 'Pending'}
        {mark.reference && ` · ${mark.reference}`}
      </summary>
      {open && (
        <form
          autoComplete="off"
          aria-label={steps[item]}
          onSubmit={(event) => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            record(
              String(fields.get('date')) || null,
              String(fields.get('reference')).trim(),
            )
          }}
        >
          <div className={styles.fields}>
            <label className={styles.date}>
              Completion date
              <input
                type="date"
                name="date"
                className={time.input}
                max={today}
                defaultValue={mark.date ?? ''}
              />
            </label>
            <label>
              Private vault location (optional)
              <input
                name="reference"
                className={time.input}
                maxLength={100}
                defaultValue={mark.reference}
                spellCheck={false}
                placeholder="Vault / Finance / Cedar agreement"
              />
            </label>
            <button className="lantern-btn small primary" type="submit">
              Save
            </button>
            <button className="lantern-btn small" type="button" onClick={close}>
              Cancel
            </button>
            {mark.date && (
              <button
                className="lantern-btn small"
                type="button"
                onClick={() => record(null, mark.reference)}
              >
                Undo completion
              </button>
            )}
          </div>
          <p className={review.hint}>
            Enter a date to mark this step complete. Use only a folder or title.
            Keep links, forms, tax IDs and passwords out of Aico.
          </p>
        </form>
      )}
    </details>
  )
}

function PayerSetup({ data, save }: { data: Setup; save: Save }) {
  const { payer } = data
  if (!payer)
    return (
      <>
        <strong>No payer linked</strong>
        <PayerPicker data={data} save={save} />
      </>
    )
  return (
    <>
      <div className={time.addFoot}>
        <strong>Payer · {payerName(payer, data.choices)}</strong>
        <button
          type="button"
          className="lantern-btn small ghost"
          onClick={() => save({ payer_id: null })}
        >
          Detach payer
        </button>
      </div>
      <section aria-label="Payer checklist">
        <p className={review.hint}>
          Shared checklist for {payer.projects.join(', ')}. Detaching this
          project leaves the checklist with the payer.
        </p>
        {(Object.keys(steps) as Step[]).map((item) => (
          <ChecklistStep
            key={item}
            payer={payer}
            item={item}
            today={data.today}
            save={save}
          />
        ))}
      </section>
      <details className={review.row}>
        <summary>Change payer</summary>
        <PayerPicker data={data} save={save} />
      </details>
    </>
  )
}

const setupKey = ['time', 'onboarding']

function Records({ projectId }: { projectId: string }) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: [...setupKey, projectId],
    queryFn: ({ signal }) => fetchClientSetup(projectId, signal),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  })
  const update = useMutation({
    mutationFn: (change: SetupUpdate) => saveClientSetup(projectId, change),
    gcTime: 0,
    onSuccess: async (_, change) => {
      if (!('item' in change)) {
        void client.invalidateQueries({
          queryKey: ['time', 'invoices', null, 'owner-billing'],
        })
      }
      await client.invalidateQueries({ queryKey: setupKey })
    },
  })
  if (query.isPending) return <span role="status">Loading client setup…</span>
  if (query.isError)
    return (
      <div className={time.addFoot}>
        <span className={time.errorText} role="alert">
          {query.error.message}
        </span>
        <button
          type="button"
          className="lantern-btn small"
          onClick={() => query.refetch()}
        >
          Try again
        </button>
      </div>
    )
  const data = query.data
  const busy = update.isPending || query.isFetching
  return (
    <div className={review.form}>
      <div className={time.addFoot}>
        <strong>Project billing · {data.project.name}</strong>
        <button
          className="lantern-btn small ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            update.reset()
            void query.refetch()
          }}
        >
          Refresh
        </button>
        {busy && (
          <span role="status">
            {update.isPending ? 'Saving…' : 'Refreshing…'}
          </span>
        )}
      </div>
      <BillingSettings data={data} />
      <BillingProfileEditor projectId={projectId} />
      <fieldset className={`${review.form} ${styles.payer}`} disabled={busy}>
        <PayerSetup
          key={data.payer?.id}
          data={data}
          save={(change, close) => update.mutate(change, { onSuccess: close })}
        />
      </fieldset>
      {update.isError && (
        <p role="alert" className={time.errorText}>
          {update.error.message}
        </p>
      )}
      <div className={time.addFoot}>
        {data.w9.startsWith('https://www.irs.gov/') ? (
          <a
            className="lantern-btn small"
            href={data.w9}
            target="_blank"
            rel="noopener noreferrer"
          >
            IRS Form W-9 and instructions
          </a>
        ) : (
          <span className={review.hint}>IRS W-9 link unavailable.</span>
        )}
        <span className={review.hint}>
          Complete the form outside Aico and send it securely to the payer.
          Record each date separately.
        </span>
      </div>
    </div>
  )
}

export function ClientSetup({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false)
  if (!useOwnerQueries()) return null
  return (
    <div className={`${review.panels} ${styles.panel}`} data-no-print="true">
      <details
        className={project.disclosure}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>
          Client setup <small>· Private</small>
        </summary>
        {open && <Records key={projectId} projectId={projectId} />}
      </details>
    </div>
  )
}

'use client'

import { type FormEvent, useState } from 'react'
import {
  type BillingCycle,
  formatDateLong as date,
  formatDuration as hours,
  formatMoney as money,
} from '@/lib/api/time'
import { apiFetch } from '@/lib/api-fetch'
import css from './MonthlyBilling.module.css'

async function readFile(file: File) {
  if (file.size > 5 * 1024 * 1024) throw new Error('Choose a file up to 5 MB.')
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () =>
      reject(new Error('Could not read the approval file.'))
    reader.readAsDataURL(file)
  })
  return { name: file.name, base64 }
}

export function ClientApprovals({
  cycle,
  rateCents,
  refresh,
  project,
  needsApproval,
  frozen,
  requestRevision,
}: {
  cycle: BillingCycle
  rateCents: number
  refresh: () => void
  project: string
  needsApproval: boolean
  frozen?: boolean
  requestRevision?: string
}) {
  const { approval, from, to } = cycle
  const limit =
    approval.extraCents ?? Math.round((approval.extraMinutes * rateCents) / 60)
  const expenses = Math.max(approval.expenseCents, cycle.expenseLimit)
  const url = '/api/time/projects/' + encodeURIComponent(project) + '/spending'
  const [dollars, setDollars] = useState(String(limit / 100))
  const [monthly, setMonthly] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const cents = Math.round(Number(dollars) * 100)
  const same = cents === limit && (!monthly || approval.scope === 'monthly')
  const file = approval.attachment
  const [note, setNote] = useState<string>()
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    setWorking(true)
    setError('')
    setSaved(false)
    try {
      const upload = fields.get('proof') as File | null
      const attachment = upload?.size
        ? await readFile(upload)
        : same && file
          ? { id: file.id }
          : undefined
      await apiFetch(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from,
            scope: monthly ? 'monthly' : 'period',
            extraCents: cents,
            expenseCents: Math.round(Number(fields.get('expenses')) * 100),
            note: fields.get('note'),
            attachment,
          }),
        },
        'Could not record this approval.',
      )
      setSaved(true)
      refresh()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setWorking(false)
    }
  }
  return (
    <details className={css.panel} open={needsApproval || undefined}>
      <summary>
        Client approvals · {money(limit)} extra labor
        {approval.scope === 'monthly' ? ' monthly' : ''} · {money(expenses)}{' '}
        expenses
      </summary>
      {approval.at && (
        <p>
          Recorded {new Date(approval.at).toLocaleDateString('en-US')}.
          {approval.note && ' ' + approval.note + ' '}
          {file && (
            <>
              {' '}
              <a
                href={url + '/' + encodeURIComponent(file.id)}
                download={file.name}
              >
                {file.name}
              </a>
            </>
          )}
        </p>
      )}
      {requestRevision && cycle.mail.sender && cycle.mail.recipient && (
        <RequestForm
          cycle={cycle}
          refresh={refresh}
          rateCents={rateCents}
          project={project}
          revision={requestRevision}
        />
      )}
      {!frozen && (
        <form
          className={css.form}
          onSubmit={(e) => void submit(e)}
          onChange={() => setSaved(false)}
        >
          <label>
            Approved extra labor ($)
            <input
              type="number"
              required
              min="0"
              step=".01"
              value={dollars}
              onChange={(e) => setDollars(e.target.value)}
            />
          </label>
          <label>
            Labor limit applies to
            <select
              value={monthly ? 'monthly' : 'period'}
              onChange={(e) => setMonthly(e.target.value === 'monthly')}
            >
              <option value="period">This period only</option>
              <option value="monthly">This and future periods</option>
            </select>
          </label>
          <label>
            Expenses this period ($)
            <input
              name="expenses"
              required
              type="number"
              min={cycle.expenseLimit / 100}
              step=".01"
              defaultValue={expenses / 100}
            />
          </label>
          <p className={css.full}>
            {rateCents > 0 &&
              cents > 0 &&
              hours(Math.floor((cents * 60) / rateCents)) +
                ' at ' +
                money(rateCents) +
                '/h. '}
            {monthly
              ? cents === 0
                ? 'This ends the monthly allowance.'
                : 'Use only for an ongoing approval. This amount resets each period.'
              : 'Through ' +
                date(to) +
                '. ' +
                (approval.standingCents
                  ? money(approval.standingCents) +
                    ' monthly resumes next period.'
                  : '')}
          </p>
          <label>
            Private note or email link
            <input
              name="note"
              maxLength={2000}
              placeholder="Optional, including verbal approval"
              value={note ?? (same ? (approval.note ?? '') : '')}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <label>
            Attach approval (optional)
            <input
              name="proof"
              type="file"
              accept=".eml,.pdf,.png,.jpg,.jpeg"
            />
            <small>Email file, PDF or image up to 5 MB. Stays private.</small>
          </label>
          <button
            type="submit"
            disabled={working}
            className="lantern-btn small"
          >
            Record approval
          </button>
          {error && <p role="alert">{error}</p>}
          {saved && <p role="status">Approval recorded.</p>}
        </form>
      )}
    </details>
  )
}

function RequestForm({
  cycle,
  rateCents,
  refresh,
  project,
  revision,
}: {
  cycle: BillingCycle
  rateCents: number
  refresh: () => void
  project: string
  revision: string
}) {
  const { from, to, mail } = cycle
  const last = mail.log.find((item) => item.id === 'request:' + from)
  const [amount, setAmount] = useState(
    String(Math.round((mail.overage.requestMinutes * rateCents) / 60) / 100),
  )
  const [working, setWorking] = useState(false)
  const [feedback, setFeedback] = useState('')
  const cents = Math.round(Number(amount) * 100)
  async function request(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setWorking(true)
    setFeedback('')
    try {
      const result = await apiFetch<{ status: string }>(
        '/api/time/projects/' + encodeURIComponent(project) + '/requests',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            range_start: from,
            range_end: to,
            revision,
            cents,
            replace: last?.request?.id,
          }),
        },
        'Could not send the request.',
      )
      setFeedback(
        result.status === 'sent'
          ? 'Request sent.'
          : 'Delivery unconfirmed. Check Sent in Gmail.',
      )
      refresh()
    } catch (err) {
      setFeedback((err as Error).message)
    } finally {
      setWorking(false)
    }
  }
  return (
    <details className={css.request}>
      <summary>Request approval by email</summary>
      <form onSubmit={(e) => void request(e)} className={css.form}>
        <p className={css.full}>
          Send the latest work summary to {mail.recipient}.{' '}
          {mail.approver
            ? 'Only ' + mail.approver + ' can confirm the limit online.'
            : 'Record their reply below.'}
          {last?.request && ' A new request replaces the previous link.'}
        </p>
        <label>
          Total extra labor to request ($)
          <input
            type="number"
            min="0.01"
            step="0.01"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <button
          type="submit"
          disabled={working || cents <= 0}
          className="lantern-btn small"
        >
          Send {money(cents || 0)} request
        </button>
        {mail.approver && cents > 0 && (
          <a
            target="_blank"
            rel="noreferrer"
            href={
              '/approve-hours?project=' +
              encodeURIComponent(project) +
              '&id=test-' +
              cents
            }
          >
            Preview approval page
          </a>
        )}
        <p className={css.full}>
          Through {date(to)}. Sending a request leaves the approved amount
          unchanged.
        </p>
        {feedback && <p role="status">{feedback}</p>}
      </form>
    </details>
  )
}

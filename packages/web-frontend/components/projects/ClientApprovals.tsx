'use client'

import { type FormEvent, useState } from 'react'
import {
  type BillingCycle,
  formatDateLong as date,
  formatDuration as hours,
  isReplenishing,
  formatMoney as money,
} from '@/lib/api/time'
import { apiFetch } from '@/lib/api-fetch'
import { CleanUpNote } from './CleanUpNote'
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
}: {
  cycle: BillingCycle
  rateCents: number
  refresh: () => void
  project: string
  needsApproval: boolean
  frozen?: boolean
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
  const currentNote = note ?? (same ? (approval.note ?? '') : '')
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
        {isReplenishing(cycle) ? 'Approved limits' : 'Client approvals'} ·{' '}
        {money(limit)} extra labor
        {approval.scope === 'monthly' ? ' monthly' : ''} · {money(expenses)}{' '}
        expenses
      </summary>
      {isReplenishing(cycle) && (
        <p>
          These limits cover extra labor and expenses only. Record payment for a
          retainer refresh in Overview.
        </p>
      )}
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
            Expense limit this period ($)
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
              value={currentNote}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <CleanUpNote
            project={project}
            note={currentNote}
            apply={setNote}
            disabled={working}
          />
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

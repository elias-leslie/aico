import { type Ref, useState } from 'react'
import {
  type BillingDecision,
  formatDuration as hours,
  type InvoiceWorkReview,
  type TimeEntryView,
} from '@/lib/api/time'
import { CleanUpNote } from './CleanUpNote'
import css from './MonthlyBilling.module.css'

export interface ReviewControls {
  project: string
  step: number
  review: InvoiceWorkReview
  entries: TimeEntryView[]
  disabled: boolean
  decide: (decisions: BillingDecision[]) => Promise<void>
}

function Timestamp({ start }: { start: string }) {
  return (
    <time dateTime={start}>
      {new Date(start).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })}
    </time>
  )
}

function FlaggedTime({
  flag,
  entry,
  project,
  disabled,
  decide,
  selected,
  toggle,
  step,
  adjust,
  toggleAdjust,
  groupMode,
}: Pick<ReviewControls, 'disabled' | 'decide' | 'project' | 'step'> & {
  adjust: boolean
  toggleAdjust: () => void
  groupMode: boolean
  selected: boolean
  toggle?: () => void
  flag: InvoiceWorkReview['flags'][number]
  entry?: TimeEntryView
}) {
  const { id, minutes, reason, suggestion } = flag
  const [amount, setAmount] = useState(String(minutes))
  const [note, setNote] = useState('')
  const charge = Number(amount)
  const valid =
    charge === minutes ||
    (charge >= step && charge < minutes && charge % step === 0)
  const evidence = new Set([
    ...(flag.evidence ?? []),
    ...(entry?.review?.evidence ?? []),
  ])
  const resolve = (action: 'include' | 'omit') =>
    decide([
      {
        id,
        action,
        ...(action === 'include' && adjust && charge !== minutes
          ? { minutes: charge }
          : {}),
        ...(adjust && note.trim() ? { reason: note.trim() } : {}),
      },
    ])
  const heading = (
    <strong>
      <Timestamp start={flag.started_at} /> · {hours(minutes)}
      {flag.canInclude === false && ' · Locked'}
    </strong>
  )
  return (
    <div className={css.decision}>
      {toggle ? (
        <label className={css.selectTime}>
          <input
            type="checkbox"
            checked={selected}
            disabled={disabled}
            onChange={toggle}
          />
          {heading}
        </label>
      ) : (
        heading
      )}
      <p>{reason}</p>
      {suggestion && suggestion !== reason && <p>{suggestion}</p>}
      {(entry || evidence.size > 0) && (
        <details>
          <summary>View activity</summary>
          {entry && (
            <>
              <p>
                {entry.user_name || entry.user_email} · {entry.raw_minutes} min
                recorded · {hours(entry.effective_minutes)} logged
              </p>
              {entry.note && <p>{entry.note}</p>}
              {!!entry.sessions?.length && (
                <p>Sessions · {entry.sessions.join(', ')}</p>
              )}
            </>
          )}
          {Array.from(evidence, (text) => (
            <p key={text}>{text}</p>
          ))}
        </details>
      )}
      {!groupMode && (
        <>
          {flag.canInclude !== false && adjust && (
            <div className={css.form}>
              <label>
                Billable minutes
                <input
                  type="number"
                  min={Math.min(step, minutes)}
                  max={minutes}
                  step={step}
                  inputMode="numeric"
                  aria-invalid={!valid}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </label>
              <label>
                Private note (optional)
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <CleanUpNote
                project={project}
                note={note}
                apply={setNote}
                disabled={disabled}
              />
              <small className={css.full}>
                Use {step}-minute steps up to {minutes} minutes. Increase logged
                time in Activity.
              </small>
            </div>
          )}
          <div className={css.buttons}>
            {flag.canInclude !== false && (
              <>
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={disabled || (adjust && !valid)}
                  onClick={() => void resolve('include')}
                >
                  Approve
                  {(!adjust || valid) && ' ' + hours(adjust ? charge : minutes)}
                </button>
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={disabled}
                  aria-expanded={adjust}
                  onClick={toggleAdjust}
                >
                  {adjust ? 'Cancel adjustment' : 'Adjust'}
                </button>
              </>
            )}
            <button
              type="button"
              className="lantern-btn small ghost"
              disabled={disabled}
              onClick={() => void resolve('omit')}
            >
              Leave off bill
            </button>
          </div>
        </>
      )}
    </div>
  )
}

export function BillingReview({
  project,
  step,
  review,
  entries,
  disabled,
  decide,
  flagsRef,
}: ReviewControls & { flagsRef?: Ref<HTMLDetailsElement> }) {
  const {
    reviewedMinutes,
    pendingMinutes,
    flaggedMinutes,
    narrativePending,
    flags,
    reconciled,
  } = review
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [adjusting, setAdjusting] = useState<string>()
  const [note, setNote] = useState('')
  const group = flags.filter((flag) => selected.includes(flag.id))
  const total = group.reduce((sum, flag) => sum + flag.minutes, 0)
  // Never let a bulk decision silently supersede an open adjustment.
  const multi =
    flags.length > 1 &&
    !flags.some((flag) => flag.id === adjusting && flag.canInclude !== false)
  const clear = () => {
    setSelected([])
    setNote('')
  }
  const submit = async (decisions: BillingDecision[]) => {
    setError('')
    try {
      await decide(decisions)
      if (decisions.some(({ id }) => id === adjusting)) setAdjusting(undefined)
      if (decisions.some(({ id }) => selected.includes(id))) clear()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  const resolveGroup = (action: 'include' | 'omit') =>
    submit(
      group.map(({ id }) => ({
        id,
        action,
        ...(note.trim() ? { reason: note.trim() } : {}),
      })),
    )
  return (
    <div
      className={css.review}
      data-no-print="true"
      id={flagsRef ? undefined : 'billing-review'}
      tabIndex={-1}
    >
      {!flagsRef && (
        <p role="status">
          {reviewedMinutes
            ? 'AI reviewed descriptions for ' + hours(reviewedMinutes)
            : 'AI review'}
          {pendingMinutes > 0 && ' · ' + hours(pendingMinutes) + ' pending'}
          {flaggedMinutes > 0 && ' · ' + hours(flaggedMinutes) + ' flagged'}
          {narrativePending && ' · Client summary awaiting AI review'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {!!flags.length && (
        <details className={css.panel} ref={flagsRef} open={!!flagsRef}>
          <summary>Flagged entries · {hours(flaggedMinutes)} · Private</summary>
          <small>
            Approve project work here. AI checks the description before sending.
            Your time log stays intact.
          </small>
          {multi && (
            <label className={css.selectTime}>
              <input
                type="checkbox"
                checked={group.length === flags.length}
                disabled={disabled}
                onChange={(e) =>
                  e.target.checked
                    ? setSelected(flags.map((f) => f.id))
                    : clear()
                }
              />
              Select all entries
            </label>
          )}
          {!!group.length && (
            <div className={css.decision}>
              <strong>
                {group.length} selected · {hours(total)}
              </strong>
              <div className={css.form}>
                <label className={css.full}>
                  Shared note (optional)
                  <textarea
                    rows={2}
                    maxLength={2000}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
                <CleanUpNote
                  project={project}
                  note={note}
                  apply={setNote}
                  disabled={disabled}
                />
              </div>
              <div className={css.buttons}>
                {group.every((flag) => flag.canInclude !== false) ? (
                  <button
                    type="button"
                    className="lantern-btn small"
                    disabled={disabled}
                    onClick={() => void resolveGroup('include')}
                  >
                    Approve selected · {hours(total)}
                  </button>
                ) : (
                  <small>Deselect locked entries to approve the others.</small>
                )}
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={disabled}
                  onClick={() => void resolveGroup('omit')}
                >
                  Leave selected off bill
                </button>
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  disabled={disabled}
                  onClick={clear}
                >
                  Clear selection
                </button>
              </div>
            </div>
          )}
          {flags.map((flag) => (
            <FlaggedTime
              key={flag.id + ':' + flag.minutes}
              project={project}
              step={step}
              flag={flag}
              groupMode={!!group.length}
              adjust={adjusting === flag.id}
              toggleAdjust={() =>
                setAdjusting(adjusting === flag.id ? undefined : flag.id)
              }
              selected={selected.includes(flag.id)}
              toggle={
                multi
                  ? () =>
                      setSelected(
                        selected.includes(flag.id)
                          ? selected.filter((id) => id !== flag.id)
                          : [...selected, flag.id],
                      )
                  : undefined
              }
              entry={entries.find((e) => e.id === flag.id)}
              disabled={disabled}
              decide={submit}
            />
          ))}
        </details>
      )}
      {!!reconciled?.length && (
        <details className={css.panel}>
          <summary>Time decisions ({reconciled.length}) · Private</summary>
          {reconciled.map(
            ({ id, started_at, minutes, recordedMinutes, action, reason }) => (
              <div key={id + ':' + action} className={css.decision}>
                <div className={css.line}>
                  <strong>
                    <Timestamp start={started_at} /> · {hours(minutes)}
                    {action === 'include' &&
                    recordedMinutes &&
                    recordedMinutes !== minutes
                      ? ' of ' + hours(recordedMinutes)
                      : ''}
                    {action === 'include'
                      ? ' approved'
                      : action === 'covered'
                        ? ' already counted'
                        : ' left off bill'}
                  </strong>
                  {action !== 'covered' && (
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={disabled}
                      onClick={() => void submit([{ id, action: 'reopen' }])}
                    >
                      Undo
                    </button>
                  )}
                </div>
                <p>{reason}</p>
              </div>
            ),
          )}
        </details>
      )}
    </div>
  )
}

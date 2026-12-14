import { type Ref, useState } from 'react'
import {
  type BillingDecision,
  formatDuration,
  type InvoiceWorkReview,
  type TimeEntryView,
} from '@/lib/api/time'
import { formatWorkRange } from '@/lib/work-range'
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

type Flag = InvoiceWorkReview['flags'][number]
type Decision = NonNullable<InvoiceWorkReview['reconciled']>[number]

function decisionGroups(rows: Decision[]) {
  const groups = new Map<string, Decision[]>()
  for (const row of rows) {
    const key =
      row.group && row.action === 'include'
        ? 'group:' + row.group
        : row.action + ':' + row.id
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

const hours = (minutes: number) =>
  minutes < 60 ? minutes + 'm' : formatDuration(minutes)

const validCharge = (amount: number, recorded: number, step: number) =>
  amount === recorded ||
  (amount >= step && amount < recorded && amount % step === 0)

function proposalFor(
  { id, minutes, canInclude, recommendation }: Flag,
  step: number,
) {
  if (!recommendation) return
  const { action, minutes: charge } = recommendation
  if (
    action === 'omit'
      ? charge !== 0
      : canInclude === false || !validCharge(charge, minutes, step)
  )
    return
  return {
    decision: {
      id,
      action,
      ...(action === 'include' && charge !== minutes
        ? { minutes: charge }
        : {}),
    },
    charge,
    off: minutes - charge,
  }
}

function Timestamp({ start, entry }: { start: string; entry?: TimeEntryView }) {
  if (entry?.work_range) return formatWorkRange(entry.work_range)
  return (
    <time dateTime={start}>
      {new Date(start).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })}
    </time>
  )
}

function DecisionLine({
  row: { id, started_at, minutes, recordedMinutes, action },
  entry,
  disabled,
  decide,
}: Pick<ReviewControls, 'disabled' | 'decide'> & {
  row: Decision
  entry?: TimeEntryView
}) {
  return (
    <div className={css.line}>
      <strong>
        <Timestamp start={started_at} entry={entry} /> · {hours(minutes)}
        {action === 'include' && recordedMinutes && recordedMinutes !== minutes
          ? ' of ' + hours(recordedMinutes)
          : ''}
        {action === 'include'
          ? ' approved'
          : action === 'covered'
            ? ' already counted'
            : action === 'inactive'
              ? ' automatically left off bill'
              : ' left off bill'}
      </strong>
      {action !== 'covered' && (
        <button
          type="button"
          className="lantern-btn small"
          disabled={disabled}
          onClick={() =>
            void decide([
              { id, action: action === 'inactive' ? 'include' : 'reopen' },
            ])
          }
        >
          {action === 'inactive' ? 'Restore' : 'Undo'}
        </button>
      )}
    </div>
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
  flag: Flag
  entry?: TimeEntryView
}) {
  const { id, minutes, reason, suggestion } = flag
  const [amount, setAmount] = useState(String(minutes))
  const [note, setNote] = useState('')
  const charge = Number(amount)
  const valid = validCharge(charge, minutes, step)
  const proposal = proposalFor(flag, step)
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
        ...(action === 'include' && adjust && note.trim()
          ? { reason: note.trim() }
          : {}),
      },
    ])
  const heading = (
    <strong>
      <Timestamp start={flag.started_at} entry={entry} /> · {hours(minutes)}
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
      {proposal && (
        <strong className={css.recommended}>
          Recommended ·{' '}
          {proposal.charge
            ? 'Bill ' + hours(proposal.charge)
            : 'Leave ' + hours(proposal.off) + ' off bill'}
          {!!proposal.charge &&
            !!proposal.off &&
            ' · ' + hours(proposal.off) + ' off bill'}
        </strong>
      )}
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
                  placeholder="Research, client calls or planning outside Aico"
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
                time in Activity. AI uses your private note to describe the
                work.
              </small>
            </div>
          )}
          <div className={css.buttons}>
            {proposal && !adjust && (
              <button
                type="button"
                className="lantern-btn small primary"
                disabled={disabled}
                onClick={() => void decide([proposal.decision])}
              >
                Accept recommendation
              </button>
            )}
            {flag.canInclude !== false &&
              (adjust || !proposal || !!proposal.off) && (
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={disabled || (adjust && !valid)}
                  onClick={() => void resolve('include')}
                >
                  Approve
                  {(!adjust || valid) && ' ' + hours(adjust ? charge : minutes)}
                  {adjust && valid && note.trim() && ' with note'}
                </button>
              )}
            {flag.canInclude !== false && (
              <button
                type="button"
                className="lantern-btn small"
                disabled={disabled}
                aria-expanded={adjust}
                onClick={toggleAdjust}
              >
                {adjust ? 'Cancel adjustment' : 'Adjust or add note'}
              </button>
            )}
            {(!adjust || !note.trim()) &&
              (adjust || !proposal || !!proposal.charge) && (
                <button
                  type="button"
                  className="lantern-btn small ghost"
                  disabled={disabled}
                  onClick={() => void resolve('omit')}
                >
                  Leave off bill
                </button>
              )}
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
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [adjusting, setAdjusting] = useState<string>()
  const [note, setNote] = useState('')
  const group = flags.filter((flag) => selected.includes(flag.id))
  const sharedNote = group.length ? note.trim() : ''
  const total = group.reduce((sum, flag) => sum + flag.minutes, 0)
  // Never let a bulk decision silently supersede an open adjustment.
  const multi =
    flags.length > 1 &&
    !flags.some((flag) => flag.id === adjusting && flag.canInclude !== false)
  const scope = group.length ? group : flags
  const proposals = scope
    .map((flag) => proposalFor(flag, step))
    .filter((p) => p !== undefined)
  const charge = proposals.reduce((sum, p) => sum + p.charge, 0)
  const off = proposals.reduce((sum, p) => sum + p.off, 0)
  const clear = () => {
    setSelected([])
    setNote('')
  }
  const toggleSelection = (id: string) => {
    if (!selected.includes(id)) setSelected([...selected, id])
    else if (group.length === 1) clear()
    else setSelected(selected.filter((item) => item !== id))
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
        ...(action === 'include' && sharedNote ? { reason: sharedNote } : {}),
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
            ? 'AI reviewed descriptions for ' + formatDuration(reviewedMinutes)
            : 'AI review'}
          {pendingMinutes > 0 &&
            ' · ' + formatDuration(pendingMinutes) + ' pending'}
          {flaggedMinutes > 0 &&
            ' · ' + formatDuration(flaggedMinutes) + ' flagged'}
          {narrativePending && ' · Client summary awaiting AI review'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {!!flags.length && (
        <details className={css.panel} ref={flagsRef} open={!!flagsRef}>
          <summary>Flagged entries · {hours(flaggedMinutes)} · Private</summary>
          <small>
            {flags.length > 1 && 'Select entries to describe them together. '}
            AI checks the summary before sending. Your time log stays intact.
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
          {!sharedNote && (multi || !!group.length) && proposals.length > 0 && (
            <div className={css.proposals}>
              <strong>
                {proposals.length !== scope.length && proposals.length + ' of '}
                {scope.length} {group.length ? 'selected' : 'entries'} ·{' '}
                {hours(charge)} to bill · {hours(off)} off bill
              </strong>
              <button
                type="button"
                className="lantern-btn small primary"
                disabled={disabled}
                onClick={() =>
                  void submit(proposals.map(({ decision }) => decision))
                }
              >
                {group.length
                  ? 'Accept selected recommendations'
                  : 'Accept all recommendations'}
              </button>
            </div>
          )}
          {!!group.length && (
            <div className={css.decision}>
              <strong>
                {group.length} selected · {hours(total)}
              </strong>
              <div className={css.form}>
                <label className={css.full}>
                  Shared work note (optional)
                  <textarea
                    rows={2}
                    maxLength={2000}
                    value={note}
                    placeholder="Consulting, research, client calls and project planning outside Aico"
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
                <small className={css.full}>
                  AI uses this private note to write one description for all the
                  time you approve here.
                </small>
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
                    className={
                      sharedNote
                        ? 'lantern-btn small primary'
                        : 'lantern-btn small'
                    }
                    disabled={disabled}
                    onClick={() => void resolveGroup('include')}
                  >
                    {sharedNote
                      ? 'Approve ' +
                        hours(total) +
                        (group.length > 1 ? ' with one note' : ' with note')
                      : 'Approve selected · ' + hours(total)}
                  </button>
                ) : (
                  <small>Deselect locked entries to approve the others.</small>
                )}
                {!sharedNote && (
                  <button
                    type="button"
                    className="lantern-btn small"
                    disabled={disabled}
                    onClick={() => void resolveGroup('omit')}
                  >
                    Leave selected off bill
                  </button>
                )}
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
              toggle={multi ? () => toggleSelection(flag.id) : undefined}
              entry={byId.get(flag.id)}
              disabled={disabled}
              decide={submit}
            />
          ))}
        </details>
      )}
      {!!reconciled?.length && (
        <details className={css.panel}>
          <summary>Time decisions ({reconciled.length}) · Private</summary>
          {Array.from(decisionGroups(reconciled), ([key, rows]) => {
            const lines = rows.map((row) => (
              <DecisionLine
                key={row.id}
                row={row}
                entry={byId.get(row.id)}
                disabled={disabled}
                decide={submit}
              />
            ))
            return (
              <div key={key} className={css.decision}>
                {rows.length === 1 ? (
                  lines
                ) : (
                  <strong>
                    {hours(rows.reduce((sum, row) => sum + row.minutes, 0))}{' '}
                    approved together
                  </strong>
                )}
                <p>{rows[0].reason}</p>
                {rows.length > 1 && (
                  <details>
                    <summary>View {rows.length} entries</summary>
                    {lines}
                  </details>
                )}
              </div>
            )
          })}
        </details>
      )}
    </div>
  )
}

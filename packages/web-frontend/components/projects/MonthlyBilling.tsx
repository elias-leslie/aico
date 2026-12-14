'use client'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Plus,
} from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import {
  type BillingCycle,
  formatDateLong as date,
  formatHoursDecimal,
  formatDuration as hours,
  type InvoiceSnapshot,
  type InvoiceWorkReview,
  formatMoney as money,
  type ProjectTimeResponse,
  previewInvoice,
} from '@/lib/api/time'
import { apiFetch } from '@/lib/api-fetch'
import { useIssueInvoice } from '@/lib/hooks/use-time'
import { BillingMailEditor, type DraftKind } from './BillingMailEditor'
import { ClientApprovals } from './ClientApprovals'
import { InvoiceView } from './InvoiceView'
import css from './MonthlyBilling.module.css'

const mailProblems: Record<string, string> = {
  missing:
    'Google did not grant permission to send email. Connect again and check the box for sending email on your behalf before continuing.',
  permissions:
    'Google returned more access than Aico needs. Use the dedicated Aico Mail web client with only email identity and sending.',
  exchange:
    'Google declined the sign-in code. Start a new connection with the latest Google web client file.',
  client:
    'Google rejected the web client. Choose the current JSON file for Aico Mail.',
  identity:
    'Google did not confirm your email address. Use the same verified account you use to sign in to Aico.',
  account:
    'The Google account differs from your Aico sign-in. Connect with the address shown below.',
  offline:
    'Google did not grant ongoing access. Reconnect and allow sending to enable invoice delivery.',
  network:
    'Aico could not reach Google to finish connecting. Check the server connection.',
  storage:
    'Aico could not save the connection privately on the server. Check access to the secrets folder.',
  cancelled:
    'Google sign-in was cancelled. Your delivery settings are unchanged.',
}
const sections = ['Overview', 'Activity', 'Invoices', 'Settings'] as const
export type Section = (typeof sections)[number]
const post = (path: string, body: unknown) =>
  apiFetch<{ url?: string }>(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    'Could not save. Check the details and try again.',
  )
const base = (id: string) =>
  '/api/time/projects/' + encodeURIComponent(id) + '/'
const monthIndex = (day: string) =>
  Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7))
export function AgreementForm({
  data,
  refresh,
}: {
  data: ProjectTimeResponse
  refresh: () => void
}) {
  const [error, setError] = useState('')
  const plan = data.cycle?.plan
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    try {
      await post(base(data.project_id) + 'agreement', {
        first: fields.get('first'),
        includeEarlierWork: fields.has('includeEarlierWork'),
        openingPaid: Math.round(Number(fields.get('paid')) * 100),
        expenseLimit: Math.round(Number(fields.get('expenses')) * 100),
        dueDays: Number(fields.get('days')),
        priorAuthor: fields.get('alias'),
      })
      setError('Saved.')
      refresh()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <details className={css.panel}>
      <summary>
        {plan ? 'Agreement and payment terms' : 'Set up monthly billing'}
      </summary>
      <form onSubmit={save} className={css.form}>
        <label>
          First retainer date
          <input
            type="date"
            name="first"
            required
            defaultValue={plan?.first ?? data.owner_today}
          />
        </label>
        <label>
          First retainer paid ($)
          <input
            type="number"
            step=".01"
            min="0"
            name="paid"
            defaultValue={(plan?.openingPaid ?? 0) / 100}
          />
        </label>
        <label>
          Monthly expense limit ($)
          <input
            type="number"
            step=".01"
            min="0"
            name="expenses"
            defaultValue={(plan?.expenseLimit ?? 0) / 100}
          />
        </label>
        <label>
          Days to pay extra charges
          <input
            type="number"
            min="0"
            name="days"
            defaultValue={plan?.dueDays ?? 14}
          />
        </label>
        <label>
          My earlier Git identity
          <select name="alias" defaultValue={plan?.priorAuthor ?? ''}>
            <option value="">None</option>
            {[
              ...new Set([
                plan?.priorAuthor,
                ...data.entries
                  .filter(
                    (e) =>
                      e.source === 'auto' &&
                      e.user_email !== data.current_user.email &&
                      e.sources.includes('git_commit'),
                  )
                  .map((e) => e.user_email),
              ]),
            ]
              .filter(Boolean)
              .map((email) => (
                <option key={email}>{email}</option>
              ))}
          </select>
        </label>
        <label className={css.early}>
          <input
            type="checkbox"
            name="includeEarlierWork"
            defaultChecked={plan?.includeEarlierWork ?? false}
          />
          Include earlier work from that month in the first retainer
        </label>
        <button type="submit" className="lantern-btn small">
          Save agreement
        </button>
      </form>
      <p>
        New activity rounds up once per day. Existing time stays as recorded.
      </p>
      {error && <p role="status">{error}</p>}
    </details>
  )
}

interface Props {
  data: ProjectTimeResponse
  cycle: BillingCycle
  invoices: InvoiceSnapshot[]
  section: Section
  setSection: (s: Section) => void
  offset: number
  navigate: (n: number) => void
  updated: number
  addTime: () => void
  addExpense: () => void
  settings: () => void
  refresh: () => void
}

function hasExtraApproval({ approval }: BillingCycle) {
  return (approval.extraCents ?? approval.extraMinutes) > 0
}

function ReviewStatus({ review }: { review: InvoiceWorkReview }) {
  const {
    reviewedMinutes,
    pendingMinutes,
    flaggedMinutes,
    narrativePending,
    flags,
  } = review
  const reasons = new Map<string, typeof flags>()
  for (const flag of flags) {
    const same = reasons.get(flag.reason) ?? []
    same.push(flag)
    reasons.set(flag.reason, same)
  }
  return (
    <div data-no-print="true">
      <p role="status">
        {reviewedMinutes
          ? 'AI reviewed descriptions for ' + hours(reviewedMinutes)
          : 'AI review'}
        {pendingMinutes > 0 && ' · ' + hours(pendingMinutes) + ' pending'}
        {flaggedMinutes > 0 && ' · ' + hours(flaggedMinutes) + ' flagged'}
        {narrativePending && ' · Client summary awaiting AI review'}
      </p>
      {(pendingMinutes > 0 || flaggedMinutes > 0 || narrativePending) && (
        <p>
          You can download both drafts. Aico will hold the invoice and any
          approval emails until{' '}
          {flaggedMinutes
            ? 'the flagged time is resolved'
            : 'AI review finishes'}
          .
        </p>
      )}
      {flags.length > 0 && (
        <details className={css.panel}>
          <summary>Flagged entries · Private</summary>
          <div className={css.groups}>
            {Array.from(reasons, ([reason, entries]) => (
              <div key={reason}>
                <div>
                  <p>{reason}</p>
                  <details>
                    <summary>
                      {entries.length === 1
                        ? 'View entry'
                        : 'View ' + entries.length + ' entries'}
                    </summary>
                    {entries.map((flag) => (
                      <p key={flag.id}>
                        <time dateTime={flag.started_at}>
                          {new Date(flag.started_at).toLocaleString(undefined, {
                            dateStyle: 'medium',
                            timeStyle: 'short',
                          })}
                        </time>{' '}
                        · {hours(flag.minutes)}
                      </p>
                    ))}
                  </details>
                </div>
                <strong>
                  {hours(
                    entries.reduce((total, flag) => total + flag.minutes, 0),
                  )}
                </strong>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function DeliveryForm({
  cycle,
  plan,
  working,
  save,
}: {
  cycle: BillingCycle
  plan: InvoiceSnapshot['retainer_summary']
  working: boolean
  save: (data: {
    to: string
    approver?: string
    enabled: boolean
    overage: BillingCycle['mail']['overage']
  }) => void
}) {
  const { mail, next } = cycle
  const { overage } = mail
  const [signer, setSigner] = useState(mail.approver ?? '')
  const [addresses, setAddresses] = useState(
    mail.recipient.split(/,\s*/).join('\n'),
  )
  const [invoices, setInvoices] = useState(mail.enabled)
  const [automatic, setAutomatic] = useState(overage.enabled)
  const [threshold, setThreshold] = useState(
    String(overage.remainingMinutes / 60),
  )
  const [defer, setDefer] = useState(overage.startFrom === next)
  const remainingMinutes = Number(threshold) * 60
  const sent = mail.log.find((m) => m.id === 'request:' + cycle.from)
  const approved = hasExtraApproval(cycle)
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    save({
      to: String(new FormData(e.currentTarget).get('to') ?? ''),
      approver:
        String(new FormData(e.currentTarget).get('approver') ?? '') ||
        undefined,
      enabled: invoices,
      overage: {
        enabled: automatic,
        remainingMinutes: automatic
          ? remainingMinutes
          : overage.remainingMinutes,
        requestMinutes: 0,
        startFrom: automatic && defer ? next : undefined,
      },
    })
  }
  return (
    <form className={css.form} onSubmit={submit}>
      <label className={css.recipients}>
        Billing recipients
        <textarea
          name="to"
          rows={2}
          required={automatic || invoices}
          autoCapitalize="none"
          spellCheck={false}
          value={addresses}
          onChange={(e) => setAddresses(e.target.value)}
        />
        <small>
          Separate addresses with commas or new lines. Everyone can see the
          recipient list.
        </small>
      </label>
      {!!mail.approvers?.length && (
        <label className={css.recipients}>
          Who can approve extra work by link?
          <select
            name="approver"
            value={signer}
            onChange={(e) => setSigner(e.target.value)}
          >
            <option value="">Email reply only</option>
            {mail.approvers.map((p) => (
              <option key={p.email} value={p.email}>
                {p.name} · {p.email}
              </option>
            ))}
          </select>
          <small>
            {signer &&
            !addresses
              .toLowerCase()
              .split(/[,;\r\n]/)
              .some((a) => a.trim() === signer)
              ? 'This sign-in address is different. Check that the approver receives mail at one of the addresses above.'
              : 'Only the selected person can confirm a limit after signing in.'}
          </small>
        </label>
      )}
      <label className={css.early}>
        <input
          type="checkbox"
          checked={invoices}
          onChange={(e) => setInvoices(e.target.checked)}
        />
        Review and email invoices when I issue them
      </label>
      <label className={css.early}>
        <input
          type="checkbox"
          checked={automatic}
          onChange={(e) => setAutomatic(e.target.checked)}
        />
        Prepare an extra hours request in Needs you
      </label>
      {automatic && (
        <>
          <p className={css.full}>
            Aico prepares one draft per period unless extra time is already
            approved. Review the email and work summary before sending. The
            client chooses the limit.
          </p>
          <label>
            Hours left when Aico prepares the draft
            <input
              type="number"
              min="0"
              max={
                plan?.available_minutes
                  ? Math.floor((plan.available_minutes - 1) / 15) / 4
                  : undefined
              }
              step=".25"
              required
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          {approved || sent ? (
            <p className={css.full}>
              {approved
                ? 'Extra time is already approved for this period.'
                : 'Aico won’t prepare another request this period.'}
            </p>
          ) : (
            <>
              <label className={css.early}>
                <input
                  type="checkbox"
                  checked={defer}
                  onChange={(e) => setDefer(e.target.checked)}
                />
                Start next period on {date(next)}
              </label>
              {!defer && plan && plan.remaining_minutes <= remainingMinutes && (
                <p className={css.full} role="alert">
                  The threshold has been reached. Aico can prepare a draft now.
                  Nothing is sent until you approve it.
                </p>
              )}
            </>
          )}
        </>
      )}
      <div className={css.buttons}>
        <button type="submit" disabled={working} className="lantern-btn small">
          Save delivery
        </button>
      </div>
    </form>
  )
}

export function MonthlyBilling({
  data,
  cycle,
  invoices,
  section,
  setSection,
  offset,
  navigate,
  updated,
  refresh,
  addTime,
  addExpense,
  settings,
}: Props) {
  const { from, to, next, mail, approval } = cycle
  const endpoint = base(data.project_id)
  const request = { monthly: true, range_start: from, range_end: to }
  const current = offset === 0
  const before = from < cycle.first
  const saved = invoices.find((i) => i.presentation?.cycle?.from === from)
  const [show, setShow] = useState(false)
  const [editor, setEditor] = useState<DraftKind>()
  const [linkProblem, setLinkProblem] = useState('')
  useEffect(() => {
    const openDraft = () => {
      const { hash, searchParams, pathname } = new URL(window.location.href)
      if (
        editor ||
        (searchParams.has('id') &&
          searchParams.get('id') !== data.project_id) ||
        (hash !== '#billing-request' &&
          hash !== '#billing-invoice' &&
          hash !== '#billing-invoice-previous')
      )
        return
      const isRequest = hash === '#billing-request'
      const target = searchParams.get('billingFrom')
      // Older bookmarks use the relative hash. For dated reminders, navigate
      // by month but only trust the exact cycle returned by the server.
      let periodOffset = hash === '#billing-invoice-previous' ? -1 : 0
      let problem = ''
      if (target !== null) {
        periodOffset = offset + monthIndex(target) - monthIndex(from)
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(target) ||
          !Number.isFinite(Date.parse(target)) ||
          new Date(target).toISOString().slice(0, 10) !== target ||
          target < cycle.first ||
          periodOffset > 0 ||
          (periodOffset === offset && target !== from)
        )
          problem =
            'This link doesn’t match a billing period. Check the dates in Overview.'
        else if (isRequest && periodOffset !== 0)
          problem =
            'That request has expired. Extra hours can only be requested for the current period.'
        else if (hash === '#billing-invoice-previous' && periodOffset === 0)
          problem = 'That invoice period is still open.'
      }
      if (!problem && offset !== periodOffset) {
        navigate(periodOffset)
        return
      }
      searchParams.delete('billingFrom')
      window.history.replaceState(
        window.history.state,
        '',
        pathname + (searchParams.size ? '?' + searchParams : ''),
      )
      setSection('Overview')
      setLinkProblem(problem)
      if (!problem) {
        if (saved) setShow(true)
        else setEditor(isRequest ? 'request' : 'invoice')
      }
    }
    openDraft()
    window.addEventListener('hashchange', openDraft)
    return () => window.removeEventListener('hashchange', openDraft)
  }, [
    cycle.first,
    data.project_id,
    editor,
    from,
    navigate,
    offset,
    saved,
    setSection,
  ])
  const [mailProblem, setMailProblem] = useState('')
  useEffect(() => {
    if (!window.location.hash.startsWith('#mail-')) return
    const status = window.location.hash.slice('#mail-'.length)
    if (status !== 'connected' && !Object.hasOwn(mailProblems, status)) return
    setMailProblem(mailProblems[status] ?? '')
    setSection('Settings')
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    )
  }, [setSection])
  const [feedback, setFeedback] = useState('')
  const [working, setWorking] = useState(false)
  const issue = useIssueInvoice(data.project_id)
  const preview = useQuery({
    queryKey: ['time', 'monthly', data.project_id, from, updated],
    queryFn: () => previewInvoice(data.project_id, request),
    enabled: !saved && !before,
    // Keep in-progress approval notes intact during the regular time refresh.
    placeholderData: (old, query) =>
      query?.queryKey[2] === data.project_id && query.queryKey[3] === from
        ? old
        : undefined,
    retry: false,
  })
  const result = preview.data
  const ready = result?.ok ? result : undefined
  // A failed background refresh must not unmount a draft with unsaved edits.
  const [draftPreview, setDraftPreview] = useState<typeof ready>()
  useEffect(() => {
    if (!editor) setDraftPreview(undefined)
    else if (ready?.revision) setDraftPreview(ready)
  }, [editor, ready])
  const editorPreview = ready ?? draftPreview
  const previewUnavailable = preview.isError || !ready
  const invoice = saved ?? ready?.invoice
  const plan = invoice?.retainer_summary
  const period = invoice?.presentation?.cycle
  const narrative = invoice?.presentation?.narrative
  const workStart = period?.workStart ?? period?.earlierWork?.from ?? from
  const spent = invoice?.expenses_cents ?? 0
  const extra = plan?.overage_minutes ?? 0
  const needsApproval =
    (approval.extraCents === undefined
      ? extra > approval.extraMinutes
      : (plan?.overage_cents ?? 0) > approval.extraCents) ||
    spent > Math.max(cycle.expenseLimit, approval.expenseCents)
  const review = ready?.workReview
  const reviewHold =
    !!review?.pendingMinutes ||
    !!review?.flaggedMinutes ||
    !!review?.narrativePending
  const blocked =
    reviewHold || !!ready?.blockingCount || !!ready?.behindPeers?.length
  const today = data.owner_today ?? from
  const pendingPrevious =
    current &&
    from > cycle.first &&
    !invoices.some((i) => i.presentation?.cycle?.next === from)
  const requestDelivery = mail.log.find((m) => m.id === 'request:' + from)
  const autoRequest =
    current &&
    mail.overage.enabled &&
    (!mail.overage.startFrom || from >= mail.overage.startFrom)
  const delivery = saved ? mail.log.find((m) => m.id === saved.id) : null
  const action = async (task: () => Promise<string>) => {
    setWorking(true)
    setFeedback('')
    try {
      setFeedback(await task())
    } catch (error) {
      setFeedback((error as Error).message)
    } finally {
      setWorking(false)
    }
  }
  const documentAction = (
    kind: 'draft' | 'invoice' | 'progress',
    test = false,
  ) =>
    action(async () => {
      const res = await fetch(endpoint + 'document', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...request,
          id: saved?.id,
          revision: ready?.revision,
          test,
          kind,
        }),
      })
      if (!res.ok)
        throw new Error(
          (await res.json()).detail ?? 'Could not prepare the PDF.',
        )
      if (test) return 'Test sent to ' + mail.sender + '.'
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await res.blob())
      a.download = data.project_name + '-' + kind + '-' + from + '.pdf'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
      return 'PDF prepared.'
    })
  const issueInvoice = async (draftVersion?: string) => {
    const response = await issue.mutateAsync({
      ...request,
      revision: ready?.revision,
      ...(draftVersion ? { draftVersion, approveSend: true } : {}),
    })
    if (!response.ok) throw new Error(response.detail)
  }
  const issueOnly = () =>
    action(async () => {
      await issueInvoice()
      refresh()
      return 'Invoice issued.'
    })
  const hold = reviewHold
    ? 'You can edit and test your draft. Sending is on hold until ' +
      (review?.flaggedMinutes
        ? 'the flagged time is resolved.'
        : review?.narrativePending
          ? 'AI finishes reviewing the client summary.'
          : 'AI review finishes.')
    : blocked
      ? 'Review missing updates or overlapping work in Activity before sending.'
      : editor === 'invoice' && needsApproval
        ? 'Record the client’s approval before issuing this invoice.'
        : editor === 'invoice' && today < next
          ? 'This invoice can be issued on ' + date(next) + '.'
          : ''
  const connect = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    void action(async () => {
      const file = fields.get('credentials') as File
      let web:
        | { client_id: string; client_secret: string; redirect_uris: string[] }
        | undefined
      if (file?.size) {
        try {
          const parsed = JSON.parse(await file.text()).web
          web = {
            client_id: parsed.client_id,
            client_secret: parsed.client_secret,
            redirect_uris: parsed.redirect_uris,
          }
        } catch {
          throw new Error('Choose the web client JSON downloaded from Google.')
        }
      }
      const result = await post('/api/mail/google/start', {
        web,
        sender: data.current_user.email,
        project: data.project_id,
      })
      if (result.url) window.location.assign(result.url)
      return 'Opening Google…'
    })
  }
  return (
    <section className={css.billing} aria-label="Monthly billing">
      <nav className={css.tabs} aria-label="Billing sections">
        {sections.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={name === section}
            onClick={() => {
              if (name === 'Settings' && !current) navigate(0)
              setSection(name)
              setLinkProblem('')
              setShow(false)
              setFeedback('')
            }}
          >
            {name}
          </button>
        ))}
      </nav>
      {linkProblem && <p role="alert">{linkProblem}</p>}
      {section === 'Settings' ? (
        <>
          <div className={css.line}>
            <b>{data.billing.client}</b>
            <button
              className="lantern-btn small"
              type="button"
              onClick={settings}
            >
              Rates and expenses
            </button>
          </div>
          <AgreementForm data={data} refresh={refresh} />
          <div className={css.panel}>
            <h3 id="aico-mail">Aico Mail</h3>
            {mailProblem && <p role="alert">{mailProblem}</p>}
            <p>
              {mail.sender
                ? 'Connected to ' + mail.sender
                : 'Connect Gmail for test messages and invoice delivery.'}
            </p>
            <details open={!mail.sender}>
              <summary>
                {mail.sender ? 'Reconnect Gmail' : 'Google connection'}
              </summary>
              <form onSubmit={connect} className={css.form}>
                <label>
                  Google web client JSON
                  <input
                    name="credentials"
                    type="file"
                    accept=".json"
                    required={!mail.sender}
                  />
                </label>
                <button
                  type="submit"
                  className="lantern-btn small"
                  disabled={working}
                >
                  Connect Gmail
                </button>
              </form>
              <p>
                Choose {data.current_user.email} and check the box to send email
                on your behalf. Aico cannot read your inbox.
              </p>
            </details>
            {mail.sender && (
              <DeliveryForm
                key={JSON.stringify([
                  mail.sender,
                  mail.recipient,
                  mail.approver,
                  mail.enabled,
                  mail.overage,
                ])}
                cycle={cycle}
                plan={plan}
                working={working}
                save={(payload) =>
                  void action(async () => {
                    await post(endpoint + 'delivery', payload)
                    refresh()
                    return 'Delivery updated.'
                  })
                }
              />
            )}
          </div>
        </>
      ) : (
        <>
          <div className={css.line}>
            <div>
              <h3>
                {date(workStart)} – {date(to)}
              </h3>
              <span>
                {data.billing.client} ·{' '}
                {money(data.billing.effective_rate_cents ?? 0)}/h
              </span>
            </div>
            <div className={css.buttons}>
              <button
                type="button"
                className="lantern-btn small"
                aria-label="Previous billing period"
                onClick={() => navigate(offset - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <button
                className="lantern-btn small"
                type="button"
                disabled={current}
                onClick={() => navigate(0)}
              >
                Current
              </button>
              <button
                type="button"
                className="lantern-btn small"
                aria-label="Next billing period"
                disabled={current}
                onClick={() => navigate(offset + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
          {before && section !== 'Activity' ? (
            <div>
              Before the agreement · {hours(data.totals.billable_minutes)}{' '}
              recorded.{' '}
              <button
                className="lantern-btn small"
                type="button"
                onClick={() => setSection('Activity')}
              >
                View activity
              </button>
            </div>
          ) : section === 'Activity' ? (
            <p>
              Private records · {data.billing.idle_min} minutes idle ·{' '}
              {data.billing.round_min}-minute increments. Open a work entry for
              its evidence.
            </p>
          ) : (
            <>
              {pendingPrevious && (
                <button
                  className="lantern-btn small"
                  type="button"
                  onClick={() => navigate(-1)}
                >
                  Review previous period for invoicing
                </button>
              )}
              {preview.isError || (result && !result.ok) ? (
                <div role="alert">
                  Couldn’t load this statement.{' '}
                  <button type="button" onClick={refresh}>
                    Refresh
                  </button>
                </div>
              ) : !invoice || !plan ? (
                <p role="status">Preparing the work summary…</p>
              ) : (
                <>
                  {section === 'Overview' && (
                    <>
                      <div className={css.balance}>
                        <div className={css.line}>
                          <strong>
                            {hours(invoice.total_minutes)}{' '}
                            <small>of {hours(plan.available_minutes)}</small>
                          </strong>
                          <b>
                            {extra
                              ? hours(extra) + ' extra'
                              : hours(plan.remaining_minutes) + ' remaining'}
                          </b>
                        </div>
                        <progress
                          aria-label="Retainer hours used"
                          value={Math.min(
                            plan.available_minutes,
                            invoice.total_minutes,
                          )}
                          max={plan.available_minutes || 1}
                        />
                        <div className={css.line}>
                          <span>
                            Retainer {money(invoice.retainer_cents ?? 0)}
                          </span>
                          <span>Expenses {money(spent)}</span>
                          <span>
                            Additional labor {money(plan.overage_cents)}
                          </span>
                        </div>
                      </div>
                      {current && !saved && (
                        <div className={css.buttons}>
                          <button
                            className="lantern-btn small"
                            type="button"
                            disabled={!ready?.revision}
                            onClick={() => setEditor('request')}
                          >
                            Request more hours
                          </button>
                          {!hasExtraApproval(cycle) &&
                            !requestDelivery &&
                            autoRequest && (
                              <span>
                                {plan.remaining_minutes <=
                                mail.overage.remainingMinutes
                                  ? 'The retainer is at the request threshold.'
                                  : 'Aico will prepare the draft at ' +
                                    formatHoursDecimal(
                                      mail.overage.remainingMinutes,
                                    ) +
                                    ' remaining.'}
                              </span>
                            )}
                        </div>
                      )}
                      <div className={css.line}>
                        <h3>Work this period</h3>
                        <span>
                          {saved ? 'Invoiced' : 'Next invoice ' + date(next)}
                        </span>
                      </div>
                      {narrative?.progress.length ? (
                        <div className={css.narrative}>
                          {narrative.highlight && (
                            <strong>{narrative.highlight}</strong>
                          )}
                          {narrative.progress.map((paragraph) => (
                            <p key={paragraph}>{paragraph}</p>
                          ))}
                        </div>
                      ) : (
                        <div className={css.groups}>
                          {invoice.presentation?.deliverables.map((g) => (
                            <div key={g.title}>
                              <div>
                                <b>{g.title}</b>
                                <p>{g.description}</p>
                              </div>
                              <strong>{hours(g.minutes)}</strong>
                            </div>
                          ))}
                          {!invoice.total_minutes && (
                            <p>Work will appear as you use this project.</p>
                          )}
                        </div>
                      )}
                    </>
                  )}
                  {!saved && (
                    <>
                      {data.is_owner &&
                        review &&
                        (reviewHold || review.reviewedMinutes > 0) && (
                          <ReviewStatus review={review} />
                        )}
                      {blocked && !reviewHold && (
                        <p role="alert">
                          Some records need attention before issue. Check
                          Activity for overlapping work or missing updates.
                        </p>
                      )}
                      {requestDelivery ? (
                        <p role="status">
                          {requestDelivery.status === 'sent'
                            ? 'Extra hours requested from ' +
                              requestDelivery.to +
                              '.'
                            : 'Request delivery unconfirmed. Check Gmail Sent before contacting the client.'}
                          {requestDelivery.request?.decision
                            ? ' Confirmed ' +
                              money(requestDelivery.request.decision.cents) +
                              ' for this period.'
                            : requestDelivery.status === 'sent' &&
                              !hasExtraApproval(cycle) &&
                              (requestDelivery.approver
                                ? ' Waiting for confirmation.'
                                : ' Record the agreed limit in Client approvals after the client responds.')}
                        </p>
                      ) : null}
                      {needsApproval && (
                        <p role="alert">
                          Extra time or expenses exceed the recorded approval.
                          Tracking continues.
                        </p>
                      )}
                    </>
                  )}
                  {(!saved || approval.at) && (
                    <ClientApprovals
                      key={from + ':' + (approval.at ?? '')}
                      cycle={cycle}
                      rateCents={
                        plan.overage_rate_cents ??
                        data.billing.effective_rate_cents ??
                        0
                      }
                      refresh={refresh}
                      project={data.project_id}
                      needsApproval={needsApproval}
                      frozen={!!saved}
                    />
                  )}
                  <div className={css.buttons}>
                    {!saved && (
                      <>
                        <button
                          type="button"
                          className="lantern-btn small"
                          onClick={addTime}
                        >
                          <Plus size={14} />
                          Add time
                        </button>
                        <button
                          className="lantern-btn small"
                          type="button"
                          onClick={addExpense}
                        >
                          Add expense
                        </button>
                        <button
                          type="button"
                          className="lantern-btn small"
                          disabled={working}
                          onClick={() => void documentAction('progress')}
                        >
                          <Download size={14} />
                          {blocked
                            ? 'Save draft progress PDF'
                            : 'Save progress PDF'}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      aria-expanded={show}
                      className="lantern-btn small primary"
                      onClick={() => setShow(!show)}
                    >
                      <FileText size={14} />
                      {show
                        ? 'Close preview'
                        : saved
                          ? 'View invoice'
                          : 'Preview invoice'}
                    </button>
                  </div>
                  {delivery && (
                    <p role="status">
                      {delivery.status === 'sent'
                        ? 'Emailed to ' + delivery.to
                        : 'Delivery unconfirmed. Check Gmail Sent before sending another copy.'}
                    </p>
                  )}
                  {show && (
                    <>
                      <InvoiceView invoice={invoice} isPreview={!saved} />
                      <div className={css.buttons}>
                        <button
                          className="lantern-btn small"
                          type="button"
                          disabled={working}
                          onClick={() =>
                            void documentAction(saved ? 'invoice' : 'draft')
                          }
                        >
                          Download {saved ? 'invoice' : 'draft'}
                        </button>
                        {mail.sender ? (
                          <button
                            className="lantern-btn small"
                            type="button"
                            disabled={working}
                            onClick={() =>
                              void documentAction(
                                saved ? 'invoice' : 'draft',
                                true,
                              )
                            }
                          >
                            Send test to {mail.sender}
                          </button>
                        ) : (
                          <button
                            className="lantern-btn small"
                            type="button"
                            onClick={() => setSection('Settings')}
                          >
                            Connect Gmail to send tests
                          </button>
                        )}
                        {!saved &&
                          (today < next ? (
                            <p>Invoice date {date(next)}.</p>
                          ) : (
                            <button
                              className="lantern-btn small primary"
                              type="button"
                              disabled={
                                working ||
                                (!mail.enabled && (blocked || needsApproval)) ||
                                !ready?.revision ||
                                preview.isFetching
                              }
                              onClick={() =>
                                mail.enabled
                                  ? setEditor('invoice')
                                  : void issueOnly()
                              }
                            >
                              {mail.enabled
                                ? 'Review invoice email'
                                : 'Issue invoice'}
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
      {!saved && editorPreview?.revision && editor && (
        <BillingMailEditor
          kind={editor}
          project={data.project_id}
          name={data.project_name}
          cycle={cycle}
          revision={editorPreview.revision}
          rate={
            editorPreview.invoice.retainer_summary?.overage_rate_cents ??
            data.billing.effective_rate_cents ??
            0
          }
          unavailable={previewUnavailable}
          hold={hold}
          refreshing={preview.isFetching}
          refresh={previewUnavailable ? () => void preview.refetch() : refresh}
          issue={issueInvoice}
          close={(result) => {
            setEditor(undefined)
            if (result) setFeedback(result)
          }}
          settings={() => {
            setEditor(undefined)
            setSection('Settings')
          }}
        />
      )}
      {feedback && <p role="status">{feedback}</p>}
    </section>
  )
}

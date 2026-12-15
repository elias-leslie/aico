'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronDown,
  Download,
  FileText,
  MessageCircle,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  BillingCycle,
  BillingMailDraft,
  RefreshOffer,
} from '@/lib/api/time'
import {
  formatDateLong as date,
  formatHoursDecimal,
  isReplenishing,
  formatMoney as money,
  refreshPending,
} from '@/lib/api/time'
import { ApiError, apiFetch } from '@/lib/api-fetch'
import { PdfPages } from '../files/PdfPages'
import { BillingReview, type ReviewControls } from './BillingReview'
import { CleanUpNote } from './CleanUpNote'
import css from './MonthlyBilling.module.css'

export type DraftKind = 'request' | 'invoice'
type Action = 'save' | 'review' | 'refine' | 'test' | 'discuss' | 'dismiss'
interface Props {
  kind: DraftKind
  project: string
  name: string
  cycle: BillingCycle
  revision: string
  rate: number
  offer: RefreshOffer
  hold: string
  reviewControls?: ReviewControls
  download: () => Promise<string>
  unavailable: boolean
  refreshing: boolean
  refresh: () => void
  issue: (draftVersion: string) => Promise<void>
  close: (result?: string) => void
  settings: () => void
}

function post(path: string, body: unknown) {
  return apiFetch<BillingMailDraft>(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    'Couldn’t update this draft. Your changes are still here.',
  )
}

function Attachment({ url, body }: { url: string; body: string }) {
  const [file, setFile] = useState<{ src: string; blob: Blob }>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    let source = ''
    async function load() {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      })
      if (!response.ok)
        throw new Error(
          (await response.json()).detail || 'Couldn’t open the PDF.',
        )
      const blob = await response.blob()
      if (!controller.signal.aborted) {
        source = URL.createObjectURL(blob)
        setFile({ src: source, blob })
      }
    }
    void load().catch((err: Error) => {
      if (!controller.signal.aborted) setError(err.message)
    })
    return () => {
      controller.abort()
      if (source) URL.revokeObjectURL(source)
    }
  }, [url, body])
  if (error) return <p role="alert">{error}</p>
  return file ? (
    <div className={css.attachment}>
      <PdfPages {...file} />
    </div>
  ) : (
    <p role="status">Preparing PDF…</p>
  )
}

export function BillingMailEditor({
  kind,
  project,
  name,
  cycle,
  revision,
  rate,
  offer,
  hold,
  reviewControls,
  download,
  unavailable,
  refreshing,
  refresh,
  issue,
  close,
  settings,
}: Props) {
  const { mail, from, to } = cycle
  const request = kind === 'request'
  const replenishing = isReplenishing(cycle)
  const oneRefresh = replenishing && request
  const pending = request && refreshPending(cycle)
  const documentName = replenishing ? 'statement' : 'invoice'
  const previous =
    request && !oneRefresh
      ? mail.log.find((m) => m.id === 'request:' + from)
      : undefined
  const [replace, setReplace] = useState(previous?.request?.id)
  const endpoint = '/api/time/projects/' + encodeURIComponent(project) + '/'
  const range = { monthly: true, range_start: from, range_end: to, revision }
  const base = { ...range, kind, replace }
  const [edited, setEdited] = useState<BillingMailDraft>()
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState<Action | 'send' | 'open' | 'download'>()
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [question, setQuestion] = useState('')
  const [chat, setChat] = useState(false)
  const [pdf, setPdf] = useState(false)
  const [conflict, setConflict] = useState(false)
  const email = useRef<HTMLTextAreaElement>(null)
  const flags = useRef<HTMLDetailsElement>(null)
  const discussion = useRef<HTMLElement>(null)
  // The project refreshes in the background. Never replace the text under the owner's cursor.
  const initial = useQuery({
    queryKey: ['billing-mail', project, from, kind, documentName],
    queryFn: () => post(endpoint + 'mail-draft', { ...base, action: 'open' }),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const draft = edited ?? initial.data
  const stale =
    unavailable ||
    conflict ||
    replace !== previous?.request?.id ||
    (!!draft && draft.revision !== revision)
  const needsReview = dirty || !draft?.reviewed
  const noMail = !mail.sender || !mail.recipient || (!request && !mail.enabled)
  const canSend =
    !noMail &&
    !pending &&
    !hold &&
    !stale &&
    !refreshing &&
    previous?.status !== 'sending'
  const invalidHours =
    !!draft && (draft.requestMinutes < 0 || draft.requestMinutes % 15 !== 0)
  const invalid =
    !draft?.subject.trim() || !draft.message.trim() || invalidHours
  useEffect(() => {
    if (chat && draft?.conversation.length)
      discussion.current?.querySelector('p:last-of-type')?.scrollIntoView?.({
        block: 'nearest',
      })
  }, [chat, draft?.conversation])
  const update = (change: Partial<BillingMailDraft>) => {
    if (!draft) return
    setEdited({ ...draft, ...change, reviewed: false })
    setDirty(true)
    setError('')
    setFeedback('')
  }
  async function run(
    action: Action | 'open' | 'send' | 'download',
    after?: () => void,
    intent?: 'estimate' | 'dates',
  ) {
    if (busy) return
    const estimate = intent === 'estimate'
    setBusy(action)
    setError('')
    setFeedback('')
    try {
      if (action === 'download') {
        setFeedback(await download())
        return
      }
      if (!draft) return
      const { subject, message, note, requestMinutes, version } = draft
      if (action === 'send') {
        if (!canSend || needsReview || invalid) return
        let result = replenishing ? 'Statement issued.' : 'Invoice issued.'
        if (request) {
          const { status } = await apiFetch<{ status: string }>(
            endpoint + 'requests',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...range,
                replace,
                draftVersion: version,
                approveSend: true,
              }),
            },
            'Delivery unconfirmed. Check Gmail Sent before trying again.',
          )
          result =
            status === 'sent'
              ? 'Request sent to ' + mail.recipient + '.'
              : 'Delivery unconfirmed. Check Gmail Sent before contacting the client.'
        } else {
          await issue(version)
        }
        refresh()
        close(result)
        return
      }
      const next = await post(endpoint + 'mail-draft', {
        ...base,
        action,
        draft:
          action === 'open'
            ? undefined
            : {
                subject,
                message,
                note,
                requestMinutes: oneRefresh ? 0 : requestMinutes,
                version,
              },
        ...(intent === 'dates' ? { askAboutDates: true } : {}),
        ...(action === 'discuss'
          ? {
              question: estimate
                ? oneRefresh
                  ? 'Estimate only the known work. Compare it with the prepaid balance and one refresh, leaving unknowns open.'
                  : 'Estimate the remaining work and compare finishing this period with spreading it over future retainers.'
                : question.trim(),
              estimate,
            }
          : {}),
      })
      if (action === 'dismiss') {
        refresh()
        close('Skipped this period. You can reopen the draft from Billing.')
        return
      }
      if (action === 'open') setReplace(previous?.request?.id)
      if (action === 'open' && dirty) {
        setEdited({
          ...next,
          subject,
          message,
          note,
          requestMinutes,
          reviewed: false,
        })
        setFeedback(
          'Billing updated. Check your edits against the new work summary.',
        )
      } else {
        setEdited(next)
        setDirty(false)
        if (action === 'discuss' && !estimate) setQuestion('')
        if (action === 'test') setFeedback('Test sent to ' + mail.sender + '.')
        if (action === 'save') setFeedback('Draft saved.')
        if (
          action === 'refine' ||
          (action === 'discuss' && message !== next.message)
        ) {
          setFeedback('Review the revised email before sending.')
          email.current?.scrollIntoView?.({ block: 'center' })
        }
      }
      setConflict(false)
      after?.()
    } catch (err) {
      const uncertain = action === 'send' && err instanceof TypeError
      setError(
        uncertain
          ? 'Delivery unconfirmed. Check Gmail Sent before trying again.'
          : (err as Error).message,
      )
      if (
        action === 'send' ||
        (err instanceof ApiError && err.status === 409)
      ) {
        setConflict(true)
        refresh()
      }
    } finally {
      setBusy(undefined)
    }
  }
  const leave = (after: () => void) => {
    if (busy) return
    if (dirty && !stale && !invalidHours && !error) void run('save', after)
    else if (!dirty || window.confirm('Discard your unsaved changes?')) after()
  }
  const repeats = new Map<string, number>()
  const discuss = (estimate = false) => {
    setChat(true)
    if (estimate) void run('discuss', undefined, 'estimate')
  }
  const privateReview =
    reviewControls &&
    (reviewControls.review.flags.length ||
    reviewControls.review.reconciled?.length ? (
      <BillingReview
        {...reviewControls}
        flagsRef={flags}
        disabled={!!busy || reviewControls.disabled}
      />
    ) : null)
  const summaryDownload = (
    <button
      type="button"
      className="lantern-btn small"
      disabled={!!busy || refreshing || unavailable}
      onClick={() => void run('download')}
    >
      <Download size={15} /> Download work summary PDF
    </button>
  )
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) leave(() => close())
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={css.scrim} />
        <Dialog.Content
          className={css.editor + ' ' + css.billing}
          onEscapeKeyDown={(e) => e.stopPropagation()}
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          <header className={css.line}>
            <div>
              <Dialog.Title>
                {oneRefresh
                  ? 'Request one retainer refresh'
                  : request
                    ? 'Request more hours'
                    : 'Review ' + documentName + ' email'}
              </Dialog.Title>
              <Dialog.Description>
                {name} ·{' '}
                {oneRefresh
                  ? money(offer.cents) +
                    ' for ' +
                    formatHoursDecimal(offer.minutes)
                  : 'Through ' + date(to)}
              </Dialog.Description>
            </div>
            <Dialog.Close
              type="button"
              className="lantern-btn ghost"
              aria-label="Close draft"
              disabled={!!busy}
            >
              <X size={18} />
            </Dialog.Close>
          </header>
          {initial.isError && !draft && (
            <div className={css.editorBody}>
              <p role="alert">{initial.error.message}</p>
              {privateReview}
              <div className={css.buttons}>
                {summaryDownload}
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => void initial.refetch()}
                >
                  Try again
                </button>
              </div>
              {error && <p role="alert">{error}</p>}
              {feedback && <p role="status">{feedback}</p>}
            </div>
          )}
          {initial.isPending && <p role="status">Preparing your draft…</p>}
          {draft && (
            <>
              <div className={css.editorBody}>
                {privateReview}
                <div className={css.envelope}>
                  <p>
                    From <strong>{mail.sender || 'Gmail not connected'}</strong>
                  </p>
                  <p>
                    To <strong>{mail.recipient || 'No recipients'}</strong>
                  </p>
                  {noMail && (
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={!!busy}
                      onClick={() => leave(settings)}
                    >
                      Open email settings
                    </button>
                  )}
                </div>
                <fieldset className={css.form} disabled={!!busy}>
                  <label className={css.full}>
                    Subject
                    <input
                      value={draft.subject}
                      onChange={(e) => update({ subject: e.target.value })}
                    />
                  </label>
                  <label className={css.full}>
                    Email
                    <textarea
                      ref={email}
                      rows={9}
                      value={draft.message}
                      onChange={(e) => update({ message: e.target.value })}
                    />
                  </label>
                  {request &&
                    (draft.link ? (
                      <>
                        <small>
                          Only {mail.approver} can approve. Aico replaces
                          [Approval link] with a private link when you send.
                        </small>
                        {oneRefresh ? (
                          <a
                            className={css.full}
                            href={
                              '/approve-hours?project=' +
                              encodeURIComponent(project) +
                              '&id=test-' +
                              offer.cents
                            }
                            target="_blank"
                            rel="noreferrer"
                          >
                            Preview approval page
                          </a>
                        ) : (
                          <details className={css.full}>
                            <summary>
                              Client chooses the limit
                              {draft.requestMinutes > 0
                                ? ' · ' +
                                  money(
                                    Math.round(
                                      (draft.requestMinutes * rate) / 60,
                                    ),
                                  ) +
                                  ' suggested'
                                : ''}
                            </summary>
                            <label>
                              Suggested hours on approval page (optional)
                              <input
                                type="number"
                                min=".25"
                                step=".25"
                                inputMode="decimal"
                                aria-invalid={invalidHours}
                                key={draft.version}
                                defaultValue={
                                  draft.requestMinutes
                                    ? draft.requestMinutes / 60
                                    : ''
                                }
                                onChange={(e) =>
                                  update({
                                    requestMinutes: Number(e.target.value) * 60,
                                  })
                                }
                              />
                            </label>
                            {invalidHours && (
                              <p role="alert">
                                Enter hours in 15-minute increments.
                              </p>
                            )}
                            <small>
                              Suggest a total limit for all extra work this
                              period. Declining keeps any existing approval. The
                              suggestion appears on the approval page only.
                            </small>
                            <a
                              href={
                                '/approve-hours?project=' +
                                encodeURIComponent(project) +
                                '&id=test-' +
                                Math.round((draft.requestMinutes * rate) / 60)
                              }
                              target="_blank"
                              rel="noreferrer"
                            >
                              Preview approval page
                            </a>
                          </details>
                        )}
                      </>
                    ) : (
                      <small>
                        {oneRefresh
                          ? 'The client can approve by reply. Confirm the payment in Overview when it arrives.'
                          : 'The client can reply with a limit. Record it in Client approvals.'}
                      </small>
                    ))}
                  {previous && (
                    <p role="alert">
                      {previous.status === 'sending'
                        ? 'Aico is sending a request for this period.'
                        : previous.status !== 'sent'
                          ? 'The previous delivery is unconfirmed. Check Gmail Sent before sending again.'
                          : previous.approver
                            ? 'Sending replaces the previous approval link for this period.'
                            : 'The client has already received one request for this period.'}
                    </p>
                  )}
                  <button
                    type="button"
                    className="lantern-btn small"
                    aria-expanded={pdf}
                    onClick={() => setPdf(!pdf)}
                  >
                    <FileText size={15} /> {pdf ? 'Hide' : 'Preview'}{' '}
                    {request ? 'work summary' : documentName} PDF{' '}
                    <ChevronDown size={14} />
                  </button>
                  {summaryDownload}
                  {pdf && !stale && (
                    <Attachment
                      key={revision}
                      url={endpoint + 'document'}
                      body={JSON.stringify({
                        ...range,
                        kind: request ? 'progress' : 'issue-preview',
                      })}
                    />
                  )}
                  <label className={css.full}>
                    Private note for AI (optional)
                    <textarea
                      rows={2}
                      placeholder={
                        request
                          ? 'What should we work on next, and why?'
                          : 'What should the client know?'
                      }
                      value={draft.note}
                      onChange={(e) => update({ note: e.target.value })}
                    />
                  </label>
                  <CleanUpNote
                    project={project}
                    note={draft.note}
                    apply={(note) => update({ note })}
                  />
                  {draft.note.trim() && !chat && (
                    <small>
                      Choose Refine with AI to work this note into the email.
                      The private note itself stays here.
                    </small>
                  )}
                  <div className={css.buttons}>
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={stale || invalidHours}
                      onClick={() => void run('refine')}
                    >
                      <Sparkles size={15} /> Refine with AI
                    </button>
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={stale || invalidHours}
                      onClick={() => void run('refine', undefined, 'dates')}
                    >
                      Ask about dates
                    </button>
                    <button
                      type="button"
                      className="lantern-btn small"
                      aria-expanded={chat}
                      onClick={() => setChat(!chat)}
                    >
                      <MessageCircle size={15} /> Discuss with AI
                    </button>
                    {request && (
                      <button
                        type="button"
                        className="lantern-btn small"
                        disabled={stale || invalidHours}
                        onClick={() => discuss(true)}
                      >
                        Estimate hours
                      </button>
                    )}
                  </div>
                  {chat && (
                    <section
                      ref={discussion}
                      className={css.discussion}
                      aria-label="Private discussion"
                      aria-live="polite"
                    >
                      <small>
                        {request &&
                          'Estimates are for planning only and stay out of the email. AI will ask about scope if needed. '}
                        Choose Refine with AI to apply edits from your private
                        chat or note.
                      </small>
                      {draft.conversation.map((turn) => {
                        const occurrence = (repeats.get(turn.text) ?? 0) + 1
                        repeats.set(turn.text, occurrence)
                        return (
                          <p key={occurrence + '-' + turn.text}>
                            <strong>
                              {turn.role === 'user' ? 'You' : 'Aico'}
                            </strong>{' '}
                            {turn.text}
                          </p>
                        )
                      })}
                      <label>
                        Message to AI
                        <textarea
                          rows={2}
                          value={question}
                          onChange={(e) => setQuestion(e.target.value)}
                        />
                      </label>
                      <button
                        type="button"
                        className="lantern-btn small"
                        disabled={stale || invalidHours || !question.trim()}
                        onClick={() => void run('discuss')}
                      >
                        Ask AI
                      </button>
                    </section>
                  )}
                </fieldset>
                <div className={css.buttons}>
                  {mail.sender && (
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={!!busy || invalid || stale}
                      onClick={() => void run('test')}
                    >
                      Send test to {mail.sender}
                    </button>
                  )}
                  {request && mail.overage.enabled && !previous && !pending && (
                    <button
                      type="button"
                      className="lantern-btn small ghost"
                      disabled={!!busy || stale || invalidHours}
                      onClick={() => void run('dismiss')}
                    >
                      Skip this period
                    </button>
                  )}
                </div>
              </div>
              <footer>
                {pending && (
                  <p role="alert">
                    A refresh request is already open. Close this draft to check
                    payment status in Overview.
                  </p>
                )}
                {stale && (
                  <p role="alert">
                    {unavailable
                      ? 'Couldn’t update billing. Your edits are still here.'
                      : dirty
                        ? 'Billing changed. Refresh to update the summary and keep your edits.'
                        : 'Billing or the draft changed.'}{' '}
                    <button
                      type="button"
                      className="lantern-btn small"
                      disabled={!!busy || refreshing}
                      onClick={() =>
                        unavailable ? refresh() : void run('open')
                      }
                    >
                      Refresh draft
                    </button>
                  </p>
                )}
                {hold && (
                  <div className={css.line}>
                    <p>{hold}</p>
                    {!!reviewControls?.review.flags.length && (
                      <button
                        type="button"
                        className="lantern-btn small"
                        onClick={() => {
                          const list = flags.current
                          if (!list) return
                          list.open = true
                          list.querySelector('summary')?.focus()
                          list.scrollIntoView?.({ block: 'start' })
                        }}
                      >
                        Review time
                      </button>
                    )}
                  </div>
                )}
                {draft.warnings.map((w) => (
                  <p key={w} role="alert">
                    {w}
                  </p>
                ))}
                {error && <p role="alert">{error}</p>}
                {busy ? (
                  <p role="status">
                    {busy === 'discuss'
                      ? 'Thinking…'
                      : busy === 'send'
                        ? 'Sending…'
                        : busy === 'review' || busy === 'refine'
                          ? 'Reviewing…'
                          : 'Working…'}
                  </p>
                ) : (
                  feedback && <p role="status">{feedback}</p>
                )}
                <div className={css.buttons}>
                  <button
                    type="button"
                    className="lantern-btn small"
                    disabled={!!busy || stale || invalidHours}
                    onClick={() => void run('save')}
                  >
                    Save draft
                  </button>
                  {needsReview ? (
                    <button
                      type="button"
                      className="lantern-btn small primary"
                      disabled={!!busy || invalid || stale}
                      onClick={() => void run('review')}
                    >
                      {dirty ? 'Review edits' : 'Review draft'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="lantern-btn small primary"
                      disabled={!!busy || !canSend || invalid}
                      onClick={() => void run('send')}
                    >
                      <Send size={15} />{' '}
                      {request
                        ? 'Approve & send'
                        : 'Issue & send ' + documentName}
                    </button>
                  )}
                </div>
              </footer>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

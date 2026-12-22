import type { AskPort } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { readRoadmap } from '@aico/tasks'
import type { InvoiceRetainerSummary, InvoiceSnapshot } from '@aico/time'
import { automaticBillingAvailable, withAutomaticBilling } from './automatic-ai'
import { APPROVAL_LINK, requestCopy, requestDetails, requestedMinutes } from './billing-mail'
import { date, hours, money } from './billing-pdf'
import { billingPrompt } from './billing-prompt'
import type { WebStore } from './db'
import { objectBody, requiredString } from './http'
import { billingResponse, containsTaxId, fingerprint } from './invoice-work'
import { projectMilestones } from './project-milestones'
import { latestRefresh } from './retainer-refresh'
import { HttpError } from './tether'

export { billingPrompt } from './billing-prompt'

export async function cleanBillingNote(note: string, cwd: string) {
  const text = note.trim()
  if (!text || maskSecrets(text) !== text || containsTaxId(text))
    throw new HttpError(422, 'Enter a note without secrets or tax identifiers.')
  const { result } = await billingResponse(
    'summary',
    {
      cwd,
      usageSource: 'billing',
      question: billingPrompt('billing-note-cleanup') + '\n' + JSON.stringify({ note: text }),
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['note'],
        properties: { note: { type: 'string' } },
      },
    },
    (value) => {
      const edited = value && typeof value === 'object' && 'note' in value ? value.note : null
      if (
        typeof edited !== 'string' ||
        !edited.trim() ||
        edited.length > 2000 ||
        maskSecrets(edited) !== edited ||
        containsTaxId(edited)
      )
        return
      const numbers = (s: string) =>
        (s.replaceAll(',', '').match(/\d+(?:\.\d+)?/gu) ?? []).sort().join('|')
      if (numbers(text) !== numbers(edited)) return
      return { note: edited.trim() }
    },
  )
  return result
}

// Only timing facts are eligible for drafting. Private scope notes, review
// verdicts, reminder dates and names of blockers stay in Roadmap.
export function milestoneDates(store: WebStore, id: string) {
  return projectMilestones(store, id)
    .filter((m) => !m.done)
    .map(({ title, target, confirmed }) => ({ title, target, confirmed }))
}

type Kind = 'request' | 'invoice'
interface Copy {
  subject: string
  message: string
  note: string
  requestMinutes: number
}
export interface MailDraft extends Copy {
  version: string
  revision: string
  link: boolean
  template?: string
  reviewed: boolean
  warnings: string[]
  conversation: { role: 'user' | 'assistant'; text: string }[]
  reviewer?: string
}
const planningModes = ['none', 'scope', 'scenario', 'unclear'] as const
interface Feedback {
  planning: (typeof planningModes)[number]
  basis: string
  commitment: boolean
  conflict: boolean
  subject: string
  message: string
  warnings: string[]
  reply: string
  lowHours: number
  highHours: number
  futurePeriods: number
}
export type MailReviewer = (
  input: Record<string, unknown>,
  cwd: string,
) => Promise<{ result: Feedback; model: string }>
const fields = {
  planning: { type: 'string', enum: planningModes },
  basis: { type: 'string' },
  commitment: { type: 'boolean' },
  conflict: { type: 'boolean' },
  subject: { type: 'string' },
  message: { type: 'string' },
  warnings: { type: 'array', items: { type: 'string' } },
  reply: { type: 'string' },
  lowHours: { type: 'number' },
  highHours: { type: 'number' },
  futurePeriods: { type: 'integer' },
}
const review: MailReviewer = (input, cwd) =>
  billingResponse(
    'summary',
    {
      cwd,
      usageSource: 'billing',
      question: billingPrompt('billing-mail-review') + '\n' + maskSecrets(JSON.stringify(input)),
      schema: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(fields),
        properties: fields,
      },
    },
    (value) => {
      const v = value as Feedback
      if (
        !v ||
        !planningModes.includes(v.planning) ||
        typeof v.commitment !== 'boolean' ||
        typeof v.basis !== 'string' ||
        typeof v.conflict !== 'boolean' ||
        typeof v.subject !== 'string' ||
        typeof v.message !== 'string' ||
        typeof v.reply !== 'string' ||
        !Array.isArray(v.warnings) ||
        !v.warnings.every((w) => typeof w === 'string') ||
        ![v.lowHours, v.highHours, v.futurePeriods].every(Number.isFinite)
      )
        return
      if (input.action === 'discuss' && !v.reply.trim() && !v.basis.trim()) return
      if (maskSecrets(JSON.stringify(v)) !== JSON.stringify(v)) return
      return v
    },
  )

// Estimates are private planning scenarios. The agent estimates scope; only this
// calculation converts effort to additional time and money under the agreement.
function compareRetainers(
  plan: InvoiceRetainerSummary,
  low: number,
  high: number,
  periods: number,
  approved: number,
  refresh?: { cents: number; minutes: number },
) {
  if (
    !(low > 0 && high >= low && Number.isSafeInteger(periods) && periods >= 0) ||
    !Number.isSafeInteger(Math.ceil(high * 4) * 15 * plan.overage_rate_cents)
  )
    return ''
  const capacity = refresh?.minutes ?? plan.included_minutes
  if (!capacity || !plan.overage_rate_cents) return ''
  const cost = (minutes: number) => money(Math.round((minutes * plan.overage_rate_cents) / 60))
  const range = (lo: number, hi: number, format: (m: number) => string) =>
    lo === hi ? format(lo) : format(lo) + ' to ' + format(hi)
  const first = Math.ceil(low * 4) * 15,
    last = Math.ceil(high * 4) * 15
  if (refresh) {
    const blocks = (needed: number) =>
      Math.ceil(Math.max(0, needed - plan.remaining_minutes) / capacity)
    const n = blocks(last)
    if (!Number.isSafeInteger(n * refresh.cents)) return ''
    return [
      range(first, last, hours) +
        ' of estimated work with ' +
        hours(plan.remaining_minutes) +
        ' prepaid.',
      n
        ? 'If funded in full refreshes, that would take ' +
          range(blocks(first), n, String) +
          ' more (' +
          range(blocks(first) * refresh.cents, n * refresh.cents, money) +
          '). Each adds ' +
          hours(capacity) +
          ' when paid.'
        : 'The existing balance covers this range.',
      'Unused hours carry forward. Spreading work across months does not replenish the balance. No time or approval recorded.',
    ].join('\n')
  }
  const scenario = (months: number) => {
    const available = plan.remaining_minutes + capacity * months
    const min = Math.max(0, first - available),
      max = Math.max(0, last - available)
    return range(min, max, hours) + ' extra (' + range(min, max, cost) + ')'
  }
  const months = periods || Math.max(1, Math.ceil((last - plan.remaining_minutes) / capacity))
  if (!Number.isSafeInteger(months * plan.amount_cents)) return ''
  const cap = (minutes: number) =>
    Math.round(
      ((plan.overage_minutes + Math.max(0, minutes - plan.remaining_minutes)) *
        plan.overage_rate_cents) /
        60,
    )
  const renewals = months * plan.amount_cents
  return [
    'Remaining work in this scenario: ' +
      range(first, last, hours) +
      '. ' +
      hours(plan.remaining_minutes) +
      ' left in this retainer.',
    'Finish this period: ' + scenario(0) + '.',
    ...(approved || plan.overage_minutes
      ? [
          'Already used beyond the retainer: ' +
            hours(plan.overage_minutes) +
            ' (' +
            cost(plan.overage_minutes) +
            '). Current limit: ' +
            money(approved) +
            '.',
          cap(last) <= approved
            ? 'The current approval covers this estimate.'
            : 'Total period limit needed: ' +
              range(Math.max(approved, cap(first)), cap(last), money) +
              ' including the existing approval.',
        ]
      : []),
    'Use this period plus ' +
      months +
      ' more retainer' +
      (months === 1 ? '' : 's') +
      ': ' +
      scenario(months) +
      '.',
    'Assumes ' +
      hours(capacity) +
      ' available for this work each future period. Retainer cost: ' +
      money(renewals) +
      ' before expenses, whether or not this work uses them. No time or approval recorded.',
  ].join('\n')
}

export function draftKey(project: string, period: string, kind: Kind | 'review' | 'refresh') {
  return 'mail-draft:' + project + ':' + period + ':' + kind
}
function readDraft(store: WebStore, key: string): MailDraft | undefined {
  const json = store.ownerBilling(key)
  return json ? JSON.parse(json) : undefined
}
const changed = () =>
  new HttpError(409, 'The draft or billing details changed. Reopen the draft before sending.')
function copyOf(value: Copy): Copy {
  return {
    subject: value.subject,
    message: value.message,
    note: value.note,
    requestMinutes: value.requestMinutes,
  }
}
function validate(copy: Copy, link: boolean) {
  if (!copy.subject.trim() || /[\r\n]/.test(copy.subject) || !copy.message.trim())
    throw new HttpError(422, 'Include a subject and a message.')
  if (
    copy.message.split(APPROVAL_LINK).length !== (link ? 2 : 1) ||
    (link && !copy.message.split(/\r?\n/).some((line) => line.trim() === APPROVAL_LINK))
  )
    throw new HttpError(
      422,
      link ? 'Keep [Approval link] on its own line.' : 'Remove [Approval link] from this email.',
    )
}

export function approvedCopy(
  store: WebStore,
  key: string,
  revision: string,
  body: Record<string, unknown>,
) {
  const fresh = readDraft(store, key)
  if (
    !fresh ||
    body.approveSend !== true ||
    !fresh.reviewed ||
    fresh.revision !== revision ||
    body.draftVersion !== fresh.version
  )
    throw new HttpError(409, 'Review the latest email and attachment, then approve sending.')
  validate(fresh, fresh.link)
  return fresh
}

type DraftInput = {
  store: WebStore
  invoice: InvoiceSnapshot
  revision: string
  kind: Kind
  link: boolean
  cwd: string | null
  approvedCents?: number
  reviewer?: MailReviewer
  automaticReview?: boolean
}

const opening = new WeakMap<WebStore, Map<string, ReturnType<MailReviewer>>>()

function reviewOnOpen(
  store: WebStore,
  key: string,
  project: string,
  reviewDraft: () => ReturnType<MailReviewer>,
) {
  const active = opening.get(store) ?? new Map<string, ReturnType<MailReviewer>>()
  opening.set(store, active)
  const current = active.get(key)
  if (current) return current
  const run = withAutomaticBilling(project, reviewDraft).finally(() => active.delete(key))
  active.set(key, run)
  return run
}

export async function editDraft(
  {
    store,
    invoice,
    revision,
    kind,
    link,
    cwd,
    approvedCents = 0,
    reviewer = review,
    automaticReview = true,
  }: DraftInput,
  body: Record<string, unknown>,
) {
  const cycle = invoice.presentation!.cycle!
  const plan = invoice.retainer_summary!
  const refresh = kind === 'request' && cycle.refresh
  const key = draftKey(invoice.project_id, cycle.from, refresh ? 'refresh' : kind)
  const existing = readDraft(store, key)
  const action = requiredString(body, 'action')
  if (!['open', 'save', 'discuss', 'refine', 'review', 'test', 'dismiss'].includes(action))
    throw new HttpError(422, 'Choose a draft action.')
  const document = cycle.refresh ? 'statement' : 'invoice'
  const baseline =
    kind === 'request'
      ? requestCopy(invoice, requestDetails(invoice, 0, approvedCents), link)
      : {
          subject:
            invoice.project_name + ' ' + document + ' for the period ending ' + date(cycle.to),
          message: [
            'Hi,',
            'I’ve attached the ' +
              document +
              ' for ' +
              invoice.project_name +
              ' for the period ending ' +
              date(cycle.to) +
              '.',
            'Thank you,',
            invoice.billing_profile?.payee,
          ]
            .filter(Boolean)
            .join('\n\n'),
        }
  if (
    action === 'open' &&
    existing?.revision === revision &&
    existing.link === link &&
    existing.template === fingerprint(baseline)
  )
    return existing
  const draft: MailDraft = existing ?? {
    ...baseline,
    template: fingerprint(baseline),
    link,
    note: '',
    requestMinutes: 0,
    reviewed: false,
    warnings: [],
    revision,
    version: '',
    conversation: [],
  }
  const before = existing?.version
  const untouched =
    existing?.template === fingerprint({ subject: draft.subject, message: draft.message })
  if (action !== 'open') {
    const form = objectBody(body.draft)
    if (!existing || form.version !== before || draft.revision !== revision || draft.link !== link)
      throw changed()
    const copy: Copy = {
      subject: requiredString(form, 'subject'),
      message: requiredString(form, 'message'),
      note: requiredString(form, 'note'),
      requestMinutes: kind === 'request' && !refresh ? requestedMinutes(form) : 0,
    }
    if (fingerprint(copy) !== fingerprint(copyOf(draft)))
      Object.assign(draft, copy, { reviewed: false, warnings: [] })
  } else if (existing) {
    if (untouched) Object.assign(draft, baseline, { link })
    else if (link !== draft.link) {
      draft.message = link
        ? draft.message + '\n\n' + APPROVAL_LINK
        : draft.message.replace(APPROVAL_LINK, '')
      draft.link = link
    }
    draft.template = fingerprint(baseline)
    draft.revision = revision
    draft.reviewed = false
    draft.warnings = ['Billing details changed. Check the email against the current summary.']
  }
  if (
    action === 'discuss' ||
    action === 'refine' ||
    action === 'review' ||
    (action === 'open' &&
      (!existing || untouched) &&
      automaticReview &&
      automaticBillingAvailable())
  ) {
    const question = action === 'discuss' ? requiredString(body, 'question').trim() : ''
    if (action === 'discuss' && !question)
      throw new HttpError(422, 'Enter a question about this draft.')
    const roadmap = cwd ? readRoadmap(cwd) : null
    const { payments, expensePayments, expenseCreditBefore, ...period } = cycle
    const { gift, prepaid, ...balance } = plan
    const input = {
      action: action === 'open' ? 'review' : action,
      kind,
      project: invoice.project_name,
      dates: milestoneDates(store, invoice.project_id),
      askAboutDates: action === 'refine' && body.askAboutDates === true,
      period: refresh ? period : cycle,
      retainer: refresh
        ? balance
        : gift
          ? {
              ...plan,
              gift: { minutes: gift.minutes, label: gift.label, value_cents: gift.value_cents },
            }
          : plan,
      approvedExtraLaborCents: approvedCents,
      invoiceTotalCents: invoice.total_cents,
      work:
        (refresh ? invoice.presentation?.update : invoice.presentation?.outcomes) ??
        invoice.presentation?.narrative ??
        invoice.presentation?.deliverables.map((d) => d.description),
      planOnly: roadmap
        ? [roadmap.overview, ...[...roadmap.now, ...roadmap.next].map((i) => i.text)]
        : [],
      draft: copyOf(draft),
      conversation: draft.conversation,
      question,
      estimate: body.estimate === true,
    }
    const request = () => reviewer(input, cwd ?? process.cwd())
    const feedback =
      action === 'open'
        ? reviewOnOpen(
            store,
            fingerprint([key, revision, baseline, link]),
            invoice.project_id,
            request,
          )
        : request()
    const ai = await feedback.catch((err: unknown) => {
      if (action === 'open') return null
      throw err
    })
    if (ai) {
      const { result, model } = ai
      if (action === 'refine') {
        if (result.subject.trim()) draft.subject = result.subject.trim()
        if (result.message.trim()) draft.message = result.message.trim()
      }
      if (question) {
        // A backlog alone isn't a forecast. Don't show a guessed number
        // just because the model happened to populate numeric output fields.
        const { planning, basis, lowHours, highHours, futurePeriods } = result
        const scoped = planning === 'scope' && highHours > lowHours
        const comparison =
          (scoped || planning === 'scenario') && basis.trim()
            ? compareRetainers(
                plan,
                lowHours,
                highHours,
                futurePeriods,
                approvedCents,
                cycle.refresh,
              )
            : ''
        const answer = comparison
          ? [
              planning === 'scenario' ? 'Planning example only.' : 'Planning range only.',
              basis,
              result.reply,
              comparison,
            ]
              .filter(Boolean)
              .join('\n\n')
          : planning === 'none' && !input.estimate
            ? result.reply
            : (planning === 'unclear' && basis.trim()) ||
              'What specific work should the next round cover, and what would count as done?'
        draft.conversation.push(
          { role: 'user', text: question },
          { role: 'assistant', text: answer },
        )
      }
      if (!question) {
        draft.reviewer = model
        draft.warnings = result.warnings
        draft.reviewed = !result.conflict && !result.commitment
        if (result.commitment)
          draft.warnings.push(
            'This could read as a promise to deliver for a fixed price or date. Ask for a limit on actual hours and leave the outcome open.',
          )
        if (result.conflict && !draft.warnings.length)
          draft.warnings.push(
            'The email conflicts with the billing details. Check the text or refine it with AI.',
          )
        try {
          validate(draft, link)
        } catch (e) {
          draft.reviewed = false
          draft.warnings.push((e as Error).message)
        }
      }
    } else {
      draft.warnings = [
        'AI review is unavailable. The draft is saved. Try reviewing again before sending.',
      ]
    }
  }
  if (action === 'test') validate(draft, link)
  const latest = readDraft(store, key)
  if (latest?.version !== before) {
    if (
      action === 'open' &&
      latest?.revision === revision &&
      latest.link === link &&
      latest.template === draft.template
    )
      return latest
    throw changed()
  }
  // Two requests can have identical text and balance, even after a decline.
  // A previous screen's send approval must never authorize the next one.
  draft.version = fingerprint({
    ...draft,
    version: undefined,
    previousRefresh: refresh ? latestRefresh(store, invoice.project_id)?.id : undefined,
  })
  if (draft.version !== before) store.saveOwnerBilling(key, draft)
  return draft
}

export async function finishDraftNotice(
  store: WebStore,
  asks: AskPort | undefined,
  key: string,
  how: 'done' | 'withdraw',
) {
  const id = store.ownerBilling('notice:' + key)
  if (id && asks) await asks.close(JSON.parse(id), how)
  store.saveOwnerBilling('notice:' + key, null)
}

export async function draftNotice(
  store: WebStore,
  asks: AskPort,
  host: string,
  invoice: InvoiceSnapshot,
  kind: Kind | 'review',
  held: boolean,
) {
  const cycle = invoice.presentation!.cycle!
  const refresh = kind === 'request' && cycle.refresh
  const key = draftKey(invoice.project_id, cycle.from, refresh ? 'refresh' : kind)
  if (store.ownerBilling('notice:' + key) || store.ownerBilling('skip:' + key)) return
  const request = kind === 'request'
  const url = new URL('/projects', 'https://' + host)
  url.searchParams.set('id', invoice.project_id)
  url.searchParams.set('tab', 'time')
  url.searchParams.set('billingFrom', cycle.from)
  const time = kind === 'review'
  url.hash = time ? 'billing-review' : request ? 'billing-request' : 'billing-invoice-previous'
  const id = await asks.create({
    origin: 'notice',
    requester: 'Aico Billing',
    options: [],
    command: null,
    open: url.href,
    question:
      'Review ' +
      invoice.project_name +
      (refresh
        ? ' retainer refresh for ' + money(refresh.cents)
        : (time
            ? ' flagged time'
            : request
              ? ' extra hours request'
              : cycle.refresh
                ? ' statement'
                : ' invoice') +
          ' through ' +
          date(cycle.to)) +
      '?',
    body: time
      ? 'Check the activity and suggested action for each entry. Include the project time, adjust it or leave it off the bill. Sending stays on hold until the time is settled.'
      : (refresh
          ? 'Review the summary and request for one prepaid refresh. '
          : request
            ? 'Check remaining hours, add a note or discuss the estimate. '
            : cycle.refresh
              ? 'Check the statement and the email. '
              : 'Check the invoice and the email. ') +
        (held ? 'Open the draft to see what’s holding up sending. ' : '') +
        'Nothing goes to the client until you approve.',
  })
  store.saveOwnerBilling('notice:' + key, id)
}

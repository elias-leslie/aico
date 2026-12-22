import { randomUUID } from 'node:crypto'
import type { InvoiceSnapshot } from '@aico/time'
import policy from '../data/invoice-work.json' with { type: 'json' }
import { MAX_EXPENSE_CENTS } from './billing-approvals'
import { billingPdf, date, hours, money } from './billing-pdf'
import type { WebStore } from './db'
import { objectBody, optionalInt, optionalString, requiredString } from './http'
import { type Attachment, type Mail, recipients } from './mail'
import { HttpError } from './tether'

interface Delivery {
  approver?: string
  sender: string | null
  to: string
  enabled: boolean
  overage: {
    enabled: boolean
    remainingMinutes: number
    requestMinutes: number
    startFrom?: string
  }
}

export function delivery(store: WebStore, id: string): Delivery {
  const prior = JSON.parse(store.ownerBilling('delivery:' + id) ?? 'null')
  // Existing single-recipient projects opted into issued invoices only.
  return {
    approver: prior?.approver,
    sender: prior?.sender ?? null,
    to: prior?.to ?? '',
    enabled: prior?.enabled ?? !!prior?.to,
    overage: prior?.overage
      ? {
          enabled: prior.overage.prepare ?? prior.overage.enabled,
          remainingMinutes: prior.overage.remainingMinutes,
          requestMinutes: prior.overage.requestMinutes,
          startFrom: prior.overage.startFrom,
        }
      : { enabled: false, ...policy.overageRequest },
  }
}

export function requestedMinutes(body: Record<string, unknown>) {
  const minutes = optionalInt(body, 'requestMinutes') ?? policy.overageRequest.requestMinutes
  if (minutes < 0 || minutes > 31 * 24 * 60 || minutes % 15 !== 0)
    throw new HttpError(422, 'Use quarter hours or leave the choice to the client.')
  return minutes
}

export function deliverySettings(
  body: Record<string, unknown>,
  sender: string | null,
  included: number,
  next?: string,
  approvers: string[] = [],
): Delivery {
  const approver = optionalString(body, 'approver')?.trim().toLowerCase() || undefined
  if (approver && !approvers.includes(approver))
    throw new HttpError(422, 'Choose a current project contact to approve extra hours.')
  const to = recipients(requiredString(body, 'to'))
  const enabled = body.enabled ?? !!to
  const settings = objectBody(body.overage)
  const automatic = settings.enabled ?? false
  if (typeof enabled !== 'boolean' || typeof automatic !== 'boolean')
    throw new HttpError(422, 'Check the email settings.')
  if (enabled || automatic) {
    if (!sender) throw new HttpError(409, 'Connect Gmail before enabling delivery.')
    if (!to) throw new HttpError(422, 'Add a billing email address first.')
  }
  const requestMinutes = requestedMinutes(settings)
  const remainingMinutes =
    optionalInt(settings, 'remainingMinutes') ?? policy.overageRequest.remainingMinutes
  if (remainingMinutes < 0 || (automatic && (!next || remainingMinutes >= included)))
    throw new HttpError(422, 'Choose a threshold below the included hours.')
  const startFrom = optionalString(settings, 'startFrom')
  if (startFrom !== undefined && startFrom !== next)
    throw new HttpError(422, 'Refresh the billing period before choosing a start date.')
  return {
    to,
    approver,
    sender,
    enabled,
    overage: { enabled: automatic, remainingMinutes, requestMinutes, startFrom },
  }
}

export interface RequestDetails {
  refresh?: { cents: number; minutes: number }
  approvedCents?: number
  openChoice?: boolean
  id: string
  project: string
  through: string
  requestedCents: number
  rateCents: number
  remainingMinutes?: number
  usedMinutes: number
  includedMinutes: number
  decision?: { cents: number; at: number }
}

export function requestDetails(
  invoice: InvoiceSnapshot,
  requestedCents: number,
  approvedCents = 0,
): RequestDetails {
  const cycle = invoice.presentation?.cycle
  const plan = invoice.retainer_summary
  if (!cycle || !plan || !plan.overage_rate_cents)
    throw new HttpError(422, 'Set an hourly rate before requesting extra time.')
  if (!Number.isInteger(requestedCents) || requestedCents < 0 || requestedCents > MAX_EXPENSE_CENTS)
    throw new HttpError(422, 'Enter the total amount of extra labor to request.')
  return {
    id: randomUUID(),
    approvedCents,
    ...(cycle.refresh
      ? { refresh: cycle.refresh, remainingMinutes: plan.remaining_minutes }
      : requestedCents === 0
        ? { openChoice: true }
        : {}),
    project: invoice.project_name,
    through: cycle.to,
    rateCents: plan.overage_rate_cents,
    requestedCents: cycle.refresh?.cents ?? requestedCents,
    usedMinutes: plan.used_minutes,
    includedMinutes: plan.available_minutes,
  }
}

export const APPROVAL_LINK = '[Approval link]'

export function requestCopy(invoice: InvoiceSnapshot, request: RequestDetails, withLink: boolean) {
  const { project, through, requestedCents, usedMinutes, includedMinutes, rateCents } = request
  if (request.refresh) {
    const amount = money(request.refresh.cents)
    const block = hours(request.refresh.minutes)
    const remaining = hours(invoice.retainer_summary!.remaining_minutes)
    const extra = invoice.retainer_summary!.overage_minutes
    return {
      subject: project + ' — one retainer refresh for ' + amount,
      message: [
        'Hi,',
        'I’ve attached the latest work summary for ' +
          project +
          '. We have ' +
          remaining +
          ' of prepaid time left.',
        extra
          ? hours(extra) +
            ' of earlier work falls outside prepaid time and is separate from this refresh.'
          : '',
        'Would you approve one ' +
          amount +
          ' retainer refresh for another ' +
          block +
          '? The hours will be added to the remaining balance once payment is received. Unused hours carry forward. There is no automatic renewal.',
        withLink
          ? 'Sign in to approve this refresh or decline for now. The link does not take payment.\n' +
            APPROVAL_LINK
          : 'Please reply to approve this refresh or decline for now.',
        'Thanks,',
        invoice.billing_profile?.payee,
      ]
        .filter(Boolean)
        .join('\n\n'),
    }
  }
  const minutes = (requestedCents * 60) / rateCents
  const amount =
    money(requestedCents) + (Number.isInteger(minutes) ? ' (' + hours(minutes) + ')' : '')
  const subject = project + ' — approval for extra hours through ' + date(through)
  const message = [
    'Hi,',
    'I’ve used ' +
      hours(usedMinutes) +
      ' of the ' +
      hours(includedMinutes) +
      ' included for ' +
      project +
      '. I’ve attached the latest work summary.',
    request.approvedCents
      ? 'The current limit for extra work this period is ' +
        money(request.approvedCents) +
        '. If you decline an increase, that limit stays in place.'
      : '',
    (request.openChoice
      ? 'How many extra hours would you like to authorize in total through '
      : 'Would you approve up to ' + amount + ' in total extra work through ') +
      date(through) +
      ' at ' +
      money(rateCents) +
      ' per hour? I’ll bill only the time I work, up to that limit. If there’s work left at that point, I’ll check with you before going further.',
    withLink
      ? 'Sign in to choose a limit in hours or dollars, or decline.\n' + APPROVAL_LINK
      : 'Please reply with your preferred limit in hours or dollars, or decline.',
    'No payment is due now.',
    invoice.billing_profile?.payee,
  ]
    .filter(Boolean)
    .join('\n\n')
  return { subject, message }
}

export async function requestEmail(
  invoice: InvoiceSnapshot,
  request: RequestDetails,
  today: string,
  host?: string | null,
  test = false,
  copy = requestCopy(invoice, request, !!host),
  provisional = false,
): Promise<Attachment> {
  const id = test ? 'test-' + request.requestedCents : request.id
  const link = host
    ? 'https://' +
      host +
      '/approve-hours?project=' +
      encodeURIComponent(invoice.project_id) +
      '&id=' +
      id
    : ''
  return {
    pdf: await billingPdf(invoice, 'progress', today, provisional),
    filename: 'work-progress.pdf',
    subject: copy.subject,
    message: copy.message.replace(APPROVAL_LINK, () => link),
  }
}

// A request id locates a record. Only the named, authenticated collaborator may answer.
export interface RequestRecord {
  /** Owner-only snapshot of the minutes covered by a delivered work update. */
  coverage?: Record<string, number>
  request: RequestDetails
  approver?: string
  approvalRevision: string
}

export function requestKey(project: string, from: string) {
  return 'sent:' + project + ':request:' + from
}

// Claim before Gmail sees the message. A lost response must never trigger a duplicate.
export async function sendOnce(
  store: WebStore,
  mail: Mail,
  project: string,
  id: string,
  destination: Delivery,
  content: Attachment,
  now: number,
  request?: RequestRecord,
  replace?: string,
) {
  const key = 'sent:' + project + ':' + id
  const prior = store.ownerBilling(key)
  if (prior) {
    const previous = JSON.parse(prior)
    if (previous.status === 'sending' || !replace || previous.request?.id !== replace) return
  } else if (replace) return
  if (!destination.sender || destination.sender !== mail.sender()) return
  const record = { project, id, to: destination.to, at: now, ...request }
  store.saveOwnerBilling(key, { ...record, status: 'sending' })
  let status = 'sent'
  try {
    await mail.send(destination.to, content)
  } catch {
    status = 'unconfirmed'
  }
  const updated = JSON.parse(store.ownerBilling(key) ?? 'null')
  if (updated && updated.request?.id === request?.request.id)
    store.saveOwnerBilling(key, { ...updated, status })
  return status
}

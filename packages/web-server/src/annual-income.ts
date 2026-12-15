import { readingDay } from '@aico/shared/time'
import type { InvoiceSnapshot } from '@aico/time'

export type PaymentStatus = 'unknown' | 'unpaid' | 'paid'

export interface BillingInvoice {
  id: string
  number: string
  issued_on: string
  total_cents: number
  status: PaymentStatus
  paid_on: string | null
}

export interface OwnerCost {
  id: string
  description: string
  amount_cents: number
  incurred_on: string
}

export interface AnnualTotals {
  service_cents: number
  subscription_cents: number
  reimbursement_cents: number
  discount_cents: number
  received_cents: number
  cost_cents: number
  net_cents: number
  reserve_cents: number
  reserve_percent: number
  unknown_payments: number
  unclassified_cents: number
  unsupported_invoices: number
  cost_count: number
}

function validCents(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function splitReceipt(invoice: InvoiceSnapshot) {
  const { total_cents, discount_cents, retainer_cents, labor_cents, expenses_cents } = invoice
  const split = {
    service_cents: 0,
    subscription_cents: 0,
    reimbursement_cents: 0,
    discount_cents: 0,
    unclassified_cents: total_cents,
  }

  // The payment stands even if an older snapshot cannot substantiate the breakdown.
  const credit = invoice.expense_credit_cents ?? 0
  const gross = total_cents + discount_cents + credit
  if (
    !validCents(discount_cents) ||
    !validCents(credit) ||
    credit > expenses_cents ||
    !validCents(gross) ||
    (invoice.subtotal_cents != null && invoice.subtotal_cents !== gross)
  )
    return split
  split.discount_cents = discount_cents
  split.unclassified_cents = gross
  if (
    ![retainer_cents, labor_cents, expenses_cents].every(validCents) ||
    retainer_cents + labor_cents + expenses_cents !== gross
  )
    return split

  // Frozen labor includes any billed overage. Rate reductions are already reflected in it.
  split.service_cents = retainer_cents + labor_cents
  split.unclassified_cents = expenses_cents
  let subscriptions = 0
  let reimbursements = 0
  let listed = 0
  for (const line of invoice.expense_lines ?? []) {
    if (!validCents(line?.amount_cents)) continue
    listed += line.amount_cents
    if (listed > expenses_cents) return split
    if (line.kind === 'recurring') subscriptions += line.amount_cents
    if (line.kind === 'expense') reimbursements += line.amount_cents
  }
  // Expense funds were counted as cash when received, not again when applied.
  const fromReimbursements = Math.min(credit, reimbursements)
  reimbursements -= fromReimbursements
  const fromSubscriptions = Math.min(credit - fromReimbursements, subscriptions)
  subscriptions -= fromSubscriptions
  split.subscription_cents = subscriptions
  split.reimbursement_cents = reimbursements
  split.unclassified_cents -= subscriptions + reimbursements + credit
  return split
}

const columns = [
  'type',
  'project_id',
  'invoice_number',
  'display_number',
  'invoice_id',
  'issued_on',
  'paid_on',
  'incurred_on',
  'services_usd',
  'subscriptions_usd',
  'reimbursements_usd',
  'unclassified_usd',
  'discount_usd',
  'received_usd',
  'cost_usd',
  'description',
  'note',
  'tax_year',
  'tax_payment_usd',
  'reported_1099_usd',
] as const

function csvCell(value: string | number | undefined): string {
  if (value === undefined) return ''
  if (typeof value === 'number') {
    // All numeric cells are nonnegative cents. Avoid a round trip through fractional dollars.
    const digits = String(value).padStart(3, '0')
    return `${digits.slice(0, -2)}.${digits.slice(-2)}`
  }
  // CSV quoting alone doesn't prevent spreadsheets from evaluating a text cell as a formula.
  const text = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
  const guard = /^[\s\p{Cf}]*[=+@＝＋－＠-]/u.test(text) ? "'" : ''
  return `"${guard}${text.replaceAll('"', '""')}"`
}

function csvRow(fields: Partial<Record<(typeof columns)[number], string | number>>): string {
  return columns.map((key) => csvCell(fields[key])).join(',')
}

export function annualIncome(input: {
  year: number
  today: string
  reservePercent: number
  invoices: (Pick<BillingInvoice, 'status' | 'paid_on'> & { invoice: InvoiceSnapshot })[]
  costs: (OwnerCost & { project_id: string })[]
  advances?: readonly { project_id: string; amount: number; date: string; description?: string }[]
  expenseReceipts?: readonly { project_id: string; amount_cents: number; received_on: string }[]
  taxPayments?: readonly {
    tax_year: number
    paid_on: string
    amount_cents: number
    quarter: number | null
  }[]
  reported?: readonly { project_ids: string[]; amount_cents: number }[]
}): { totals: AnnualTotals; csv: string } {
  const { year, today, reservePercent } = input
  const start = `${year}-01-01`
  const end = `${year}-12-31`
  const through = today < end ? today : end
  const inPeriod = (date: string) => start <= date && date <= through
  const totals: AnnualTotals = {
    service_cents: 0,
    subscription_cents: 0,
    reimbursement_cents: 0,
    discount_cents: 0,
    received_cents: 0,
    cost_cents: 0,
    net_cents: 0,
    reserve_cents: 0,
    reserve_percent: reservePercent,
    unknown_payments: 0,
    unclassified_cents: 0,
    unsupported_invoices: 0,
    cost_count: 0,
  }
  const rows = [columns.join(',')]
  for (const { invoice, status, paid_on } of input.invoices) {
    if (status === 'unknown') totals.unknown_payments++
    if (status !== 'paid' || !paid_on || !inPeriod(paid_on)) continue

    const reference = {
      project_id: invoice.project_id,
      invoice_number: invoice.number,
      // InvoiceView prints only year and sequence on older snapshots.
      display_number: invoice.display_number ?? /(?:^|-)(\d{4}-\d+)$/.exec(invoice.number)?.[1],
      invoice_id: invoice.id,
      issued_on: Number.isFinite(Date.parse(invoice.issued_at))
        ? new Date(readingDay(invoice.issued_at)).toISOString().slice(0, 10)
        : undefined,
      paid_on,
    }
    const usd =
      typeof invoice.currency === 'string' && invoice.currency.trim().toUpperCase() === 'USD'
    if (!usd || !validCents(invoice.total_cents)) {
      totals.unsupported_invoices++
      rows.push(
        csvRow({
          type: 'excluded',
          ...reference,
          note: usd
            ? 'Invalid invoice total.'
            : 'Unsupported or missing currency. Only USD is included.',
        }),
      )
      continue
    }

    const split = splitReceipt(invoice)
    totals.service_cents += split.service_cents
    totals.subscription_cents += split.subscription_cents
    totals.reimbursement_cents += split.reimbursement_cents
    totals.discount_cents += split.discount_cents
    totals.unclassified_cents += split.unclassified_cents
    totals.received_cents += invoice.total_cents
    rows.push(
      csvRow({
        type: 'payment',
        ...reference,
        services_usd: split.service_cents,
        subscriptions_usd: split.subscription_cents,
        reimbursements_usd: split.reimbursement_cents,
        unclassified_usd: split.unclassified_cents,
        discount_usd: split.discount_cents,
        received_usd: invoice.total_cents,
        note: split.unclassified_cents
          ? 'The invoice details do not explain all charges.'
          : undefined,
      }),
    )
  }
  for (const advance of input.advances ?? []) {
    if (!inPeriod(advance.date) || !validCents(advance.amount) || !advance.amount) continue
    totals.service_cents += advance.amount
    totals.received_cents += advance.amount
    rows.push(
      csvRow({
        type: 'payment',
        project_id: advance.project_id,
        paid_on: advance.date,
        services_usd: advance.amount,
        received_usd: advance.amount,
        description: advance.description ?? 'Opening retainer',
      }),
    )
  }
  for (const receipt of input.expenseReceipts ?? []) {
    if (
      !inPeriod(receipt.received_on) ||
      !validCents(receipt.amount_cents) ||
      !receipt.amount_cents
    )
      continue
    totals.reimbursement_cents += receipt.amount_cents
    totals.received_cents += receipt.amount_cents
    rows.push(
      csvRow({
        type: 'payment',
        project_id: receipt.project_id,
        paid_on: receipt.received_on,
        reimbursements_usd: receipt.amount_cents,
        received_usd: receipt.amount_cents,
        description: 'Expense payment',
      }),
    )
  }
  for (const cost of input.costs) {
    if (!inPeriod(cost.incurred_on)) continue
    totals.cost_count++
    totals.cost_cents += cost.amount_cents
    rows.push(
      csvRow({
        type: 'cost',
        project_id: cost.project_id,
        incurred_on: cost.incurred_on,
        cost_usd: cost.amount_cents,
        description: cost.description,
      }),
    )
  }

  if (
    !Number.isSafeInteger(totals.received_cents + totals.discount_cents) ||
    !Number.isSafeInteger(totals.cost_cents)
  ) {
    throw new RangeError('Annual amounts exceed the exact range for cents.')
  }
  totals.net_cents = totals.received_cents - totals.cost_cents
  // Round once, to the nearest cent, using the owner's two-decimal percentage.
  const basisPoints = BigInt(Math.round(reservePercent * 100))
  const positiveNet = BigInt(Math.max(0, totals.net_cents))
  totals.reserve_cents = Number((positiveNet * basisPoints + 5_000n) / 10_000n)

  // These are separate CPA figures, never added to revenue or business costs.
  for (const payment of input.taxPayments ?? []) {
    if (payment.tax_year !== year || payment.paid_on > today) continue
    rows.push(
      csvRow({
        type: 'tax_payment',
        paid_on: payment.paid_on,
        tax_year: String(year),
        tax_payment_usd: payment.amount_cents,
        note: payment.quarter ? 'Q' + payment.quarter : undefined,
      }),
    )
  }
  for (const form of input.reported ?? []) {
    rows.push(
      csvRow({
        type: '1099',
        project_id: form.project_ids.join(' / '),
        tax_year: String(year),
        reported_1099_usd: form.amount_cents,
      }),
    )
  }
  const notes = [
    `Payments received from ${start} through ${through}. Charges are before invoice discounts.`,
    `Excluded invoices with unknown payment status across all years (${totals.unknown_payments}) and unsupported invoices for this period (${totals.unsupported_invoices}).`,
    `Only manually recorded costs are included (${totals.cost_count}). Other costs may be missing. No deductions are assumed.`,
  ]
  for (const note of notes) rows.push(csvRow({ type: 'note', note }))
  return { totals, csv: `${rows.join('\r\n')}\r\n` }
}

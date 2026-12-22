import type { InvoiceSnapshot } from '@aico/time'
import { type Agreement, billingCycle } from './billing-cycle'
import type { WebStore } from './db'

export interface ExpenseReceipt {
  id: string
  project_id: string
  amount_cents: number
  received_on: string
}

export const expenseReceiptKey = (project: string, id: string) =>
  'expense-receipt:' + project + ':' + id

export function expenseReceipts(store: WebStore, project: string): ExpenseReceipt[] {
  return store
    .listOwnerBilling('expense-receipt:' + project)
    .map(({ data }) => JSON.parse(data) as ExpenseReceipt)
    .filter((row) => row.project_id === project)
    .sort((a, b) => b.received_on.localeCompare(a.received_on) || a.id.localeCompare(b.id))
}

export function expenseCredit(
  receipts: readonly ExpenseReceipt[],
  invoices: readonly InvoiceSnapshot[],
) {
  const received = receipts.reduce((sum, row) => sum + row.amount_cents, 0)
  const used = invoices.reduce((sum, row) => sum + (row.expense_credit_cents ?? 0), 0)
  return Math.max(0, received - used)
}

// Prior drafts reserve only money received by their own closing day.
// Older issued statements can have used a later receipt. Allocate their
// frozen deductions before showing any of that cash again as a credit.
export function prepaidExpenses(
  store: WebStore,
  projectId: string,
  userEmail: string,
  plan: Agreement,
  from: string,
  receipts: ExpenseReceipt[],
  invoices: InvoiceSnapshot[],
) {
  const closed = new Set(invoices.map((i) => i.presentation?.cycle?.from))
  let used = invoices.reduce((sum, row) => sum + (row.expense_credit_cents ?? 0), 0)
  for (let p = billingCycle(plan, plan.first); p.from < from; p = billingCycle(plan, p.next)) {
    if (closed.has(p.from)) continue
    const funds = receipts.reduce((n, r) => n + (r.received_on <= p.to ? r.amount_cents : 0), 0)
    if (funds <= used) continue
    const costs = store
      .listProjectExpenses({ projectId, userEmail, from: p.workFrom, to: p.to })
      .reduce(
        (n, e) => n + (e.billable && !e.invoice_id && e.status !== 'invoiced' ? e.amount_cents : 0),
        0,
      )
    used += Math.min(costs, funds - used)
  }
  const start = billingCycle(plan, from).workFrom
  let credit = 0
  let before = 0
  const payments: { date: string; cents: number }[] = []
  for (const r of [...receipts].reverse()) {
    const spent = Math.min(used, r.amount_cents)
    used -= spent
    const cents = r.amount_cents - spent
    if (!cents) continue
    credit += cents
    if (r.received_on < start) before += cents
    else payments.push({ date: r.received_on, cents })
  }
  return { credit, before, payments }
}

import type { InvoiceSnapshot } from '@aico/time'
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

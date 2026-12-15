import { apiFetch } from '@/lib/api-fetch'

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

export interface ExpenseReceipt {
  id: string
  project_id: string
  amount_cents: number
  received_on: string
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

export interface OwnerBilling {
  today: string
  year: number
  invoices: BillingInvoice[]
  costs: OwnerCost[]
  expense_receipts?: ExpenseReceipt[]
  expense_credit_cents?: number
  totals: AnnualTotals
}

export type BillingUpdate =
  | { invoice_id: string; status: PaymentStatus; paid_on: string | null }
  | (Omit<OwnerCost, 'id'> & { id?: string })
  | { id: string; void: true }
  | { reserve_percent: number }
  | (Omit<ExpenseReceipt, 'project_id'> & { kind: 'expense-receipt' })

function base(projectId: string) {
  return `/api/time/projects/${encodeURIComponent(projectId)}/owner-billing`
}

export function fetchOwnerBilling(
  projectId: string,
  year: number,
  signal?: AbortSignal,
) {
  return apiFetch<OwnerBilling>(
    `${base(projectId)}?year=${year}`,
    { cache: 'no-store', signal },
    'Couldn’t load owner billing.',
  )
}

export function saveOwnerBilling(projectId: string, update: BillingUpdate) {
  const path =
    'kind' in update
      ? 'expense-receipt'
      : 'invoice_id' in update
        ? 'payment'
        : 'reserve_percent' in update
          ? 'reserve'
          : 'cost'
  return apiFetch<{ updated: 1 }>(
    `${base(projectId)}/${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        'kind' in update
          ? (({ kind: _kind, ...receipt }) => receipt)(update)
          : update,
      ),
    },
    'Couldn’t save the billing change.',
  )
}

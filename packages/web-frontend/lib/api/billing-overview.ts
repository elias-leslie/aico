import { apiFetch } from '@/lib/api-fetch'
import type {
  AnnualTotals,
  BillingInvoice,
  ExpenseReceipt,
  OwnerCost,
} from './owner-billing'

interface Filing {
  expected: boolean | null
  received_on: string | null
  amount_cents: number | null
  reviewed_on: string | null
}

interface TaxPayment {
  id: string
  tax_year: number
  paid_on: string
  amount_cents: number
  quarter: number | null
}

export interface Overview {
  review_year?: number
  year: number
  today: string
  totals: AnnualTotals
  projects: {
    id: string
    name: string
    client: string | null
    payer_id: string | null
  }[]
  invoices: (BillingInvoice & { project_id: string })[]
  costs: (OwnerCost & { project_id: string })[]
  expense_receipts?: ExpenseReceipt[]
  expense_credit_cents?: number
  payers: {
    id: string | null
    name: string
    projects: string[]
    totals: AnnualTotals
    form: Filing | null
  }[]
  periods: { quarter: number; start: string; end: string; due: string }[]
  tax_payments: TaxPayment[]
  tax_paid_cents: number
  remaining_cents: number
  checklist: Record<'receipts' | 'expenses' | 'filed', string | null>
  links: { w9: string; direct_pay: string; guidance: string }
}

interface Updates {
  'tax-payment':
    | (Omit<TaxPayment, 'id'> & { id?: string })
    | { id: string; void: true }
  checklist: {
    year: number
    item: keyof Overview['checklist']
    date: string | null
  }
  form: Filing & { year: number; payer_id: string }
}

const base = '/api/billing'

export function fetchBillingOverview(year?: number, signal?: AbortSignal) {
  return apiFetch<Overview>(
    year === undefined ? base : `${base}?year=${year}`,
    { cache: 'no-store', signal },
    'Couldn’t load billing.',
  )
}

export function billingCsvUrl(year: number) {
  return `${base}/csv?year=${year}`
}

export function saveBillingOverview<A extends keyof Updates>(
  action: A,
  update: Updates[A],
) {
  return apiFetch<{ updated: 1 }>(
    `${base}/${action}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(update),
    },
    'Couldn’t save the billing change.',
  )
}

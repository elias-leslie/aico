// Client API calls for project invoice listing, preview, and issuance.

import { apiFetch } from '@/lib/api-fetch'
import type {
  BehindPeer,
  InvoiceIssueResult,
  InvoicePreviewResult,
  InvoiceRequestInput,
  InvoiceSnapshot,
} from './time-types'

export function fetchProjectInvoices(
  projectId: string,
): Promise<{ project_id: string; invoices: InvoiceSnapshot[] }> {
  return apiFetch<{ project_id: string; invoices: InvoiceSnapshot[] }>(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices`,
    undefined,
    'Couldn’t load invoices',
  )
}

export function fetchInvoice(
  invoiceId: string,
): Promise<{ invoice: InvoiceSnapshot }> {
  return apiFetch<{ invoice: InvoiceSnapshot }>(
    `/api/time/invoices/${encodeURIComponent(invoiceId)}`,
    undefined,
    'Couldn’t load this invoice',
  )
}

export function previewInvoice(
  projectId: string,
  input: InvoiceRequestInput,
): Promise<InvoicePreviewResult> {
  return apiFetch<InvoicePreviewResult>(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices/preview`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t preview invoice',
  )
}

export async function issueInvoice(
  projectId: string,
  input: InvoiceRequestInput,
): Promise<InvoiceIssueResult> {
  const res = await fetch(
    `/api/time/projects/${encodeURIComponent(projectId)}/invoices`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  )
  const payload = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >
  if (!res.ok) {
    return {
      ok: false,
      error: typeof payload.error === 'string' ? payload.error : 'issue_failed',
      detail:
        typeof payload.detail === 'string'
          ? payload.detail
          : 'Couldn’t issue invoice',
      range_end:
        typeof payload.range_end === 'string' ? payload.range_end : undefined,
      peers: Array.isArray(payload.peers)
        ? (payload.peers as BehindPeer[])
        : undefined,
      entry_ids: Array.isArray(payload.entry_ids)
        ? (payload.entry_ids as string[])
        : undefined,
      expense_ids: Array.isArray(payload.expense_ids)
        ? (payload.expense_ids as string[])
        : undefined,
    }
  }
  return { ok: true, invoice: payload.invoice as InvoiceSnapshot }
}

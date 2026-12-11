import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  InvoicePreviewResult,
  InvoiceSnapshot,
  ProjectTimeResponse,
  TimeEntryView,
} from '@/lib/api/time'
import type { ProjectDetail } from '@/lib/projects'
import { ProjectTimeTab } from './ProjectTimeTab'

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

const PROJECT: ProjectDetail = {
  id: 'seeyousunday',
  name: 'See You Sunday',
  overview: 'Dinner invite app.',
  now: [],
  next: [],
  later: [],
  places: [],
  problems: [],
  agents: [],
  billingEnabled: true,
  settings: {
    previewHostnameTemplate: null,
    mergeMode: 'changes',
    runtime: [],
    archivedReason: null,
    personalHost: false,
    billing: {
      enabled: true,
      client: 'Mara Events',
      rates: { default: 150, 'nate@example.com': 120 },
      roundMin: 15,
      idleMin: 5,
    },
  },
}

const INITIAL_ENTRIES: TimeEntryView[] = [
  {
    id: 'e-draft',
    project_id: 'seeyousunday',
    user_email: 'kasadis@example.com',
    user_name: 'Kasadis',
    started_at: '2026-12-08T10:00:00.000Z',
    ended_at: '2026-12-08T10:42:00.000Z',
    raw_minutes: 42,
    billable_minutes: 45,
    adjustment_min: 0,
    effective_minutes: 45,
    billable: true,
    status: 'draft',
    source: 'auto',
    source_ref: 'seeyousunday:kasadis@example.com:2026-12-08T10:00:00.000Z',
    sources: ['ws_input', 'git_commit'],
    note: 'Checkout sheet wiring',
    invoice_id: null,
    rate_cents: 15_000,
    amount_cents: 11_250,
    created_at: '2026-12-08T10:45:00.000Z',
    updated_at: '2026-12-08T10:45:00.000Z',
  },
  {
    id: 'e-invoiced',
    project_id: 'seeyousunday',
    user_email: 'nate@example.com',
    user_name: 'Nate Freeman',
    started_at: '2026-12-07T14:00:00.000Z',
    ended_at: '2026-12-07T15:00:00.000Z',
    raw_minutes: 60,
    billable_minutes: 60,
    adjustment_min: 0,
    effective_minutes: 60,
    billable: true,
    status: 'invoiced',
    source: 'auto',
    source_ref: null,
    sources: ['change_review'],
    note: 'Locked entry',
    invoice_id: 'KG-2026-001',
    rate_cents: 12_000,
    amount_cents: 12_000,
    created_at: '2026-12-07T15:00:00.000Z',
    updated_at: '2026-12-07T15:00:00.000Z',
  },
]

const ISSUED_INVOICE: InvoiceSnapshot = {
  schema_version: 1,
  id: 'KG-2026-002',
  number: 'KG-2026-002',
  hub_id: 'KG',
  project_id: 'seeyousunday',
  project_name: 'See You Sunday',
  client: { name: 'Mara Events' },
  range_start: '2026-12-07T00:00:00.000Z',
  range_end: '2026-12-13T23:59:59.999Z',
  line_items: [
    {
      entry_id: 'e-draft',
      date: '2026-12-08',
      started_at: '2026-12-08T10:00:00.000Z',
      ended_at: '2026-12-08T10:42:00.000Z',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      source: 'auto',
      note: 'Checkout sheet wiring',
      raw_minutes: 42,
      billable_minutes: 45,
      adjustment_min: 0,
      minutes: 45,
      rate_cents: 15_000,
      amount_cents: 11_250,
    },
  ],
  by_person: [
    {
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      minutes: 45,
      rate_cents: 15_000,
      subtotal_cents: 11_250,
      entry_count: 1,
    },
  ],
  total_minutes: 45,
  subtotal_cents: 11_250,
  currency: 'USD',
  issued_by: 'Kasadis',
  issued_at: '2026-12-14T00:00:00.000Z',
  watermarks_checked: { 'nate@example.com': '2026-12-14T00:00:00.000Z' },
}

let timeState: ProjectTimeResponse
let previewResponse: InvoicePreviewResult
let postedEntries: Record<string, unknown>[]
let patchedEntries: { id: string; body: Record<string, unknown> }[]
let issuedCalls: Record<string, unknown>[]

beforeEach(() => {
  postedEntries = []
  patchedEntries = []
  issuedCalls = []
  previewResponse = { ok: true, invoice: ISSUED_INVOICE }
  timeState = {
    project_id: 'seeyousunday',
    project_name: 'See You Sunday',
    billing: {
      enabled: true,
      client: 'Mara Events',
      rates: { default: 150, 'nate@example.com': 120 },
      round_min: 15,
      idle_min: 5,
    },
    range: {
      from: '2026-12-07T00:00:00.000Z',
      to: '2026-12-13T23:59:59.999Z',
    },
    is_owner: true,
    current_user: { email: 'kasadis@example.com', name: 'Kasadis' },
    people: [
      {
        email: 'kasadis@example.com',
        name: 'Kasadis',
        role: 'owner',
        watermark: '2026-12-14T00:00:00.000Z',
      },
      {
        email: 'nate@example.com',
        name: 'Nate Freeman',
        role: 'collaborator',
        watermark: '2026-12-10T18:00:00.000Z',
      },
    ],
    entries: INITIAL_ENTRIES.map((e) => ({ ...e })),
    agent_hours: [
      {
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        day: '2026-12-08',
        raw_minutes: 90,
        unattended_minutes: 90,
        rounded_minutes: 90,
        session_count: 2,
        session_ids: ['a1', 'a2'],
        started_at: '2026-12-08T04:00:00.000Z',
        ended_at: '2026-12-08T05:30:00.000Z',
        included: false,
        entry_id: null,
      },
    ],
    totals: {
      billable_minutes: 105,
      draft_minutes: 45,
      approved_minutes: 0,
      invoiced_minutes: 60,
      unattended_agent_minutes: 90,
      billable_cents: 23_250,
    },
    watermarks: {},
  }

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split('?')[0]
      const method = init?.method ?? 'GET'
      if (path === '/api/time/projects/seeyousunday' && method === 'GET') {
        return Response.json(timeState)
      }
      if (
        path === '/api/time/projects/seeyousunday/entries' &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        postedEntries.push(body)
        if (body.source === 'agent') {
          timeState = {
            ...timeState,
            agent_hours: timeState.agent_hours.map((a) => ({
              ...a,
              included: true,
              entry_id: 'e-agent',
            })),
          }
        }
        return Response.json({
          ...INITIAL_ENTRIES[0],
          id: 'e-new',
          source: body.source ?? 'manual',
          note: String(body.note ?? ''),
        })
      }
      if (path.startsWith('/api/time/entries/') && method === 'PATCH') {
        const id = path.slice('/api/time/entries/'.length)
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        patchedEntries.push({ id, body })
        return Response.json({ ...INITIAL_ENTRIES[0], ...body })
      }
      if (
        path === '/api/time/projects/seeyousunday/invoices' &&
        method === 'GET'
      ) {
        return Response.json({ project_id: 'seeyousunday', invoices: [] })
      }
      if (
        path === '/api/time/projects/seeyousunday/invoices/preview' &&
        method === 'POST'
      ) {
        return Response.json(previewResponse)
      }
      if (
        path === '/api/time/projects/seeyousunday/invoices' &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        issuedCalls.push(body)
        return Response.json({ invoice: ISSUED_INVOICE })
      }
      return new Response('{}', { status: 404 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderTab(isOwner = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ProjectTimeTab
        project={PROJECT}
        isOwner={isOwner}
        onOpenSettings={vi.fn()}
      />
    </QueryClientProvider>,
  )
}

describe('ProjectTimeTab', () => {
  it('supports inline adjustments, approval, manual time entry, 1-click agent inclusion, and locks invoiced entries', async () => {
    renderTab(true)

    const draftRow = await screen.findByTestId('time-entry-e-draft')
    const invoicedRow = screen.getByTestId('time-entry-e-invoiced')

    // Invoiced entries expose no edit/adjust buttons
    expect(
      within(invoicedRow).queryByRole('button', { name: /Add 15 minutes/ }),
    ).toBeNull()
    expect(
      within(invoicedRow).queryByRole('button', { name: 'Approve' }),
    ).toBeNull()

    // Inline +15m adjustment and Approve send expected PATCH requests
    fireEvent.click(
      within(draftRow).getByRole('button', { name: 'Add 15 minutes' }),
    )
    fireEvent.click(within(draftRow).getByRole('button', { name: 'Approve' }))
    await waitFor(() => {
      expect(patchedEntries).toContainEqual({
        id: 'e-draft',
        body: { adjustment_min: 15 },
      })
      expect(patchedEntries).toContainEqual({
        id: 'e-draft',
        body: { status: 'approved' },
      })
    })

    // 1-click unattended agent time inclusion
    fireEvent.click(
      screen.getByRole('button', { name: /Include as time entry/ }),
    )
    await waitFor(() => {
      expect(postedEntries).toContainEqual(
        expect.objectContaining({
          source: 'agent',
          source_ref: 'agent:2026-12-08',
          raw_minutes: 90,
        }),
      )
    })

    // Manual Add time entry form
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    const form = screen.getByRole('form', { name: 'Add manual time entry' })
    fireEvent.change(within(form).getByLabelText(/Minutes/), {
      target: { value: '40' },
    })
    fireEvent.change(within(form).getByLabelText('Note'), {
      target: { value: 'Client kickoff call' },
    })
    fireEvent.submit(form)
    await waitFor(() => {
      expect(postedEntries).toContainEqual(
        expect.objectContaining({
          source: 'manual',
          raw_minutes: 40,
          note: 'Client kickoff call',
        }),
      )
    })
  })

  it('blocks invoice issuance with a clear peer-watermark warning, and prints once watermarks pass', async () => {
    const printSpy = vi.fn()
    vi.stubGlobal('print', printSpy)

    // First: collaborator watermark behind -> warning shown and Issue button disabled
    previewResponse = {
      ok: false,
      error: 'peer_watermark_behind',
      range_end: '2026-12-13T23:59:59.999Z',
      peers: [
        {
          id: 'nate',
          email: 'nate@example.com',
          name: 'Nate Freeman',
          synced_at: '2026-12-10T18:00:00.000Z',
          required_at: '2026-12-13T23:59:59.999Z',
        },
      ],
    }

    renderTab(true)
    await screen.findByTestId('time-entry-e-draft')

    fireEvent.click(screen.getByRole('button', { name: 'Create invoice' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create invoice' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Nate Freeman/,
    )
    expect(
      within(dialog).getByRole('button', { name: 'Issue invoice' }),
    ).toBeDisabled()

    // Unchecking every contributor keeps Issue disabled instead of silently billing everyone
    fireEvent.click(within(dialog).getByLabelText('Kasadis'))
    fireEvent.click(within(dialog).getByLabelText('Nate Freeman'))
    expect(
      await within(dialog).findByText(/Select at least one person/),
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('button', { name: 'Issue invoice' }),
    ).toBeDisabled()

    // Collaborator syncs + contributors re-selected -> preview passes -> issue -> print!
    previewResponse = { ok: true, invoice: ISSUED_INVOICE }
    fireEvent.click(within(dialog).getByLabelText('Kasadis'))
    fireEvent.click(within(dialog).getByLabelText('Nate Freeman'))
    const issueBtn = within(dialog).getByRole('button', {
      name: 'Issue invoice',
    })
    await waitFor(() => expect(issueBtn).toBeEnabled())

    fireEvent.click(issueBtn)
    const printBtn = await within(dialog).findByRole('button', {
      name: 'Print / Save PDF',
    })
    expect(issuedCalls).toHaveLength(1)
    fireEvent.click(printBtn)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('hides owner-only invoicing and person filters in collaborator mode', async () => {
    timeState = {
      ...timeState,
      is_owner: false,
      current_user: { email: 'nate@example.com', name: 'Nate Freeman' },
      people: [timeState.people[1]],
      entries: [
        {
          ...INITIAL_ENTRIES[0],
          id: 'e-nate-draft',
          user_email: 'nate@example.com',
          user_name: 'Nate Freeman',
          status: 'draft',
          invoice_id: null,
        },
      ],
    }

    renderTab(false)
    await screen.findByTestId('time-entry-e-nate-draft')
    expect(screen.queryByRole('button', { name: 'Create invoice' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Filter by person' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add time' })).toBeInTheDocument()
  })
})

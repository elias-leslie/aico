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
import {
  type InvoicePreviewResult,
  type InvoiceSnapshot,
  type ProjectExpenseView,
  type ProjectTimeResponse,
  type TimeEntryView,
  weekRange,
} from '@/lib/api/time'
import type { ProjectDetail } from '@/lib/projects'
import { ProjectSettingsSheet } from './ProjectSettingsSheet'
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
let expensesState: ProjectExpenseView[]
let invoicesState: InvoiceSnapshot[]
let previewResponse: InvoicePreviewResult
let previewCalls: Record<string, unknown>[]
let postedEntries: Record<string, unknown>[]
let postedExpenses: Record<string, unknown>[]
let patchedEntries: { id: string; body: Record<string, unknown> }[]
let patchedExpenses: { id: string; body: Record<string, unknown> }[]
let deletedExpenses: string[]
let issuedCalls: Record<string, unknown>[]
let patchedSettings: Record<string, unknown>[]

beforeEach(() => {
  expensesState = []
  invoicesState = []
  previewCalls = []
  postedEntries = []
  postedExpenses = []
  patchedEntries = []
  patchedExpenses = []
  deletedExpenses = []
  issuedCalls = []
  patchedSettings = []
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
        path === '/api/time/projects/seeyousunday/expenses' &&
        method === 'GET'
      ) {
        return Response.json({
          project_id: 'seeyousunday',
          recurring_expenses: timeState.billing.recurring_expenses ?? [],
          expenses: expensesState,
        })
      }
      if (
        path === '/api/time/projects/seeyousunday/expenses' &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        postedExpenses.push(body)
        const created: ProjectExpenseView = {
          id: `exp-${postedExpenses.length}`,
          project_id: 'seeyousunday',
          user_email: 'kasadis@example.com',
          user_name: 'Kasadis',
          incurred_on: String(body.incurred_on ?? '2026-12-08'),
          description: String(body.description ?? ''),
          category: typeof body.category === 'string' ? body.category : null,
          amount_cents: Number(body.amount_cents ?? 0),
          billable: body.billable !== false,
          status: 'draft',
          note: String(body.note ?? ''),
          invoice_id: null,
          recurring_template_id: null,
          created_at: '2026-12-08T12:00:00.000Z',
          updated_at: '2026-12-08T12:00:00.000Z',
        }
        expensesState = [...expensesState, created]
        timeState = { ...timeState, expenses: expensesState }
        return Response.json(created)
      }
      if (path.startsWith('/api/time/expenses/') && method === 'PATCH') {
        const id = path.slice('/api/time/expenses/'.length)
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        patchedExpenses.push({ id, body })
        expensesState = expensesState.map((e) =>
          e.id === id ? ({ ...e, ...body } as ProjectExpenseView) : e,
        )
        timeState = { ...timeState, expenses: expensesState }
        return Response.json(
          expensesState.find((e) => e.id === id) ?? { id, ...body },
        )
      }
      if (path.startsWith('/api/time/expenses/') && method === 'DELETE') {
        const id = path.slice('/api/time/expenses/'.length)
        deletedExpenses.push(id)
        expensesState = expensesState.filter((e) => e.id !== id)
        timeState = { ...timeState, expenses: expensesState }
        return Response.json({ deleted: true, id })
      }
      if (
        path === '/api/time/projects/seeyousunday/invoices' &&
        method === 'GET'
      ) {
        return Response.json({
          project_id: 'seeyousunday',
          invoices: invoicesState,
        })
      }
      if (
        path === '/api/time/projects/seeyousunday/invoices/preview' &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        previewCalls.push(body)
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
      if (path === '/api/projects/seeyousunday' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        patchedSettings.push(body)
        return Response.json(PROJECT)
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
  it('uses the frozen client number in invoice history and its dialog', async () => {
    invoicesState = [
      { ...ISSUED_INVOICE, display_number: 'HD-15A3F2-2026-002' },
    ]
    renderTab(true)
    expect(await screen.findByText('HD-15A3F2-2026-002')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'View / Print' }))
    expect(
      await screen.findByRole('dialog', { name: 'Invoice HD-15A3F2-2026-002' }),
    ).toBeVisible()
    expect(screen.queryByText(ISSUED_INVOICE.number)).toBeNull()
  })

  it('only shows an empty invoice history after a successful check', async () => {
    const server = globalThis.fetch
    let failed = true
    vi.stubGlobal(
      'fetch',
      async (url: RequestInfo | URL, options?: RequestInit) => {
        if (failed && String(url).endsWith('/invoices'))
          return new Response('', { status: 503 })
        return server(url, options)
      },
    )
    renderTab()
    expect(screen.getByText('Checking invoices…')).toBeVisible()
    expect(await screen.findByText(/Couldn’t load invoices/)).toBeVisible()
    expect(screen.queryByText(/No invoices issued/)).toBeNull()
    failed = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No invoices issued yet.')).toBeVisible()
  })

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

    expect(
      screen.getByText(
        'Adds 90 billable minutes for 90 minutes of unattended work.',
      ),
    ).toBeVisible()
    // 1-click unattended agent time inclusion
    fireEvent.click(screen.getByRole('button', { name: /Add billable draft/ }))
    await waitFor(() => {
      expect(postedEntries).toContainEqual(
        expect.objectContaining({
          source: 'agent',
          source_ref: 'agent:2026-12-08',
          billable: true,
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
    fireEvent.change(within(form).getByLabelText('Work note'), {
      target: { value: 'Client kickoff call' },
    })
    fireEvent.submit(form)
    await waitFor(() => {
      expect(postedEntries).toContainEqual(
        expect.objectContaining({
          source: 'manual',
          raw_minutes: 40,
          note: 'Client kickoff call',
          use_note_for_review: true,
          source_ref: expect.stringMatching(/^manual:/),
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

    fireEvent.click(screen.getByRole('button', { name: 'Preview invoice' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Preview invoice',
    })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Nate Freeman/,
    )
    expect(
      within(dialog).getByRole('button', { name: 'Issue invoice' }),
    ).toBeDisabled()

    const alert = within(dialog).getByRole('alert')
    expect(alert).toHaveTextContent(
      'Waiting for time records through Dec 13, 2026',
    )
    expect(alert).toHaveTextContent(
      /Nate Freeman (?:can finish syncing after the period ends|to sync before issuing this invoice)/,
    )
    previewResponse.peers[0].synced_at = null
    fireEvent.click(within(alert).getByRole('button', { name: 'Check again' }))
    await within(dialog).findByText(/No sync recorded yet/)
    expect(issuedCalls).toHaveLength(0)
    // Unchecking every contributor keeps Issue disabled instead of silently billing everyone
    fireEvent.click(within(dialog).getByText('Outcome, charges and people'))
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
    await within(dialog).findByText(/Time records checked through/)
    const printBtn = await within(dialog).findByRole('button', {
      name: 'Print / Save PDF',
    })
    expect(issuedCalls).toHaveLength(1)
    fireEvent.click(within(dialog).getByText(/Time records checked through/))
    expect(
      dialog.querySelector('time[datetime="2026-12-14T00:00:00.000Z"]'),
    ).toBeVisible()
    fireEvent.click(printBtn)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('previews only the person selected in Time and clears their summary when changing scope', async () => {
    renderTab()
    await screen.findByTestId('time-entry-e-draft')
    fireEvent.click(screen.getByTitle('nate@example.com'))
    const open = screen.getByRole('button', { name: 'Preview invoice' })
    await waitFor(() => expect(open).toBeEnabled())
    fireEvent.click(open)
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Preview invoice' }),
    )
    await waitFor(() =>
      expect(previewCalls.at(-1)?.people).toEqual(['nate@example.com']),
    )
    fireEvent.click(dialog.getByText('Outcome, charges and people'))
    fireEvent.change(dialog.getByLabelText('Outcome summary'), {
      target: { value: 'Mobile booking.' },
    })
    await waitFor(() =>
      expect(previewCalls.at(-1)?.summary).toBe('Mobile booking.'),
    )
    fireEvent.click(dialog.getByLabelText('Kasadis'))
    await waitFor(() => expect(previewCalls.at(-1)?.summary).toBe(''))
    expect(previewCalls.at(-1)?.people).toBeUndefined()
  })

  it('offers a printable draft even when no approved work or fixed charges exist', async () => {
    const entry = timeState.entries[0]
    const title = 'Signup and forms'
    const description = 'Reviewed the signup process and contact forms.'
    previewResponse = {
      ok: false,
      error: 'work_review',
      detail: 'Review before issuing.',
      draftCount: 1,
      pending: {
        minutes: 45,
        approvedMinutes: 0,
        unconfirmedCount: 1,
        summary: '',
        deliverables: [],
        entries: [
          {
            id: entry.id,
            started_at: entry.started_at,
            ended_at: entry.ended_at,
            minutes: 45,
            approved: false,
            outcomeKey: null,
            state: 'suggested',
            title,
            description,
            groupId: 'signup',
            revision: 'v1',
          },
        ],
      },
      draftInvoice: {
        ...ISSUED_INVOICE,
        total_minutes: 45,
        presentation: {
          summary: '',
          appendix: false,
          deliverables: [
            {
              title,
              description,
              minutes: 45,
              amount_cents: 11250,
              details: [],
            },
          ],
        },
      },
    }
    renderTab()
    await screen.findByTestId('time-entry-e-draft')
    fireEvent.click(screen.getByRole('button', { name: 'Preview invoice' }))
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Preview invoice' }),
    )
    expect(await dialog.findByRole('article')).toHaveTextContent(description)
    expect(dialog.getByRole('button', { name: /Print draft/ })).toBeEnabled()
    expect(dialog.getByRole('button', { name: 'Issue invoice' })).toBeDisabled()
    expect(dialog.queryByText('Review before issuing.')).toBeNull()
  })

  it('prints pending work by default and switches to the approved invoice when leaving drafts off', async () => {
    const print = vi.fn()
    vi.stubGlobal('print', print)
    const batch = Promise.withResolvers<Response>()
    const fetcher = vi.mocked(fetch).getMockImplementation()!
    const work = vi.fn(() => Response.json({ updated: 1 }))
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/suggest-work')) return batch.promise
      if (String(url).endsWith('/work/e-draft')) return work()
      return fetcher(url, init)
    })
    const entry = timeState.entries[0]
    const review = {
      state: 'review' as const,
      title: '',
      description: '',
      evidence: ['Raw subject'],
      reason: '',
      revision: 'original',
      autoEligible: true,
    }
    entry.review = review
    const invoice = {
      ...ISSUED_INVOICE,
      line_items: [{ ...ISSUED_INVOICE.line_items[0], entry_id: 'approved' }],
      presentation: {
        summary: 'Customers can download receipts.',
        appendix: false,
        deliverables: [],
      },
    }
    const row = {
      id: entry.id,
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      minutes: 45,
      approved: false,
      outcomeKey: null,
      state: review.state,
      title: '',
      description: '',
      revision: 'original',
    }
    const pending = {
      minutes: 45,
      approvedMinutes: 0,
      unconfirmedCount: 1,
      summary: '',
      deliverables: [],
      entries: [row],
    }
    previewResponse = {
      ok: true,
      invoice,
      revision: 'first',
      draftCount: 1,
      blockingCount: 0,
      pending,
    }
    renderTab()
    await screen.findByTestId('time-entry-e-draft')
    fireEvent.click(screen.getByRole('button', { name: 'Preview invoice' }))
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Preview invoice' }),
    )
    expect(await dialog.findByText('Individual project work')).toBeVisible()
    const description = 'Guests can change their reservation.'
    const suggestion = {
      ...row,
      state: 'suggested' as const,
      title: 'Bookings',
      description,
      outcomeKey: 'booking',
      revision: 'new',
    }
    entry.review = { ...review, ...suggestion, autoEligible: false }
    previewResponse = {
      ...previewResponse,
      draftInvoice: {
        ...invoice,
        presentation: {
          ...invoice.presentation,
          deliverables: [
            {
              title: 'Bookings',
              description,
              minutes: 45,
              amount_cents: 11250,
              details: [],
            },
          ],
        },
      },
      pending: {
        ...pending,
        summary: description,
        deliverables: [
          { title: 'Bookings', description, minutes: 45, count: 1 },
        ],
        entries: [suggestion],
      },
    }
    batch.resolve(Response.json({ updated: 1 }))
    await dialog.findByText(description, { selector: 'p' })
    const proposal = await dialog.findByRole('region', { name: 'Pending work' })
    expect(proposal).toHaveTextContent(description)
    expect(proposal).not.toHaveTextContent(/Raw subject|Checkout sheet wiring/)
    expect(dialog.getByRole('article')).toHaveTextContent(
      invoice.presentation.summary,
    )
    expect(dialog.getByRole('article')).toHaveTextContent(description)
    fireEvent.click(dialog.getByRole('button', { name: /Print draft/ }))
    expect(print).toHaveBeenCalledOnce()
    expect(issuedCalls).toHaveLength(0)
    expect(dialog.getByRole('button', { name: 'Issue invoice' })).toBeDisabled()
    const leave = dialog.getByLabelText('Leave pending hours off this invoice')
    fireEvent.click(leave)
    expect(dialog.getByRole('article')).not.toHaveTextContent(description)
    expect(dialog.getByRole('button', { name: 'Issue invoice' })).toBeEnabled()
    fireEvent.click(leave)
    fireEvent.click(
      dialog.getByRole('button', { name: 'Edit proposed summary' }),
    )
    expect(dialog.getByLabelText('Proposed outcome summary')).toHaveValue(
      invoice.presentation.summary + ' ' + description,
    )
    expect(
      dialog.getByRole('button', { name: 'Apply to invoice' }),
    ).toBeDisabled()
    fireEvent.click(dialog.getByText(/Review 1 suggestion/))
    expect(await dialog.findByLabelText('Client description')).toHaveValue(
      description,
    )
    const edited = 'Guests can update reservations and download receipts.'
    fireEvent.change(dialog.getByLabelText('Proposed outcome summary'), {
      target: { value: edited },
    })
    const accepted = {
      ...suggestion,
      state: 'ready' as const,
      revision: 'confirmed',
    }
    previewResponse = {
      ...previewResponse,
      pending: {
        ...previewResponse.pending!,
        unconfirmedCount: 0,
        entries: [accepted],
      },
    }
    fireEvent.click(dialog.getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(work).toHaveBeenCalledTimes(1))
    expect(fetch).toHaveBeenCalledWith(
      '/api/time/projects/seeyousunday/work/e-draft',
      expect.objectContaining({
        body: expect.stringContaining('"revision":"new"'),
      }),
    )
    expect(previewCalls.every((call) => call.summary === '')).toBe(true)
    expect(issuedCalls).toHaveLength(0)
    expect(patchedEntries).toHaveLength(0)
    const approve = await dialog.findByRole('button', { name: 'Approve 45m' })
    expect(
      dialog.getByRole('button', { name: 'Apply to invoice' }),
    ).toBeDisabled()
    previewResponse = {
      ok: true,
      revision: 'approved',
      approvedOutcomes: ['booking'],
      invoice: {
        ...invoice,
        line_items: [...invoice.line_items, ...ISSUED_INVOICE.line_items],
        total_minutes: 90,
        presentation: {
          ...invoice.presentation,
          deliverables: [
            {
              title: 'Bookings',
              description,
              minutes: 45,
              amount_cents: 0,
              details: [{ date: '2026-12-08', description, minutes: 45 }],
            },
          ],
        },
      },
    }
    fireEvent.click(approve)
    await waitFor(() =>
      expect(
        dialog.getByRole('button', { name: 'Apply to invoice' }),
      ).toBeEnabled(),
    )
    expect(patchedEntries).toEqual([
      { id: entry.id, body: { status: 'approved', revision: 'confirmed' } },
    ])
    expect(previewCalls.at(-1)?.summary).toBe('')
    fireEvent.click(dialog.getByRole('button', { name: 'Apply to invoice' }))
    await waitFor(() =>
      expect(previewCalls.at(-1)).toMatchObject({
        summary: edited,
        summarySources: ['booking'],
      }),
    )
    expect(issuedCalls).toHaveLength(0)
  })

  it('keeps a printable monthly draft while sync or review is incomplete and submits only the checked revision', async () => {
    const print = vi.fn()
    vi.stubGlobal('print', print)
    previewResponse = {
      ok: true,
      invoice: ISSUED_INVOICE,
      revision: 'first',
      behindPeers: [
        {
          id: 'peer',
          name: 'Alex',
          email: null,
          synced_at: null,
          required_at: '2099-12-31T23:59:59Z',
        },
      ],
    }
    renderTab()
    await screen.findByTestId('time-entry-e-draft')
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview invoice' }),
    )
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Preview invoice' }),
    )
    expect(await dialog.findByText(/Sync is incomplete/)).toBeVisible()
    expect(previewCalls.at(-1)).toMatchObject({
      include_drafts: false,
      appendix: false,
    })
    const issue = dialog.getByRole('button', { name: 'Issue invoice' })
    expect(issue).toBeDisabled()
    fireEvent.click(await dialog.findByRole('button', { name: /Print draft/ }))
    expect(print).toHaveBeenCalledTimes(1)
    expect(issuedCalls).toHaveLength(0)
    previewResponse = {
      ok: true,
      invoice: ISSUED_INVOICE,
      revision: 'second',
      reviewCount: 1,
    }
    fireEvent.click(dialog.getByLabelText('Include work appendix'))
    expect(
      await dialog.findByText(/separate from the printable draft/),
    ).toBeVisible()
    expect(issue).toBeDisabled()
    previewResponse = { ok: true, invoice: ISSUED_INVOICE, revision: 'final' }
    fireEvent.click(dialog.getByText('Outcome, charges and people'))
    fireEvent.change(dialog.getByLabelText('Outcome summary'), {
      target: { value: 'Faster booking on phones.' },
    })
    await waitFor(() => expect(issue).toBeEnabled())
    fireEvent.click(issue)
    await waitFor(() =>
      expect(issuedCalls[0]).toMatchObject({
        revision: 'final',
        appendix: true,
        summary: 'Faster booking on phones.',
      }),
    )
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
    expect(screen.queryByRole('button', { name: 'Preview invoice' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Filter by person' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add time' })).toBeInTheDocument()
  })

  it('displays retainer burn, role, recurring subscriptions, one-off expense CRUD, and invoice overage waiver flow', async () => {
    const expOne: ProjectExpenseView = {
      id: 'exp-domain',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      incurred_on: '2026-12-08',
      description: 'Domain renewal',
      category: 'Infra',
      amount_cents: 1_500,
      billable: true,
      status: 'draft',
      note: 'seeyousunday.com',
      invoice_id: null,
      recurring_template_id: null,
      created_at: '2026-12-08T12:00:00.000Z',
      updated_at: '2026-12-08T12:00:00.000Z',
    }
    expensesState = [expOne]

    timeState = {
      ...timeState,
      billing: {
        ...timeState.billing,
        role: 'Director of Engineering, Security, and Architecture',
        base_rate_cents: 17_500,
        effective_rate_cents: 12_500,
        discounts: [
          {
            id: 'np',
            label: 'Non-profit discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          },
          {
            id: 'ret',
            label: 'Retainer discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          },
        ],
        retainer_cents: 300_000,
        retainer_label: 'Monthly retainer',
        retainer_includes_hours: true,
        retainer_rollover: false,
        overage_rate_cents: 12_500,
        recurring_expenses: [
          {
            id: 'codex',
            description: 'Codex Pro subscription',
            amountCents: 20_000,
            category: 'AI',
            active: true,
          },
          {
            id: 'gemini',
            description: 'Gemini subscription',
            amountCents: 20_000,
            category: 'AI',
            active: true,
          },
        ],
      },
      expenses: expensesState,
      retainer_burn: {
        month: '2026-12',
        period_start: '2026-12-01',
        period_end: '2026-12-31',
        retainer_cents: 300_000,
        retainer_label: 'Monthly retainer',
        includes_hours: true,
        rollover: false,
        base_rate_cents: 17_500,
        effective_rate_cents: 12_500,
        included_minutes: 1440,
        carryover_minutes: 0,
        available_minutes: 1440,
        used_minutes: 1650,
        remaining_minutes: 0,
        expired_minutes: 0,
        overage_minutes: 210,
        overage_rate_cents: 12_500,
        overage_cents: 43_750,
      },
    }

    const richInvoice: InvoiceSnapshot = {
      ...ISSUED_INVOICE,
      role_title: 'Director of Engineering, Security, and Architecture',
      rate_breakdown: {
        role_title: 'Director of Engineering, Security, and Architecture',
        base_rate_cents: 17_500,
        effective_rate_cents: 12_500,
        rate_discounts: [
          { id: 'np', label: 'Non-profit discount', amount_cents: 2_500 },
          { id: 'ret', label: 'Retainer discount', amount_cents: 2_500 },
        ],
      },
      retainer_line: {
        label: 'Monthly retainer',
        amount_cents: 300_000,
        includes_hours: true,
        included_minutes: 1440,
        rollover: false,
        overage_rate_cents: 12_500,
      },
      retainer_summary: {
        label: 'Monthly retainer',
        amount_cents: 300_000,
        includes_hours: true,
        rollover: false,
        included_minutes: 1440,
        carryover_minutes: 0,
        available_minutes: 1440,
        used_minutes: 1650,
        remaining_minutes: 0,
        expired_minutes: 0,
        overage_minutes: 210,
        overage_rate_cents: 12_500,
        overage_cents: 43_750,
        overage_waived: false,
        waived_overage_cents: 0,
      },
      expense_lines: [
        {
          id: 'recurring:codex',
          kind: 'recurring',
          date: null,
          description: 'Codex Pro subscription',
          category: 'AI',
          note: '',
          amount_cents: 20_000,
          expense_id: null,
          recurring_template_id: 'codex',
          user_email: null,
          user_name: null,
        },
        {
          id: 'recurring:gemini',
          kind: 'recurring',
          date: null,
          description: 'Gemini subscription',
          category: 'AI',
          note: '',
          amount_cents: 20_000,
          expense_id: null,
          recurring_template_id: 'gemini',
          user_email: null,
          user_name: null,
        },
      ],
      discount_lines: [],
      retainer_cents: 300_000,
      labor_cents: 43_750,
      expenses_cents: 40_000,
      subtotal_cents: 383_750,
      discount_cents: 0,
      total_cents: 383_750,
    }
    previewResponse = { ok: true, invoice: richInvoice }

    renderTab(true)

    // Summary strip, role title, retainer burn card (overage!), and recurring subscriptions render
    expect(
      await screen.findByText(
        /Director of Engineering, Security, and Architecture/,
      ),
    ).toBeInTheDocument()
    expect(screen.getByTestId('retainer-summary-strip')).toHaveTextContent(
      /\$3,000\.00\/mo monthly retainer.*\$400\.00\/mo subscriptions/,
    )
    expect(screen.getByTestId('retainer-burn-card')).toHaveTextContent(
      /27\.5h \/ 24h · 3\.5h overage @ \$125\.00\/h \(\$437\.50\)/,
    )
    expect(screen.getByTestId('recurring-expenses-list')).toHaveTextContent(
      /Codex Pro subscription.*Gemini subscription/,
    )

    // Add a new one-off expense & approve existing one-off expense
    const expRow = screen.getByTestId('project-expense-exp-domain')
    fireEvent.click(within(expRow).getByRole('button', { name: 'Approve' }))
    await waitFor(() => {
      expect(patchedExpenses).toContainEqual({
        id: 'exp-domain',
        body: { status: 'approved' },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add expense' }))
    const expForm = screen.getByRole('form', { name: 'Add project expense' })
    fireEvent.change(within(expForm).getByLabelText('Description'), {
      target: { value: 'Cloudflare Pro' },
    })
    fireEvent.change(within(expForm).getByLabelText('Amount ($)'), {
      target: { value: '20' },
    })
    fireEvent.submit(expForm)
    await waitFor(() => {
      expect(postedExpenses).toContainEqual(
        expect.objectContaining({
          description: 'Cloudflare Pro',
          amount_cents: 2_000,
        }),
      )
    })

    // Open Preview invoice sheet -> verify Rate Breakdown, Retainer, Subscriptions, and Overage waiver checkbox
    fireEvent.click(screen.getByRole('button', { name: 'Preview invoice' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Preview invoice',
    })
    expect(
      await within(dialog).findByText(
        /Role: Director of Engineering, Security, and Architecture/,
      ),
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/After discounts/)).toBeInTheDocument()

    // Unchecking "Bill overage" displays complimentary notice and requests billOverage: false
    fireEvent.click(within(dialog).getByText('Outcome, charges and people'))
    const overageCheckbox = within(dialog).getByLabelText(/Bill overage/)
    expect(overageCheckbox).toBeChecked()
    fireEvent.click(overageCheckbox)
    expect(
      within(dialog).getByText(/Overage waived — complimentary \(\$0\.00\)/),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(previewCalls.at(-1)).toMatchObject({
        includeRetainer: true,
        billOverage: false,
        recurringExpenseIds: ['codex', 'gemini'],
      })
    })
  })

  it('uses per-refresh terms and hides monthly rollover and subscriptions on prepaid projects', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectSettingsSheet
          project={{
            ...PROJECT,
            billingSummary: {
              client: 'Orchard',
              retainerMode: 'replenishing',
              roundMin: 15,
              idleMin: 5,
              defaultRate: 125,
            },
          }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    )
    const dialog = within(
      screen.getByRole('dialog', { name: 'Project settings' }),
    )
    fireEvent.click(dialog.getByText('Billing details'))
    fireEvent.click(dialog.getByText('Retainer'))
    expect(dialog.getByLabelText('Per refresh ($)')).toBeVisible()
    expect(dialog.getByText('Hours per refresh')).toBeVisible()
    expect(dialog.queryByLabelText(/Roll over unused/)).toBeNull()
    expect(dialog.getByText('Recurring expenses')).not.toBeVisible()
  })

  it('ProjectSettingsSheet edits role, standard rate, discounts with live effective rate, retainer, and recurring subscriptions', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    })
    const onClose = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <ProjectSettingsSheet project={PROJECT} onClose={onClose} />
      </QueryClientProvider>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Project settings' })
    fireEvent.click(within(dialog).getByText('Billing details'))
    expect(dialog).toHaveTextContent('bill as 30 minutes (two blocks)')
    fireEvent.change(within(dialog).getByLabelText(/gap longer/), {
      target: { value: '6' },
    })
    fireEvent.change(within(dialog).getByLabelText(/Round each block/), {
      target: { value: '10' },
    })
    expect(dialog).toHaveTextContent(
      'bill as 20 minutes (one block including the gap)',
    )
    fireEvent.click(within(dialog).getByText('Discounts'))
    fireEvent.click(within(dialog).getByText('Retainer'))
    fireEvent.click(within(dialog).getByText('Recurring expenses'))
    fireEvent.change(within(dialog).getByLabelText('Role / title on project'), {
      target: {
        value: 'Director of Engineering, Security, and Architecture',
      },
    })
    fireEvent.change(within(dialog).getByLabelText('Standard hourly rate'), {
      target: { value: '175' },
    })

    // Add two $25/hr rate discounts -> live effective rate reads $125.00/h
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add discount' }),
    )
    fireEvent.change(within(dialog).getByLabelText('New discount label'), {
      target: { value: 'Non-profit discount' },
    })
    fireEvent.change(within(dialog).getByLabelText('New discount amount'), {
      target: { value: '25' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add discount' }),
    )
    fireEvent.change(within(dialog).getByLabelText('New discount label'), {
      target: { value: 'Retainer discount' },
    })
    fireEvent.change(within(dialog).getByLabelText('New discount amount'), {
      target: { value: '25' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))

    expect(
      within(dialog).getByTestId('effective-rate-readout'),
    ).toHaveTextContent('$125.00/h')

    // Set $3,000 monthly retainer + add $200 Codex Pro subscription
    fireEvent.change(within(dialog).getByLabelText('Monthly retainer'), {
      target: { value: '3000' },
    })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add subscription' }),
    )
    fireEvent.change(
      within(dialog).getByLabelText('New subscription description'),
      { target: { value: 'Codex Pro subscription' } },
    )
    fireEvent.change(within(dialog).getByLabelText('New subscription amount'), {
      target: { value: '200' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(patchedSettings).toHaveLength(1)
    })
    expect(patchedSettings[0]).toMatchObject({
      billing: {
        billingRole: 'Director of Engineering, Security, and Architecture',
        baseRateCents: 17_500,
        retainerCents: 300_000,
        discounts: [
          expect.objectContaining({
            label: 'Non-profit discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          }),
          expect.objectContaining({
            label: 'Retainer discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: true,
          }),
        ],
        recurringExpenses: [
          expect.objectContaining({
            description: 'Codex Pro subscription',
            amountCents: 20_000,
            active: true,
          }),
        ],
      },
    })
  })

  it('preserves explicit $0 free overage in ProjectSettingsSheet when saving unrelated settings (#18)', async () => {
    const zeroOverageProject: ProjectDetail = {
      ...PROJECT,
      settings: {
        ...PROJECT.settings!,
        billing: {
          ...PROJECT.settings!.billing,
          retainerCents: 300_000,
          overageRateCents: 0,
        },
      },
    }
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    })
    render(
      <QueryClientProvider client={client}>
        <ProjectSettingsSheet project={zeroOverageProject} onClose={vi.fn()} />
      </QueryClientProvider>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Project settings' })
    const overageInput = within(dialog).getByLabelText(
      'Overage hourly rate',
    ) as HTMLInputElement
    expect(overageInput.value).toBe('0')

    // Change an unrelated field (Client) and save -> overageRateCents MUST NOT be cleared to null!
    fireEvent.change(within(dialog).getByLabelText('Client'), {
      target: { value: 'Mara Events Updated' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(patchedSettings).toHaveLength(1)
    })
    expect(patchedSettings[0]).toEqual({
      billing: { client: 'Mara Events Updated' },
    })
  })

  it('omits unset overageRateCents when toggling discounts, sends explicit roleTitle: null when cleared, and defaults already-billed monthly retainer/recurring unchecked (#14, #17, #29)', async () => {
    const currentWeek = weekRange(0)
    invoicesState = [
      {
        ...ISSUED_INVOICE,
        id: 'KG-2026-PREV',
        number: 'KG-2026-PREV',
        range_start: `${currentWeek.fromDate}T00:00:00.000Z`,
        range_end: `${currentWeek.toDate}T23:59:59.999Z`,
        retainer_line: {
          label: 'Monthly retainer',
          amount_cents: 300_000,
          includes_hours: true,
        },
        retainer_cents: 300_000,
        expense_lines: [
          {
            id: 'recurring:codex',
            kind: 'recurring',
            date: null,
            description: 'Codex Pro subscription',
            category: 'AI',
            note: '',
            amount_cents: 20_000,
            expense_id: null,
            recurring_template_id: 'codex',
            user_email: null,
            user_name: null,
          },
        ],
      },
    ]

    timeState = {
      ...timeState,
      billing: {
        ...timeState.billing,
        role: 'Director of Engineering',
        base_rate_cents: 12_500,
        effective_rate_cents: 12_500,
        discounts: [
          {
            id: 'd25',
            label: 'Partner discount',
            kind: 'rate_cents',
            amount: 2_500,
            active: false,
          },
        ],
        retainer_cents: 300_000,
        retainer_label: 'Monthly retainer',
        retainer_includes_hours: true,
        overage_rate_cents: null,
        recurring_expenses: [
          {
            id: 'codex',
            description: 'Codex Pro subscription',
            amountCents: 20_000,
            active: true,
          },
          {
            id: 'gemini',
            description: 'Gemini subscription',
            amountCents: 20_000,
            active: true,
          },
        ],
      },
    }

    renderTab(true)
    await screen.findByText(/KG-2026-PREV/)

    fireEvent.click(screen.getByRole('button', { name: 'Preview invoice' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Preview invoice',
    })

    // Already-billed monthly retainer & codex default UNCHECKED; unbilled gemini defaults CHECKED (#14).
    fireEvent.click(within(dialog).getByText('Outcome, charges and people'))
    const retainerCb = within(dialog).getByLabelText(/Monthly retainer/)
    const codexCb = within(dialog).getByLabelText(/Codex Pro subscription/)
    const geminiCb = within(dialog).getByLabelText(/Gemini subscription/)
    expect(retainerCb).not.toBeChecked()
    expect(codexCb).not.toBeChecked()
    expect(geminiCb).toBeChecked()

    // Check retainer + toggle Partner discount -> overageRateCents stays OMITTED so server uses dynamic effective rate (#17).
    fireEvent.click(retainerCb)
    const overageInput = within(dialog).getByLabelText(
      'Invoice overage rate',
    ) as HTMLInputElement
    expect(overageInput.value).toBe('')
    fireEvent.click(within(dialog).getByLabelText(/Partner discount/))

    // Clear prefilled role title -> sends explicit roleTitle: null (#29).
    const roleInput = within(dialog).getByLabelText('Role / title on invoice')
    fireEvent.change(roleInput, { target: { value: '' } })

    await waitFor(() => {
      const last = previewCalls.at(-1)
      expect(last).toBeDefined()
      expect(last?.includeRetainer).toBe(true)
      expect(last?.discountIds).toEqual(['d25'])
      expect('overageRateCents' in (last ?? {})).toBe(false)
      expect(last?.roleTitle).toBeNull()
    })
  })
})

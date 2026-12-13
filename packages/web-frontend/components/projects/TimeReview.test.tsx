import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  BillingCycle,
  InvoiceWorkReview,
  ProjectTimeResponse,
  TimeEntryView,
} from '@/lib/api/time'
import type { ProjectDetail } from '@/lib/projects'
import type { InvoiceSheet } from './InvoiceSheet'
import { ProjectTimeTab } from './ProjectTimeTab'

vi.mock('./InvoiceSheet', () => ({
  InvoiceSheet: ({
    initialStart,
    initialEnd,
    defaultAppendix,
  }: ComponentProps<typeof InvoiceSheet>) => (
    <output>
      {initialStart} to {initialEnd} · {defaultAppendix ? 'with' : 'without'}{' '}
      appendix
    </output>
  ),
}))

const project: ProjectDetail = {
  id: 'orchard',
  name: 'Orchard',
  overview: '',
  now: [],
  next: [],
  later: [],
  places: [],
  problems: [],
  agents: [],
}

const source = 'prior@example.com'
const primary = 'owner@example.com'
const entry: TimeEntryView = {
  id: 'block-1',
  project_id: project.id,
  user_email: source,
  user_name: 'Previous name',
  started_at: '2028-01-01T10:00:00Z',
  ended_at: '2028-01-01T11:00:00Z',
  raw_minutes: 60,
  billable_minutes: 60,
  adjustment_min: 0,
  effective_minutes: 60,
  billable: true,
  status: 'draft',
  source: 'manual',
  source_ref: null,
  sources: [],
  note: 'Keep this note private',
  invoice_id: null,
  rate_cents: 12_500,
  amount_cents: 12_500,
  created_at: '2028-01-01T11:00:00Z',
  updated_at: '2028-01-01T11:00:00Z',
  review: {
    state: 'review',
    title: '',
    description: '',
    reason: 'Check the outcome.',
    evidence: ['Private supporting fact'],
    revision: 'original',
  },
}

function setup(
  {
    workReview,
    ...changes
  }: Partial<ProjectTimeResponse> & {
    workReview?: InvoiceWorkReview
  } = {},
  owner = true,
) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2028-01-01T02:00:00Z'))
  const data: ProjectTimeResponse = {
    project_id: project.id,
    project_name: project.name,
    billing: {
      enabled: true,
      client: 'Market',
      rates: {},
      round_min: 15,
      idle_min: 5,
    },
    range: { from: '2028-01-01', to: '2028-01-31' },
    is_owner: owner,
    current_user: owner
      ? { email: primary, name: 'Alex' }
      : { email: source, name: entry.user_name },
    people: [
      { email: primary, name: 'Alex', role: 'owner', watermark: null },
      {
        email: source,
        name: entry.user_name,
        role: 'collaborator',
        watermark: null,
      },
    ],
    entries: [structuredClone(entry)],
    agent_hours: [],
    totals: {
      billable_minutes: 60,
      draft_minutes: 60,
      approved_minutes: 0,
      invoiced_minutes: 0,
      unattended_agent_minutes: 0,
      billable_cents: 12500,
    },
    watermarks: {},
    ...changes,
  }
  const ranges: Record<string, string>[] = []
  const writes = vi.fn((_path: string, _body: unknown) =>
    Response.json({ updated: 1 }),
  )
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, 'https://example.com')
    if (pathname.endsWith('/invoices/preview') && data.cycle)
      return Response.json({
        ok: true,
        revision: 'draft',
        blockingCount: 0,
        workReview,
        invoice: {
          project_id: project.id,
          project_name: project.name,
          client: { name: data.billing.client },
          currency: 'USD',
          issued_at: data.owner_today,
          presentation: {
            cycle: { ...data.cycle, workStart: '2027-12-07' },
            deliverables: [
              {
                title: 'Directory search',
                description: 'Simplified the filters.',
                minutes: 60,
              },
            ],
          },
          total_minutes: 60,
          retainer_cents: 300000,
          expenses_cents: 40000,
          retainer_summary: {
            available_minutes: 1440,
            remaining_minutes: 1380,
            overage_minutes: 0,
            overage_rate_cents: 12500,
            overage_cents: 0,
          },
        },
      })
    if (options?.body) return writes(pathname, JSON.parse(String(options.body)))
    if (pathname.endsWith('/invoices')) return Response.json({ invoices: [] })
    if (pathname !== '/api/time/projects/orchard')
      throw new Error('Unexpected request')
    ranges.push(Object.fromEntries(searchParams))
    return Response.json(data)
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  })
  render(
    <QueryClientProvider client={client}>
      <ProjectTimeTab
        project={project}
        isOwner={owner}
        onOpenSettings={vi.fn()}
      />
    </QueryClientProvider>,
  )
  return { data, ranges, writes }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const button = (name: string) => screen.getByRole('button', { name })

function setupCycle(
  mail: Partial<BillingCycle['mail']> = {},
  options: { workReview?: InvoiceWorkReview; owner_today?: string } = {},
) {
  const first = '2027-12-12'
  return setup({
    owner_today: '2028-01-01',
    ...options,
    cycle: {
      from: first,
      first,
      to: '2028-01-11',
      next: '2028-01-12',
      nextEnd: '2028-02-11',
      due: '2028-01-26',
      openingPaid: 300000,
      expenseLimit: 40000,
      plan: {
        first,
        openingPaid: 300000,
        expenseLimit: 40000,
        dueDays: 14,
        priorAuthor: source,
        trackingFrom: 1,
      },
      mail: {
        enabled: false,
        sender: null,
        recipient: '',
        log: [],
        overage: { enabled: false, remainingMinutes: 120, requestMinutes: 240 },
        ...mail,
      },
      approval: { extraMinutes: 0, expenseCents: 0 },
    },
  })
}
describe('Reviewing project time', () => {
  it('returns from a partial Google grant to the Gmail setting with an actionable message', async () => {
    window.history.replaceState(null, '', '#mail-missing')
    setupCycle()
    expect(
      await screen.findByText(/Google did not grant permission to send email/),
    ).toBeVisible()
    expect(button('Connect Gmail')).toBeVisible()
    expect(window.location.hash).toBe('')
  })
  it('opens monthly billing on outcomes, keeps private time separate and offers owner-only setup', async () => {
    setupCycle()
    expect(await screen.findByText('Simplified the filters.')).toBeVisible()
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '60')
    expect(screen.getByText(/Dec 7, 2027.*Jan 11, 2028/)).toBeVisible()
    expect(
      screen.queryByText(/before the first retainer|Retainer paid/),
    ).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Private.*Keep this note private/ }),
    ).toBeNull()
    expect(button('Save progress PDF')).toBeEnabled()
    expect(button('Preview invoice')).toBeEnabled()
    fireEvent.click(button('Activity'))
    expect(
      screen.getByRole('button', { name: /Private.*Keep this note private/ }),
    ).toBeVisible()
    expect(screen.queryByText('Simplified the filters.')).toBeNull()
    fireEvent.click(button('Settings'))
    expect(button('Connect Gmail')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Save delivery' })).toBeNull()
  })
  it.each(['pending', 'flagged'] as const)(
    'keeps drafts and private tests available while work is %s',
    async (state) => {
      const reason = 'The session covered a different project.'
      const { writes } = setupCycle(
        { sender: primary, recipient: 'client@example.com' },
        {
          owner_today: '2028-01-12',
          workReview: {
            reviewedMinutes: 45,
            pendingMinutes: state === 'pending' ? 15 : 0,
            flaggedMinutes: state === 'flagged' ? 15 : 0,
            flags:
              state === 'flagged'
                ? [
                    {
                      id: entry.id,
                      started_at: entry.started_at,
                      minutes: 15,
                      reason,
                    },
                  ]
                : [],
          },
        },
      )
      expect(
        await screen.findByText(/AI reviewed descriptions for 0h 45m/),
      ).toBeVisible()
      expect(screen.getByText(new RegExp('0h 15m ' + state))).toBeVisible()
      if (state === 'flagged') {
        expect(screen.getByText(reason)).not.toBeVisible()
        fireEvent.click(screen.getByText(/Flagged entries/))
        expect(screen.getByText(reason)).toBeVisible()
        expect(
          screen.getByText(reason).closest('details')?.querySelector('time'),
        ).toHaveAttribute('datetime', entry.started_at)
      }
      expect(button('Save draft progress PDF')).toBeEnabled()
      expect(screen.queryByText('Request approval by email')).toBeNull()
      fireEvent.click(button('Preview invoice'))
      const draft = screen.getByRole('article', { name: 'Draft invoice' })
      expect(within(draft).queryByText(reason)).toBeNull()
      expect(button('Issue invoice')).toBeDisabled()
      expect(button('Download draft')).toBeEnabled()
      fireEvent.click(button('Send test to ' + primary))
      expect(
        await screen.findByText('Test sent to ' + primary + '.'),
      ).toBeVisible()
      expect(writes).toHaveBeenCalledWith(
        '/api/time/projects/orchard/document',
        expect.objectContaining({ kind: 'draft', test: true }),
      )
    },
  )
  it('makes client actions available after the review without an approval step', async () => {
    setupCycle(
      { sender: primary, recipient: 'client@example.com' },
      {
        owner_today: '2028-01-12',
        workReview: {
          reviewedMinutes: 60,
          pendingMinutes: 0,
          flaggedMinutes: 0,
          flags: [],
        },
      },
    )
    expect(
      await screen.findByText(/AI reviewed descriptions for 1h 00m/),
    ).toBeVisible()
    expect(button('Save progress PDF')).toBeEnabled()
    expect(screen.getByText('Request approval by email')).toBeInTheDocument()
    fireEvent.click(button('Preview invoice'))
    expect(button('Issue invoice')).toBeEnabled()
  })
  it('separates an emailed proposal from a recorded dollar approval and preserves a verbal note', async () => {
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
      approver: 'alex@example.com',
    })
    await screen.findByText('Simplified the filters.')
    fireEvent.click(screen.getByText(/Client approvals/))
    fireEvent.click(screen.getByText('Request approval by email'))
    fireEvent.change(
      screen.getByLabelText('Total extra labor to request ($)'),
      { target: { value: '1000' } },
    )
    fireEvent.click(button('Send $1,000.00 request'))
    expect(writes).toHaveBeenCalledWith(
      '/api/time/projects/orchard/requests',
      expect.objectContaining({ cents: 100000, revision: 'draft' }),
    )
    expect(writes).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByLabelText('Private note or email link'), {
      target: { value: 'Agreed by phone' },
    })
    fireEvent.change(screen.getByLabelText('Approved extra labor ($)'), {
      target: { value: '500' },
    })
    fireEvent.click(button('Record approval'))
    expect(await screen.findByText('Approval recorded.')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/spending',
      expect.objectContaining({
        scope: 'period',
        note: 'Agreed by phone',
        extraCents: 50000,
        expenseCents: 40000,
      }),
    )
  })
  it('tests a request privately before saving recipients and a start date, independently of invoices', async () => {
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
      enabled: true,
    })
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Settings'))
    const recipients = screen.getByRole('textbox', {
      name: /Billing recipients/,
    })
    expect(recipients).toHaveValue('client@example.com')
    const to = 'client@example.com\naccounts@example.com'
    fireEvent.change(recipients, { target: { value: to } })
    fireEvent.click(screen.getByLabelText('Email invoices when I issue them'))
    fireEvent.click(screen.getByLabelText('Ask for extra hours automatically'))
    expect(screen.getByText(/Up to \$500.00 at \$125.00/)).toBeVisible()
    const threshold = screen.getByLabelText('Hours left when Aico asks')
    fireEvent.change(threshold, { target: { value: '23' } })
    expect(screen.getByText(/The threshold has been reached/)).toBeVisible()
    fireEvent.click(screen.getByLabelText(/Start next period on Jan 12, 2028/))
    expect(screen.queryByText(/The threshold has been reached/)).toBeNull()
    fireEvent.change(threshold, { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('Extra hours to request'), {
      target: { value: '3.25' },
    })
    expect(screen.getByText(/Up to \$406.25/)).toBeVisible()
    fireEvent.click(button('Send test request to ' + primary))
    expect(
      await screen.findByText('Test sent to ' + primary + '.'),
    ).toBeVisible()
    expect(writes.mock.calls).toEqual([
      [
        '/api/time/projects/orchard/document',
        {
          monthly: true,
          range_start: '2027-12-12',
          range_end: '2028-01-11',
          revision: 'draft',
          kind: 'request',
          requestMinutes: 195,
          test: true,
        },
      ],
    ])
    fireEvent.click(button('Save delivery'))
    expect(await screen.findByText('Delivery updated.')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/delivery',
      {
        to,
        enabled: false,
        overage: {
          enabled: true,
          remainingMinutes: 90,
          requestMinutes: 195,
          startFrom: '2028-01-12',
        },
      },
    )
  })
  it('distinguishes a request from approval and shows unconfirmed delivery', async () => {
    setupCycle({
      sender: primary,
      recipient: 'client@example.com, accounts@example.com',
      overage: { enabled: true, remainingMinutes: 120, requestMinutes: 240 },
      log: [
        {
          id: 'request:2027-12-12',
          to: 'client@example.com',
          status: 'unconfirmed',
          at: 1,
        },
      ],
    })
    expect(
      await screen.findByText(/Request delivery unconfirmed/),
    ).toBeVisible()
    expect(screen.queryByText(/Aico will request/)).toBeNull()
    fireEvent.click(button('Settings'))
    expect(
      screen.getByRole('textbox', { name: /Billing recipients/ }),
    ).toHaveValue('client@example.com\naccounts@example.com')
    expect(screen.getByText(/won’t send another request/)).toBeVisible()
  })
  it('starts with the UTC month, applies the project week and keeps an explicit range for invoicing', async () => {
    const { ranges } = setup({
      preferences: { period: 'week', appendix: true, aliases: {} },
    })
    await waitFor(() =>
      expect(ranges).toEqual([
        { from: '2028-01-01', to: '2028-01-31', cycle: '0' },
        { from: '2027-12-27', to: '2028-01-02', cycle: '0' },
      ]),
    )
    expect(button('Week')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button('Previous week'))
    await waitFor(() =>
      expect(ranges.at(-1)).toEqual({
        from: '2027-12-20',
        to: '2027-12-26',
        cycle: '-1',
      }),
    )
    fireEvent.click(button('Month'))
    fireEvent.click(button('Next month'))
    await waitFor(() => expect(button('Preview invoice')).toBeEnabled())
    expect(ranges.at(-1)).toEqual({
      from: '2028-02-01',
      to: '2028-02-29',
      cycle: '1',
    })
    fireEvent.click(button('Preview invoice'))
    expect(
      screen.getByText('2028-02-01 to 2028-02-29 · with appendix'),
    ).toBeVisible()
  })

  it('separates billable time by status and adds only the requested day as a draft', async () => {
    const { writes, data } = setup({
      preferences: {
        period: 'month',
        appendix: false,
        aliases: { [source]: primary },
      },
      agent_incomplete: true,
      agent_hours: [
        {
          project_id: project.id,
          user_email: source,
          day: '2028-01-01',
          raw_minutes: 68,
          unattended_minutes: 68,
          rounded_minutes: 75,
          started_at: '2028-01-01T04:00:00Z',
          ended_at: '2028-01-01T05:08:00Z',
          session_count: 1,
          session_ids: ['internal-id'],
          included: false,
          entry_id: null,
          projected: {
            remaining_minutes: 0,
            overage_minutes: 15,
            overage_cents: 3125,
          },
        },
      ],
      totals: {
        billable_minutes: 570,
        draft_minutes: 60,
        approved_minutes: 480,
        invoiced_minutes: 30,
        unattended_agent_minutes: 68,
        billable_cents: 118750,
      },
    })
    const totals = await screen.findByLabelText('Billable time')
    expect(totals).toHaveTextContent(
      /Draft\s*1h 00m.*Approved\s*8h 00m.*Invoiced\s*0h 30m/,
    )
    expect(screen.getByText(/Agent time is incomplete/)).toBeVisible()
    expect(screen.getByText(/With this draft/)).toHaveTextContent(
      '0h 00m remaining · 0h 15m overage ($31.25)',
    )
    expect(writes).not.toHaveBeenCalled()
    data.agent_hours[0].included = true
    fireEvent.click(button('Add billable draft'))
    expect(await screen.findByText('Included')).toBeVisible()
    expect(screen.queryByText(/With this draft/)).toBeNull()
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/entries',
      {
        source: 'agent',
        source_ref: 'agent:2028-01-01',
        status: 'draft',
        billable: true,
        user_email: source,
        raw_minutes: 68,
        started_at: '2028-01-01T04:00:00Z',
        ended_at: '2028-01-01T05:08:00Z',
      },
    )
  })

  it('shows incomplete agent time without claiming a zero and retries the selected period', async () => {
    const { data } = setup({ agent_incomplete: true })
    expect(await screen.findByText(/Agent time is incomplete/)).toBeVisible()
    expect(screen.queryByText(/No unattended/)).toBeNull()
    data.agent_incomplete = false
    fireEvent.click(button('Retry'))
    expect(
      await screen.findByText(/No unattended agent time this month/),
    ).toBeVisible()
  })

  it('saves display aliases with project defaults and preserves the original person filter', async () => {
    const { data, writes, ranges } = setup()
    const defaults = await screen.findByText('Project defaults & aliases')
    expect(defaults.closest('details')).not.toHaveAttribute('open')
    fireEvent.click(defaults)
    fireEvent.change(screen.getByLabelText('Default period'), {
      target: { value: 'week' },
    })
    fireEvent.click(screen.getByLabelText('Include the appendix by default'))
    fireEvent.change(screen.getByLabelText(`Group ${source} with`), {
      target: { value: primary },
    })
    data.preferences = {
      period: 'week',
      appendix: true,
      aliases: { [source]: primary },
    }
    fireEvent.click(button('Save defaults'))
    expect(await screen.findByText('Defaults saved.')).toBeVisible()
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/invoice-preferences',
      data.preferences,
    )
    fireEvent.click(screen.getByTitle(source))
    await waitFor(() => expect(ranges.at(-1)?.person).toBe(source))
    fireEvent.click(await screen.findByText(/Client descriptions/))
    expect(
      screen.getByText('Needs review').closest('summary'),
    ).toHaveTextContent('Alex')
    expect(screen.getByText(/Suggestions cover everyone/)).toBeVisible()
  })

  it('only suggests for the saved week after discovering the project period', async () => {
    const { writes } = setup({
      preferences: { period: 'week', appendix: false, aliases: {} },
      entries: [{ ...entry, review: { ...entry.review!, autoEligible: true } }],
    })
    await waitFor(() =>
      expect(writes).toHaveBeenCalledExactlyOnceWith(
        '/api/time/projects/orchard/suggest-work',
        { from: '2027-12-27', to: '2028-01-02', automatic: true },
      ),
    )
  })

  it('opens with a visible client review and requests eligible descriptions once despite refetch', async () => {
    const { writes } = setup({
      entries: [{ ...entry, review: { ...entry.review!, autoEligible: true } }],
    })
    const row = within(await screen.findByTestId('time-entry-block-1'))
    const review = row.getByRole('button', {
      name: 'Client work · Needs review',
    })
    expect(review).toBeVisible()
    expect(review).not.toHaveTextContent(entry.note)
    await waitFor(() =>
      expect(writes).toHaveBeenCalledExactlyOnceWith(
        '/api/time/projects/orchard/suggest-work',
        { from: '2028-01-01', to: '2028-01-31', automatic: true },
      ),
    )
    fireEvent.click(review)
    expect(await screen.findByLabelText('Client description')).toBeVisible()
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('suggests for the range, keeps notes and evidence private, and accepts, edits, excludes and reopens a description', async () => {
    const { data, writes } = setup({
      entries: [
        structuredClone(entry),
        { ...entry, id: 'locked', invoice_id: 'first' },
        { ...entry, id: 'internal', billable: false },
      ],
    })
    const panel = await screen.findByText(/Client descriptions/)
    expect(panel.closest('details')).not.toHaveAttribute('open')
    expect(panel).toHaveTextContent('1 to review')
    fireEvent.click(panel)
    const review = data.entries[0].review!
    Object.assign(review, {
      state: 'suggested',
      title: 'Shopping list',
      description: 'Made lists easier to share.',
      revision: 'suggestion',
    })
    fireEvent.click(button('Suggest descriptions'))
    fireEvent.click(await screen.findByText('Suggested'))
    expect(await screen.findByLabelText('Client description')).toHaveValue(
      review.description,
    )
    expect(writes).toHaveBeenCalledWith(
      '/api/time/projects/orchard/suggest-work',
      { from: '2028-01-01', to: '2028-01-31' },
    )
    fireEvent.click(screen.getByText('Private evidence'))
    expect(screen.getByText('Private supporting fact')).toBeVisible()
    const path = '/api/time/projects/orchard/work/block-1'
    const first = {
      title: review.title,
      description: review.description,
      revision: 'suggestion',
    }
    Object.assign(review, { state: 'ready', revision: 'accepted' })
    fireEvent.click(button('Accept'))
    expect(await screen.findByText('Ready')).toBeVisible()
    expect(
      within(screen.getByTestId('time-entry-block-1')).getByRole('button', {
        name: /Client work · Ready/,
      }),
    ).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(path, { ...first, state: 'ready' })
    const description = 'Families can now share lists.'
    fireEvent.change(screen.getByLabelText('Client description'), {
      target: { value: description },
    })
    Object.assign(review, { revision: 'edited', description })
    fireEvent.click(button('Save as ready'))
    await waitFor(() =>
      expect(writes).toHaveBeenLastCalledWith(path, {
        ...first,
        description,
        state: 'ready',
        revision: 'accepted',
      }),
    )
    await waitFor(() => expect(button('Exclude')).toBeEnabled())
    Object.assign(review, {
      state: 'excluded',
      revision: 'excluded',
      title: '',
      description: '',
    })
    fireEvent.click(button('Exclude'))
    expect(await screen.findByText('Excluded')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(path, {
      ...first,
      description,
      state: 'excluded',
      revision: 'edited',
    })
    fireEvent.click(button('Reopen'))
    await waitFor(() =>
      expect(writes).toHaveBeenLastCalledWith(path, {
        title: '',
        description: '',
        state: 'review',
        revision: 'excluded',
      }),
    )
    expect(JSON.stringify(writes.mock.calls)).not.toMatch(
      /Keep this note private|Private supporting fact/,
    )
  })

  it('keeps manual edits on a revision conflict and lets the owner load the updated description', async () => {
    const { data, writes } = setup()
    fireEvent.click(await screen.findByText(/Client descriptions/))
    fireEvent.click(screen.getByText('Needs review'))
    fireEvent.change(await screen.findByLabelText('Deliverable title'), {
      target: { value: 'Checkout' },
    })
    fireEvent.change(screen.getByLabelText('Client description'), {
      target: { value: 'Simplified ordering.' },
    })
    Object.assign(data.entries[0].review!, {
      description: 'A newer outcome.',
      revision: 'newer',
    })
    writes.mockReturnValueOnce(
      Response.json({ detail: 'This work changed.' }, { status: 409 }),
    )
    fireEvent.click(button('Save as ready'))
    expect(await screen.findByText(/while you were editing/)).toBeVisible()
    expect(screen.getByLabelText('Client description')).toHaveValue(
      'Simplified ordering.',
    )
    expect(button('Save as ready')).toBeDisabled()
    fireEvent.click(button('Discard edits and load latest'))
    expect(screen.getByLabelText('Client description')).toHaveValue(
      'A newer outcome.',
    )
  })

  it('keeps private note editing available without exposing owner controls to collaborators', async () => {
    const { writes } = setup({}, false)
    const row = within(await screen.findByTestId('time-entry-block-1'))
    expect(
      screen.queryByText(
        /Client descriptions|Project defaults|Private evidence|Client work|Owner billing|Billing profile|Client setup/,
      ),
    ).toBeNull()
    fireEvent.click(
      row.getByRole('button', { name: /Private.*Keep this note private/ }),
    )
    const note = row.getByLabelText('Private time entry note')
    fireEvent.change(note, { target: { value: 'New private note' } })
    fireEvent.blur(note)
    await waitFor(() =>
      expect(writes).toHaveBeenCalledExactlyOnceWith(
        '/api/time/entries/block-1',
        { note: 'New private note' },
      ),
    )
  })
})

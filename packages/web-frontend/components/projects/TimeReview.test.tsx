import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type {
  BillingCycle,
  BillingMailDraft,
  InvoiceSnapshot,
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

type Presentation = NonNullable<InvoiceSnapshot['presentation']>
interface Preview {
  gift?: NonNullable<InvoiceSnapshot['retainer_summary']>['gift']
  minutes?: number
  issuedBreakdown?: InvoiceSnapshot['workBreakdown']
  outcomes?: Presentation['outcomes']
  update?: Presentation['update']
  narrative?: Presentation['narrative']
}

function setup(
  {
    workReview,
    periods,
    preview,
    ...changes
  }: Partial<ProjectTimeResponse> & {
    workReview?: InvoiceWorkReview
    preview?: Preview
    periods?: Record<string, Pick<BillingCycle, 'from' | 'to' | 'next'>>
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
      ...(changes.cycle?.mode === 'replenishing' && {
        retainer_cents: 300000,
        effective_rate_cents: 12500,
      }),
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
  let cycle = data.cycle
  let revision = 'draft'
  const writes = vi.fn((path: string, body: unknown) => {
    if (path.endsWith('/clean-note'))
      return Response.json({
        note: 'Researched development options and advised the team.',
      })
    if (path.endsWith('/reconcile') || path.endsWith('/gift'))
      revision += '-resolved'
    if (path.endsWith('/mail-draft')) {
      const { draft, action, estimate } = body as {
        draft?: BillingMailDraft
        action: string
        estimate?: boolean
      }
      return Response.json({
        subject: 'Progress update',
        message:
          action === 'refine'
            ? 'A revised email.'
            : (draft?.message ?? 'Our first email.'),
        note: draft?.note ?? '',
        requestMinutes: draft?.requestMinutes ?? 0,
        version: action + '-version',
        revision,
        link: !!data.cycle?.mail.approver,
        reviewed: true,
        warnings: action === 'review' ? ['Check the estimate.'] : [],
        conversation:
          action === 'discuss'
            ? [
                {
                  role: 'assistant',
                  text: estimate
                    ? 'Compare eight hours or two hours per month.'
                    : 'Plan for three months.',
                },
              ]
            : [],
      })
    }
    if (path.endsWith('/requests')) return Response.json({ status: 'sent' })
    return Response.json({ updated: 1 })
  })
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, 'https://example.com')
    const issued =
      !options?.body &&
      pathname.endsWith('/invoices') &&
      preview?.issuedBreakdown
    if ((pathname.endsWith('/invoices/preview') || issued) && cycle) {
      const worked = preview?.minutes ?? 60
      const result = {
        ok: true,
        revision,
        blockingCount: 0,
        workReview,
        invoice: {
          project_id: project.id,
          project_name: project.name,
          client: { name: data.billing.client },
          currency: 'USD',
          issued_at: data.owner_today,
          presentation: {
            outcomes: preview?.outcomes,
            update: preview?.update,
            narrative: preview?.narrative,
            cycle: { ...cycle, workStart: '2027-12-07' },
            deliverables: [
              {
                title: 'Directory search',
                description: 'Simplified the filters.',
                minutes: 60,
              },
            ],
          },
          total_minutes: worked,
          retainer_cents: cycle.mode === 'replenishing' ? 0 : 300000,
          expenses_cents: 40000,
          retainer_summary: {
            gift: preview?.gift,
            ...(cycle.mode === 'replenishing' && {
              prepaid: {
                purchased_minutes: 2880,
                consumed_minutes: 1500,
                paid_cents: 600000,
                received_cents: 300000,
              },
              used_minutes: worked,
              included_minutes: 1440,
            }),
            available_minutes: 1440,
            remaining_minutes: 1440 - worked + (preview?.gift?.minutes ?? 0),
            overage_minutes: 0,
            overage_rate_cents: 12500,
            overage_cents: 0,
          },
        },
      }
      return Response.json(
        issued
          ? {
              invoices: [
                { ...result.invoice, id: 'issued', workBreakdown: issued },
              ],
            }
          : result,
      )
    }
    if (options?.body) return writes(pathname, JSON.parse(String(options.body)))
    if (pathname.endsWith('/invoices')) return Response.json({ invoices: [] })
    if (pathname !== '/api/time/projects/orchard')
      throw new Error('Unexpected request')
    ranges.push(Object.fromEntries(searchParams))
    const dates = periods?.[searchParams.get('cycle') ?? '']
    cycle = data.cycle && dates ? { ...data.cycle, ...dates } : data.cycle
    return Response.json({ ...data, cycle })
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
  return { data, ranges, writes, client }
}

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const button = (name: string) => screen.getByRole('button', { name })

function setupCycle(
  mail: Partial<BillingCycle['mail']> = {},
  options: {
    mode?: BillingCycle['mode']
    refresh?: BillingCycle['refresh']
    gift?: BillingCycle['gift']
    workReview?: InvoiceWorkReview
    preview?: Preview
    entries?: TimeEntryView[]
    owner_today?: string
    periods?: Record<string, Pick<BillingCycle, 'from' | 'to' | 'next'>>
  } = {},
) {
  const first = '2027-12-12'
  const { mode, refresh, gift, ...changes } = options
  return setup({
    owner_today: '2028-01-01',
    ...changes,
    cycle: {
      mode,
      refresh,
      gift,
      from: first,
      first,
      to: '2028-01-11',
      next: '2028-01-12',
      nextEnd: '2028-02-11',
      due: '2028-01-26',
      openingPaid: 300000,
      expenseLimit: 40000,
      plan: {
        mode,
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
  const refresh = { id: 'refresh-id', cents: 300000, minutes: 1440, at: 1 }
  const refreshMail = {
    sender: primary,
    recipient: 'client@example.com',
    approver: 'client@example.com',
    overage: { enabled: true, remainingMinutes: 120, requestMinutes: 0 },
  }
  it('keeps the private hour breakdown with a reviewed narrative and filters evidence by delivered update', async () => {
    const outcome = {
      title: 'Checkout',
      description: 'Tested card payments.',
      minutes: 60,
    }
    const { writes } = setupCycle(
      {},
      {
        mode: 'replenishing',
        preview: {
          outcomes: [outcome],
          update: {
            since: '2027-12-23',
            minutes: 15,
            work: [
              { ...outcome, description: 'Checked refunds.', minutes: 15 },
            ],
          },
          narrative: {
            progress: ['Entire period progress.'],
            invoice: ['Entire period statement.'],
          },
        },
        workReview: {
          pendingMinutes: 15,
          reviewedMinutes: 45,
          flaggedMinutes: 0,
          flags: [],
          breakdown: [
            {
              id: entry.id,
              title: outcome.title,
              minutes: 45,
              recentMinutes: 0,
              pending: false,
            },
            {
              id: 'later',
              title: outcome.title,
              minutes: 15,
              recentMinutes: 15,
              pending: true,
            },
          ],
        },
        entries: [
          entry,
          {
            ...entry,
            id: 'later',
            review: { ...entry.review!, evidence: ['Later evidence'] },
          },
        ],
      },
    )
    fireEvent.click(await screen.findByText('Checkout'))
    expect(screen.getByText('Tested card payments.')).toBeVisible()
    fireEvent.click(screen.getByText(/· 45m$/))
    expect(screen.getByText('Private supporting fact')).toBeVisible()
    fireEvent.click(button('Since last update'))
    expect(screen.getByText('Checked refunds.')).toBeVisible()
    expect(screen.queryByText('Private supporting fact')).toBeNull()
    fireEvent.click(screen.getByText(/· 15m · Pending/))
    expect(screen.getByText('Later evidence')).toBeVisible()
    fireEvent.click(button('This period'))
    expect(screen.getByText('Tested card payments.')).toBeVisible()
    expect(writes).not.toHaveBeenCalled()
  })
  it('keeps evidence private on an issued statement with merged outcomes and a partial update', async () => {
    const outcome = {
      title: 'Directory launch',
      description: 'Launched the directory.',
      minutes: 60,
    }
    const { writes } = setupCycle(
      {},
      {
        mode: 'replenishing',
        preview: {
          issuedBreakdown: [
            {
              id: entry.id,
              title: outcome.title,
              minutes: 60,
              recentMinutes: 15,
              pending: false,
            },
          ],
          outcomes: [outcome],
          update: {
            since: '2027-12-25',
            minutes: 15,
            work: [{ ...outcome, minutes: 15 }],
          },
        },
      },
    )
    expect(await screen.findByText('Statement issued')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Gift time' })).toBeNull()
    fireEvent.click(screen.getByText(outcome.title))
    fireEvent.click(screen.getByText(/· 1h$/))
    expect(screen.getByText('Private supporting fact')).toBeVisible()
    expect(screen.getByText('Total worked')).toBeVisible()
    fireEvent.click(button('Since last update'))
    expect(
      screen.getByText('Work since last update').parentElement,
    ).toHaveTextContent('15m')
    expect(screen.queryByText('Total worked')).toBeNull()
    fireEvent.click(button('View statement'))
    const client = screen.getByRole('article')
    expect(client).toHaveTextContent('Launched the directory.')
    expect(client).not.toHaveTextContent(
      /Private supporting fact|Keep this note private|15m/,
    )
    expect(writes).not.toHaveBeenCalled()
  })
  it('shows the chosen gift beside the applied time after work decreases', async () => {
    const { writes } = setupCycle(
      {},
      {
        mode: 'replenishing',
        gift: { minutes: 120, label: 'Thanks' },
        preview: {
          minutes: 45,
          gift: {
            minutes: 45,
            label: 'Thanks',
            value_cents: 9375,
            before_overage_minutes: 0,
          },
        },
      },
    )
    expect(
      await screen.findByText('Thanks · 45m of 2h applied · $93.75'),
    ).toBeVisible()
    expect(
      screen.getByText(/remaining 1h 15m will cover any new work/),
    ).toBeVisible()
    fireEvent.click(button('Edit gift'))
    expect(screen.getByText('24h → 24h')).toBeVisible()
    expect(button('Save gift')).toBeDisabled()
    fireEvent.click(button('Remove 75 minutes'))
    fireEvent.click(button('Save gift'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/gift',
      {
        revision: 'draft',
        range_start: '2027-12-12',
        minutes: 45,
        label: 'Thanks',
      },
    )
  })
  it('allows removing the full gift when no time remains on the draft', async () => {
    const { writes } = setupCycle(
      {},
      {
        mode: 'replenishing',
        gift: { minutes: 90, label: 'Thank you' },
        preview: { minutes: 0 },
      },
    )
    expect(
      await screen.findByText('Thank you · 0h of 1h 30m applied · $0.00'),
    ).toBeVisible()
    fireEvent.click(button('Edit gift'))
    expect(button('Save gift')).toBeDisabled()
    fireEvent.click(button('Clear'))
    fireEvent.click(button('Remove gift'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/gift',
      {
        revision: 'draft',
        range_start: '2027-12-12',
        minutes: 0,
        label: '',
      },
    )
  })
  it('moves a gift saved under an earlier rounding rule to a valid step', async () => {
    const gift = { minutes: 25, label: 'Welcome' }
    const { writes } = setupCycle(
      {},
      {
        mode: 'replenishing',
        gift,
        preview: {
          gift: { ...gift, value_cents: 5208, before_overage_minutes: 0 },
        },
      },
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Edit gift' }))
    expect(button('Save gift')).toBeDisabled()
    fireEvent.click(button('Add 5 minutes'))
    fireEvent.click(button('Save gift'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/gift',
      {
        revision: 'draft',
        range_start: '2027-12-12',
        minutes: 30,
        label: 'Welcome',
      },
    )
  })
  it('saves one gift against the reviewed period in billing increments', async () => {
    const { writes } = setupCycle({}, { mode: 'replenishing' })
    fireEvent.click(await screen.findByRole('button', { name: 'Gift time' }))
    expect(button('Save gift')).toBeDisabled()
    fireEvent.click(button('Add 15 minutes'))
    fireEvent.click(button('Add 15 minutes'))
    fireEvent.change(screen.getByLabelText('Statement label (optional)'), {
      target: { value: 'Thank you' },
    })
    expect(screen.getByText('$62.50')).toBeVisible()
    expect(screen.getByText('23h → 23h 30m')).toBeVisible()
    expect(writes).not.toHaveBeenCalled()
    fireEvent.click(button('Save gift'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/gift',
      {
        revision: 'draft',
        range_start: '2027-12-12',
        minutes: 30,
        label: 'Thank you',
      },
    )
  })
  it('shows previously covered extra time when removing a gift, and refuses a stale edit', async () => {
    const { writes, client } = setupCycle(
      {},
      {
        mode: 'replenishing',
        preview: {
          gift: {
            minutes: 60,
            before_overage_minutes: 30,
            label: 'Thank you',
            value_cents: 12500,
          },
        },
      },
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Edit gift' }))
    fireEvent.click(button('Clear'))
    expect(screen.getByText('30m')).toBeVisible()
    expect(screen.getByText('24h → 23h 30m')).toBeVisible()
    await act(async () => {
      client.setQueriesData<{ revision: string }>(
        { queryKey: ['time', 'monthly'] },
        (prior) => prior && { ...prior, revision: 'changed' },
      )
    })
    expect(await screen.findByText(/draft changed.*reopen/)).toBeVisible()
    expect(button('Remove gift')).toBeDisabled()
    expect(writes).not.toHaveBeenCalled()
    fireEvent.click(button('Cancel'))
    fireEvent.click(button('Edit gift'))
    fireEvent.click(button('Clear'))
    fireEvent.click(button('Remove gift'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/gift',
      {
        revision: 'changed',
        range_start: '2027-12-12',
        minutes: 0,
        label: '',
      },
    )
  })
  it('keeps monthly as the default and lets the owner switch to refresh as needed', async () => {
    const { writes } = setupCycle()
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    fireEvent.click(screen.getByText('Agreement and payment terms'))
    const mode = screen.getByLabelText('Retainer type')
    expect(mode).toHaveValue('monthly')
    expect(screen.queryByLabelText(/Show Aico workspace usage/)).toBeNull()
    fireEvent.change(mode, { target: { value: 'replenishing' } })
    expect(screen.getByText(/never renews the retainer/)).toBeVisible()
    const included = screen.getByLabelText(/Show Aico workspace usage/)
    expect(included).not.toBeChecked()
    fireEvent.click(included)
    expect(writes).not.toHaveBeenCalled()
    fireEvent.click(button('Save agreement'))
    expect(writes).toHaveBeenCalledWith(
      '/api/time/projects/orchard/agreement',
      expect.objectContaining({
        mode: 'replenishing',
        includeWorkspace: true,
        openingPaid: 300000,
        first: '2027-12-12',
      }),
    )
  })
  it('offers one fixed refresh at any balance and keeps the low-balance draft threshold separate', async () => {
    const { writes } = setupCycle(
      {
        ...refreshMail,
        log: [
          {
            id: 'request:2027-12-12',
            status: 'sent',
            to: refreshMail.recipient,
            at: 1,
            request: { id: 'old', requestedCents: 50000 },
          },
        ],
      },
      { mode: 'replenishing', refresh: { ...refresh, status: 'received' } },
    )
    const progress = await screen.findByRole('progressbar')
    expect(progress).toHaveAttribute('value', '1500')
    expect(progress).toHaveAttribute('max', '2880')
    expect(screen.getByText('Payment received')).toBeVisible()
    expect(screen.getByText(/23h 00m remaining/)).toBeVisible()
    expect(screen.getByText(/Approved limits/)).toBeVisible()
    expect(button('Preview statement')).toBeVisible()
    expect(screen.queryByText('Record payment')).toBeNull()
    fireEvent.click(button('Statements'))
    expect(screen.getByText('No statements issued yet.')).toBeVisible()
    fireEvent.click(button('Settings'))
    expect(
      screen.getByLabelText('Prepare a refresh request in Needs you'),
    ).toBeChecked()
    expect(
      screen.getByLabelText('Hours left when Aico prepares the draft'),
    ).toHaveValue(2)
    fireEvent.click(button('Overview'))
    fireEvent.click(button('Review refresh'))
    expect(
      await screen.findByRole('link', { name: 'Preview approval page' }),
    ).toHaveAttribute('href', '/approve-hours?project=orchard&id=test-300000')
    expect(screen.getByText(/Orchard.*\$3,000.00 for 24h/)).toBeVisible()
    expect(
      screen.queryByText(
        /Client chooses the limit|replaces the previous approval link/,
      ),
    ).toBeNull()
    expect(writes).toHaveBeenCalledTimes(1)
    fireEvent.click(button('Approve & send'))
    await waitFor(() =>
      expect(writes).toHaveBeenCalledWith(
        '/api/time/projects/orchard/requests',
        expect.objectContaining({ approveSend: true }),
      ),
    )
    expect(writes.mock.calls.at(-1)?.[1]).not.toHaveProperty('replace')
  })
  it.each(['approved', 'requested', 'unconfirmed'] as const)(
    'opens a %s request without crediting time or allowing a duplicate',
    async (status) => {
      window.history.replaceState(
        null,
        '',
        '/?id=orchard&billingFrom=2027-11-12#billing-refresh',
      )
      let balanceMounted = false
      const focus = (event: FocusEvent) => {
        if ((event.target as HTMLElement)?.id === 'billing-refresh')
          balanceMounted = !!document.querySelector(
            'progress,[role="progressbar"]',
          )
      }
      document.addEventListener('focusin', focus)
      onTestFinished(() => document.removeEventListener('focusin', focus))
      const { writes } = setupCycle(refreshMail, {
        mode: 'replenishing',
        refresh: { ...refresh, status },
      })
      await screen.findByRole('progressbar')
      expect(document.getElementById('billing-refresh')).toHaveFocus()
      expect(balanceMounted).toBe(true)
      expect(screen.queryByText('Review refresh')).toBeNull()
      fireEvent.click(button('Record payment'))
      expect(writes).not.toHaveBeenCalled()
      fireEvent.click(button('Cancel'))
      expect(writes).not.toHaveBeenCalled()
      fireEvent.click(button('Record payment'))
      fireEvent.click(button('Confirm payment received'))
      expect(writes).toHaveBeenCalledExactlyOnceWith(
        '/api/time/projects/orchard/refresh-receipt',
        { id: refresh.id, received: true },
      )
      expect(await screen.findByText('Payment received')).toBeVisible()
      expect(screen.queryByText('Confirm payment received')).toBeNull()
    },
  )
  it('allows closing a request without recording any payment', async () => {
    const { writes } = setupCycle(refreshMail, {
      mode: 'replenishing',
      refresh: { ...refresh, status: 'requested' },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Withdraw request' }),
    )
    expect(writes).not.toHaveBeenCalled()
    fireEvent.click(button('Confirm withdrawal'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/refresh-receipt',
      { id: refresh.id, received: false },
    )
    expect(await screen.findByText('Request withdrawn')).toBeVisible()
  })
  it('records an earlier refresh payment in the owner’s time zone', async () => {
    const { writes } = setupCycle(refreshMail, {
      mode: 'replenishing',
      refresh: { ...refresh, status: 'approved' },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Record payment' }),
    )
    fireEvent.change(
      screen.getByLabelText('When payment was received (your time zone)'),
      {
        target: { value: '2027-11-15T09:30' },
      },
    )
    fireEvent.click(button('Confirm payment received'))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/refresh-receipt',
      { id: refresh.id, received: true, paidAtLocal: '2027-11-15T09:30' },
    )
  })
  it('uses the recorded date range for flagged and reconciled totals matched by entry', async () => {
    const row = {
      started_at: entry.started_at,
      minutes: 30,
      reason: 'Review the first total.',
    }
    setupCycle(
      {},
      {
        entries: [
          {
            ...entry,
            id: 'approved',
            work_range: { from: '2027-12-20', to: '2027-12-24' },
          },
          {
            ...entry,
            id: 'flagged',
            work_range: { from: '2027-12-26', to: '2027-12-31' },
          },
        ],
        workReview: {
          reviewedMinutes: 30,
          flaggedMinutes: 30,
          pendingMinutes: 0,
          flags: [{ ...row, id: 'flagged' }],
          reconciled: [
            { ...row, id: 'approved', action: 'include', reason: 'Confirmed.' },
          ],
        },
      },
    )
    fireEvent.click(await screen.findByText(/Flagged entries/))
    expect(screen.getByText('Dec 26–31, 2027 · 30m')).toBeVisible()
    fireEvent.click(screen.getByText(/Time decisions/))
    expect(screen.getByText('Dec 20–24, 2027 · 30m approved')).toBeVisible()
  })

  it('shows the dates and total together when reviewing client descriptions', async () => {
    setup({
      entries: [
        { ...entry, work_range: { from: '2027-12-27', to: '2028-01-01' } },
      ],
    })
    fireEvent.click(await screen.findByText(/Client descriptions/))
    expect(
      screen.getByText('Needs review').closest('summary'),
    ).toHaveTextContent('Dec 27, 2027–Jan 1, 2028 · 1h 00m')
  })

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
      fireEvent.click(button('Request more hours'))
      expect(
        await screen.findByRole('button', { name: 'Approve & send' }),
      ).toBeDisabled()
      expect(button('Estimate hours')).toBeEnabled()
      expect(screen.getByText(/Sending is on hold/)).toBeVisible()
      fireEvent.click(button('Close draft'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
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
  it('reviews time in the draft, downloads the provisional summary and keeps local edits when hours change', async () => {
    const flag = {
      id: entry.id,
      started_at: entry.started_at,
      minutes: 60,
      reason: 'The session mixed project updates and setup.',
      suggestion: 'Count the time spent checking the rollout.',
      evidence: ['Checked the production launch.'],
      canInclude: true,
    }
    const workReview: InvoiceWorkReview = {
      reviewedMinutes: 0,
      pendingMinutes: 0,
      flaggedMinutes: 60,
      flags: [flag],
    }
    window.history.replaceState(null, '', '#billing-request')
    const { writes } = setupCycle(
      { sender: primary, recipient: 'client@example.com' },
      { workReview },
    )
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText(flag.reason)).toBeVisible()
    expect(dialog.getByText(flag.suggestion)).toBeVisible()
    expect(dialog.getByText(/Sending is on hold for 1h 00m/)).toBeVisible()
    expect(
      dialog.getByText(flag.reason).parentElement?.querySelector('time'),
    ).toHaveAttribute('datetime', flag.started_at)
    fireEvent.click(dialog.getByText(/Flagged entries/))
    expect(dialog.getByText(flag.reason)).not.toBeVisible()
    fireEvent.click(button('Review time'))
    fireEvent.click(dialog.getByText('View activity'))
    expect(dialog.getByText(flag.evidence[0])).toBeVisible()
    expect(dialog.getByText(entry.note)).toBeVisible()
    expect(button('Approve & send')).toBeDisabled()
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = () => 'blob:summary'
        static revokeObjectURL = () => {}
      },
    )
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {})
    fireEvent.click(button('Download work summary PDF'))
    await dialog.findByText('PDF prepared.')
    expect(download).toHaveBeenCalledOnce()
    download.mockRestore()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/document',
      expect.objectContaining({
        kind: 'progress',
        test: false,
        revision: 'draft',
      }),
    )
    fireEvent.change(dialog.getByLabelText('Email'), {
      target: { value: 'Can we plan the next sprint?' },
    })
    fireEvent.click(button('Adjust or add note'))
    const minutes = dialog.getByLabelText('Billable minutes')
    for (const value of ['0', '16', '75']) {
      fireEvent.change(minutes, { target: { value } })
      expect(button('Approve')).toBeDisabled()
    }
    fireEvent.change(minutes, { target: { value: '45' } })
    fireEvent.change(dialog.getByLabelText('Private note (optional)'), {
      target: { value: '  Rollout check  ' },
    })
    Object.assign(workReview, {
      flags: [],
      flaggedMinutes: 0,
      pendingMinutes: 45,
      reconciled: [
        {
          ...flag,
          minutes: 45,
          recordedMinutes: 60,
          action: 'include',
          reason: 'Rollout check',
        },
      ],
    })
    fireEvent.click(button('Approve 45m with note'))
    await dialog.findByText(/review 0h 45m of work/)
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      {
        range_start: '2027-12-12',
        range_end: '2028-01-11',
        monthly: true,
        revision: 'draft',
        entries: [
          {
            id: entry.id,
            action: 'include',
            minutes: 45,
            reason: 'Rollout check',
          },
        ],
      },
    )
    expect(dialog.getByText('Rollout check')).not.toBeVisible()
    fireEvent.click(dialog.getByText(/Time decisions/))
    expect(dialog.getByText(/45m of 1h 00m approved/)).toBeVisible()
    expect(button('Review edits')).toBeDisabled()
    fireEvent.click(button('Refresh draft'))
    await waitFor(() => expect(button('Review edits')).toBeEnabled())
    expect(dialog.getByLabelText('Email')).toHaveValue(
      'Can we plan the next sprint?',
    )
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({ action: 'open', revision: 'draft-resolved' }),
    )
    expect(writes).toHaveBeenCalledTimes(4)
  })
  it.each([true, false])(
    'resolves the full entry from Overview when inclusion is allowed = %s and supports undo only for manual decisions',
    async (canInclude) => {
      const flag = {
        id: entry.id,
        started_at: entry.started_at,
        minutes: 60,
        reason: 'Check the project assignment.',
        canInclude,
      }
      const workReview: InvoiceWorkReview = {
        reviewedMinutes: 0,
        pendingMinutes: 0,
        flaggedMinutes: 60,
        flags: [flag],
      }
      const { writes } = setupCycle({}, { workReview })
      fireEvent.click(await screen.findByText(/Flagged entries/))
      const action = canInclude ? 'include' : 'omit'
      if (!canInclude) {
        expect(
          screen.queryByRole('button', { name: /Approve 1h|Adjust/ }),
        ).toBeNull()
      }
      Object.assign(workReview, {
        flags: [],
        flaggedMinutes: 0,
        reviewedMinutes: canInclude ? 60 : 0,
        reconciled: [
          { ...flag, action, reason: 'Owner decision' },
          {
            ...flag,
            id: 'second',
            action: 'covered',
            reason: 'Same work in another session.',
          },
        ],
      })
      fireEvent.click(button(canInclude ? 'Approve 1h 00m' : 'Leave off bill'))
      fireEvent.click(await screen.findByText(/Time decisions/))
      expect(screen.getByText('Same work in another session.')).toBeVisible()
      expect(writes).toHaveBeenLastCalledWith(
        '/api/time/projects/orchard/reconcile',
        expect.objectContaining({ entries: [{ id: flag.id, action }] }),
      )
      fireEvent.click(button('Preview invoice'))
      const draft = screen.getByRole('article', { name: 'Draft invoice' })
      expect(
        within(draft).queryByText(/Owner decision|another session/),
      ).toBeNull()
      Object.assign(workReview, {
        flags: [flag],
        flaggedMinutes: 60,
        reconciled: [],
      })
      fireEvent.click(button('Undo'))
      await screen.findByText(/Flagged entries/)
      expect(writes).toHaveBeenLastCalledWith(
        '/api/time/projects/orchard/reconcile',
        expect.objectContaining({
          revision: 'draft-resolved',
          entries: [{ id: entry.id, action: 'reopen' }],
        }),
      )
      expect(writes).toHaveBeenCalledTimes(2)
    },
  )
  it.each(['single', 'selected', 'all'] as const)(
    'keeps legacy omissions and partial suggestions out of %s recommendations',
    async (mode) => {
      window.history.replaceState(null, '', '#billing-request')
      const flags: InvoiceWorkReview['flags'] = [15, 45, 30].map(
        (minutes, i) => ({
          id: 'entry-' + i,
          started_at: '2027-12-1' + (i + 3) + 'T09:00:00Z',
          minutes,
          reason: 'Please check these hours.',
          suggestion: [
            'Checked backups.',
            'Part of this session was unrelated.',
            'Setup for another project.',
          ][i],
          recommendation:
            i === 2
              ? { action: 'omit', minutes: 0 }
              : { action: 'include', minutes: i === 0 ? 15 : 30 },
        }),
      )
      const workReview: InvoiceWorkReview = {
        flags,
        reviewedMinutes: 0,
        flaggedMinutes: 90,
        pendingMinutes: 0,
      }
      const { writes } = setupCycle({}, { workReview })
      const dialog = within(await screen.findByRole('dialog'))
      expect(
        await dialog.findByText(
          '1 of 3 entries · 15m to bill · 2 still need review',
        ),
      ).toBeVisible()
      expect(dialog.getByText('Recommended · Bill 15m')).toBeVisible()
      expect(dialog.queryByText(/Recommended · .*off bill/)).toBeNull()
      expect(
        dialog.getByText('Part of this session was unrelated.'),
      ).toBeVisible()
      expect(writes).toHaveBeenCalledTimes(1)
      const full = { id: 'entry-0', action: 'include' }
      let apply: HTMLElement
      if (mode === 'selected') {
        fireEvent.click(dialog.getByLabelText('Select all entries'))
        fireEvent.click(dialog.getAllByRole('checkbox')[2])
        expect(
          dialog.getByText(
            /1 of 2 selected · 15m to bill · 1 still needs review/,
          ),
        ).toBeVisible()
        apply = button('Accept selected recommendations')
      } else if (mode === 'single') {
        const row = within(
          dialog.getByText('Part of this session was unrelated.')
            .parentElement!,
        )
        expect(row.getByRole('button', { name: 'Approve 45m' })).toBeEnabled()
        fireEvent.click(row.getByRole('button', { name: 'Adjust or add note' }))
        expect(
          dialog.queryByRole('button', { name: 'Accept all recommendations' }),
        ).toBeNull()
        fireEvent.click(row.getByRole('button', { name: 'Cancel adjustment' }))
        expect(
          row.queryByRole('button', { name: 'Accept recommendation' }),
        ).toBeNull()
        apply = dialog.getByRole('button', { name: 'Accept recommendation' })
      } else apply = button('Accept all recommendations')
      const expected = [full]
      const remaining = flags.filter(
        (f) => !expected.some((e) => e.id === f.id),
      )
      Object.assign(workReview, {
        flags: remaining,
        flaggedMinutes: remaining.reduce((sum, f) => sum + f.minutes, 0),
        pendingMinutes: 15,
      })
      fireEvent.click(apply)
      await waitFor(() =>
        expect(dialog.queryByText('Recommended · Bill 15m')).toBeNull(),
      )
      expect(dialog.getByText('Setup for another project.')).toBeVisible()
      expect(
        dialog.getByText('Part of this session was unrelated.'),
      ).toBeVisible()
      expect(writes).toHaveBeenLastCalledWith(
        '/api/time/projects/orchard/reconcile',
        expect.objectContaining({ revision: 'draft', entries: expected }),
      )
      expect(writes).toHaveBeenCalledTimes(2)
      expect(button('Approve & send')).toBeDisabled()
    },
  )
  it('lets the owner restore automatically excluded time and undo that decision', async () => {
    const inactive = {
      id: entry.id,
      started_at: entry.started_at,
      minutes: 15,
      recordedMinutes: 15,
      reason: 'No interaction was recorded.',
      action: 'inactive' as const,
    }
    const workReview: InvoiceWorkReview = {
      flags: [],
      reviewedMinutes: 0,
      flaggedMinutes: 0,
      pendingMinutes: 0,
      reconciled: [inactive],
    }
    const { writes } = setupCycle({}, { workReview })
    expect(await screen.findByText(inactive.reason)).not.toBeVisible()
    fireEvent.click(screen.getByText(/Time decisions/))
    expect(screen.getByText(/15m automatically left off bill/)).toBeVisible()
    workReview.reconciled = [
      { ...inactive, action: 'include', reason: 'Confirmed as project work.' },
    ]
    fireEvent.click(button('Restore'))
    await screen.findByText('Confirmed as project work.')
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        entries: [{ id: entry.id, action: 'include' }],
      }),
    )
    workReview.reconciled = [inactive]
    fireEvent.click(button('Undo'))
    expect(await screen.findByRole('button', { name: 'Restore' })).toBeEnabled()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        revision: 'draft-resolved',
        entries: [{ id: entry.id, action: 'reopen' }],
      }),
    )
    expect(writes).toHaveBeenCalledTimes(2)
  })
  it('opens a dated time review and applies an accepted suggestion to only the selected entries', async () => {
    window.history.replaceState(
      null,
      '',
      '/projects?id=orchard&tab=time&billingFrom=2027-12-12#billing-review',
    )
    const flags = [0, 1, 2].map((n) => ({
      id: 'item-' + n,
      started_at: '2027-12-1' + (n + 2) + 'T16:00:00Z',
      minutes: 30,
      reason: 'Check the time spent on research.',
      canInclude: n !== 2,
    }))
    const { writes } = setupCycle(
      {},
      {
        workReview: {
          flags,
          pendingMinutes: 0,
          flaggedMinutes: 90,
          reviewedMinutes: 0,
        },
      },
    )
    const heading = await screen.findByText(/Flagged entries/)
    expect(heading).toHaveFocus()
    expect(heading.closest('details')).toHaveAttribute('open')
    expect(window.location.search).toBe('?id=orchard&tab=time')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes).not.toHaveBeenCalled()
    const area = within(heading.closest('details')!)
    fireEvent.click(
      area.getAllByRole('button', { name: 'Adjust or add note' })[0],
    )
    expect(area.queryByRole('checkbox')).toBeNull()
    fireEvent.click(area.getByRole('button', { name: 'Cancel adjustment' }))
    fireEvent.click(area.getByLabelText('Select all entries'))
    expect(area.getByText(/3 selected/)).toBeVisible()
    expect(area.queryByRole('button', { name: /Approve selected/ })).toBeNull()
    fireEvent.click(area.getAllByRole('checkbox').at(-1)!)
    expect(area.getByText(/2 selected/)).toBeVisible()
    const note = area.getByLabelText('Shared work note (optional)')
    fireEvent.change(note, { target: { value: 'research + consulting' } })
    fireEvent.click(area.getByRole('button', { name: 'Clean up with AI' }))
    const suggestion = 'Researched development options and advised the team.'
    expect(await area.findByText(suggestion)).toBeVisible()
    expect(note).toHaveValue('research + consulting')
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/clean-note',
      { note: 'research + consulting' },
    )
    fireEvent.click(area.getByRole('button', { name: 'Discard' }))
    expect(note).toHaveValue('research + consulting')
    expect(area.queryByText(suggestion)).toBeNull()
    fireEvent.click(area.getByRole('button', { name: 'Clean up with AI' }))
    fireEvent.click(await area.findByRole('button', { name: 'Use suggestion' }))
    expect(note).toHaveValue(suggestion)
    expect(writes).toHaveBeenCalledTimes(2)
    fireEvent.click(
      area.getByRole('button', { name: /Approve 1h 00m with one note/ }),
    )
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        revision: 'draft',
        entries: [
          { id: 'item-0', action: 'include', reason: suggestion },
          { id: 'item-1', action: 'include', reason: suggestion },
        ],
      }),
    )
    await waitFor(() => expect(area.queryByText(/2 selected/)).toBeNull())
  })
  it('approves all remaining time with one private description, preserves it after individual undo and supports a note on the last flag', async () => {
    const flags: InvoiceWorkReview['flags'] = [15, 30].map((minutes, i) => ({
      id: 'entry-' + i,
      started_at: '2027-12-1' + (i + 3) + 'T09:00:00Z',
      minutes,
      reason: 'Check the client assignment.',
      recommendation: { action: 'omit', minutes: 0 },
    }))
    const workReview: InvoiceWorkReview = {
      flags,
      pendingMinutes: 0,
      reviewedMinutes: 0,
      flaggedMinutes: 45,
    }
    const { writes } = setupCycle({}, { workReview })
    fireEvent.click(await screen.findByText(/Flagged entries/))
    fireEvent.click(screen.getByLabelText('Select all entries'))
    expect(
      screen.queryByRole('button', { name: 'Accept selected recommendations' }),
    ).toBeNull()
    const reason = 'Consulting and project planning outside Aico.'
    fireEvent.change(screen.getByLabelText('Shared work note (optional)'), {
      target: { value: reason },
    })
    expect(screen.getByText(/one description for all the time/)).toBeVisible()
    expect(
      screen.queryByRole('button', {
        name: /Accept selected recommendations|Leave selected off bill/,
      }),
    ).toBeNull()
    const rows = flags.map((flag) => ({
      ...flag,
      reason,
      action: 'include' as const,
      group: 'shared-work',
    }))
    Object.assign(workReview, {
      flags: [],
      flaggedMinutes: 0,
      reviewedMinutes: 45,
      reconciled: rows,
    })
    fireEvent.click(button('Approve 45m with one note'))
    fireEvent.click(await screen.findByText(/Time decisions/))
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        entries: flags.map(({ id }) => ({ id, action: 'include', reason })),
      }),
    )
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.getByText(/45m approved together/)).toBeVisible()
    fireEvent.click(screen.getByText('View 2 entries'))
    Object.assign(workReview, {
      flags: [flags[1]],
      flaggedMinutes: 30,
      reviewedMinutes: 15,
      reconciled: [rows[0]],
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[1])
    fireEvent.click(await screen.findByText(/Flagged entries/))
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        entries: [{ id: 'entry-1', action: 'reopen' }],
      }),
    )
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.queryByText('View 2 entries')).toBeNull()
    fireEvent.click(button('Adjust or add note'))
    fireEvent.change(screen.getByLabelText('Private note (optional)'), {
      target: { value: 'Project call' },
    })
    fireEvent.click(button('Approve 30m with note'))
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/reconcile',
      expect.objectContaining({
        entries: [{ id: 'entry-1', action: 'include', reason: 'Project call' }],
      }),
    )
    expect(writes).toHaveBeenCalledTimes(3)
  })
  it('keeps time review and the PDF available if the AI email could not open', async () => {
    const flag = {
      id: entry.id,
      started_at: entry.started_at,
      minutes: 60,
      reason: 'Check the client assignment.',
    }
    const { writes } = setupCycle(
      {},
      {
        workReview: {
          flags: [flag],
          flaggedMinutes: 60,
          pendingMinutes: 0,
          reviewedMinutes: 0,
        },
      },
    )
    await screen.findByText('Simplified the filters.')
    writes.mockImplementationOnce(() =>
      Response.json({ detail: 'Email review unavailable.' }, { status: 503 }),
    )
    fireEvent.click(button('Request more hours'))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('Email review unavailable.')).toBeVisible()
    expect(dialog.getByText(flag.reason)).toBeVisible()
    expect(button('Download work summary PDF')).toBeEnabled()
    writes.mockImplementationOnce(() =>
      Response.json({ detail: 'This entry changed.' }, { status: 409 }),
    )
    fireEvent.click(button('Leave off bill'))
    expect(await dialog.findByText('This entry changed.')).toBeVisible()
    expect(button('Approve 1h 00m')).toBeEnabled()
    expect(writes).toHaveBeenCalledTimes(2)
  })
  it('keeps a private draft note intact on cleanup failure or a later edit', async () => {
    window.history.replaceState(null, '', '#billing-request')
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
    })
    const note = await screen.findByLabelText('Private note for AI (optional)')
    fireEvent.change(note, { target: { value: 'We need more pilot testing.' } })
    writes.mockImplementationOnce(() =>
      Response.json({ detail: 'AI unavailable.' }, { status: 503 }),
    )
    fireEvent.click(button('Clean up with AI'))
    expect(await screen.findByText('AI unavailable.')).toBeVisible()
    expect(note).toHaveValue('We need more pilot testing.')
    fireEvent.click(button('Clean up with AI'))
    fireEvent.change(note, { target: { value: 'Preserve my newer note.' } })
    await waitFor(() => expect(button('Clean up with AI')).toBeEnabled())
    expect(screen.queryByRole('button', { name: 'Use suggestion' })).toBeNull()
    expect(note).toHaveValue('Preserve my newer note.')
    expect(screen.getByLabelText('Email')).toHaveValue('Our first email.')
    expect(writes).toHaveBeenCalledTimes(3)
  })
  it('keeps issue-only billing available when delivery is turned off', async () => {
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
    expect(button('Request more hours')).toBeEnabled()
    fireEvent.click(button('Preview invoice'))
    expect(button('Issue invoice')).toBeEnabled()
  })
  it('shows the draft while the client summary still needs review after all hours are reviewed', async () => {
    const { writes } = setupCycle(
      { sender: primary, recipient: 'client@example.com' },
      {
        workReview: {
          reviewedMinutes: 60,
          pendingMinutes: 0,
          flaggedMinutes: 0,
          narrativePending: true,
          flags: [],
        },
      },
    )
    expect(
      await screen.findByText(/Client summary awaiting AI review/),
    ).toBeVisible()
    expect(writes).not.toHaveBeenCalled()
    fireEvent.click(button('Review work'))
    await waitFor(() =>
      expect(writes).toHaveBeenCalledWith(
        '/api/time/projects/orchard/suggest-work',
        {
          from: '2027-12-12',
          to: '2028-01-11',
        },
      ),
    )
    expect(await screen.findByText('Work review finished.')).toBeVisible()
    fireEvent.click(button('Request more hours'))
    expect(
      await screen.findByRole('button', { name: 'Approve & send' }),
    ).toBeDisabled()
    expect(screen.getByText(/review the client summary/)).toBeVisible()
    expect(button('Send test to ' + primary)).toBeEnabled()
  })
  it('separates an emailed proposal from a recorded dollar approval and preserves a verbal note', async () => {
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
      approver: 'alex@example.com',
    })
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Request more hours'))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByLabelText('Subject')).toHaveValue(
      'Progress update',
    )
    fireEvent.click(within(dialog).getByText(/Client chooses the limit/))
    fireEvent.change(
      screen.getByLabelText(/Suggested hours on approval page/),
      { target: { value: '8' } },
    )
    expect(screen.queryByRole('button', { name: 'Approve & send' })).toBeNull()
    fireEvent.click(button('Review edits'))
    expect(await screen.findByText('Check the estimate.')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'review',
        draft: expect.objectContaining({ requestMinutes: 480 }),
      }),
    )
    fireEvent.click(button('Approve & send'))
    expect(await screen.findByText(/Request sent to client/)).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/requests',
      expect.objectContaining({
        draftVersion: 'review-version',
        approveSend: true,
        revision: 'draft',
      }),
    )
    fireEvent.click(screen.getByText(/Client approvals/))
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
  it('prepares one draft at a chosen threshold without automatic sending or a fixed limit', async () => {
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
    fireEvent.click(
      screen.getByLabelText('Review and email invoices when I issue them'),
    )
    fireEvent.click(
      screen.getByLabelText('Prepare an extra hours request in Needs you'),
    )
    expect(screen.queryByLabelText('Extra hours to request')).toBeNull()
    const threshold = screen.getByLabelText(
      'Hours left when Aico prepares the draft',
    )
    fireEvent.change(threshold, { target: { value: '23' } })
    expect(
      screen.getByText(/Nothing is sent until you approve it/),
    ).toBeVisible()
    fireEvent.click(screen.getByLabelText(/Start next period on Jan 12, 2028/))
    expect(screen.queryByText(/The threshold has been reached/)).toBeNull()
    fireEvent.change(threshold, { target: { value: '1.5' } })
    expect(writes).not.toHaveBeenCalled()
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
          requestMinutes: 0,
          startFrom: '2028-01-12',
        },
      },
    )
  })
  it('allows drafting before Gmail setup and directs the owner to settings', async () => {
    setupCycle()
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Request more hours'))
    expect(
      await screen.findByRole('button', { name: 'Approve & send' }),
    ).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Send test to/ })).toBeNull()
    expect(button('Save draft')).toBeEnabled()
    fireEvent.click(button('Open email settings'))
    expect(
      await screen.findByRole('button', { name: 'Connect Gmail' }),
    ).toBeVisible()
  })
  it('can skip a scheduled request without losing the ability to reopen it manually', async () => {
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
      overage: { enabled: true, remainingMinutes: 240, requestMinutes: 0 },
    })
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Request more hours'))
    fireEvent.click(
      await screen.findByRole('button', { name: 'Skip this period' }),
    )
    await screen.findByText(/Skipped this period/)
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({ action: 'dismiss' }),
    )
    expect(button('Request more hours')).toBeEnabled()
    expect(
      writes.mock.calls.every(([path]) => path.endsWith('/mail-draft')),
    ).toBe(true)
  })
  it('keeps edits on a revision conflict and requires fresh review before sending', async () => {
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
    })
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Request more hours'))
    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'The pilot is ready for review.' },
    })
    writes.mockImplementationOnce(() =>
      Response.json({ detail: 'The draft changed.' }, { status: 409 }),
    )
    fireEvent.click(button('Review edits'))
    await screen.findByText('The draft changed.')
    expect(button('Review edits')).toBeDisabled()
    await waitFor(() => expect(button('Refresh draft')).toBeEnabled())
    fireEvent.click(button('Refresh draft'))
    await screen.findByText(
      'Billing updated. Check your edits against the new work summary.',
    )
    expect(screen.getByLabelText('Email')).toHaveValue(
      'The pilot is ready for review.',
    )
    expect(button('Review edits')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Approve & send' })).toBeNull()
    fireEvent.click(button('Close draft'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'save',
        draft: expect.objectContaining({
          message: 'The pilot is ready for review.',
        }),
      }),
    )
    expect(
      writes.mock.calls.every(([path]) => path.endsWith('/mail-draft')),
    ).toBe(true)
  })
  it('opens the prior invoice from Needs you and keeps it unsent', async () => {
    window.history.replaceState(null, '', '#billing-invoice-previous')
    const { writes, ranges } = setupCycle(
      { sender: primary, recipient: 'client@example.com', enabled: true },
      { owner_today: '2028-01-12' },
    )
    expect(
      await screen.findByRole('button', { name: 'Issue & send invoice' }),
    ).toBeEnabled()
    expect(window.location.hash).toBe('')
    expect(ranges.at(-1)).toEqual(expect.objectContaining({ cycle: '-1' }))
    expect(writes).toHaveBeenCalledTimes(1)
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'open',
        kind: 'invoice',
      }),
    )
  })
  it('opens the exact closed invoice from a dated reminder across two renewals', async () => {
    window.history.replaceState(
      null,
      '',
      '/projects?id=orchard&tab=time&billingFrom=2027-12-12#billing-invoice-previous',
    )
    const { writes, ranges } = setupCycle(
      { sender: primary, recipient: 'client@example.com', enabled: true },
      {
        owner_today: '2028-02-15',
        periods: {
          '0': { from: '2028-02-12', to: '2028-03-11', next: '2028-03-12' },
        },
      },
    )
    expect(
      await screen.findByRole('button', { name: 'Issue & send invoice' }),
    ).toBeEnabled()
    expect(ranges.map((range) => range.cycle)).toEqual(['0', '-2'])
    expect(window.location.search).toBe('?id=orchard&tab=time')
    expect(window.location.hash).toBe('')
    expect(writes).toHaveBeenCalledTimes(1)
    expect(writes).toHaveBeenCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'open',
        kind: 'invoice',
        range_start: '2027-12-12',
        range_end: '2028-01-11',
      }),
    )
  })
  it.each([
    ['2027-12-12', 'billing-request', /request has expired/],
    [
      '2027-12-13',
      'billing-invoice-previous',
      /doesn’t match a billing period/,
    ],
    ['2028-02-31', 'billing-request', /doesn’t match a billing period/],
    ['2028-03-12', 'billing-request', /doesn’t match a billing period/],
  ] as const)(
    'rejects a stale or mismatched period %s for %s without creating a draft',
    async (from, hash, message) => {
      window.history.replaceState(
        null,
        '',
        '/projects?id=orchard&tab=time&billingFrom=' + from + '#' + hash,
      )
      const { writes } = setupCycle(
        {},
        {
          owner_today: '2028-02-15',
          periods: {
            '0': { from: '2028-02-12', to: '2028-03-11', next: '2028-03-12' },
          },
        },
      )
      expect(await screen.findByText(message)).toBeVisible()
      expect(window.location.search).toBe('?id=orchard&tab=time')
      expect(window.location.hash).toBe('')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(writes).not.toHaveBeenCalled()
    },
  )
  it('keeps unsaved email edits visible across a failed background refresh and recovery', async () => {
    window.history.replaceState(
      null,
      '',
      '/projects?id=orchard&tab=time&billingFrom=2027-12-12#billing-request',
    )
    const { client, writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
    })
    fireEvent.change(await screen.findByLabelText('Email'), {
      target: { value: 'Please check the pilot.' },
    })
    const fetch = globalThis.fetch
    vi.stubGlobal('fetch', async () =>
      Response.json({
        ok: false,
        error: 'work_review',
        detail: 'Check the work summary.',
      }),
    )
    await act(async () => {
      await client.refetchQueries({ queryKey: ['time', 'monthly'] })
    })
    await screen.findByText(/Couldn’t update billing/)
    expect(screen.getByLabelText('Email')).toHaveValue(
      'Please check the pilot.',
    )
    expect(button('Review edits')).toBeDisabled()
    vi.stubGlobal('fetch', fetch)
    fireEvent.click(button('Refresh draft'))
    await waitFor(() => expect(button('Review edits')).toBeEnabled())
    expect(screen.getByLabelText('Email')).toHaveValue(
      'Please check the pilot.',
    )
    expect(writes).toHaveBeenCalledTimes(1)
  })
  it('adds a timing question to the draft without contacting the client', async () => {
    window.history.replaceState(null, '', '#billing-request')
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Ask about dates' }),
    )
    expect(await screen.findByDisplayValue('A revised email.')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({ action: 'refine', askAboutDates: true }),
    )
    expect(
      writes.mock.calls.every(([path]) => path.endsWith('/mail-draft')),
    ).toBe(true)
  })
  it('opens from Needs you, keeps estimates private, refines and tests without contacting the client', async () => {
    window.history.replaceState(null, '', '#billing-request')
    const { writes } = setupCycle({
      sender: primary,
      recipient: 'client@example.com',
    })
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(window.location.hash).toBe('')
    const email = await screen.findByLabelText('Email')
    fireEvent.click(button('Estimate hours'))
    expect(await screen.findByText(/Compare eight hours/)).toBeVisible()
    expect(
      screen.getByText(/Estimates are for planning only/),
    ).toHaveTextContent(/stay out of the email.*ask about scope/)
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({ action: 'discuss', estimate: true }),
    )
    expect(email).toHaveValue('Our first email.')
    fireEvent.change(screen.getByLabelText('Message to AI'), {
      target: { value: 'How about over 3 months?' },
    })
    fireEvent.click(button('Ask AI'))
    expect(await screen.findByText(/Plan for three months/)).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'discuss',
        question: 'How about over 3 months?',
      }),
    )
    fireEvent.change(screen.getByLabelText('Private note for AI (optional)'), {
      target: { value: 'Add the proposed timing.' },
    })
    fireEvent.click(button('Refine with AI'))
    expect(await screen.findByDisplayValue('A revised email.')).toBeVisible()
    fireEvent.click(button('Send test to ' + primary))
    expect(
      await screen.findByText('Test sent to ' + primary + '.'),
    ).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({
        action: 'test',
        draft: expect.objectContaining({ message: 'A revised email.' }),
      }),
    )
    expect(
      writes.mock.calls.every(([path]) => path.endsWith('/mail-draft')),
    ).toBe(true)
  })
  it('requires the final invoice email preview and a distinct owner action to issue and send', async () => {
    const { writes } = setupCycle(
      { sender: primary, recipient: 'client@example.com', enabled: true },
      { owner_today: '2028-01-12' },
    )
    await screen.findByText('Simplified the filters.')
    fireEvent.click(button('Preview invoice'))
    fireEvent.click(button('Review invoice email'))
    const final = await screen.findByRole('button', {
      name: 'Issue & send invoice',
    })
    expect(writes).toHaveBeenCalledTimes(1)
    expect(writes).toHaveBeenCalledWith(
      '/api/time/projects/orchard/mail-draft',
      expect.objectContaining({ action: 'open', kind: 'invoice' }),
    )
    fireEvent.click(final)
    expect(await screen.findByText('Invoice issued.')).toBeVisible()
    expect(writes).toHaveBeenLastCalledWith(
      '/api/time/projects/orchard/invoices',
      expect.objectContaining({
        approveSend: true,
        draftVersion: 'open-version',
        revision: 'draft',
      }),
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
    expect(screen.getByText(/won’t prepare another request/)).toBeVisible()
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

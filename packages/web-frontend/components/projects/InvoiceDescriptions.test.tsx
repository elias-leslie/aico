import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { InvoiceSnapshot, PendingWork } from '@/lib/api/time'
import { InvoiceWork } from './InvoiceWork'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows the recorded minutes and saves only the selected descriptions', async () => {
  const refresh = vi.fn()
  const request = vi.fn(async () => Response.json({ updated: 1 }))
  vi.stubGlobal('fetch', request)
  const rows: PendingWork['entries'] = [0, 1, 2].map((i) => ({
    id: 'id' + i,
    revision: 'v' + i,
    started_at: '2026-12-11T15:00:00Z',
    ended_at: '2026-12-11T15:10:00Z',
    approved: false,
    minutes: 15,
    state: 'suggested',
    outcomeKey: 'k' + i,
    title: 'Page ' + i,
    groupId: 'owner',
    topic: 'Website launch',
    description: 'Checked page ' + i + '.',
  }))
  rows.push({
    ...rows[0],
    id: 'other',
    person: 'Contributor',
    revision: 'other',
    groupId: 'peer',
    description: 'Reviewed a different page.',
  })
  rows[0].work_range = { from: '2026-12-07', to: '2026-12-11' }
  const pending: PendingWork = {
    minutes: 60,
    approvedMinutes: 0,
    unconfirmedCount: 4,
    entries: rows,
    briefs: [
      {
        groupId: 'owner',
        title: 'Website launch',
        description: 'Reviewed the landing pages.',
      },
    ],
    deliverables: [],
    summary: 'Unreviewed notes.',
  }
  const invoice = {
    total_minutes: 60,
    retainer_summary: { includes_hours: true, available_minutes: 120 },
  } as InvoiceSnapshot
  render(
    <QueryClientProvider client={new QueryClient()}>
      <InvoiceWork
        projectId="cedar"
        range={{ from: '2026-12-01', to: '2026-12-31' }}
        approvedOutcomes={[]}
        apply={vi.fn()}
        refresh={refresh}
        pending={pending}
        invoice={invoice}
      />
    </QueryClientProvider>,
  )
  const panel = screen.getByRole('region', { name: 'Pending work' })
  expect(panel).toHaveAttribute('data-no-print', 'true')
  expect(panel).not.toHaveTextContent(
    /left on retainer|proposed draft|original draft/i,
  )
  expect(panel).toHaveTextContent('Hours and approvals stay unchanged.')
  expect(panel).toHaveTextContent('Contributor · Website launch · 15m')
  expect(panel).not.toHaveTextContent('Unreviewed notes.')
  const group = screen.getByText('Website launch · 45m')
  fireEvent.click(group)
  const editor = within(group.closest('details')!)
  expect(screen.getByText('Dec 7–11, 2026')).toBeVisible()
  fireEvent.click(
    screen.getByText('Individual descriptions and time approvals'),
  )
  expect(await screen.findByText('Dec 7–11, 2026 · 15m pending')).toBeVisible()
  expect(screen.getByDisplayValue('Reviewed the landing pages.')).toBeVisible()
  fireEvent.click(screen.getByRole('checkbox', { name: /Checked page 1/ }))
  expect(screen.queryByDisplayValue('Reviewed the landing pages.')).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: /Checked page 2/ }))
  fireEvent.change(editor.getByDisplayValue('Checked page 0.'), {
    target: { value: 'Updated the homepage.' },
  })
  fireEvent.click(
    editor.getByRole('button', {
      name: 'Save description for 1 entry',
    }),
  )
  await waitFor(() => expect(refresh).toHaveBeenCalled())
  expect(request).toHaveBeenCalledWith(
    '/api/time/projects/cedar/review-group',
    expect.objectContaining({
      body: JSON.stringify({
        from: '2026-12-01',
        to: '2026-12-31',
        action: 'describe',
        title: 'Website launch',
        description: 'Updated the homepage.',
        entries: [{ id: 'id0', revision: 'v0' }],
      }),
    }),
  )
})

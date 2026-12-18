import { planItems } from '@aico/shared/project-plan'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  Head,
  RecordAction,
  RecordsSnapshot,
  SharedRecord,
} from '@/lib/api/project-records'
import { Plan, type PlanRequest } from './Plan'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({ status: 'ready', email: 'test@example.org' }),
}))
afterEach(() => vi.unstubAllGlobals())

function fixture(request?: PlanRequest) {
  const records: SharedRecord[] = []
  const actions: RecordAction[] = []
  const client = new QueryClient()
  const view = (next?: PlanRequest) => (
    <QueryClientProvider client={client}>
      <Plan project="site" request={next} />
    </QueryClientProvider>
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/projects/site/records')
      if (init?.body) {
        const action = JSON.parse(String(init.body))
        actions.push(action)
        let row = records.find((x) => x.id === action.id)
        if (!row) {
          row = { id: action.id, kind: action.kind, heads: [] }
          records.push(row)
        }
        if (row.heads[0]?.version !== action.parents?.[0])
          return Response.json({ detail: 'Stale edit' }, { status: 409 })
        row.heads = [
          {
            data: action.data ?? null,
            version: String(actions.length),
            author: 'test',
            state: 'saved',
            parents: action.parents ?? [],
            at: 1,
          } satisfies Head,
        ]
      }
      return Response.json({
        enabled: true,
        canEdit: true,
        state: 'applied',
        pending: 0,
        detail: '',
        lastSyncAt: null,
        records,
      } satisfies RecordsSnapshot)
    }),
  )
  const { rerender } = render(view(request))
  return {
    actions,
    records,
    read: () => planItems(records),
    request: (next: PlanRequest) => rerender(view(next)),
  }
}
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }))
const type = async (label: string | RegExp, value: string) =>
  fireEvent.change(await screen.findByLabelText(label), { target: { value } })

it('keeps priority, phase, calendar date and completion together across both views', async () => {
  const app = fixture()
  await type('Add an item to Next', 'Check links')
  await click('Add')
  await click('Edit Check links')
  await click('Now')
  await type(/^Phase/, 'Launch')
  await type(/^Due date/, '2027-01-16')
  await click('Save changes')
  await screen.findByText('Now · 1')
  await type('Group items by', 'phase')
  await click(/Launch.*0 of 1 done/)
  expect(screen.queryByText('Check links')).toBeNull()
  await click('Timeline')
  const marker = await screen.findByRole('slider', { name: 'Move Check links' })
  fireEvent.change(marker, {
    target: { value: String(Number((marker as HTMLInputElement).value) + 1) },
  })
  await waitFor(() =>
    expect(app.read()).toMatchObject([
      { lane: 'now', phase: 'Launch', target: '2027-01-17' },
    ]),
  )
  await click('Change date for Check links, 2027-01-17')
  await click('Clear')
  await click('Save changes')
  await screen.findByText(/1 without a date/)
  expect(screen.queryByRole('slider')).toBeNull()
  await click('Complete Check links')
  await screen.findByText('All caught up.')
  await click('Undo')
  await screen.findByRole('button', { name: 'Complete Check links' })
  expect(app.read()).toMatchObject([
    { lane: 'now', phase: 'Launch', target: null, done: false },
  ])
  expect(app.records).toHaveLength(1)
})

it('adds from a message, undoes and re-adds over the removed version, then navigates to that item', async () => {
  const message = { title: 'Check mobile', messageId: 'b'.repeat(64) }
  const app = fixture(message)
  await click('Add item')
  await click('Undo')
  await screen.findByText('No shared items yet.')
  app.request({ ...message })
  await click('Add item')
  await screen.findByRole('button', { name: 'Edit Check mobile' })
  expect(app.actions[2]).toMatchObject({ parents: ['2'] })
  expect(app.records).toHaveLength(1)
  app.request({ ...message })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(app.read()[0].messageId).toBe(message.messageId)
})

it('reorders a single signed item without rewriting its peers, and warns about overlong drafts', async () => {
  const app = fixture({
    title: 'x'.repeat(170),
    source: 'roadmap:' + 'c'.repeat(64),
  })
  const dialog = await screen.findByRole('dialog', { name: 'Add item' })
  expect(
    within(dialog).getByRole('button', { name: 'Add item' }),
  ).toBeDisabled()
  await type('Title', 'First')
  await click('Add item')
  await screen.findByText('First')
  await type('Add an item to Next', 'Second')
  await click('Add')
  await click('Edit Second')
  await type('Position', '')
  await click('Save changes')
  await waitFor(() =>
    expect(app.read().map((x) => x.title)).toEqual(['Second', 'First']),
  )
  expect(app.read()[1].data.source).toBe('roadmap:' + 'c'.repeat(64))
  expect(app.actions).toHaveLength(3)
})

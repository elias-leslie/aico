import { planItems } from '@aico/shared/project-plan'
import type { ThreadReference, ThreadSnapshot } from '@aico/shared/team-threads'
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
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { Plan, type PlanRequest } from './Plan'

vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({ status: 'ready', email: 'test@example.org' }),
}))
afterEach(() => vi.unstubAllGlobals())

function fixture(
  request?: PlanRequest,
  onDiscuss?: (action: PlanDiscussion) => void,
) {
  const records: SharedRecord[] = []
  const actions: RecordAction[] = []
  const client = new QueryClient()
  const team: ThreadSnapshot = {
    project: 'site',
    roomId: 'room',
    me: 'me',
    canSend: true,
    canAskAgent: true,
    plans: [],
    members: [],
    threads: [],
    untrusted: true,
  }
  const view = (next?: PlanRequest, focusItem?: string) => (
    <QueryClientProvider client={client}>
      <Plan
        project="site"
        request={next}
        focusItem={focusItem}
        onDiscuss={onDiscuss}
      />
    </QueryClientProvider>
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/projects/site/team/threads') return Response.json(team)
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
    team,
    refresh: () => client.invalidateQueries({ queryKey: ['team-threads'] }),
    focus: (id: string) => rerender(view(undefined, id)),
    read: () => planItems(records),
    request: (next: PlanRequest) => rerender(view(next)),
  }
}
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }))
const type = async (label: string | RegExp, value: string) =>
  fireEvent.change(await screen.findByLabelText(label), { target: { value } })

it('shows one reference for a shared source, opens the linked discussion and keeps agent actions on the chosen item', async () => {
  const discuss = vi.fn()
  const app = fixture(undefined, discuss)
  await type('Add an item to Next', 'Check dates')
  await click('Add')
  await screen.findByText('Check dates')
  const item = app.read()[0]
  const ref: ThreadReference = {
    id: 'file1',
    kind: 'file',
    title: 'Proof.pdf',
    author: 'Alex',
    at: 1,
    available: false,
  }
  app.team.plans = [{ ...item, references: [ref] }]
  app.team.threads = [
    {
      id: 'discussion',
      version: 'v1',
      updatedAt: 1,
      replies: [],
      requested: [],
      planIds: [item.id],
      settled: { at: 1, by: 'Alex', outcome: 'planned' },
      root: {
        id: 'discussion',
        author: 'Alex',
        name: 'Alex',
        at: 1,
        text: 'Verify today?',
      },
      references: [ref],
    },
  ]
  await app.refresh()
  await click('Settled thread')
  expect(discuss).toHaveBeenCalledWith({ action: 'thread', id: 'discussion' })
  await click('Ask agent')
  expect(discuss).toHaveBeenCalledWith({ action: 'ask', plan: item.id })
  await click('1 reference')
  expect(screen.getAllByText('Proof.pdf')).toHaveLength(1)
  expect(screen.getByText(/Needs access/)).toBeVisible()
  await click('Add reference')
  expect(discuss).toHaveBeenCalledWith({ action: 'reference', plan: item.id })
  await click('Link thread')
  expect(discuss).toHaveBeenCalledWith({ action: 'link', plan: item.id })
  await click('Request a reply')
  expect(discuss).toHaveBeenCalledWith({ action: 'request', plan: item.id })
  app.team.canAskAgent = app.team.canSend = false
  await app.refresh()
  await waitFor(() => expect(screen.queryByText('Ask agent')).toBeNull())
  expect(screen.queryByText('Add reference')).toBeNull()
  expect(screen.getByText('Proof.pdf')).toBeVisible()
  expect(app.actions).toHaveLength(1)
})

it('returns to a completed item from a thread, with deep links to Team from outside chat', async () => {
  const app = fixture()
  await type('Add an item to Next', 'Review')
  await click('Add')
  await screen.findByText('Review')
  const item = app.read()[0]
  app.team.plans = [{ ...item, references: [] }]
  await click('Complete Review')
  await screen.findByText('All caught up.')
  await click('Timeline')
  app.focus(item.id)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Edit Review' })).toHaveFocus(),
  )
  expect(
    await screen.findByRole('link', { name: 'Ask agent' }),
  ).toHaveAttribute(
    'href',
    '/team?project=site&plan=' + item.id + '&action=ask',
  )
  await click('Attach')
  expect(screen.getByRole('link', { name: 'Request a reply' })).toHaveAttribute(
    'href',
    '/team?project=site&plan=' + item.id + '&action=request',
  )
})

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

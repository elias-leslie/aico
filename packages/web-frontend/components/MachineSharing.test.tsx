import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MachineSharing } from './MachineSharing'

const actor = {
  status: 'ready',
  email: 'owner@example.com',
  isCollaborator: false,
}
vi.mock('@/lib/hooks/use-auth-session', () => ({ useAuthSession: () => actor }))

const scope = { host: 'guest', project: 'design', email: 'sam@example.com' }
const sam = { ...scope, hostname: 'lima', name: 'Sam' }
const jo = { ...sam, email: 'jo@example.com', name: 'Jo' }
const choices = [
  sam,
  jo,
  { ...jo, project: 'docs' },
  { ...jo, host: 'other', hostname: 'remote' },
]
const grant = { ...sam, id: 'grant1', expiresAt: null }
const endpoint = '/api/collab/machine-sharing'
const request = vi.fn<typeof fetch>()
beforeEach(() => {
  actor.isCollaborator = false
  request.mockReset()
  vi.stubGlobal('fetch', request)
})
afterEach(() => vi.unstubAllGlobals())

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MachineSharing
        machines={[{ name: 'guest', label: 'My VM', state: 'connected' }]}
      />
    </QueryClientProvider>,
  )
}
function expand() {
  fireEvent.click(screen.getByRole('button', { name: /Session sharing/ }))
}
function select(name: string, value: string) {
  fireEvent.change(screen.getByRole('combobox', { name }), {
    target: { value },
  })
}

it('shares only an eligible machine, project and person for the selected duration, then switches to standing access', async () => {
  request
    .mockResolvedValueOnce(Response.json({ choices, grants: [] }))
    .mockResolvedValueOnce(
      Response.json({
        choices,
        grants: [{ ...grant, expiresAt: Date.now() + 900_000 }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ choices, grants: [grant] }))
  mount()
  expand()
  await screen.findByRole('combobox', { name: 'Machine' })
  expect(screen.getByText(/Changes here take effect immediately/)).toBeVisible()
  expect(
    screen.getByText(/files and sign-ins, even outside the project/),
  ).toBeVisible()
  expect(screen.getByRole('button', { name: 'Share sessions' })).toBeDisabled()
  expect(screen.getByRole('option', { name: 'My VM' })).toHaveValue('guest')
  select('Machine', 'guest')
  select('Project', 'docs')
  const people = screen.getByRole('combobox', { name: 'Collaborator' })
  expect(within(people).queryByRole('option', { name: /Sam/ })).toBeNull()
  select('Project', 'design')
  select('Collaborator', sam.email)
  select('Duration', '15')
  fireEvent.click(screen.getByRole('button', { name: 'Share sessions' }))
  await screen.findByRole('button', { name: 'Update duration' })
  expect(request).toHaveBeenNthCalledWith(
    2,
    endpoint,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ ...scope, minutes: 15 }),
    }),
  )
  expect(screen.getByText('1 active')).toBeVisible()
  expect(
    screen.getByText(/current and future design sessions on guest/),
  ).toBeVisible()
  select('Duration', 'standing')
  fireEvent.click(screen.getByRole('button', { name: 'Update duration' }))
  await screen.findByText('Until revoked', { selector: 'p' })
  expect(request).toHaveBeenNthCalledWith(
    3,
    endpoint,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ ...scope, minutes: null }),
    }),
  )
  select('Collaborator', jo.email)
  expect(screen.getByRole('combobox', { name: 'Duration' })).toHaveValue('60')
})

it('requires explicit permission to launch agents, explains it, then allows downgrading a standing grant', async () => {
  const choices = [{ ...sam, choiceId: 'verified-vm' }]
  request
    .mockResolvedValueOnce(Response.json({ choices, grants: [] }))
    .mockResolvedValueOnce(
      Response.json({ choices, grants: [{ ...grant, scope: 'work' }] }),
    )
    .mockResolvedValueOnce(
      Response.json({ choices, grants: [{ ...grant, scope: 'join' }] }),
    )
  mount()
  expand()
  expect(await screen.findByRole('combobox', { name: 'Access' })).toHaveValue(
    'join',
  )
  select('Access', 'work')
  select('Duration', 'standing')
  expect(
    screen.getByText(/start agents and shells.*own Aico name/),
  ).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Share sessions' }))
  await screen.findByText('Can join and start sessions')
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
    ...scope,
    minutes: null,
    scope: 'work',
    choiceId: 'verified-vm',
  })
  select('Access', 'join')
  fireEvent.click(screen.getByRole('button', { name: 'Update access' }))
  await screen.findByText('Can join your sessions')
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
    ...scope,
    minutes: null,
    scope: 'join',
    choiceId: 'verified-vm',
  })
})

it('checks sharing and watches grant expiry only while expanded', async () => {
  const start = vi.spyOn(globalThis, 'setInterval')
  const stop = vi.spyOn(globalThis, 'clearInterval')
  try {
    request.mockResolvedValueOnce(
      Response.json({
        choices,
        grants: [{ ...grant, expiresAt: Date.now() + 900_000 }],
      }),
    )
    mount()
    expect(request).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expand()
    await screen.findByText('1 active')
    expect(request).toHaveBeenCalledOnce()
    const tick = start.mock.results.find(
      (_, i) => start.mock.calls[i][1] === 30_000,
    )
    expect(tick).toBeDefined()
    expand()
    expect(stop).toHaveBeenCalledWith(tick?.value)
    expect(screen.queryByText('1 active')).toBeNull()
  } finally {
    start.mockRestore()
    stop.mockRestore()
  }
})

it('can stop sharing when a machine goes offline, with no eligible new choices', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({
        choices: [],
        grants: [grant, { ...grant, id: 'expired', expiresAt: 1 }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ choices: [], grants: [] }))
  mount()
  expand()
  await screen.findByText('1 active')
  expect(screen.getByText(/Work already running continues/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Share sessions' })).toBeNull()
  fireEvent.click(
    screen.getByRole('button', {
      name: /Stop sharing design on guest with sam/,
    }),
  )
  await screen.findByText('Sharing stopped.')
  expect(request).toHaveBeenNthCalledWith(
    2,
    endpoint,
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ revoke: grant.id }),
    }),
  )
  expect(screen.queryByRole('button', { name: /Stop sharing/ })).toBeNull()
})

it('refreshes a stale grant on conflict without resubmitting the decision', async () => {
  request
    .mockResolvedValueOnce(Response.json({ choices: [], grants: [grant] }))
    .mockResolvedValueOnce(
      Response.json({ detail: 'Access changed.' }, { status: 409 }),
    )
    .mockResolvedValueOnce(Response.json({ choices: [], grants: [] }))
  mount()
  expand()
  fireEvent.click(await screen.findByRole('button', { name: /Stop sharing/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Access changed.')
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /Stop sharing/ })).toBeNull(),
  )
  expect(
    request.mock.calls.filter(([, init]) => init?.method === 'PUT'),
  ).toHaveLength(1)
})

it('does not load sharing or show the controls to a collaborator', () => {
  actor.isCollaborator = true
  mount()
  expect(request).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: /Session sharing/ })).toBeNull()
})

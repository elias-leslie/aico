import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MaintenancePanel } from './MaintenancePanel'

const digest = 'a'.repeat(64)
const guest = {
  host: 'collab-nate',
  guest: true,
  manager: null,
  pending: null,
  history: [],
  targets: [],
}

const signed = {
  installed: '1-111111111111',
  available: '2-222222222222',
  digest,
  pinned: false,
  busy: 0,
  tools: ['codex', 'pi'],
  cpus: 4,
  memoryGB: 8,
  freeGB: 26,
}

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.removeItem(`maintenance-receipts:${guest.host}`)
})

it('shows the empty state on a workstation with no independent guests', async () => {
  const request = vi.fn(async () => Response.json({ ...guest, guest: false }))
  vi.stubGlobal('fetch', request)
  render(<MaintenancePanel />)
  expect(await screen.findByText(/independent Ubuntu guests/)).toBeVisible()
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: 'Read guest status' })).toBeNull()
})

it('checks the guest explicitly and only installs the exact verified update once idle', async () => {
  const sent: unknown[] = []
  let busy = 1
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/collab/maintenance') {
      return Response.json({
        ...guest,
        configurationError: 'Check the maintenance hub configuration.',
      })
    }
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    return Response.json(
      body.action === 'install'
        ? { state: 'started', id: 'install' }
        : { state: 'completed', id: 'check', status: { ...signed, busy } },
    )
  })
  render(<MaintenancePanel />)
  const check = await screen.findByRole('button', {
    name: 'Check for Aico updates',
  })
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Check the maintenance hub configuration.',
  )
  expect(sent).toEqual([])
  fireEvent.click(check)
  const install = await screen.findByRole('button', {
    name: `Install ${signed.available}`,
  })
  expect(install).toBeDisabled()
  expect(screen.getByText(/Finish 1 active session/)).toBeVisible()
  expect(screen.getByText('4 CPUs · 8 GiB memory · 26 GiB free')).toBeVisible()
  busy = 0
  await waitFor(() => expect(check).toBeEnabled())
  fireEvent.click(check)
  await waitFor(() => expect(install).toBeEnabled())
  fireEvent.click(install)
  expect(await screen.findByText('Aico update started.')).toBeVisible()
  expect(sent).toEqual([
    { host: guest.host, action: 'check' },
    { host: guest.host, action: 'check' },
    { host: guest.host, action: 'install', digest },
  ])
})

it('offers guest-wide scopes and an exact one-time decision', async () => {
  const manager = {
    hub: 'owner-hub',
    email: 'owner@example.org',
    project: 'site',
    fingerprint: 'AAAA-BBBB-CCCC',
    mode: 'off',
    scopes: [],
    eligible: true,
  }
  let current = {
    ...guest,
    manager,
    pending: {
      id: 'request-one',
      action: 'install',
      digest,
      expiresAt: 1_800_000_000_000,
    },
  }
  const sent: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/collab/maintenance') return Response.json(current)
    const body = JSON.parse(String(init?.body))
    sent.push(body)
    if (url.endsWith('/grant'))
      current = { ...current, manager: { ...manager, ...body } }
    if (url.endsWith('/decision'))
      return Response.json({ ...current, pending: null })
    return Response.json(current)
  })
  render(<MaintenancePanel />)
  expect(await screen.findByText(digest)).toBeVisible()
  expect(screen.getByText(/whole Ubuntu guest/)).toBeVisible()
  fireEvent.change(screen.getByRole('combobox', { name: 'Access mode' }), {
    target: { value: 'standing' },
  })
  fireEvent.click(
    screen.getByRole('checkbox', {
      name: 'Check for and install signed Aico releases',
    }),
  )
  fireEvent.click(
    screen.getByRole('button', { name: 'Save maintenance access' }),
  )
  expect(await screen.findByText('Maintenance access saved.')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
  expect(await screen.findByText('Request approved.')).toBeVisible()
  expect(screen.queryByText(digest)).toBeNull()
  expect(sent).toEqual([
    { mode: 'standing', scopes: ['updates'] },
    { id: 'request-one', approve: true },
  ])
})

it('uses the current hub to read a remote approval receipt on demand', async () => {
  const remote = {
    host: 'collab-remote',
    project: 'site',
    origin: 'https://remote.example',
  }
  const sent: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/collab/maintenance') {
      return Response.json({ ...guest, guest: false, targets: [remote] })
    }
    const body = JSON.parse(String(init?.body))
    sent.push([url, body])
    if (url.endsWith('/run'))
      return Response.json({ state: 'pending', id: 'request' })
    return Response.json({ state: 'completed', id: 'request', status: signed })
  })
  const first = render(<MaintenancePanel />)
  const card = await screen.findByRole('region', {
    name: 'collab-remote · site',
  })
  expect(sent).toEqual([])
  fireEvent.click(
    within(card).getByRole('button', { name: 'Read guest status' }),
  )
  expect(
    await within(card).findByText(
      'Waiting for the guest owner to approve this request.',
    ),
  ).toBeVisible()
  first.unmount()
  render(<MaintenancePanel />)
  const reopened = await screen.findByRole('region', {
    name: 'collab-remote · site',
  })
  const receipt = await within(reopened).findByRole('button', {
    name: 'Check request',
  })
  await waitFor(() => expect(receipt).toBeEnabled())
  fireEvent.click(receipt)
  expect(await within(reopened).findByText(signed.installed)).toBeVisible()
  expect(sent).toEqual([
    ['/api/collab/maintenance/run', { host: remote.host, action: 'status' }],
    ['/api/collab/maintenance/receipt', { host: remote.host, id: 'request' }],
  ])
})

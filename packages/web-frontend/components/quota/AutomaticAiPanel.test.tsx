import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AutomaticAiPanel } from './AutomaticAiPanel'

afterEach(() => vi.unstubAllGlobals())

function mount(status = 200) {
  let settings = {
    billing: true,
    billingDailyLimit: 0,
    repairs: true,
    diagnosis: true,
    providerChecks: true,
  }
  const patches: unknown[] = []
  const fetcher = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body))
      patches.push(patch)
      if (status !== 200) return new Response('{}', { status })
      settings = { ...settings, ...patch }
    }
    return Response.json({
      settings,
      days: 7,
      repairLimit: 4,
      billingUsed: 2,
      rows: [
        {
          source: 'automatic-billing',
          project: 'sample',
          model: 'light',
          provider: 'example',
          transport: 'agy',
          attempts: 2,
          completed: 1,
          unfinished: 0,
          tokens: 55,
          measured: 1,
          latest: Date.now(),
        },
        {
          source: 'repair-launch',
          project: 'example',
          model: 'light',
          provider: 'example',
          transport: 'session',
          attempts: 1,
          completed: 1,
          unfinished: 0,
          tokens: null,
          measured: 0,
          latest: Date.now(),
        },
      ],
    })
  })
  vi.stubGlobal('fetch', fetcher)
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <AutomaticAiPanel />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByText('Automatic AI'))
  return patches
}
it('shows actual routes and token coverage and saves only the switch or limit the owner changed', async () => {
  const patches = mount()
  const billing = await screen.findByRole('switch', {
    name: 'Automatic billing review',
  })
  expect(billing).toBeChecked()
  expect(screen.getByText('55 reported tokens from 1 of 2')).toBeVisible()
  expect(screen.getByText('1 launch')).toBeVisible()
  expect(screen.getByText('example · light · Antigravity')).toBeVisible()
  expect(screen.getAllByText('On')).toHaveLength(4)
  fireEvent.click(billing)
  await waitFor(() => expect(billing).not.toBeChecked())
  expect(screen.getByText('Off')).toBeVisible()
  expect(screen.getByRole('switch', { name: 'Fault diagnosis' })).toBeChecked()
  const input = screen.getByLabelText('Daily request limit')
  const save = screen.getByRole('button', { name: 'Save limit' })
  fireEvent.change(input, { target: { value: '0' } })
  expect(save).toBeDisabled()
  expect(screen.getByText(/To stop requests/)).toBeVisible()
  fireEvent.change(input, { target: { value: '-1' } })
  expect(save).toBeDisabled()
  fireEvent.change(input, { target: { value: '2' } })
  fireEvent.click(save)
  await waitFor(() => expect(input).toBeEnabled())
  expect(patches).toEqual([{ billing: false }, { billingDailyLimit: 2 }])
  fireEvent.change(input, { target: { value: '' } })
  fireEvent.click(save)
  await waitFor(() => expect(patches[2]).toEqual({ billingDailyLimit: 0 }))
})
it('retains the last confirmed state when saving fails', async () => {
  mount(503)
  const repairs = await screen.findByRole('switch', { name: 'Repair agents' })
  fireEvent.click(repairs)
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t confirm')
  expect(repairs).toBeChecked()
})

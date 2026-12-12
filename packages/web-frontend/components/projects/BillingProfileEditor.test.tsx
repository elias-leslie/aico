import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BillingProfile } from '@/lib/api/time'
import { BillingProfileEditor } from './BillingProfileEditor'

const empty: BillingProfile = {
  payee: '',
  business: '',
  contact: '',
  terms: '',
  prefix: '',
  instructions: '',
}
const profile: BillingProfile = {
  payee: 'Jamie Smith',
  business: 'Harbor Design',
  contact: 'billing@harbor.test',
  terms: 'Net 30',
  prefix: 'HD-2',
  instructions: 'Include the invoice number.',
}
const path = '/api/time/projects/cedar%2Flodge/billing-profile'

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  const editor = (projectId: string) => (
    <QueryClientProvider client={client}>
      <BillingProfileEditor projectId={projectId} />
    </QueryClientProvider>
  )
  const { rerender } = render(editor('cedar/lodge'))
  const toggle = () => fireEvent.click(screen.getByText('Billing profile'))
  return { fetch, toggle, switchProject: (id: string) => rerender(editor(id)) }
}

const save = () => screen.getByRole('button', { name: 'Save billing profile' })
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('BillingProfileEditor', () => {
  it('loads on demand and saves only the six public fields for this project', async () => {
    const { fetch, toggle } = setup()
    const request = Promise.withResolvers<Response>()
    fetch
      .mockReturnValueOnce(request.promise)
      .mockResolvedValueOnce(Response.json({ updated: 1 }))
      .mockResolvedValueOnce(Response.json(profile))
    expect(fetch).not.toHaveBeenCalled()
    toggle()
    expect(await screen.findByRole('status')).toHaveTextContent('Loading')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(fetch.mock.calls[0][0]).toBe(path)
    request.resolve(Response.json({ ...empty, private_note: 'Owner only' }))
    await screen.findByLabelText('Payee')
    expect(save()).toBeDisabled()
    expect(screen.getAllByRole('textbox')).toHaveLength(6)
    expect(screen.getByText(/Clients see these details/)).toBeVisible()
    expect(
      screen.getByLabelText('Payment instructions'),
    ).toHaveAccessibleDescription(/Leave out account numbers/)
    for (const [label, key, limit] of [
      ['Payee', 'payee', 100],
      ['Business name', 'business', 100],
      ['Contact', 'contact', 120],
      ['Payment terms', 'terms', 80],
      ['Invoice prefix', 'prefix', 12],
      ['Payment instructions', 'instructions', 200],
    ] as const) {
      expect(screen.getByLabelText(label)).toHaveAttribute(
        'maxlength',
        String(limit),
      )
      change(label, profile[key])
    }
    fireEvent.click(save())
    expect(await screen.findByText('Billing profile saved.')).toBeVisible()
    const [url, options] = fetch.mock.calls[1]
    expect(url).toBe(path)
    expect(options?.method).toBe('POST')
    expect(JSON.parse(String(options?.body))).toEqual(profile)
    expect(save()).toBeDisabled()
    expect(screen.getByLabelText('Contact')).toHaveValue(profile.contact)
  })

  it('keeps a failed or incomplete load distinct from an empty profile', async () => {
    const { fetch, toggle } = setup()
    fetch
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ payee: 'Partial' }))
      .mockResolvedValueOnce(Response.json(profile))
    toggle()
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load')
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/profile is incomplete/)).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText('Payee')).toHaveValue(profile.payee)
  })

  it('rejects invalid prefixes and keeps edits after a server refusal until cancelled', async () => {
    const { fetch, toggle } = setup()
    fetch
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(
        Response.json(
          { detail: 'Use public billing details.' },
          { status: 422 },
        ),
      )
    toggle()
    const prefix = await screen.findByLabelText('Invoice prefix')
    for (const value of ['1ABC', '-HD', 'a b', 'A/2']) {
      change('Invoice prefix', value)
      expect(prefix).toBeInvalid()
      fireEvent.click(save())
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    change('Invoice prefix', '')
    expect(prefix).toBeValid()
    change('Payment instructions', 'Check this wording')
    fireEvent.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Use public billing details.',
    )
    expect(screen.getByLabelText('Payment instructions')).toHaveValue(
      'Check this wording',
    )
    expect(save()).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edits' }))
    expect(prefix).toHaveValue(profile.prefix)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(save()).toBeDisabled()
  })

  it('keeps unsaved edits when folded, but never carries them to another project', async () => {
    const { fetch, toggle, switchProject } = setup()
    fetch.mockImplementation(async (url) =>
      Response.json(url === path ? profile : empty),
    )
    toggle()
    await screen.findByLabelText('Payee')
    change('Payee', 'New payee')
    toggle()
    await waitFor(() => expect(screen.queryByLabelText('Payee')).toBeNull())
    toggle()
    expect(await screen.findByLabelText('Payee')).toHaveValue('New payee')
    switchProject('orchard')
    expect(await screen.findByLabelText('Payee')).toHaveValue('')
    expect(screen.getByLabelText('Business name')).toHaveValue('')
    expect(save()).toBeDisabled()
  })
})

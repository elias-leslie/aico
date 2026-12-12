import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Setup } from '@/lib/api/client-setup'
import {
  resetAuthSessionForTest,
  useAuthSession,
} from '@/lib/hooks/use-auth-session'
import { ClientSetup } from './ClientSetup'

const base = '/api/time/projects/test%2Fproject'
const path = `${base}/onboarding`
const w9 = 'https://www.irs.gov/forms-pubs/about-form-w-9'
const cedar = { id: 'cedar-b', name: 'Cedar', projects: ['Garden'] }

function fixture(): Setup {
  return {
    today: '2027-12-31',
    project: {
      id: 'test/project',
      name: 'Lodge',
      client: 'Cedar',
      payer_id: null,
    },
    role: 'Designer',
    payee: 'River Studio',
    rates: { default: 145, 'robin@example.test': 120.25 },
    base_rate_cents: 17500,
    effective_rate_cents: 12505,
    w9,
    payer: null,
    choices: [
      { id: 'cedar-a', name: 'Cedar', projects: [] },
      cedar,
      { id: 'cedar-c', name: 'Cedar', projects: [] },
    ],
  }
}

function link(data: Setup, choice = cedar) {
  const payer = {
    ...choice,
    projects: [...choice.projects, data.project.name],
    checklist: {
      agreement: { date: '2027-12-01', reference: 'Vault / Agreement' },
      w9_completed: { date: null, reference: '' },
      w9_supplied: { date: null, reference: '' },
      payment_method: { date: null, reference: '' },
    },
  }
  data.payer = payer
  data.project.payer_id = payer.id
  return data.payer.checklist
}

function setup(role = 'owner') {
  const data = fixture()
  const load = vi.fn((_url: string, _init?: RequestInit) => Response.json(data))
  const write = vi.fn((_url: string, _body: unknown) =>
    Response.json({ updated: 1 }),
  )
  const profile = vi.fn((_url: string) =>
    Response.json({
      payee: data.payee,
      contact: '',
      business: '',
      terms: '',
      instructions: '',
      prefix: '',
    }),
  )
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/session')
      return Response.json({ enabled: true, role })
    if (init?.method === 'POST')
      return write(url, JSON.parse(String(init.body)))
    if (url.endsWith('/billing-profile')) return profile(url)
    return load(url, init)
  })
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000 } },
  })
  render(
    <QueryClientProvider client={client}>
      <ClientSetup projectId={data.project.id} />
    </QueryClientProvider>,
  )
  return { data, load, write, profile, client }
}

afterEach(() => {
  cleanup()
  resetAuthSessionForTest()
  vi.unstubAllGlobals()
})

const click = async (text: string) =>
  fireEvent.click(await screen.findByText(text))
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const vault = 'Private vault location (optional)'

it('keeps setup out of collaborator views and never requests their payer data', async () => {
  const { load, profile } = setup('collaborator')
  const { result } = renderHook(useAuthSession)
  await waitFor(() => expect(result.current.role).toBe('collaborator'))
  expect(screen.queryByText('Client setup')).toBeNull()
  expect(load).not.toHaveBeenCalled()
  expect(profile).not.toHaveBeenCalled()
})

it('opens privately on demand, shows actual project rates and nests the public profile editor', async () => {
  const { data, load, write, profile, client } = setup()
  const summary = await screen.findByText('Client setup')
  expect(summary.closest('[data-no-print]')).toHaveAttribute(
    'data-no-print',
    'true',
  )
  expect(load).not.toHaveBeenCalled()
  expect(screen.queryByText('Billing profile')).toBeNull()
  fireEvent.click(summary)
  const settings = await screen.findByLabelText('Project billing')
  expect(load).toHaveBeenCalledWith(
    path,
    expect.objectContaining({ cache: 'no-store' }),
  )
  for (const [field, value] of [
    ['Client', 'Cedar'],
    ['Payee', 'River Studio'],
    ['Billing role', 'Designer'],
    ['Standard rate', '$175.00/h'],
    ['Effective rate', '$125.05/h'],
    ['Fallback rate', '$145.00/h'],
    ['robin@example.test', '$120.25/h'],
  ]) {
    expect(
      within(settings).getByText(field).nextElementSibling,
    ).toHaveTextContent(value)
  }
  expect(profile).not.toHaveBeenCalled()
  await click('Billing profile')
  expect(await screen.findByLabelText('Payee')).toHaveValue('River Studio')
  expect(profile).toHaveBeenCalledWith(`${base}/billing-profile`)
  expect(write).not.toHaveBeenCalled()
  // Simulate the profile editor's invalidation independently of its save flow.
  data.payee = 'New River Studio'
  await client.invalidateQueries({ queryKey: ['time', 'onboarding'] })
  expect(await within(settings).findByText(data.payee)).toBeVisible()
  fireEvent.click(summary)
  await waitFor(() =>
    expect(
      client.getQueryData(['time', 'onboarding', data.project.id]),
    ).toBeUndefined(),
  )
  expect(screen.queryByText('Billing profile')).toBeNull()
  data.role = null
  data.rates = { default: 0 }
  data.base_rate_cents = data.effective_rate_cents = 0
  fireEvent.click(summary)
  await screen.findByText('Billing role')
  expect(screen.getByText('Billing role').nextElementSibling).toHaveTextContent(
    'Not set',
  )
  expect(
    screen.getByText('Effective rate').nextElementSibling,
  ).toHaveTextContent('$0.00/h')
  expect(load).toHaveBeenCalledTimes(3)
})

it('requires an explicit selection, links by ID and detaches only this project', async () => {
  const { data, write, client } = setup()
  const overview = ['time', 'invoices', null, 'owner-billing', 2027]
  client.setQueryData(overview, {})
  await click('Client setup')
  const select = await screen.findByRole('combobox', { name: 'Existing payer' })
  expect(select).toHaveValue('')
  expect(screen.getByRole('option', { name: /cedar-b/ })).toHaveTextContent(
    'Garden',
  )
  expect(screen.getByRole('option', { name: /cedar-a/ })).toHaveTextContent(
    'No linked projects',
  )
  expect(screen.getByRole('option', { name: /cedar-c/ })).toBeVisible()
  await click('Link payer')
  fireEvent.change(select, { target: { value: cedar.id } })
  expect(write).not.toHaveBeenCalled()
  link(data)
  await click('Link payer')
  const checklist = await screen.findByRole('region', {
    name: 'Payer checklist',
  })
  expect(write).toHaveBeenCalledWith(`${path}/associate`, {
    payer_id: cedar.id,
  })
  expect(client.getQueryState(overview)?.isInvalidated).toBe(true)
  expect(checklist).toHaveTextContent('Garden, Lodge')
  expect(checklist).toHaveTextContent('2027-12-01')
  expect(checklist).toHaveTextContent('Vault / Agreement')
  data.payer = null
  data.project.payer_id = null
  await click('Detach payer')
  expect(await screen.findByText('No payer linked')).toBeVisible()
  expect(write).toHaveBeenLastCalledWith(`${path}/associate`, {
    payer_id: null,
  })
  expect(screen.queryByText(/Vault \/ Agreement/)).toBeNull()
})

it('can create a separate same-name payer without inferring a match', async () => {
  const { data, write } = setup()
  await click('Client setup')
  const name = await screen.findByLabelText('New payer name')
  expect(name).toHaveValue('')
  change('New payer name', '   ')
  expect(name).toBeInvalid()
  change('New payer name', '  Cedar  ')
  expect(write).not.toHaveBeenCalled()
  const checklist = link(data, { ...cedar, id: 'cedar-d', projects: [] })
  checklist.agreement = { date: null, reference: '' }
  await click('Create and link')
  expect(await screen.findByText(/Payer · Cedar · cedar-d/)).toBeVisible()
  expect(write).toHaveBeenCalledExactlyOnceWith(`${path}/associate`, {
    name: 'Cedar',
  })
  expect(screen.getAllByText(/Pending/)).toHaveLength(4)
})

it('leaves the two W-9 steps independent, uses owner dates, edits and undoes without losing the locator', async () => {
  const { data, write } = setup()
  const checklist = link(data)
  await click('Client setup')
  const instructions = await screen.findByRole('link', { name: /IRS Form W-9/ })
  expect(instructions).toHaveAttribute('href', w9)
  expect(instructions).toHaveAttribute(
    'rel',
    expect.stringContaining('noreferrer'),
  )
  expect(screen.queryByText(w9)).toBeNull()
  instructions.addEventListener('click', (event) => event.preventDefault())
  fireEvent.click(instructions)
  await click('W-9 completed')
  const date = await screen.findByLabelText('Completion date')
  expect(date).toHaveValue('')
  expect(date).toHaveAttribute('max', data.today)
  change('Completion date', '2028-01-01')
  await click('Save')
  expect(date).toBeInvalid()
  expect(write).not.toHaveBeenCalled()
  const reference = 'Vault / Finance / Cedar W-9'
  change(vault, `  ${reference}  `)
  change('Completion date', data.today)
  const step = { payer_id: cedar.id, item: 'w9_completed', reference }
  for (const day of [data.today, '2027-12-17', null]) {
    checklist.w9_completed = { date: day, reference }
    if (day !== data.today) {
      await click('W-9 completed')
      expect(await screen.findByLabelText(vault)).toHaveValue(reference)
      if (day) change('Completion date', day)
    }
    await click(day ? 'Save' : 'Undo completion')
    await waitFor(() => expect(screen.queryByText('Save')).toBeNull())
    expect(write).toHaveBeenLastCalledWith(`${path}/step`, {
      ...step,
      date: day,
    })
    expect(screen.getByText('W-9 completed').parentElement).toHaveTextContent(
      day ?? 'Pending',
    )
    expect(
      screen.getByText('W-9 sent to payer').parentElement,
    ).toHaveTextContent('Pending')
  }
  expect(write).toHaveBeenCalledTimes(3)
})

it('refreshes the shared checklist in another linked project after a step changes', async () => {
  const { client, data, load, write } = setup()
  const checklist = link(data)
  await click('Client setup')
  await click('W-9 sent to payer')
  await screen.findByLabelText('Completion date')
  const other = {
    ...data,
    project: { ...data.project, id: 'garden', name: 'Garden' },
  }
  load.mockImplementation((url) => Response.json(url === path ? data : other))
  const garden = render(
    <QueryClientProvider client={client}>
      <ClientSetup projectId="garden" />
    </QueryClientProvider>,
  )
  const view = within(garden.container)
  fireEvent.click(await view.findByText('Client setup'))
  expect(await view.findByText('Project billing · Garden')).toBeVisible()
  const row = view.getByText('W-9 sent to payer').parentElement
  expect(row).toHaveTextContent('Pending')
  change('Completion date', data.today)
  checklist.w9_supplied.date = data.today
  await click('Save')
  await waitFor(() => expect(row).toHaveTextContent(data.today))
  expect(view.getByText('W-9 completed').parentElement).toHaveTextContent(
    'Pending',
  )
  expect(write).toHaveBeenCalledExactlyOnceWith(`${path}/step`, {
    payer_id: cedar.id,
    item: 'w9_supplied',
    date: data.today,
    reference: '',
  })
})

it('keeps private text out of requests and can save a plain location without a date', async () => {
  const { data, write } = setup()
  const checklist = link(data)
  await click('Client setup')
  await click('Payment method confirmed')
  const field = await screen.findByLabelText(vault)
  expect(field).toHaveAttribute('maxlength', '100')
  expect(field.closest('form')).toHaveAttribute('autocomplete', 'off')
  expect(screen.queryByRole('link', { name: /Vault/ })).toBeNull()
  for (const invalid of [
    'https://example.test/file',
    'Folder // URL',
    'Vault / 000-00-0000',
    'Vault / password',
    'Agreement.pdf',
  ]) {
    change(vault, invalid)
    await click('Save')
    expect(await screen.findByRole('alert')).toHaveTextContent(/vault title/)
  }
  expect(write).not.toHaveBeenCalled()
  const reference = "Vault / Cedar's payments"
  change(vault, reference)
  checklist.payment_method = { date: null, reference }
  await click('Save')
  expect(await screen.findByText(/Pending · Vault/)).toBeVisible()
  expect(write).toHaveBeenCalledExactlyOnceWith(`${path}/step`, {
    payer_id: cedar.id,
    item: 'payment_method',
    date: null,
    reference,
  })
})

it('recovers from load and link conflicts without moving an old edit to a different payer', async () => {
  const { data, load, write } = setup()
  link(data)
  data.w9 = 'https://www.irs.gov.example.test/unsafe'
  load.mockReturnValueOnce(
    Response.json({ detail: 'Setup unavailable.' }, { status: 503 }),
  )
  await click('Client setup')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Setup unavailable.',
  )
  expect(screen.queryByText('No payer linked')).toBeNull()
  await click('Try again')
  await click('Agreement signed')
  expect(await screen.findByLabelText(vault)).toHaveValue('Vault / Agreement')
  expect(screen.queryByRole('link')).toBeNull()
  change(vault, 'Vault / Revised')
  write.mockReturnValueOnce(
    Response.json(
      { detail: 'Refresh the payer for this project.' },
      { status: 409 },
    ),
  )
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Refresh the payer',
  )
  expect(screen.getByLabelText(vault)).toHaveValue('Vault / Revised')
  const next = link(data, data.choices[0])
  next.agreement = { date: null, reference: '' }
  await click('Refresh')
  expect(await screen.findByText(/Payer · Cedar · cedar-a/)).toBeVisible()
  expect(screen.queryByLabelText(vault)).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await click('Agreement signed')
  expect(await screen.findByLabelText(vault)).toHaveValue('')
  expect(write).toHaveBeenCalledExactlyOnceWith(`${path}/step`, {
    payer_id: cedar.id,
    item: 'agreement',
    date: '2027-12-01',
    reference: 'Vault / Revised',
  })
})

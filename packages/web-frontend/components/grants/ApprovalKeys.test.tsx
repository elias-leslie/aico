// @vitest-environment-options {"url":"https://aico.example/grants#approval-keys"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { type ApprovalKeys, decideInBrowser } from '@/lib/approval-keys'
import { ApprovalCard } from '../asks/ApprovalCard'
import { ApprovalKeySettings, GrantDecision } from './ApprovalKeys'

vi.mock(import('@/lib/approval-keys'), async (original) => ({
  ...(await original()),
  decideInBrowser: vi.fn(),
}))

const desktop = {
  fingerprint: '1111111111ABCDEF',
  credential_id: 'one',
  public_key: 'AQ',
  name: 'Desktop',
}
const travel = {
  fingerprint: '2222222222ABCDEF',
  credential_id: 'two',
  public_key: 'Ag',
}
const phone = {
  phone: 'example',
  fingerprint: '3333333333123456',
  name: 'Pixel',
}
const request = {
  id: 'test',
  minutes: 5,
  mobile_approval: true,
  title: 'Test an approval',
  grant: 'test',
  agent: 'Aico',
  reason: 'Practice',
  expires: Date.now() / 1000 + 300,
}

function showKeys(hardware = false) {
  const devices: ApprovalKeys = {
    browser: { rp: 'aico.example', keys: [{ ...desktop }, { ...travel }] },
    phones: { keys: [{ ...phone }] },
  }
  const client = new QueryClient()
  const posts: unknown[] = []
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/grants/keys') return Response.json(devices)
    const body = JSON.parse(String(options?.body))
    posts.push([url, body])
    if (url === '/api/grants/keys/name') {
      const device = [...devices.browser.keys, ...devices.phones.keys].find(
        (item) => item.fingerprint === body.fingerprint,
      )
      if (device) device.name = body.name
    }
    return Response.json({ ok: true })
  })
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={client}>
      <ApprovalKeySettings />
      <GrantDecision
        request={
          hardware
            ? {
                ...request,
                mobile_approval: false,
                approval_tier: 'hardware_key',
                grant: 'github-admin',
              }
            : request
        }
      />
    </QueryClientProvider>,
  )
  return { client, devices, posts, fetch }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('leads with the enrolled phone on a Needs you Chrome request and keeps keys optional', async () => {
  const client = new QueryClient()
  const devices = {
    browser: { rp: 'aico.example', keys: [desktop] },
    phones: { keys: [phone] },
  }
  vi.stubGlobal('fetch', async () => Response.json(devices))
  render(
    <QueryClientProvider client={client}>
      <ApprovalCard
        tap={{
          ...request,
          title: 'Open your main Chrome for 5 min?',
          requester: 'Laika',
          grant: 'owner-chrome',
          approval_tier: 'routine',
          expiresInS: 300,
          url: '/grants?request=test',
        }}
      />
    </QueryClientProvider>,
  )
  const guide = await screen.findByText('Open Aico Alerts on your phone.')
  const approve = screen.getByRole('button', { name: 'Approve with key' })
  expect(guide.parentElement).toHaveTextContent(
    'Find this request under Needs you and tap Approve. A security key is optional.',
  )
  expect(approve).not.toHaveClass('primary')
  expect(decideInBrowser).not.toHaveBeenCalled()
  devices.phones.keys.pop()
  await client.invalidateQueries({ queryKey: ['grant-keys'] })
  await waitFor(() => expect(guide).not.toBeInTheDocument())
  expect(approve).toHaveClass('primary')
})

it('renames by full fingerprint and offers both registered credentials', async () => {
  const { posts } = showKeys()
  await screen.findByText(travel.fingerprint)
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByText(travel.fingerprint)).toBeVisible()
  expect(screen.getByText('Desktop')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /Rename Security key/ }))
  const input = screen.getByRole('textbox')
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('maxlength', '40')
  fireEvent.change(input, { target: { value: '  Keychain  ' } })
  fireEvent.submit(input)
  expect(await screen.findByText('Keychain')).toBeVisible()
  expect(posts).toEqual([
    [
      '/api/grants/keys/name',
      { fingerprint: travel.fingerprint, name: 'Keychain' },
    ],
  ])
  expect(screen.getByRole('button', { name: /Rename Keychain/ })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'Approve with key' }))
  expect(decideInBrowser).toHaveBeenCalledWith(
    'aico.example',
    [desktop, expect.objectContaining(travel)],
    expect.objectContaining({ id: request.id }),
    'approve',
  )
})

it('cancels with Escape and clears a phone name without removing approval', async () => {
  const { posts } = showKeys()
  fireEvent.click(await screen.findByRole('button', { name: /Rename Pixel/ }))
  const input = screen.getByRole('textbox')
  expect(input).toHaveValue('Pixel')
  fireEvent.change(input, { target: { value: 'Another name' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  const rename = screen.getByRole('button', { name: /Rename Pixel/ })
  expect(rename).toHaveFocus()
  expect(posts).toHaveLength(0)
  fireEvent.click(rename)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: ' ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Clear name' }))
  expect(
    await screen.findByRole('button', { name: 'Rename Phone · 123456' }),
  ).toBeVisible()
  expect(posts).toEqual([
    ['/api/grants/keys/name', { fingerprint: phone.fingerprint, name: '' }],
  ])
})

it('keeps the draft open on invalid input or a failed save', async () => {
  const { fetch, posts } = showKeys()
  fireEvent.click(await screen.findByRole('button', { name: /Rename Desktop/ }))
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'My\tkey' } })
  fireEvent.submit(input)
  expect(await screen.findByRole('alert')).toHaveTextContent('40 characters')
  expect(posts).toHaveLength(0)
  fetch.mockResolvedValueOnce(
    Response.json({ detail: 'Key unavailable' }, { status: 404 }),
  )
  fireEvent.change(input, { target: { value: 'Home' } })
  fireEvent.submit(input)
  expect(await screen.findByRole('alert')).toHaveTextContent('Key unavailable')
  expect(input).toHaveValue('Home')
  expect(screen.getByText('Desktop')).toBeVisible()
})

it('never suggests a routine key for admin and reacts to a verified registration', async () => {
  const { client, devices } = showKeys(true)
  expect(
    await screen.findByRole('link', { name: /Set up a YubiKey/ }),
  ).toHaveAttribute('href', 'https://aico.example/grants#approval-keys')
  expect(screen.queryByRole('button', { name: 'Approve with key' })).toBeNull()
  expect(screen.queryByText(/Open Aico Alerts/)).toBeNull()
  devices.browser.keys[1] = { ...travel, hardware: true }
  await client.invalidateQueries({ queryKey: ['grant-keys'] })
  fireEvent.click(
    await screen.findByRole('button', { name: 'Approve with YubiKey' }),
  )
  expect(decideInBrowser).toHaveBeenCalledWith(
    'aico.example',
    [{ ...travel, hardware: true }],
    expect.objectContaining({ hardware: true }),
    'approve',
  )
})

it('does not offer removed keys after a refresh', async () => {
  const { client, devices } = showKeys()
  await screen.findByText(travel.fingerprint)
  devices.browser.keys.pop()
  await client.invalidateQueries({ queryKey: ['grant-keys'] })
  await waitFor(() => expect(screen.queryByText(travel.fingerprint)).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
  expect(decideInBrowser).toHaveBeenCalledWith(
    'aico.example',
    [desktop],
    expect.anything(),
    'deny',
  )
})

it('identifies the device at removal and keeps the label out of revocation', async () => {
  const { posts } = showKeys()
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true)
  fireEvent.click(
    await screen.findByRole('button', {
      name: /Remove phone approval for Pixel/,
    }),
  )
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('Pixel · 123456'),
  )
  expect(posts).toHaveLength(0)
  fireEvent.click(
    screen.getByRole('button', { name: /Remove key for Desktop/ }),
  )
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('Desktop · ABCDEF'),
  )
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining(desktop.fingerprint),
  )
  expect(posts).toEqual([
    [
      '/api/grants/browser/revoke',
      {
        credential_id: desktop.credential_id,
        public_key: desktop.public_key,
        fingerprint: desktop.fingerprint,
      },
    ],
  ])
})

it('offers the hardware drill only after verification and requests no admin access', async () => {
  const { client, devices, posts } = showKeys()
  await screen.findByText(travel.fingerprint)
  expect(
    screen.queryByRole('button', { name: 'Test a verified YubiKey' }),
  ).toBeNull()
  devices.browser.keys[1] = { ...travel, hardware: true }
  await client.invalidateQueries({ queryKey: ['grant-keys'] })
  fireEvent.click(
    await screen.findByRole('button', { name: 'Test a verified YubiKey' }),
  )
  await waitFor(() => expect(posts).toEqual([['/api/grants/test-yubikey', {}]]))
})

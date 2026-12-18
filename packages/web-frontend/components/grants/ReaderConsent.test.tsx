// @vitest-environment-options {"url":"https://aico.example/grants"}
import { act, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReaderConsent } from './ReaderConsent'

const signed = {
  grant: 'cloudflare-backups',
  id: 'a'.repeat(32),
  title: 'Example',
  reason: 'Backup',
  agent: 'Aico',
  state: 'signed',
  expires: 100,
}
afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/grants')
})
it('only follows the approved request once, never on a normal page visit or before signing', async () => {
  const authorize = 'https://mcp.cloudflare.com/authorize?state=fixture'
  const assign = vi.fn()
  vi.stubGlobal('location', { ...window.location, assign })
  const fetcher = vi.fn(async () => Response.json({ authorize }))
  vi.stubGlobal('fetch', fetcher)
  const { rerender, container } = render(<ReaderConsent />)
  expect(container).toBeEmptyDOMElement()
  for (const fields of [
    { state: 'pending' },
    { state: 'denied' },
    { state: 'used' },
    { grant: 'other' },
  ])
    rerender(<ReaderConsent request={{ ...signed, ...fields }} />)
  expect(fetcher).not.toHaveBeenCalled()
  rerender(
    <StrictMode>
      <ReaderConsent request={signed} />
    </StrictMode>,
  )
  await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(authorize))
  rerender(
    <StrictMode>
      <ReaderConsent request={{ ...signed }} />
    </StrictMode>,
  )
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    '/api/logins/cloudflare/readers/confirm',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ id: signed.id }),
    }),
  )
})
it.each([
  'https://mcp.cloudflare.com.evil.test/authorize',
  'https://mcp.cloudflare.com/other',
  'https://user@mcp.cloudflare.com/authorize',
  'http://mcp.cloudflare.com/authorize',
])('blocks unexpected destinations', async (authorize) => {
  const assign = vi.fn()
  vi.stubGlobal('location', { ...window.location, assign })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ authorize })),
  )
  await act(async () => {
    render(<ReaderConsent request={signed} />)
  })
  expect(screen.getByRole('alert')).toHaveTextContent('could not finish')
  expect(assign).not.toHaveBeenCalled()
})
it.each([
  'connected',
  'denied',
  'failed-browser',
  'failed-exchange',
  'failed-permissions',
  'failed-account',
  'failed-target',
  'failed-save',
])('explains %s on return and strips the result from the URL', async (code) => {
  window.history.replaceState(
    null,
    '',
    '/grants?cloudflare=' + code + '&keep=yes',
  )
  render(<ReaderConsent />)
  expect(
    screen.getByRole(code === 'connected' ? 'status' : 'alert'),
  ).toBeVisible()
  expect(window.location.search).toBe('?keep=yes')
})

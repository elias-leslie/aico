import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Page from './page'

const key = {
  label: 'Sample project',
  project: 'sample',
  revision: 'a'.repeat(64),
}
const email = 'recipient@example.test'
const endpoint = '/api/logins/recovery'
function show(response: Response) {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
  vi.stubGlobal('fetch', request)
  render(<Page />)
  return request
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('requires a named person and deliberate approval for this project and key', async () => {
  const request = show(
    Response.json({
      keys: [{ ...key, people: [{ name: 'Recipient', email }] }],
    }),
  )
  const button = await screen.findByRole('button', { name: 'Allow download' })
  expect(button).toBeDisabled()
  fireEvent.change(
    screen.getByRole('combobox', { name: 'Project collaborator' }),
    { target: { value: email } },
  )
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(button)
  const revoke = await screen.findByRole('button', {
    name: 'Revoke download access',
  })
  expect(screen.getByRole('status')).toHaveTextContent(email)
  expect(request).toHaveBeenLastCalledWith(
    endpoint + '/grant',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        action: 'allow',
        project: key.project,
        revision: key.revision,
        email,
      }),
    }),
  )
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(revoke)
  expect(await screen.findByRole('combobox')).toHaveValue('')
  expect(request).toHaveBeenLastCalledWith(
    endpoint + '/grant',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        action: 'revoke',
        project: key.project,
        revision: key.revision,
        email,
      }),
    }),
  )
})

it('gives a recipient just the native file form without reading the key in JavaScript', async () => {
  const request = show(Response.json({ keys: [key] }))
  const download = await screen.findByRole('button', {
    name: 'Download recovery key',
  })
  expect(download.closest('form')).toHaveAttribute('method', 'post')
  expect(download.closest('form')).toHaveAttribute(
    'action',
    endpoint + '/download/sample/' + key.revision,
  )
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
})

it('keeps downloads hidden when the hub requires sign-in', async () => {
  show(Response.json({ detail: 'Sign in to Aico again.' }, { status: 403 }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Sign in to Aico again.',
  )
  expect(screen.queryByRole('button')).toBeNull()
})

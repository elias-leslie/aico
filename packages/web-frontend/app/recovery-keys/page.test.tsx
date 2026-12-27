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

it('adds and revokes a second download without displacing the first person', async () => {
  const second = 'second@example.test'
  const request = show(
    Response.json({
      keys: [
        {
          ...key,
          project: 'seeyousunday',
          recipients: [email],
          people: [
            { name: 'Recipient', email },
            { name: 'Second', email: second },
          ],
        },
      ],
    }),
  )
  expect(
    await screen.findByRole('button', { name: 'Revoke access for ' + email }),
  ).toBeEnabled()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: second } })
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(screen.getByRole('button', { name: 'Allow download' }))
  const remove = await screen.findByRole('button', {
    name: 'Revoke access for ' + second,
  })
  request.mockResolvedValueOnce(Response.json({ ok: true }))
  fireEvent.click(remove)
  expect(await screen.findByRole('combobox')).toBeEnabled()
  expect(
    screen.getByRole('button', { name: 'Revoke access for ' + email }),
  ).toBeEnabled()
  expect(
    JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)),
  ).toMatchObject({ action: 'revoke', email: second })
})

it('offers only live project targets, and a link never approves a reader', async () => {
  const project = 'seeyousunday'
  const job = project + '-development-hunt-master'
  const target = {
    project,
    job,
    label: 'SeeYouSunday',
    account: 'a'.repeat(32),
    database: '1'.repeat(36),
    databaseName: job,
    enabled: false,
  }
  window.history.replaceState({}, '', '/recovery-keys#reader-' + job)
  try {
    const request = show(Response.json({ keys: [], readerProject: project }))
    request.mockResolvedValueOnce(
      Response.json({
        readers: [],
        jobs: [target, { ...target, project: 'other', job: 'other-job' }],
      }),
    )
    const button = await screen.findByRole('button', {
      name: 'Allow read access',
    })
    expect(screen.getByRole('combobox')).toHaveValue(job)
    expect(screen.queryByText('other-job')).toBeNull()
    expect(request).toHaveBeenCalledTimes(2)
    request.mockResolvedValueOnce(Response.json({ ok: true }))
    fireEvent.click(button)
    expect(
      await screen.findByRole('button', { name: 'Stop read access' }),
    ).toBeEnabled()
    expect(request).toHaveBeenLastCalledWith(
      '/api/logins/cloudflare/readers',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          project,
          reader: job,
          account: target.account,
          database: target.database,
          enabled: true,
        }),
      }),
    )
  } finally {
    window.history.replaceState({}, '', '/')
  }
})

it('explains and confirms the combined site and database request in one browser action', async () => {
  const project = 'seeyousunday'
  const target = {
    project,
    label: 'SeeYouSunday',
    account: 'a'.repeat(32),
    database: '1'.repeat(36),
    databaseName: 'local',
    metadataReady: true,
    d1: false,
    metadata: false,
  }
  window.history.replaceState({}, '', '/recovery-keys#reader-both')
  try {
    const request = show(Response.json({ keys: [], readerProject: project }))
    request.mockResolvedValueOnce(Response.json({ readers: [target] }))
    const button = await screen.findByRole('button', {
      name: 'Allow read access',
    })
    expect(screen.getByRole('combobox')).toHaveValue('both')
    expect(
      screen.getByText(/verified local project agents/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Scheduled backups can read site settings/),
    ).toBeInTheDocument()
    request.mockResolvedValueOnce(Response.json({ ok: true }))
    fireEvent.click(button)
    expect(
      await screen.findByRole('button', { name: 'Stop read access' }),
    ).toBeEnabled()
    expect(screen.getByRole('combobox')).toHaveValue('d1')
    expect(
      JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)),
    ).toMatchObject({ reader: 'both', enabled: true })
  } finally {
    window.history.replaceState({}, '', '/')
  }
})

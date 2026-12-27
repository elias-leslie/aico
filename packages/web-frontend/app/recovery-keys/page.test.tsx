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

it('requires an explicit action for the named person and confirms it with the hub', async () => {
  const shared = { ...key, people: [{ name: 'Recipient', email }] }
  const request = show(Response.json({ keys: [shared] }))
  const button = await screen.findByRole('button', {
    name: 'Allow download for Recipient',
  })
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByRole('status')).toHaveTextContent('Cannot download')
  expect(screen.getByRole('status')).toHaveTextContent(email)
  expect(request).toHaveBeenCalledTimes(1)
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(
      Response.json({ keys: [{ ...shared, granted: email }] }),
    )
  fireEvent.click(button)
  expect(button).toBeDisabled()
  const revoke = await screen.findByRole('button', {
    name: 'Revoke access for Recipient',
  })
  expect(screen.getByRole('status')).toHaveTextContent('Can download')
  expect(request).toHaveBeenNthCalledWith(
    2,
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
  expect(request).toHaveBeenLastCalledWith(endpoint, { cache: 'no-store' })
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ keys: [shared] }))
  fireEvent.click(revoke)
  expect(
    await screen.findByRole('button', { name: 'Allow download for Recipient' }),
  ).toBeEnabled()
  expect(request).toHaveBeenNthCalledWith(
    4,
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

it('shows each current grant without displacing another person', async () => {
  const second = 'second@example.test'
  const list = (recipients: string[]) =>
    Response.json({
      keys: [
        {
          ...key,
          project: 'seeyousunday',
          recipients,
          people: [
            { name: 'Recipient', email },
            { name: 'Second', email: second },
          ],
        },
      ],
    })
  const request = show(list([email]))
  expect(
    await screen.findByRole('button', { name: 'Revoke access for Recipient' }),
  ).toBeEnabled()
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(list([email, second]))
  fireEvent.click(
    screen.getByRole('button', { name: 'Allow download for Second' }),
  )
  const remove = await screen.findByRole('button', {
    name: 'Revoke access for Second',
  })
  expect(screen.getAllByText('Can download')).toHaveLength(2)
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(list([email]))
  fireEvent.click(remove)
  expect(
    await screen.findByRole('button', { name: 'Allow download for Second' }),
  ).toBeEnabled()
  expect(
    screen.getByRole('button', { name: 'Revoke access for Recipient' }),
  ).toBeEnabled()
  expect(
    JSON.parse(String(request.mock.calls.at(-2)?.[1]?.body)),
  ).toMatchObject({ action: 'revoke', email: second })
})

it('never shows an unconfirmed grant, even on a successful POST', async () => {
  const snapshot = () =>
    Response.json({
      keys: [
        { ...key, recipients: [], people: [{ name: 'Recipient', email }] },
      ],
    })
  const request = show(snapshot())
  const allow = await screen.findByRole('button', {
    name: 'Allow download for Recipient',
  })
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(snapshot())
  fireEvent.click(allow)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /could not confirm/i,
  )
  expect(screen.getByRole('status')).toHaveTextContent('Cannot download')
  expect(screen.queryByRole('button', { name: /revoke/i })).toBeNull()
})

it('removes stale controls if it cannot verify the current recipients after a change', async () => {
  const request = show(
    Response.json({
      keys: [
        { ...key, recipients: [email], people: [{ name: 'Recipient', email }] },
      ],
    }),
  )
  const revoke = await screen.findByRole('button', {
    name: 'Revoke access for Recipient',
  })
  request
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(revoke)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not verify access',
  )
  expect(screen.queryByRole('button')).toBeNull()
})

it('does not displace the current recipient for a single-recipient project', async () => {
  show(
    Response.json({
      keys: [
        {
          ...key,
          granted: email,
          people: [
            { name: 'Recipient', email },
            { name: 'Second', email: 'second@example.test' },
          ],
        },
      ],
    }),
  )
  expect(
    await screen.findByRole('button', { name: 'Revoke access for Recipient' }),
  ).toBeEnabled()
  expect(screen.queryByRole('button', { name: /Allow download/i })).toBeNull()
})

it('keeps old grants revocable without offering to grant a former member', async () => {
  show(Response.json({ keys: [{ ...key, recipients: [email], people: [] }] }))
  expect(
    await screen.findByRole('button', { name: 'Revoke access for ' + email }),
  ).toBeEnabled()
  expect(screen.getByRole('status')).toHaveTextContent('No project access')
  expect(screen.queryByRole('button', { name: /Allow download/i })).toBeNull()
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

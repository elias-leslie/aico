import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Team, TeamMessage } from '@/lib/api/project-team'
import { emptyDraft, TeamComposer } from './TeamComposer'
import { TeamDrive } from './TeamDrive'
import { driveLink, driveLinks, driveText } from './TeamDriveLinks'
import { TeamMessages } from './TeamMessages'

const id = '1p9yVcSz62YW7rBfM4q85G8xTWtPQkRdfAmN_LD0uZos'
const doc = `https://docs.google.com/document/d/${id}/edit`
const wire =
  'https://docs.google.com/document/d/%31p9yVcSz62YW7rBf%4d4q85G8xTWtPQkRd%66AmN_LD0uZos/edit'
const sheet = `https://docs.google.com/spreadsheets/d/${id}/edit`
const folder = 'https://drive.google.com/drive/folders/1project'
const message: TeamMessage = {
  id: 'first',
  name: 'Nate',
  author: 'nate',
  at: 1,
  state: 'published',
  unread: false,
  text: `Design — ${wire}`,
  mentions: [],
  notified: false,
  attachments: [],
}
const team: Team = {
  roomId: 'room/one',
  revision: 'revision',
  older: true,
  localHistory: false,
  canSend: true,
  remote: true,
  enabled: true,
  members: [],
  me: 'me',
  messages: [message, { ...message, id: 'second' }],
  unread: 0,
  heartbeatMs: 20000,
}

function setup() {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const client = new QueryClient()
  function show(children: React.ReactNode) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return { request, show }
}

function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Drive' }))
}

it('adds only the canonical link to a draft and sends a navigable v1 URL without a file upload', async () => {
  const { request, show } = setup()
  const send = vi.fn().mockResolvedValue(undefined)
  request.mockResolvedValueOnce(Response.json({ folderId: '1project' }))
  function Composer() {
    const [draft, save] = useState({ ...emptyDraft, text: 'Please review' })
    return (
      <TeamComposer
        team={team}
        draft={draft}
        project="my app"
        save={save}
        send={send}
      />
    )
  }
  render(show(<Composer />))
  expect(request).not.toHaveBeenCalled()
  open()
  const project = await screen.findByRole('link', {
    name: 'Open project folder',
  })
  expect(project).toHaveAttribute('href', folder)
  expect(project).toHaveAttribute('rel', 'noopener noreferrer')
  expect(request).toHaveBeenCalledWith(
    '/api/projects/my%20app/team/drive?roomId=room%2Fone',
    {
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    },
  )
  const input = screen.getByRole('textbox', { name: 'Google Drive link' })
  fireEvent.change(input, { target: { value: `${doc}?resourcekey=private` } })
  expect(screen.getByText(/needs a resource key/)).toBeVisible()
  expect(screen.queryByText('Add to draft')).toBeNull()
  fireEvent.change(input, {
    target: { value: `${doc}?usp=sharing#heading=h.abc` },
  })
  fireEvent.change(screen.getByRole('textbox', { name: 'Name (optional)' }), {
    target: { value: 'Project scope' },
  })
  fireEvent.click(screen.getByText('Add to draft'))
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Message the team')).toHaveValue(
    `Please review\nProject scope — ${doc}`,
  )
  await waitFor(() =>
    expect(screen.getByLabelText('Message the team')).toHaveFocus(),
  )
  fireEvent.click(screen.getByLabelText('Send message'))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: team.roomId,
        text: `Please review\nProject scope — ${wire}`,
        attachments: [],
      }),
    ),
  )
  expect(decodeURIComponent(new URL(wire).href)).toBe(doc)
  expect(request).toHaveBeenCalledOnce()
})

it('reuses room links, finds earlier links on demand and opens them with the viewer’s own access', async () => {
  const { request, show } = setup()
  const add = vi.fn()
  request
    .mockResolvedValueOnce(Response.json({ folderId: null }))
    .mockResolvedValueOnce(
      Response.json({
        older: false,
        messages: [{ ...message, id: 'before', text: `Art — ${folder}` }],
      }),
    )
  render(show(<TeamDrive team={team} project="app" add={add} />))
  open()
  expect(await screen.findByText('Open your Drive')).toBeVisible()
  expect(screen.getByRole('link', { name: /Design/ })).toHaveAttribute(
    'href',
    doc,
  )
  expect(screen.getAllByRole('button', { name: 'Attach Design' })).toHaveLength(
    1,
  )
  fireEvent.click(screen.getByText('Check earlier messages'))
  const art = await screen.findByRole('link', { name: /Art/ })
  expect(art).toHaveAttribute('href', folder)
  expect(art).toHaveAttribute('target', '_blank')
  expect(request.mock.calls[1][0]).toBe(
    '/api/projects/app/team/history?roomId=room%2Fone&before=first',
  )
  fireEvent.click(screen.getByRole('button', { name: 'Attach Art' }))
  expect(add).toHaveBeenCalledWith(`Art — ${folder}`)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps a Drive link through unrelated messages and updates its name and author when shared again', async () => {
  const { request, show } = setup()
  request.mockResolvedValueOnce(Response.json({ folderId: null }))
  const drive = (messages: TeamMessage[]) =>
    show(<TeamDrive project="app" team={{ ...team, messages }} />)
  const view = render(drive([message]))
  open()
  const original = await screen.findByRole('link', {
    name: /Design.*From Nate/,
  })
  view.rerender(drive([message, { ...message, id: 'notes', text: 'Notes' }]))
  expect(screen.getByRole('link', { name: /Design/ })).toBe(original)
  view.rerender(
    drive([
      message,
      { ...message, id: 'new', name: 'Sam', text: `Updated — ${wire}` },
    ]),
  )
  expect(
    await screen.findByRole('link', { name: /Updated.*From Sam/ }),
  ).toHaveAttribute('href', doc)
  expect(screen.queryByRole('link', { name: /Design/ })).toBeNull()
  expect(request).toHaveBeenCalledOnce()
})

it('keeps earlier pages and links that move off the live window while the library is open', async () => {
  const { request, show } = setup()
  request
    .mockResolvedValueOnce(Response.json({ folderId: null }))
    .mockResolvedValueOnce(
      Response.json({
        older: true,
        messages: [{ ...message, id: 'before', text: `Art — ${folder}` }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ older: false, messages: [] }))
  const second = { ...message, id: 'second', text: 'Notes' }
  const view = render(
    show(
      <TeamDrive
        project="app"
        team={{ ...team, messages: [message, second] }}
      />,
    ),
  )
  open()
  await screen.findByText('Open your Drive')
  fireEvent.click(screen.getByText('Check earlier messages'))
  await screen.findByRole('link', { name: /Art/ })
  view.rerender(
    show(
      <TeamDrive
        project="app"
        team={{
          ...team,
          messages: [
            second,
            { ...message, id: 'third', text: `Data — ${folder}2` },
          ],
        }}
      />,
    ),
  )
  for (const name of [/Design/, /Art/, /Data/])
    expect(screen.getByRole('link', { name })).toBeVisible()
  fireEvent.click(screen.getByText('Check earlier messages'))
  await waitFor(() =>
    expect(request.mock.calls[2][0]).toBe(
      '/api/projects/app/team/history?roomId=room%2Fone&before=before',
    ),
  )
  expect(request).toHaveBeenCalledTimes(3)
  view.rerender(
    show(
      <TeamDrive
        project="app"
        team={{ ...team, retractions: 1, messages: [second] }}
      />,
    ),
  )
  expect(screen.queryByRole('link', { name: /Design|Art/ })).toBeNull()
})

it('clears prior folder, links and input on audience change and cancels closed folder requests', async () => {
  const { request, show } = setup()
  request
    .mockResolvedValueOnce(Response.json({ folderId: '1project' }))
    .mockImplementationOnce(() => new Promise(() => {}))
  const add = vi.fn()
  const view = render(show(<TeamDrive team={team} project="app" add={add} />))
  open()
  await screen.findByText('Open project folder')
  fireEvent.change(screen.getByLabelText('Google Drive link'), {
    target: { value: sheet },
  })
  view.rerender(
    show(
      <TeamDrive
        project="app"
        team={{ ...team, roomId: 'other', messages: [] }}
        add={add}
      />,
    ),
  )
  expect(screen.queryByText('Open project folder')).toBeNull()
  expect(screen.queryByText('Design')).toBeNull()
  expect(screen.getByLabelText('Google Drive link')).toHaveValue('')
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  await waitFor(() =>
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true),
  )
})

it('supports read-only browsing and includes Drive links when filtering files', async () => {
  const { request, show } = setup()
  request.mockResolvedValueOnce(Response.json({ folderId: '1project' }))
  render(
    show(
      <TeamMessages
        project="app"
        team={{
          ...team,
          canSend: false,
          messages: [
            message,
            { ...message, text: 'Ordinary message', id: 'two' },
          ],
        }}
        local={false}
        topic=""
        choose={vi.fn()}
        visible
        read={vi.fn()}
        searching
        closeSearch={vi.fn()}
      />,
    ),
  )
  expect(screen.getByText('Ordinary message')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Files' }))
  expect(screen.queryByText('Ordinary message')).toBeNull()
  expect(screen.getByRole('link', { name: doc })).toHaveAttribute('href', doc)
  expect(screen.getByText('Drive access required')).toBeVisible()
  open()
  expect(await screen.findByText('Open project folder')).toBeVisible()
  expect(screen.queryByLabelText('Google Drive link')).toBeNull()
  expect(screen.queryByText('Attach')).toBeNull()
})

it('normalizes Drive account selectors without forwarding sharing or sheet parameters', () => {
  expect(
    driveLink(`${sheet.replace('/d/', '/u/2/d/')}?usp=drive_link#gid=123`)
      ?.href,
  ).toBe(sheet)
  expect(driveLink(folder.replace('/folders/', '/u/1/folders/'))?.href).toBe(
    folder,
  )
  expect(driveLink(folder.replace('/folders/', '/mobile/folders/'))?.href).toBe(
    folder,
  )
  expect(
    driveLink(folder.replace('/folders/', '/u/0/mobile/folders/'))?.href,
  ).toBe(folder)
  expect(driveLink(doc.replace('/d/', '/mobile/d/'))).toBeNull()
  expect(
    driveText(`Review ${doc.replace('/d/', '/u/0/d/')}?usp=sharing.`, 'wire'),
  ).toBe(`Review ${wire}.`)
  const file = `https://drive.google.com/file/d/${id}/view`
  expect(driveLink(`${file}?usp=sharing`)?.href).toBe(file)
  expect(driveText(`See ${wire}`, 'href')).toBe(`See ${doc}`)
  expect(driveText(`See ${doc}`, 'wire')).toBe(`See ${wire}`)
  expect(driveText(`See ${doc}.`, 'wire')).toBe(`See ${wire}.`)
  expect(driveLinks(`https://example.org — ${wire}.`)[0].name).toBe('')
  expect(driveText(`${doc}?token=private`, 'wire')).toBe(`${doc}?token=private`)
})

it('hides loaded links and the picker if access has changed', async () => {
  const { request, show } = setup()
  request.mockResolvedValueOnce(
    Response.json({ detail: 'Changed' }, { status: 409 }),
  )
  render(show(<TeamDrive team={team} project="app" add={vi.fn()} />))
  open()
  expect(await screen.findByRole('alert')).toHaveTextContent('Reopen Team')
  expect(screen.queryByLabelText('Google Drive link')).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
})

it('rejects lookalike hosts, credentials, keys, ambiguous paths and encoded secrets', () => {
  for (const raw of [
    doc.replace('https:', 'http:'),
    doc.replace('docs.', 'docs.google.com@evil.'),
    doc.replace('docs.', 'user:pass@docs.'),
    doc.replace('google.com', 'google.com.example.org'),
    doc.replace('google.com', 'google.com:444'),
    doc.replace('/d/', '/../../document/d/'),
    doc.replace(id, '%2e%2e'),
    doc.replace(id, 'aa%2fbb'),
    doc.replace(id, `ghp_${'x'.repeat(35)}`),
    doc.replace(id, `%67hp_${'x'.repeat(35)}`),
    `${doc}?resourcekey=private`,
    `${doc}?%72esourcekey=private`,
    `${doc}?access_token=private`,
    `${doc}?usp=sharing#resourcekey=private`,
    'https://drive.google.com/drive/folders/root',
    'https://drive.google.com/drive/folders/1project/../../my-drive',
  ])
    expect(driveLink(raw)).toBeNull()
})

it('lets a solo project use Drive without setting up folder sharing', async () => {
  const { request, show } = setup()
  const add = vi.fn()
  const solo: Team = {
    ...team,
    remote: false,
    older: false,
    messages: [],
    members: [
      {
        id: 'me',
        name: 'Owner',
        state: 'online',
        focus: null,
        lastSeen: null,
        sessions: [],
      },
    ],
  }
  request.mockResolvedValueOnce(Response.json({ folderId: null }))
  render(show(<TeamDrive team={solo} project="one" add={add} />))
  open()
  expect(await screen.findByText('Open your Drive')).toHaveAttribute(
    'href',
    'https://drive.google.com/drive/my-drive',
  )
  expect(screen.getByText(/Use your own Google account/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('Google Drive link'), {
    target: { value: folder },
  })
  fireEvent.click(screen.getByText('Add to draft'))
  expect(add).toHaveBeenCalledWith(folder)
})

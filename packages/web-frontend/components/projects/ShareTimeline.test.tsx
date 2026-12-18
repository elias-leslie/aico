import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Milestones } from './Milestones'
import { sharingKey } from './ShareTimeline'

const pilot = {
  id: 'pilot',
  version: 'one',
  title: 'January pilot',
  target: '2027-01-20',
  confirmed: true,
  done: false,
  scope: 'Private scope',
  waitingOn: 'Private dependency',
  checkOn: '2027-01-18',
}
const defaults = {
  version: 'v1',
  milestoneVersions: { pilot: 'one' },
  sender: 'owner@example.com',
  recipient: 'client@example.com',
  active: false,
  subject: 'Timeline review',
  message: 'Please review.\n\n[Timeline link]',
  feedback: [],
}
const dateChange = {
  id: 'f1',
  kind: 'date',
  from: defaults.recipient,
  at: Date.UTC(2027, 0, 14),
  milestoneId: pilot.id,
  target: '2027-01-22',
  note: 'Can we move this to Friday?',
  applicable: true,
}
function show(overrides: Record<string, unknown> = {}, milestones = [pilot]) {
  const state = {
    share: { ...defaults, ...overrides } as Record<string, unknown>,
    milestones,
  }
  const change = vi.fn<(body: unknown) => Response>()
  const api = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/projects/other/milestones/share')
      return Response.json({
        ...defaults,
        subject: 'Another project',
        recipient: 'other@example.com',
      })
    if (url === '/api/projects/other/milestones')
      return Response.json({ today: '2027-01-14', milestones: [pilot] })
    if (url === '/api/projects/orchard/milestones/share')
      return init?.method === 'POST'
        ? change(JSON.parse(String(init.body)))
        : Response.json(state.share)
    if (url !== '/api/projects/orchard/milestones') throw new Error(url)
    if (init?.method === 'POST') {
      const { milestone } = JSON.parse(String(init.body))
      state.milestones = [{ ...pilot, ...milestone, version: 'two' }]
      state.share = {
        ...state.share,
        version: 'v2',
        milestoneVersions: { pilot: 'two' },
      }
    }
    return Response.json({ today: '2027-01-14', milestones: state.milestones })
  })
  vi.stubGlobal('fetch', api)
  const client = new QueryClient()
  const page = (id: string) => (
    <QueryClientProvider client={client}>
      <Milestones project={id} />
    </QueryClientProvider>
  )
  const view = render(page('orchard'))
  return {
    state,
    change,
    api,
    client,
    switchProject: (id: string) => view.rerender(page(id)),
  }
}
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const openShare = async () =>
  fireEvent.click(await screen.findByRole('button', { name: /Share timeline/ }))
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})
it('keeps email edits scoped to the selected project', async () => {
  const { switchProject, change } = show()
  await openShare()
  fill('Subject', 'Orchard only')
  fill('Message', 'Do not send elsewhere.\n[Timeline link]')
  switchProject('other')
  await openShare()
  expect(screen.getByLabelText('Subject')).toHaveValue('Another project')
  expect(screen.getByLabelText('Message')).toHaveValue(defaults.message)
  expect(screen.getByText('other@example.com')).toBeVisible()
  expect(change).not.toHaveBeenCalled()
})
it('prevents a share refresh from sending a different version than the roadmap on screen', async () => {
  const { state, change, client } = show()
  await openShare()
  fill('Subject', 'Draft stays mine')
  state.share = {
    ...state.share,
    version: 'v2',
    milestoneVersions: { pilot: 'two' },
  }
  await act(async () => {
    await client.refetchQueries({ queryKey: sharingKey('orchard') })
  })
  await screen.findByRole('button', { name: 'Refresh timeline' })
  expect(button('Approve & send')).toBeDisabled()
  expect(button('Share in Aico')).toBeDisabled()
  fireEvent.click(button('Share in Aico'))
  fireEvent.click(button('Approve & send'))
  expect(change).not.toHaveBeenCalled()
  state.milestones = [{ ...pilot, title: 'New pilot', version: 'two' }]
  fireEvent.click(button('Refresh timeline'))
  await screen.findByRole('button', { name: /New pilot/ })
  await waitFor(() => expect(button('Approve & send')).toBeEnabled())
  expect(button('Share in Aico')).toBeEnabled()
  expect(screen.getByLabelText('Subject')).toHaveValue('Draft stays mine')
  expect(change).not.toHaveBeenCalled()
})
it('asks the owner to confirm a tentative date that worked for the reviewer', async () => {
  const approved = { ...dateChange, target: pilot.target, note: undefined }
  const { state, change } = show({ active: true, feedback: [approved] }, [
    { ...pilot, confirmed: false },
  ])
  change.mockImplementationOnce(() => {
    state.share = {
      ...state.share,
      feedback: [],
      version: 'v2',
      milestoneVersions: { pilot: 'two' },
    }
    state.milestones = [{ ...pilot, version: 'two' }]
    return Response.json(state.share)
  })
  expect(
    await screen.findByText('This date works for the reviewer.'),
  ).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
  expect(button(/January pilot/)).toHaveTextContent('Tentative')
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(button('Confirm date'))
  await waitFor(() =>
    expect(button(/January pilot/)).toHaveTextContent('Confirmed'),
  )
  expect(change).toHaveBeenCalledWith({
    action: 'apply',
    version: 'v1',
    id: 'f1',
  })
})
it('fetches new feedback when Needs you links back to an open roadmap', async () => {
  const { state, change } = show({ active: true })
  await screen.findByRole('button', { name: /Share timeline/ })
  state.share = { ...state.share, feedback: [dateChange] }
  act(() => {
    window.history.replaceState(
      null,
      '',
      '/projects?id=orchard&tab=roadmap#milestones',
    )
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
  expect(await screen.findByText(dateChange.note)).toBeVisible()
  expect(change).not.toHaveBeenCalled()
})
it('can check delivery without resending when the server still shows a send in progress', async () => {
  const { state, change } = show({ active: true, status: 'sending' })
  await openShare()
  expect(button('Approve & send')).toBeDisabled()
  state.share = { ...state.share, status: 'unconfirmed' }
  fireEvent.click(button('Check status'))
  expect(await screen.findByText(/Delivery unconfirmed/)).toHaveTextContent(
    'Any previous timeline link has been replaced.',
  )
  expect(button('Revoke link')).toBeEnabled()
  expect(change).not.toHaveBeenCalled()
})

it('shares, updates and revokes an in-app timeline without Gmail or email content', async () => {
  const { change } = show({ sender: null })
  const active = { ...defaults, sender: null, status: 'shared', active: true }
  change
    .mockReturnValueOnce(Response.json({ ...active, version: 'v2' }))
    .mockReturnValueOnce(Response.json({ ...active, version: 'v3' }))
    .mockReturnValueOnce(
      Response.json({ ...defaults, sender: null, version: 'v4' }),
    )
  await openShare()
  expect(screen.getByText(/open this copy from Plan/)).toBeVisible()
  expect(screen.getByText('Shares without email')).toBeVisible()
  fill('Subject', 'Private draft')
  fill('Message', 'Not ready to send')
  expect(button('Approve & send')).toBeDisabled()
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(button('Share in Aico'))
  expect(
    await screen.findByText(
      /Shared in Aico with client@example.com. No email sent/,
    ),
  ).toBeVisible()
  await openShare()
  expect(screen.getByText(/replaces the previous link/)).toBeVisible()
  expect(screen.getByLabelText('Subject')).toHaveValue('Private draft')
  fireEvent.click(button('Update in Aico'))
  await screen.findByText(
    /Shared in Aico with client@example.com. No email sent/,
  )
  await openShare()
  fireEvent.click(button('Revoke link'))
  expect(await screen.findByText('Timeline link revoked.')).toBeVisible()
  expect(change.mock.calls).toEqual([
    [{ action: 'share', approveShare: true, version: 'v1' }],
    [{ action: 'share', approveShare: true, version: 'v2' }],
    [{ action: 'revoke', version: 'v3' }],
  ])
})
it('previews the limited snapshot and requires an explicit send with a single standalone link', async () => {
  const { change } = show()
  change
    .mockReturnValueOnce(
      Response.json({
        ...defaults,
        version: 'v2',
        active: true,
        status: 'sent',
      }),
    )
    .mockReturnValueOnce(Response.json({ ...defaults, version: 'v3' }))
  await openShare()
  const email = within(
    screen.getByRole('group', { name: 'Share in Aico or email' }),
  )
  expect(email.getByText(defaults.sender)).toBeVisible()
  expect(email.getByText(defaults.recipient)).toBeVisible()
  expect(
    email.getByText(/Notes, check-ins and AI reviews stay private/),
  ).toBeVisible()
  expect(
    email.getByRole('link', { name: 'Preview shared timeline' }),
  ).toHaveAttribute('href', '/review-timeline?project=orchard&id=preview')
  expect(screen.getByLabelText('Message')).toHaveValue(defaults.message)
  for (const invalid of [
    'No link',
    'Open [Timeline link]',
    '[Timeline link]\n[Timeline link]',
  ]) {
    fill('Message', invalid)
    expect(button('Approve & send')).toBeDisabled()
  }
  const message = 'Can you check these dates?\n[Timeline link]'
  fill('Message', message)
  fill('Subject', 'Please check the dates')
  fireEvent.keyDown(screen.getByLabelText('Subject'), { key: 'Enter' })
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(button('Approve & send'))
  expect(
    await screen.findByText('Timeline sent to client@example.com.'),
  ).toBeVisible()
  expect(change).toHaveBeenCalledWith({
    action: 'send',
    version: 'v1',
    approveSend: true,
    subject: 'Please check the dates',
    message,
  })
  await openShare()
  expect(screen.getByText(/replaces the previous link/)).toBeVisible()
  fireEvent.click(button('Revoke link'))
  expect(await screen.findByText('Timeline link revoked.')).toBeVisible()
  expect(change).toHaveBeenLastCalledWith({ action: 'revoke', version: 'v2' })
})
it('keeps unsent edits while dates change and sends only with the updated timeline version', async () => {
  const { change } = show()
  change.mockReturnValueOnce(
    Response.json({
      ...defaults,
      version: 'v3',
      milestoneVersions: { pilot: 'two' },
      active: true,
      status: 'sent',
    }),
  )
  await openShare()
  const message = 'Does this date work?\n[Timeline link]'
  fill('Subject', 'Updated estimate')
  fill('Message', message)
  fireEvent.click(button(/January pilot/))
  fireEvent.click(button('Edit'))
  fill('Target date', '2027-01-19')
  fireEvent.click(button('Save milestone'))
  expect(await screen.findByLabelText('Message')).toHaveValue(message)
  expect(screen.getByLabelText('Subject')).toHaveValue('Updated estimate')
  expect(change).not.toHaveBeenCalled()
  await waitFor(() => expect(button('Approve & send')).toBeEnabled())
  fireEvent.click(button('Approve & send'))
  await screen.findByText(/Timeline sent to/)
  expect(change).toHaveBeenCalledWith({
    action: 'send',
    version: 'v2',
    approveSend: true,
    subject: 'Updated estimate',
    message,
  })
})
it('shows feedback with the email collapsed and applies a tentative suggestion only to the roadmap', async () => {
  const { state, change, api } = show({ active: true, feedback: [dateChange] })
  change.mockImplementationOnce(() => {
    state.share = {
      ...state.share,
      feedback: [],
      version: 'v2',
      milestoneVersions: { pilot: 'two' },
    }
    state.milestones = [
      { ...pilot, target: dateChange.target, confirmed: false, version: 'two' },
    ]
    return Response.json(state.share)
  })
  expect(await screen.findByText(dateChange.note)).toBeVisible()
  expect(screen.getByText(/Current confirmed date/)).toHaveTextContent(
    'Jan 20, 2027',
  )
  expect(screen.getByText(/New dates stay tentative/)).toHaveTextContent(
    'Billing stays unchanged.',
  )
  expect(button(/Share timeline/)).toHaveAttribute('aria-expanded', 'false')
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(button('Apply'))
  await screen.findByText(/Applied to your private milestones/)
  expect(button(/January pilot/)).toHaveTextContent(/Tentative.*Jan 22/)
  expect(change).toHaveBeenCalledWith({
    action: 'apply',
    id: 'f1',
    version: 'v1',
  })
  expect(
    api.mock.calls.every(([url]) =>
      url.startsWith('/api/projects/orchard/milestones'),
    ),
  ).toBe(true)
})
it('distinguishes a suggested addition, an obsolete date and a note without applying any on dismissal', async () => {
  const note = {
    ...dateChange,
    kind: 'note',
    id: 'f2',
    note: 'We are checking.',
  }
  const add = {
    ...dateChange,
    kind: 'add',
    id: 'f3',
    milestoneId: undefined,
    title: 'Public preview',
  }
  const old = { ...dateChange, applicable: false }
  const { change } = show({ active: true, feedback: [note, add, old] })
  change
    .mockReturnValueOnce(
      Response.json({
        ...defaults,
        version: 'v2',
        active: true,
        feedback: [add, old],
      }),
    )
    .mockReturnValueOnce(
      Response.json({
        ...defaults,
        version: 'v3',
        active: true,
        feedback: [add],
      }),
    )
  await screen.findByText('Add Public preview')
  expect(screen.getAllByRole('button', { name: 'Apply' })).toHaveLength(1)
  fireEvent.click(button('Mark read'))
  await waitFor(() => expect(screen.queryByText(note.note)).toBeNull())
  const stale = screen
    .getByText(/no longer matches/)
    .closest('article') as HTMLElement
  fireEvent.click(within(stale).getByRole('button', { name: 'Dismiss' }))
  await waitFor(() =>
    expect(screen.queryByText(/no longer matches/)).toBeNull(),
  )
  expect(change.mock.calls).toEqual([
    [{ action: 'dismiss', id: 'f2', version: 'v1' }],
    [{ action: 'dismiss', id: 'f1', version: 'v2' }],
  ])
})
it('preserves the draft and asks for a new send after a stale version', async () => {
  const { state, change } = show()
  change.mockImplementationOnce(() => {
    state.share = { ...state.share, version: 'v2' }
    return Response.json(
      { detail: 'Timeline changed. Check the preview.' },
      { status: 409 },
    )
  })
  await openShare()
  fill('Subject', 'Edited subject')
  fireEvent.click(button('Approve & send'))
  expect(await screen.findByText(/Timeline changed/)).toBeVisible()
  expect(screen.getByLabelText('Subject')).toHaveValue('Edited subject')
  expect(change).toHaveBeenCalledOnce()
})
it('requires a configured recipient and still allows an old link to be revoked', async () => {
  const { change } = show({ active: true, recipient: null })
  await openShare()
  expect(screen.getByText(/Choose an approval contact/)).toBeVisible()
  expect(button('Approve & send')).toBeDisabled()
  expect(button('Update in Aico')).toBeDisabled()
  expect(button('Revoke link')).toBeEnabled()
  expect(change).not.toHaveBeenCalled()
})

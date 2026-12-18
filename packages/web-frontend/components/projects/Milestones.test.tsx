import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Timeline } from './Timeline'

const project = {
  id: 'orchard',
  name: 'Orchard',
  overview: null,
  now: [{ text: 'Review the pilot' }],
  next: [],
  later: [],
  places: [],
  problems: [],
  agents: [],
}
const pilot = {
  id: 'pilot',
  version: 'one',
  title: 'Pilot launch',
  target: '2027-01-14',
  checkOn: '2027-01-10',
  confirmed: false,
  scope: 'Test the public directory.',
  waitingOn: 'Client feedback',
  done: false,
}
const review = {
  outlook: 'at-risk',
  why: 'There are still two open issues.',
  steps: ['Fix the mobile menu.', 'Verify the backups.'],
  question: 'Who can test on Friday?',
  asOf: '2027-01-10',
}
const result = (milestones: unknown[]) =>
  Response.json({ today: '2027-01-10', milestones })
function show(milestones: unknown[] = [pilot], owner = true) {
  const post = vi.fn<(body: unknown) => Response>()
  const api = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/projects/orchard/timeline'))
      return Response.json({ days: [], end: true })
    if (url.endsWith('/milestones/share'))
      return new Response(null, { status: 404 })
    if (url !== '/api/projects/orchard/milestones') throw new Error(url)
    return init?.method === 'POST'
      ? post(JSON.parse(String(init.body)))
      : result(milestones)
  })
  vi.stubGlobal('fetch', api)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Timeline project={project} canEdit={owner} now={Date.now()} />
    </QueryClientProvider>,
  )
  return { api, post }
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
const move = (target: string) =>
  fireEvent.change(screen.getByRole('slider', { name: 'Move Pilot launch' }), {
    target: { value: String(Date.parse(target) / 86_400_000) },
  })

it('never requests or renders private milestones for a read-only roadmap', async () => {
  const { api } = show([pilot], false)
  await screen.findByText('No commits yet')
  expect(screen.queryByRole('region', { name: 'Milestones' })).toBeNull()
  expect(api.mock.calls.some(([url]) => url.includes('milestones'))).toBe(false)
})
it('saves a phase without a deadline and lets the owner set a separate check-in', async () => {
  const { post } = show([])
  const fields = {
    title: 'Private pilot',
    target: null,
    confirmed: false,
    checkOn: '2027-01-25',
    scope: 'Invite churches',
    waitingOn: 'Roster',
  }
  post.mockReturnValueOnce(result([{ ...pilot, ...fields }]))
  fireEvent.click(await screen.findByRole('button', { name: 'Add milestone' }))
  expect(button('Save milestone')).toBeDisabled()
  fill('Phase or milestone', '  Private pilot ')
  fill('Check-in date', fields.checkOn)
  fill('What needs to be ready?', fields.scope)
  fill('Waiting on', fields.waitingOn)
  fireEvent.click(button('Save milestone'))
  expect(await screen.findByText('No target date')).toBeVisible()
  expect(post).toHaveBeenCalledWith({ action: 'save', milestone: fields })
  expect(button(/Private pilot/)).toHaveTextContent(/Check-in.*Jan 25, 2027/)
})
it('opens a due checkpoint from Needs you and reviews readiness only on request', async () => {
  window.history.replaceState(
    null,
    '',
    '/projects?id=orchard&tab=roadmap#milestones',
  )
  const { post } = show()
  post.mockReturnValueOnce(result([{ ...pilot, review, version: 'two' }]))
  expect(await screen.findByText(pilot.scope)).toBeVisible()
  expect(screen.getByRole('region', { name: 'Milestones' })).toHaveFocus()
  expect(window.location.search).toBe('?id=orchard&tab=roadmap')
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(button('Check readiness'))
  expect(await screen.findByText('At risk')).toBeVisible()
  expect(post).toHaveBeenCalledWith({
    action: 'review',
    milestone: { id: 'pilot', version: 'one' },
  })
  for (const line of [review.why, ...review.steps, review.question])
    expect(screen.getByText(line)).toBeVisible()
  expect(screen.getByText(/AI review/)).toHaveTextContent('Jan 10, 2027')
  expect(button(/Pilot launch/)).toHaveTextContent(/Check-in.*Reviewed/)
})
it('saves a moved tentative target with the current version, without resubmitting an old review', async () => {
  const { post } = show([{ ...pilot, review }])
  const target = '2027-01-15'
  post.mockReturnValueOnce(result([{ ...pilot, target, version: 'two' }]))
  await screen.findByRole('slider', { name: 'Move Pilot launch' })
  move(target)
  await waitFor(() =>
    expect(button(/Pilot launch/)).toHaveTextContent(/Tentative.*Jan 15/),
  )
  const { done: _done, ...fields } = pilot
  expect(post).toHaveBeenCalledWith({
    action: 'save',
    milestone: { ...fields, target },
  })
  expect(screen.queryByText('At risk')).toBeNull()
})
it('requires saving a proposed change to a confirmed date and clears confirmation after any manual date change', async () => {
  const { post } = show([{ ...pilot, confirmed: true }])
  const target = '2027-01-16'
  post.mockReturnValueOnce(result([{ ...pilot, target }]))
  await screen.findByRole('slider', { name: 'Move Pilot launch' })
  move('2027-01-15')
  expect(post).not.toHaveBeenCalled()
  expect(screen.getByText(/Previously confirmed for Jan 14/)).toBeVisible()
  expect(screen.getByLabelText('Target date')).toHaveValue('2027-01-15')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  fireEvent.click(button('Cancel'))
  expect(button(/Pilot launch/)).toHaveTextContent(/Confirmed.*Jan 14/)
  fireEvent.click(button(/Pilot launch/))
  fireEvent.click(button('Edit'))
  expect(screen.getByRole('checkbox')).toBeChecked()
  fill('Target date', target)
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  fireEvent.click(button('Save milestone'))
  await waitFor(() =>
    expect(button(/Pilot launch/)).toHaveTextContent(/Tentative.*Jan 16/),
  )
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith({
    action: 'save',
    milestone: expect.objectContaining({
      id: 'pilot',
      version: 'one',
      target,
      confirmed: false,
    }),
  })
})
it('can record a historical milestone in one save with no check-in or assumed approval', async () => {
  const { post } = show([])
  const target = '2027-01-02'
  post.mockReturnValueOnce(
    result([{ ...pilot, checkOn: null, done: true, target }]),
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Add milestone' }))
  fill('Phase or milestone', pilot.title)
  fireEvent.click(screen.getByLabelText('Already completed'))
  expect(screen.queryByLabelText('Check-in date')).toBeNull()
  fill('Completion date', target)
  fireEvent.click(button('Save milestone'))
  expect(await screen.findByText(/Completed milestones/)).toBeVisible()
  expect(post).toHaveBeenCalledWith({
    action: 'save',
    milestone: expect.objectContaining({
      done: true,
      checkOn: null,
      confirmed: false,
      target,
    }),
  })
})
it('uses current versions for completion, reopening and removal', async () => {
  const { post } = show()
  post
    .mockReturnValueOnce(result([{ ...pilot, done: true, version: 'two' }]))
    .mockReturnValueOnce(result([{ ...pilot, version: 'three' }]))
    .mockReturnValueOnce(result([]))
  fireEvent.click(await screen.findByRole('button', { name: /Pilot launch/ }))
  fireEvent.click(button('Mark complete'))
  fireEvent.click(await screen.findByText(/Completed milestones/))
  fireEvent.click(button(/Pilot launch/))
  fireEvent.click(button('Reopen'))
  await screen.findByRole('button', { name: 'Mark complete' })
  vi.stubGlobal(
    'confirm',
    vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
  )
  fireEvent.click(button('Remove'))
  expect(post).toHaveBeenCalledTimes(2)
  fireEvent.click(button('Remove'))
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /Pilot launch/ })).toBeNull(),
  )
  expect(post.mock.calls).toEqual([
    [{ action: 'complete', milestone: { id: 'pilot', version: 'one' } }],
    [{ action: 'reopen', milestone: { id: 'pilot', version: 'two' } }],
    [{ action: 'remove', milestone: { id: 'pilot', version: 'three' } }],
  ])
})
it('moves an unfinished milestone off the timeline and keeps its details under Archived', async () => {
  const { post } = show()
  post
    .mockReturnValueOnce(result([{ ...pilot, archived: true, version: 'two' }]))
    .mockReturnValueOnce(result([{ ...pilot, version: 'three' }]))
  fireEvent.click(await screen.findByRole('button', { name: /Pilot launch/ }))
  fireEvent.click(button('Archive'))
  const archive = await screen.findByText('Archived · 1')
  expect(archive.closest('details')).not.toHaveAttribute('open')
  expect(screen.queryByText(/Completed milestones/)).toBeNull()
  expect(screen.queryByRole('slider')).toBeNull()
  fireEvent.click(archive)
  fireEvent.click(button(/Pilot launch/))
  expect(screen.getByText(pilot.scope)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Check readiness' })).toBeNull()
  fireEvent.click(button('Restore'))
  expect(
    await screen.findByRole('slider', { name: 'Move Pilot launch' }),
  ).toBeVisible()
  expect(post.mock.calls).toEqual([
    [{ action: 'archive', milestone: { id: 'pilot', version: 'one' } }],
    [{ action: 'reopen', milestone: { id: 'pilot', version: 'two' } }],
  ])
})
it('preserves a draft when another edit wins a version conflict', async () => {
  const records = [pilot]
  const { post } = show(records)
  post.mockReturnValueOnce(
    Response.json({ detail: 'This milestone changed.' }, { status: 409 }),
  )
  fireEvent.click(await screen.findByRole('button', { name: /Pilot launch/ }))
  fireEvent.click(button('Edit'))
  fill('Phase or milestone', 'Pilot launch in Florida')
  records[0] = { ...pilot, title: 'Client pilot', version: 'two' }
  fireEvent.click(button('Save milestone'))
  await screen.findByText(/changed while you were editing/)
  expect(button('Save milestone')).toBeDisabled()
  expect(screen.getByLabelText('Phase or milestone')).toHaveValue(
    'Pilot launch in Florida',
  )
  expect(post).toHaveBeenCalledOnce()
  fireEvent.click(button('Discard edits and reload'))
  expect(screen.getByLabelText('Phase or milestone')).toHaveValue(
    'Client pilot',
  )
  expect(button('Save milestone')).toBeEnabled()
})

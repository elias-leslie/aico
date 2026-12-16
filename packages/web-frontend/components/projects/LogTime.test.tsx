import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import QuickEntry from '@/app/billing/log/page'
import { LogTimeButton } from './LogTimeButton'

const state = vi.hoisted(() => ({ role: 'owner', session: 'other' }))
vi.mock('@/lib/hooks/use-auth-session', () => ({
  useAuthSession: () => ({ status: 'ready', role: state.role }),
}))
vi.mock('@/lib/frame/shown-project', () => ({
  shownProject: () => state.session,
}))
const project = {
  id: 'client',
  name: 'Client site',
  billingEnabled: true,
  billingRoundMin: 15,
}
let projects: (typeof project & { archived?: boolean })[]
const save = vi.fn()
const clean = vi.fn()
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
function view(page = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      {page ? <QuickEntry /> : <LogTimeButton />}
    </QueryClientProvider>,
  )
}
beforeEach(() => {
  state.role = 'owner'
  state.session = 'other'
  projects = [
    project,
    { ...project, id: 'other', name: 'Other', billingEnabled: false },
    { ...project, id: 'retired', archived: true },
  ]
  save.mockReset().mockImplementation((body) =>
    Response.json({
      ...body,
      effective_minutes: Math.ceil(body.raw_minutes / 15) * 15,
    }),
  )
  clean.mockReset().mockImplementation(() =>
    Response.json({
      note: 'Consulted on the launch and coordinated the review.',
    }),
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === '/api/projects/overview') return Response.json(projects)
      if (url.endsWith('/clean-note'))
        return clean(JSON.parse(String(init.body)))
      if (url.endsWith('/entries'))
        return save(JSON.parse(String(init.body)), url)
      throw new Error('Unexpected request to ' + url)
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('logs to the only active billing project from another session, once, after dictation and optional cleanup', async () => {
  const engine = {
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    onend: vi.fn(),
    onresult: vi.fn(),
  }
  vi.stubGlobal('SpeechRecognition', function Recognition() {
    return engine
  })
  const at = new Date(2026, 11, 14, 0, 8)
  vi.spyOn(Date, 'now').mockReturnValue(at.getTime())
  view()
  fireEvent.click(await screen.findByRole('button', { name: 'Log time' }))
  expect(await screen.findByText('Client site')).toBeVisible()
  change('Minutes', '17')
  change('Work note', 'Client call.')
  click('Dictate work note')
  expect(screen.getByRole('button', { name: 'Save 30m' })).toBeDisabled()
  act(() => {
    engine.onresult({ results: [[{ transcript: 'Coordinated review.' }]] })
    engine.onend()
  })
  expect(screen.getByLabelText('Work note')).toHaveValue(
    'Client call. Coordinated review.',
  )
  click('Clean up with AI')
  await screen.findByText('Use suggestion')
  expect(save).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Work note')).toHaveValue(
    'Client call. Coordinated review.',
  )
  click('Use suggestion')
  click('Save 30m')
  await screen.findByText(/saved as draft/)
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith(
    {
      source: 'manual',
      source_ref: expect.stringMatching(/^manual:/),
      started_at: new Date(at.getTime() - 17 * 60000).toISOString(),
      raw_minutes: 17,
      note: 'Consulted on the launch and coordinated the review.',
      billable: true,
      use_note_for_review: true,
    },
    '/api/time/projects/client/entries',
  )
  expect(screen.queryByRole('dialog')).toBeNull()
})
it('saves a single total without clock times across dates, and preserves the submission on a network error', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost.'))
  projects.push({
    ...project,
    id: 'second',
    name: 'Second project',
    billingRoundMin: 30,
  })
  view(true)
  expect(await screen.findByLabelText('Project')).toHaveValue('')
  change('Project', 'second')
  click('Date range')
  change('From', '2026-12-14')
  change('Through', '2026-12-07')
  expect(screen.getByRole('button', { name: 'Save entry' })).toBeDisabled()
  change('Through', '2026-12-17')
  change('Minutes', '61')
  change('Work note', 'Research and calls')
  expect(screen.getByText(/rounds up to 1h 30m/)).toBeVisible()
  click('Save 1h 30m')
  await screen.findByRole('alert')
  expect(screen.getByLabelText('Work note')).toHaveValue('Research and calls')
  click('Save 1h 30m')
  await screen.findByText(/saved as draft/)
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[0]).toEqual(save.mock.calls[1])
  expect(save).toHaveBeenCalledWith(
    {
      source: 'manual',
      source_ref: expect.stringMatching(/^manual:/),
      work_range: { from: '2026-12-14', to: '2026-12-17' },
      raw_minutes: 61,
      note: 'Research and calls',
      billable: true,
      use_note_for_review: true,
    },
    '/api/time/projects/second/entries',
  )
  expect(clean).not.toHaveBeenCalled()
  click('Log more time')
  expect(screen.getByLabelText('Work note')).toHaveValue('')
})
it('defaults to the active billable project and keeps selected local times, including at night', async () => {
  state.session = 'second'
  projects.push({ ...project, id: 'second', name: 'Second project' })
  view(true)
  expect(await screen.findByLabelText('Project')).toHaveValue('second')
  fireEvent.click(screen.getByText(/Edit start/))
  change('Date', '2026-12-12')
  change('Start time', '23:50')
  click('45m')
  fireEvent.click(screen.getByLabelText('Billable'))
  click('Save 45m')
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        started_at: new Date(2026, 11, 12, 23, 50).toISOString(),
        billable: false,
        raw_minutes: 45,
      }),
      '/api/time/projects/second/entries',
    ),
  )
  await screen.findByText(/saved as nonbillable/)
})
it('does not expose the owner project picker to collaborators', () => {
  state.role = 'collaborator'
  view()
  view(true)
  expect(screen.queryByRole('button', { name: 'Log time' })).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

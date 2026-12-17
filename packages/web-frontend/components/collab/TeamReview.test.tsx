import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TeamReview } from './TeamReview'
import * as reviewData from './TeamReviewData'

const configured = [
  {
    name: 'Review',
    origin: 'https://review.example.org',
    branch: 'review/home',
  },
  { name: 'Elias', origin: 'https://elias.example.org', branch: 'main' },
  { name: 'Nate', origin: 'https://nate.example.org' },
]
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

function setup(captureMode = false) {
  const add = vi.fn()
  const addReview = vi.fn()
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const element = (roomId: string) => (
    <QueryClientProvider client={query}>
      <TeamReview
        project="test project"
        roomId={roomId}
        add={add}
        addReview={captureMode ? addReview : undefined}
      />
    </QueryClientProvider>
  )
  const view = render(element('room/one'))
  return {
    add,
    addReview,
    request,
    view,
    switchRoom: () => view.rerender(element('room/two')),
    open: () =>
      fireEvent.click(screen.getByRole('button', { name: 'Preview' })),
  }
}

it('loads on open, compares selected sites on the exact path and adds only their draft links', async () => {
  const { add, request, open } = setup()
  request.mockImplementation(async () => response({ sites: configured }))
  expect(request).not.toHaveBeenCalled()
  open()
  const picker = await screen.findByRole('combobox', { name: 'Preview site' })
  expect(picker).toHaveValue(configured[0].origin)
  expect(request).toHaveBeenCalledWith(
    '/api/projects/test%20project/team/review-sites?roomId=room%2Fone',
    { signal: expect.any(AbortSignal), cache: 'no-store' },
  )
  fireEvent.change(screen.getByRole('textbox', { name: 'Page path' }), {
    target: { value: '/about/year%2026' },
  })
  fireEvent.change(screen.getByRole('textbox', { name: /Commit SHA/ }), {
    target: { value: 'a1b2c3d' },
  })
  fireEvent.click(
    screen.getByRole('checkbox', { name: 'Include Nate in draft' }),
  )
  const compare = screen.getByRole('link', { name: /Elias/ })
  expect(compare).toHaveAttribute(
    'href',
    'https://elias.example.org/about/year%2026',
  )
  expect(compare).toHaveAttribute('target', '_blank')
  expect(compare).toHaveAttribute('rel', 'noopener noreferrer')
  expect(request).toHaveBeenCalledTimes(1)
  expect(add).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }))
  expect(add).toHaveBeenCalledOnce()
  expect(add).toHaveBeenCalledWith(
    'Review (review/home) preview — https://review.example.org/about/year%2026\nReported commit a1b2c3d\nSame page on\nNate — https://nate.example.org/about/year%2026',
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(request).toHaveBeenCalledTimes(1)
})

it('accepts an exact HTTPS page with no local site settings and reports the full supplied commit', async () => {
  const { add, request, open } = setup()
  request.mockImplementation(async () => response({ sites: [] }))
  open()
  const field = screen.getByRole('textbox', { name: 'Preview URL' })
  fireEvent.change(field, {
    target: { value: 'https://preview.example.com/shows' },
  })
  const full = '21fa'.repeat(10)
  fireEvent.change(screen.getByRole('textbox', { name: /Commit SHA/ }), {
    target: { value: full },
  })
  expect(screen.getByRole('link', { name: /Open preview/ })).toHaveAttribute(
    'href',
    'https://preview.example.com/shows',
  )
  fireEvent.click(screen.getByRole('button', { name: 'Add to draft' }))
  expect(add).toHaveBeenCalledWith(
    `Preview — https://preview.example.com/shows\nReported commit ${full}`,
  )
})

it('lets someone paste a complete URL even when a configured site is selected', async () => {
  const { request, open } = setup()
  request.mockImplementation(async () => response({ sites: configured }))
  open()
  await screen.findByRole('combobox', { name: 'Preview site' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Page path' }), {
    target: { value: 'https://example.org/events' },
  })
  expect(screen.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(
    'https://example.org/events',
  )
  expect(screen.getByRole('link', { name: /Nate/ })).toHaveAttribute(
    'href',
    'https://nate.example.org/events',
  )
})

it('blocks unsafe paths, credentialed URLs, tracking parameters and malformed commit IDs', async () => {
  const { add, request, open } = setup()
  request.mockImplementation(async () => response({ sites: configured }))
  open()
  const picker = await screen.findByRole('combobox', { name: 'Preview site' })
  const insert = screen.getByRole('button', { name: 'Add to draft' })
  const path = screen.getByRole('textbox', { name: 'Page path' })
  for (const value of [
    '//elsewhere.example.com/path',
    '/a/../b',
    '/%2e%2e/folder',
    '/%5c/elsewhere',
    '/show?utm=1',
    '/show#tab',
  ]) {
    fireEvent.change(path, { target: { value } })
    expect(path).toHaveAttribute('aria-invalid', 'true')
    expect(insert).toBeDisabled()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  }
  fireEvent.change(picker, { target: { value: 'manual' } })
  const address = screen.getByRole('textbox', { name: 'Preview URL' })
  for (const value of [
    'http://example.com/events',
    'https://user:fixture@example.com/events',
    'https://example.com/events?x=1',
    'https://example.com/events#preview',
    'https://127.0.0.1/events',
    'https://preview.internal/events',
  ]) {
    fireEvent.change(address, { target: { value } })
    expect(address).toHaveAttribute('aria-invalid', 'true')
    expect(insert).toBeDisabled()
  }
  fireEvent.change(address, { target: { value: 'https://example.com/events' } })
  fireEvent.change(screen.getByRole('textbox', { name: /Commit SHA/ }), {
    target: { value: 'main' },
  })
  expect(insert).toBeDisabled()
  expect(add).not.toHaveBeenCalled()
})

it('aborts on close and reloads when the room changes', async () => {
  const { request, open, switchRoom, view } = setup()
  request.mockImplementation(() => new Promise(() => {}))
  open()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  const firstSignal = request.mock.calls[0]?.[1]?.signal
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  await waitFor(() => expect(firstSignal?.aborted).toBe(true))
  open()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  const secondSignal = request.mock.calls[1]?.[1]?.signal
  switchRoom()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  expect(secondSignal?.aborted).toBe(true)
  expect(request.mock.calls[2]?.[0]).toContain('roomId=room%2Ftwo')
  const thirdSignal = request.mock.calls[2]?.[1]?.signal
  view.unmount()
  expect(thirdSignal?.aborted).toBe(true)
})

it('offers a retry on a failed lookup while keeping manual entry usable', async () => {
  const { request, open } = setup()
  request.mockImplementationOnce(async () =>
    response({ detail: 'Unavailable' }, 503),
  )
  request.mockImplementationOnce(async () => response({ sites: configured }))
  open()
  const retry = await screen.findByRole('button', { name: 'Retry' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Preview URL' }), {
    target: { value: 'https://example.org/about' },
  })
  expect(screen.getByRole('button', { name: 'Add to draft' })).toBeEnabled()
  fireEvent.click(retry)
  expect(
    await screen.findByRole('combobox', { name: 'Preview site' }),
  ).toHaveValue('manual')
  expect(screen.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(
    'https://example.org/about',
  )
})

it('drafts matched captures with individual revisions and keeps preview addresses free of tokens', async () => {
  const { addReview, request, open } = setup(true)
  vi.spyOn(reviewData, 'captureDigest').mockResolvedValue('a1'.repeat(32))
  onTestFinished(() => {
    vi.restoreAllMocks()
  })
  request.mockImplementation(async () => response({ sites: configured }))
  open()
  await screen.findByRole('combobox', { name: 'Preview site' })
  fireEvent.click(screen.getByRole('button', { name: 'Review captures' }))
  fireEvent.change(screen.getByLabelText('Viewport width (px)'), {
    target: { value: '390' },
  })
  fireEvent.change(screen.getByLabelText('Viewport height (px)'), {
    target: { value: '844' },
  })
  fireEvent.change(screen.getByRole('combobox', { name: 'Captures' }), {
    target: { value: 'two' },
  })
  fireEvent.change(screen.getByLabelText('Page path'), {
    target: { value: '/about?access=fixture' },
  })
  const [fileA, fileB] = screen.getAllByLabelText('Screenshot')
  const first = new File(['png-a'], 'a.png', { type: 'image/png' })
  const second = new File(['png-b'], 'b.png', { type: 'image/png' })
  fireEvent.change(fileA, { target: { files: [first] } })
  fireEvent.change(fileB, { target: { files: [second] } })
  const add = screen.getByRole('button', { name: 'Add review to draft' })
  expect(add).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Page path'), {
    target: { value: '/about' },
  })
  const [commitA, commitB] = screen.getAllByLabelText(/Reported commit/)
  fireEvent.change(commitA, { target: { value: 'ab1234' } })
  fireEvent.change(commitB, { target: { value: 'ab5678' } })
  fireEvent.click(add)
  await waitFor(() => expect(addReview).toHaveBeenCalledOnce())
  expect(addReview).toHaveBeenCalledWith(
    expect.objectContaining({
      width: 390,
      height: 844,
      captures: [
        expect.objectContaining({
          page: 'https://review.example.org/about',
          commit: 'ab1234',
        }),
        expect.objectContaining({
          page: 'https://elias.example.org/about',
          commit: 'ab5678',
        }),
      ],
    }),
    [first, second],
  )
  expect(request).toHaveBeenCalledTimes(1)
})

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { TeamMessage } from '@/lib/api/project-team'
import * as reviewData from './TeamReviewData'
import { TeamReviewCard } from './TeamReviewViewer'

const fileA = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const fileB = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const oldId = 'cccccccc-cccc-4ccc-accc-cccccccccccc'
const newId = 'dddddddd-dddd-4ddd-addd-dddddddddddd'
const digestA = 'a9'.repeat(32)
const digestB = 'b1'.repeat(32)
const version: reviewData.ReviewVersion = {
  id: 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee',
  width: 390,
  height: 844,
  captures: [
    {
      name: 'Preview',
      page: 'https://design.example.org/about',
      file: fileA,
      digest: digestA,
    },
    {
      name: 'Review',
      page: 'https://review.example.org/about',
      file: fileB,
      digest: digestB,
      commit: 'abc1234',
    },
  ],
}

function post(id: string, at: number): TeamMessage {
  return {
    id,
    at,
    author: 'designer',
    name: 'Designer',
    text: '',
    attachments: [],
    state: 'applied',
    unread: false,
    notified: false,
    mentions: [],
  }
}

function setup(wide: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: wide,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  )
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:review'),
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  })
  onTestFinished(() => {
    Reflect.deleteProperty(URL, 'createObjectURL')
    Reflect.deleteProperty(URL, 'revokeObjectURL')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  return request
}

it('switches between captures and revisions, keeps original points, and makes no cross-hub request', async () => {
  const request = setup(false)
  const older = post(oldId, 500)
  older.remoteFiles = {
    count: 2,
    urls: [
      `https://hub.example.org/api/projects/design/team/files/${fileA}`,
      `https://hub.example.org/api/projects/design/team/files/${fileB}?access=private`,
    ],
  }
  const review = { post: older, version }
  const current = {
    post: post(newId, 1000),
    version: {
      ...version,
      captures: [{ ...version.captures[0], commit: 'def4567' }],
    },
  }
  const note = {
    post: post('comment', 600),
    comment: 'Align this heading.',
    pin: { message: oldId, slot: 1, digest: digestB, x: 17, y: 40 },
  }
  render(
    <TeamReviewCard
      review={review}
      versions={[review, current]}
      notes={[note]}
      project="design"
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Compare captures' }))
  expect(screen.queryByRole('button', { name: 'Split' })).toBeNull()
  expect(
    screen.getByRole('link', { name: 'Open original hub' }),
  ).toHaveAttribute('href', older.remoteFiles.urls[0])
  fireEvent.click(screen.getByRole('button', { name: 'Show B' }))
  expect(screen.queryByRole('link', { name: 'Open original hub' })).toBeNull()
  expect(
    screen.getByText(/Reported commit abc1234 · Deployment unverified/),
  ).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /17% across, 40% down/ }))
  expect(screen.getByText('Align this heading.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'New version available' }))
  expect(screen.getByText(/Reported commit def4567/)).toBeVisible()
  expect(screen.queryByText('Align this heading.')).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: 'Revision' }), {
    target: { value: oldId },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Show B' }))
  expect(
    screen.getByRole('button', { name: /17% across, 40% down/ }),
  ).toBeVisible()
  expect(request).not.toHaveBeenCalled()
})

it('loads only the matching same-origin attachment in split and pins the exact capture', async () => {
  const request = setup(true)
  vi.spyOn(reviewData, 'captureDigest').mockResolvedValue(digestA)
  const local = post(oldId, 500)
  local.attachments = [
    { id: fileA, name: 'page.png', type: 'image/png', size: 3 },
  ]
  request.mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Length': '3', 'Content-Type': 'image/png' },
    }),
  )
  const review = { post: local, version }
  const addPin = vi.fn()
  render(
    <TeamReviewCard
      review={review}
      versions={[review]}
      notes={[]}
      project="design"
      addPin={addPin}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Compare captures' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Split' }))
  expect(screen.getByRole('checkbox', { name: 'Link scrolling' })).toBeVisible()
  const pane = screen.getByRole('region', { name: 'Capture A' })
  const img = await within(pane).findByRole('img')
  fireEvent.load(img)
  fireEvent.click(
    within(pane).getByRole('button', { name: 'Place pin on capture A' }),
    { detail: 0 },
  )
  fireEvent.change(within(pane).getByRole('slider', { name: 'Pin across' }), {
    target: { value: '18' },
  })
  fireEvent.change(within(pane).getByRole('textbox', { name: 'Comment' }), {
    target: { value: 'Use the same heading.' },
  })
  fireEvent.click(
    within(pane).getByRole('button', { name: 'Add comment to draft' }),
  )
  expect(addPin).toHaveBeenCalledWith(
    { message: oldId, slot: 0, digest: digestA, x: 18, y: 50 },
    'Use the same heading.',
  )
  expect(request).toHaveBeenCalledExactlyOnceWith(
    `/api/projects/design/team/files/${fileA}`,
    {
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    },
  )
  await waitFor(() =>
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:review'),
  )
})

it('rejects a replacement file and retains the approved source link', async () => {
  setup(false)
  const request = vi
    .spyOn(reviewData, 'captureDigest')
    .mockResolvedValueOnce(digestB)
    .mockResolvedValueOnce(digestA)
  const local = post(oldId, 500)
  const review = {
    post: local,
    version: {
      ...version,
      captures: [
        {
          ...version.captures[0],
          drive: 'https://drive.google.com/file/d/fixture-file/view',
        },
      ],
    },
  }
  render(
    <TeamReviewCard
      review={review}
      versions={[review]}
      notes={[]}
      project="design"
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Open capture' }))
  const input = screen.getByLabelText('Load the original screenshot')
  fireEvent.change(input, {
    target: { files: [new File(['bad'], 'page.png', { type: 'image/png' })] },
  })
  expect(
    await screen.findByText('This file does not match the shared capture.'),
  ).toBeVisible()
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByRole('link', { name: 'Open Drive copy' })).toHaveAttribute(
    'rel',
    'noopener noreferrer',
  )
  fireEvent.change(screen.getByLabelText('Load the original screenshot'), {
    target: { files: [new File(['good'], 'page.png', { type: 'image/png' })] },
  })
  expect(await screen.findByRole('img')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
})

it('preserves a pin on a signed Team post across hubs without accepting malformed references', () => {
  const pin = {
    message: 'a3'.repeat(32),
    slot: 1 as const,
    digest: digestB,
    x: 28,
    y: 46,
  }
  const text = reviewData.reviewComment(pin)
  expect(reviewData.readReviewText(text)).toMatchObject({
    prose: '',
    pins: [pin],
  })
  for (const message of [
    pin.message.slice(1),
    pin.message + '0',
    'z'.repeat(64),
  ]) {
    const invalid = reviewData.reviewComment({ ...pin, message })
    expect(reviewData.readReviewText(invalid)).toMatchObject({
      prose: invalid,
      pins: [],
    })
  }
})

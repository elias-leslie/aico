import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FilePreview } from './FileBrowser'

const content = vi.hoisted(() => ({
  name: 'Contract.docx',
  path: 'Contract.docx',
  is_binary: true,
  size: 100,
  desktop: { host: 'workstation', path: '/tmp/Contract.docx' } as
    | { host: string; path: string }
    | undefined,
}))
vi.mock('@/lib/hooks/use-pane-files', () => ({
  useFileContent: () => ({ data: content }),
}))
const preview = () => (
  <FilePreview source={{ kind: 'location', root: '/tmp' }} selected={content} />
)

afterEach(() => {
  vi.unstubAllGlobals()
  content.desktop = { host: 'workstation', path: '/tmp/Contract.docx' }
})

it('keeps Download and sends the original to the named desktop only on click', async () => {
  const send = vi.fn().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', send)
  render(preview())
  expect(screen.getByRole('link', { name: 'Download' })).toBeVisible()
  const button = screen.getByRole('button', { name: /Open in app/ })
  expect(button).toHaveTextContent('workstation')
  expect(send).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(button).toBeDisabled()
  expect(send).toHaveBeenCalledWith(
    '/api/files/open-in-app',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(content.desktop),
    }),
  )
  expect(await screen.findByText(/Sent to workstation/)).toBeVisible()
})

it('explains an unavailable app, clearing the message when the preview changes', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'No app available.' }), {
        status: 503,
      }),
    ),
  )
  const view = render(preview())
  fireEvent.click(screen.getByRole('button', { name: /Open in app/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'No app available.',
  )
  content.desktop = undefined
  view.rerender(preview())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: /Open in app/ })).toBeNull()
})

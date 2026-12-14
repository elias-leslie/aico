import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FilePreview } from './FileBrowser'

vi.mock('./PdfPages', () => ({
  PdfPages: ({ src }: { src: string }) => (
    <div data-testid="pdf-pages">{src}</div>
  ),
}))
const content = vi.hoisted(() => ({
  name: 'Contract.docx',
  path: 'Contract.docx',
  extension: '.docx',
  content: null as string | null,
  is_binary: true,
  size: 100,
  desktop: { host: 'workstation', path: '/tmp/Contract.docx' } as
    | { host: string; path: string }
    | undefined,
}))
vi.mock('@/lib/hooks/use-pane-files', () => ({
  useFileContent: () => ({ data: content }),
}))
const preview = (shared = false) => (
  <FilePreview
    source={{ kind: 'location', root: '/tmp' }}
    selected={{ ...content, source: shared ? true : undefined }}
    onClose={vi.fn()}
    shared={shared}
  />
)

function withOptions(shared = false) {
  const view = render(preview(shared))
  fireEvent.click(screen.getByRole('button', { name: 'File options' }))
  return view
}

function phone(name: string, options = {}) {
  vi.stubGlobal('innerWidth', 390)
  vi.stubGlobal('navigator', { userAgent: 'Android', ...options })
  content.name = content.path = name
  content.extension = name.slice(name.lastIndexOf('.'))
  content.is_binary = /\.(pdf|png)$/.test(name)
  content.content = content.is_binary ? null : 'File contents'
}

afterEach(() => {
  vi.unstubAllGlobals()
  content.name = content.path = 'Contract.docx'
  content.extension = '.docx'
  content.is_binary = true
  content.content = null
  content.desktop = { host: 'workstation', path: '/tmp/Contract.docx' }
})

it.each([true, false])(
  'opens PDFs on the phone, with embedded viewer support %s',
  (supported) => {
    phone('Work log.pdf', { pdfViewerEnabled: supported })
    withOptions()
    const link = screen.getAllByRole('link', { name: 'Open PDF' })[0]
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute(
      'href',
      '/api/files/view?root=%2Ftmp&path=Work+log.pdf',
    )
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'download',
      'Work log.pdf',
    )
    expect(screen.queryByRole('button', { name: /Open in app/ })).toBeNull()
    expect(screen.getByTestId('pdf-pages')).toHaveTextContent(
      '/api/files/view?root=%2Ftmp&path=Work+log.pdf',
    )
  },
)

it.each(['index.html', 'Report.md', 'Logo.svg'])(
  'renders %s on phones with the source one tap away',
  (name) => {
    phone(name)
    withOptions()
    expect(screen.getByTitle(`Rendered: ${name}`)).toHaveAttribute('sandbox')
    expect(screen.getByRole('link', { name: /^Open/ })).toHaveAttribute(
      'href',
      `/api/files/view?root=%2Ftmp&path=${name}`,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(screen.getByText('File contents')).toBeVisible()
  },
)

it('keeps a shared HTML Source request on the source view', () => {
  phone('mockup.html')
  withOptions(true)
  expect(screen.getByText('File contents')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Open page' })).toHaveAttribute(
    'href',
    '/api/files/page/tmp/mockup.html',
  )
})

it('shows photos, delivers a named file to the device only on request and keeps Download', async () => {
  const share = vi.fn().mockResolvedValue(undefined)
  phone('Preview.png', { canShare: () => true, share })
  const get = vi
    .fn()
    .mockResolvedValue(
      new Response('photo', { headers: { 'Content-Type': 'image/png' } }),
    )
  vi.stubGlobal('fetch', get)
  withOptions()
  const src = '/api/files/raw?root=%2Ftmp&path=Preview.png'
  expect(screen.getByRole('img')).toHaveAttribute('src', src)
  expect(get).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  expect(await screen.findByRole('button', { name: 'Share' })).toBeEnabled()
  expect(get.mock.calls[0][0]).toBe(src)
  expect(share).toHaveBeenCalledWith({
    files: [
      expect.objectContaining({
        name: 'Preview.png',
        type: 'image/png',
        size: 5,
      }),
    ],
  })
  expect(screen.getByRole('link', { name: 'Download' })).toBeVisible()
})

it('leaves plain text readable and downloadable when file sharing is unavailable', () => {
  phone('Report.txt')
  withOptions()
  expect(screen.getByText('File contents')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
    'download',
    'Report.txt',
  )
  expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
})

it('offers Download when the device cannot share this file type', async () => {
  const share = vi.fn()
  phone('Report.pdf', { canShare: () => false, share })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response('%PDF-1.4', {
        headers: { 'Content-Type': 'application/pdf' },
      }),
    ),
  )
  withOptions()
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/Download/)
  expect(share).not.toHaveBeenCalled()
})

it('does not share a sign-in page when the file request needs authentication', async () => {
  const share = vi.fn()
  phone('Report.pdf', { canShare: () => true, share })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response('Sign in', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    ),
  )
  withOptions()
  fireEvent.click(screen.getByRole('button', { name: 'Share' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(share).not.toHaveBeenCalled()
})

it('keeps the desktop app action in a narrow Workbench window', () => {
  vi.stubGlobal('innerWidth', 520)
  vi.stubGlobal('name', 'aico-workbench')
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  withOptions()
  expect(screen.getByRole('button', { name: /Open in app/ })).toBeVisible()
})

it('keeps Download and sends the original to the named desktop only on click', async () => {
  const send = vi.fn().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', send)
  withOptions()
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
  const view = withOptions()
  fireEvent.click(screen.getByRole('button', { name: /Open in app/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'No app available.',
  )
  content.desktop = undefined
  view.rerender(preview())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: /Open in app/ })).toBeNull()
})

it.each(['report.md', 'demo.html', 'chart.svg', 'bill.pdf'])(
  'opens %s as a document on desktop, with just its title, options and Close',
  async (name) => {
    phone(name, { userAgent: 'Desktop', pdfViewerEnabled: true })
    vi.stubGlobal('innerWidth', 1550)
    const onClose = vi.fn()
    render(
      <FilePreview
        selected={content}
        source={{ kind: 'location', root: '/tmp' }}
        onClose={onClose}
      />,
    )
    expect(screen.getByRole('dialog', { name })).toBeVisible()
    if (name.endsWith('.pdf'))
      expect(screen.getByTestId('pdf-pages')).toBeVisible()
    else expect(screen.getByTitle(`Rendered: ${name}`)).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Source' })).toBeNull()
    expect(screen.queryByText('File contents')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close file' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  },
)

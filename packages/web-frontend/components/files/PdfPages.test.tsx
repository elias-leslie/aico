import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfPages } from './PdfPages'

const { load } = vi.hoisted(() => ({
  load: vi.fn((_options: unknown) => ({
    promise: Promise.resolve({}),
    destroy: vi.fn(),
  })),
}))
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: load,
  GlobalWorkerOptions: {},
  AnnotationMode: { DISABLE: 0 },
}))
vi.mock('pdfjs-dist/legacy/web/pdf_viewer.mjs', () => ({
  EventBus: class {
    on = vi.fn()
  },
  PDFViewer: class {
    setDocument = vi.fn()
  },
}))
afterEach(() => {
  cleanup()
  load.mockClear()
})

it('passes the generated attachment directly to the viewer while file links use their URL', async () => {
  const bytes = new Uint8Array([37, 80, 68, 70]).buffer
  const attachment = { arrayBuffer: async () => bytes } as Blob
  const view = render(
    <PdfPages src="blob:local-attachment" blob={attachment} />,
  )
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ data: bytes })),
  )
  expect(load.mock.calls[0][0]).not.toHaveProperty('url')
  view.rerender(<PdfPages src="/files/a.pdf" />)
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/files/a.pdf' }),
    ),
  )
})

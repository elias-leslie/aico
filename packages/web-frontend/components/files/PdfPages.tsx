'use client'

import type { PDFDocumentLoadingTask } from 'pdfjs-dist'
import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'
import { useEffect, useRef, useState } from 'react'

/** Show the pages directly without browser sidebars or external viewers.
 * Load the viewer only for a PDF. Both it and its worker run on this origin. */
export function PdfPages({ src, blob }: { src: string; blob?: Blob }) {
  const container = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    const element = container.current
    if (!element) return
    let task: PDFDocumentLoadingTask | undefined
    let viewer: PDFViewer | undefined
    let closed = false
    const fit = () => {
      if (viewer?.pagesCount) viewer.currentScaleValue = 'page-width'
    }
    const load = async () => {
      const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs')
      const { EventBus, PDFViewer } = await import(
        'pdfjs-dist/legacy/web/pdf_viewer.mjs'
      )
      const source = blob ? { data: await blob.arrayBuffer() } : { url: src }
      if (closed) return
      pdf.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs'
      const events = new EventBus()
      viewer = new PDFViewer({
        container: element,
        eventBus: events,
        removePageBorders: true,
        annotationMode: pdf.AnnotationMode.DISABLE,
      })
      events.on('pagesinit', fit)
      events.on('pagerendered', ({ error }: { error?: Error }) => {
        if (!closed) setState(error ? 'failed' : 'ready')
      })
      window.addEventListener('resize', fit)
      task = pdf.getDocument({
        // An attachment from a POST is already in memory. Pass fresh bytes
        // to PDF.js instead of re-fetching a blob URL under connect-src 'self'.
        ...source,
        useWasm: false,
        standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
        cMapUrl: '/vendor/pdfjs/cmaps/',
        cMapPacked: true,
      })
      const doc = await task.promise
      if (!closed) viewer.setDocument(doc)
    }
    load().catch(() => {
      if (!closed) setState('failed')
    })
    return () => {
      closed = true
      window.removeEventListener('resize', fit)
      viewer?.setDocument(null)
      void task?.destroy()
    }
  }, [src, blob])

  return (
    <div className="relative min-h-0 flex-1">
      <link rel="stylesheet" href="/vendor/pdfjs/pdf_viewer.css" />
      <div
        className="absolute inset-0 mx-auto max-w-[960px] overflow-auto overscroll-contain"
        ref={container}
      >
        <div className="pdfViewer" />
      </div>
      {state !== 'ready' && (
        <p
          role="status"
          className="files-state absolute inset-x-0 top-1/2 text-center"
        >
          {state === 'loading' ? (
            'Loading PDF…'
          ) : (
            <>
              Couldn’t display this PDF.{' '}
              <a href={src} className="underline">
                Open PDF
              </a>
            </>
          )}
        </p>
      )}
    </div>
  )
}

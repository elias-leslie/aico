'use client'

import * as Dialog from '@radix-ui/react-dialog'
import {
  Download,
  ExternalLink,
  Maximize2,
  Monitor,
  X,
  ZoomIn,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import styles from './Team.module.css'
import { formatFileSize } from './team-clipboard'

export interface LightboxImage {
  name: string
  src: string
  size?: number
  openHref?: string
  downloadHref?: string
  onOpenInApp?: () => Promise<void>
}

export function TeamImageLightbox({
  image,
  onClose,
}: {
  image: LightboxImage
  onClose: () => void
}) {
  const [zoom, setZoom] = useState(false)
  const [state, setState] = useState<'ready' | 'opening' | 'opened'>('ready')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (state !== 'opened') return
    const timer = window.setTimeout(() => setState('ready'), 1800)
    return () => window.clearTimeout(timer)
  }, [state])

  const openInApp = async () => {
    if (!image.onOpenInApp || state === 'opening') return
    setError(null)
    setState('opening')
    try {
      await image.onOpenInApp()
      setState('opened')
    } catch (err) {
      setState('ready')
      setError(
        err instanceof Error
          ? err.message
          : 'Couldn’t open in default app. Try Download instead.',
      )
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.lightboxOverlay} />
        <Dialog.Content
          className={styles.lightbox}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            event.stopPropagation()
          }}
        >
          <header className={styles.lightboxTop}>
            <div className={styles.lightboxTitle}>
              <Dialog.Title title={image.name}>{image.name}</Dialog.Title>
              {image.size !== undefined && (
                <small>{formatFileSize(image.size)}</small>
              )}
            </div>
            <div className={styles.lightboxActions}>
              {image.onOpenInApp && (
                <button
                  type="button"
                  className="lantern-btn small"
                  disabled={state === 'opening'}
                  onClick={() => void openInApp()}
                >
                  <Monitor size={15} aria-hidden />
                  <span aria-live="polite">
                    {state === 'opening'
                      ? 'Opening…'
                      : state === 'opened'
                        ? 'Opened in app'
                        : 'Open in app'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="lantern-icon-btn"
                aria-label={zoom ? 'Fit to window' : 'Actual size'}
                title={zoom ? 'Fit to window' : 'Actual size'}
                onClick={() => setZoom((current) => !current)}
              >
                {zoom ? (
                  <Maximize2 size={16} aria-hidden />
                ) : (
                  <ZoomIn size={16} aria-hidden />
                )}
              </button>
              {image.openHref && (
                <a
                  className="lantern-icon-btn"
                  href={image.openHref}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${image.name} in new tab`}
                  title="Open in new tab"
                >
                  <ExternalLink size={16} aria-hidden />
                </a>
              )}
              {image.downloadHref && (
                <a
                  className="lantern-icon-btn"
                  href={image.downloadHref}
                  download={image.name}
                  aria-label={`Download ${image.name}`}
                  title="Download"
                >
                  <Download size={16} aria-hidden />
                </a>
              )}
              <Dialog.Close
                className="lantern-icon-btn"
                aria-label="Close image preview"
                title="Close preview · Esc"
              >
                <X size={18} aria-hidden />
              </Dialog.Close>
            </div>
          </header>
          {error && (
            <p className={styles.lightboxError} role="alert">
              {error}
            </p>
          )}
          <div className={styles.lightboxBody} data-zoom={zoom}>
            {/* biome-ignore lint/performance/noImgElement: authenticated private or blob image */}
            <img src={image.src} alt={image.name} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

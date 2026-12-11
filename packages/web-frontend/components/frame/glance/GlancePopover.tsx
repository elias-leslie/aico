'use client'

import { ChevronRight } from 'lucide-react'
import Link from 'next/link'
import type { MouseEvent, ReactNode } from 'react'
import { useFrame } from '../FrameContext'
import { usePopoverClose } from '../RailPopover'
import { GlanceValue } from './Disclosure'
import styles from './Glance.module.css'
import type { GlanceHead } from './glance-types'

/** A glance's heading and value over its body: what a footer or rail pop-out holds.
 * When `href` is given, the heading links straight to the full page. */
export function GlancePopover({
  title,
  head,
  href,
  children,
}: {
  title: string
  head: GlanceHead
  /** Optional full-page route opened when clicking the heading. */
  href?: string
  children: ReactNode
}) {
  const frame = useFrame()
  const close = usePopoverClose()
  const openFull = (event: MouseEvent<HTMLAnchorElement>) => {
    close?.()
    if (!frame || !href) return
    event.preventDefault()
    frame.open(href)
  }
  return (
    <section className={styles.popout} aria-label={title}>
      <h2 className={styles.popHead}>
        {href ? (
          <Link
            href={href}
            className={styles.popLink}
            onClick={openFull}
            title={`Open ${title}`}
          >
            <span className={styles.label}>{title}</span>
            <ChevronRight
              className="h-3.5 w-3.5"
              strokeWidth={1.8}
              aria-hidden="true"
            />
          </Link>
        ) : (
          <span className={styles.label}>{title}</span>
        )}
        <GlanceValue head={head} />
      </h2>
      <div className={styles.body}>{children}</div>
    </section>
  )
}

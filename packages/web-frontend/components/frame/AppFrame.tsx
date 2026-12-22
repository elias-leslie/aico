'use client'

import dynamic from 'next/dynamic'
import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'
import { TerminalSkeleton } from '../TerminalSkeleton'

/** Pages that stand alone: the Workbench window and the notes page and the phone's
 * offline captures and mockups (they work from the saved copy). */
const STANDALONE = [
  '/approve-hours',
  '/recovery-keys',
  '/review-timeline',
  '/projects/window',
  '/invite',
  '/setup-assist',
  '/team',
  '/notes',
  '/workbench',
  '/images',
  '/captures',
  '/mockups',
]

function isStandalone(pathname: string): boolean {
  return STANDALONE.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  )
}

const AppFrameShell = dynamic(
  () =>
    import('./AppFrameShell').then((mod) => ({ default: mod.AppFrameShell })),
  { ssr: false, loading: () => <TerminalSkeleton /> },
)

/** One frame for every page (#18): the left side beside the session, with the
 * offline strip over both while the server can't be reached. Pages render
 * inside the left side; the session stays mounted while they change.
 * Standalone routes return immediately without downloading the frame bundle. */
export function AppFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/'
  if (isStandalone(pathname)) return children
  return <AppFrameShell pathname={pathname}>{children}</AppFrameShell>
}

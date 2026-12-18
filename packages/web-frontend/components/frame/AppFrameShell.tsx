'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { TerminalSkeleton } from '../TerminalSkeleton'
import { TerminalTabs } from '../TerminalTabs'
import styles from './Frame.module.css'
import { FrameProvider } from './FrameContext'
import { OfflineStrip } from './OfflineStrip'
import { settingsPlaceAt } from './settings-places'

const SettingsDialog = lazy(() =>
  import('../settings/SettingsDialog').then((mod) => ({
    default: mod.SettingsDialog,
  })),
)
const PersonalGmail = lazy(() => import('./PersonalGmail'))

// Google returns here even on phones where the sidebar starts closed.
function GmailDialog({
  email,
  publicHost,
}: {
  email: string
  publicHost?: string
}) {
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const changed = () => setHash(window.location.hash)
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  if (hash !== '#gmail' && !hash.startsWith('#gmail-')) return null
  return (
    <Suspense fallback={null}>
      <PersonalGmail
        key={email}
        email={email}
        publicHost={publicHost}
        outcome={hash.slice('#gmail-'.length)}
        onClose={() => {
          window.history.replaceState(
            window.history.state,
            '',
            window.location.pathname + window.location.search,
          )
          setHash('')
        }}
      />
    </Suspense>
  )
}

/** The first non-empty value of a query parameter (`?project=&project=x` is x). */
function firstParam(params: URLSearchParams, name: string): string | undefined {
  return params.getAll(name).find((entry) => entry.length > 0)
}

/** The session side. A project link (`/?project=x&dir=...`) opens or starts
 * that project's session; elsewhere the query belongs to the page. */
function Sessions() {
  const params = useSearchParams()
  const home = (usePathname() ?? '/') === '/'
  return (
    <TerminalTabs
      projectId={home ? firstParam(params, 'project') : undefined}
      projectPath={home ? firstParam(params, 'dir') : undefined}
      className="flex-1 min-h-0"
    />
  )
}

/** The mounted app frame: left side beside the session, offline strip over both,
 * and Settings dialog when a settings route is active. Loaded dynamically by
 * AppFrame so standalone pages never download the session/frame bundle. */
export function AppFrameShell({
  pathname,
  children,
}: {
  pathname: string
  children: ReactNode
}) {
  const { isCollaborator, email, publicHost } = useAuthSession()
  const settings = settingsPlaceAt(pathname)
  return (
    <FrameProvider page={children}>
      <div className={styles.frame} data-testid="app-frame">
        <OfflineStrip />
        <div className={styles.body}>
          {/* The page is a static file, so the query is read in the browser;
              the export renders the skeleton in its place. */}
          <Suspense fallback={<TerminalSkeleton />}>
            <Sessions />
          </Suspense>
        </div>
      </div>
      {isCollaborator && email && (
        <GmailDialog email={email} publicHost={publicHost} />
      )}
      {/* Settings opens over the session, which stays mounted underneath. */}
      {!isCollaborator && settings && (
        <Suspense fallback={null}>
          <SettingsDialog place={settings}>{children}</SettingsDialog>
        </Suspense>
      )}
    </FrameProvider>
  )
}

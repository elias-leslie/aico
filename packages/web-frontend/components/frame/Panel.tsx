import { Folder, GitCompare, PanelsTopLeft, Settings } from 'lucide-react'
import Link from 'next/link'
import { type MouseEvent, useState } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import type { PaneSlot, TerminalSlot } from '@/lib/utils/slot'
import { NeedsYouSection } from '../asks/NeedsYou'
import { useFrame } from './FrameContext'
import styles from './Panel.module.css'
import { ProjectsSection } from './ProjectsSection'
import { QuotaMeter } from './QuotaMeter'
import { SettingsMenu, SettingsPage } from './Settings'
import { SystemSection } from './SystemSection'

/** The left side's Panel, top to bottom: what waits on you (one section, asks and sessions together),
 * System (one line when all is well), then every project with its sessions. A footer pinned to the
 * bottom holds the Quota meter and Settings. On a phone Settings is a page inside the sheet, with Back.
 * Collaborators see only their scoped workspace: Changes, Projects, Workbench, and their sessions. */
export function Panel({
  slots,
  currentId,
  onSelect,
}: {
  slots: Array<TerminalSlot | PaneSlot>
  currentId?: string
  onSelect: (slot: TerminalSlot | PaneSlot) => void
}) {
  const frame = useFrame()
  const auth = useAuthSession()
  const sheet = frame !== null && !frame.docked
  const [settings, setSettings] = useState(false)

  if (auth.isCollaborator) {
    const openInFrame = (
      event: MouseEvent<HTMLAnchorElement>,
      href: string,
    ) => {
      if (!frame) return
      event.preventDefault()
      frame.open(href)
    }
    return (
      <div className={styles.panel} data-testid="session-sidebar">
        <div className={styles.scroll}>
          <nav aria-label="Workspace" className={styles.collabNav}>
            <Link
              href="/changes"
              className={styles.collabLink}
              onClick={(event) => openInFrame(event, '/changes')}
            >
              <GitCompare
                className="h-4 w-4"
                strokeWidth={1.7}
                aria-hidden="true"
              />
              Changes
            </Link>
            <Link
              href="/projects"
              className={styles.collabLink}
              onClick={(event) => openInFrame(event, '/projects')}
            >
              <Folder
                className="h-4 w-4"
                strokeWidth={1.7}
                aria-hidden="true"
              />
              Projects
            </Link>
            <Link href="/workbench" className={styles.collabLink}>
              <PanelsTopLeft
                className="h-4 w-4"
                strokeWidth={1.7}
                aria-hidden="true"
              />
              Workbench
            </Link>
          </nav>
          <ProjectsSection
            slots={slots}
            currentId={currentId}
            onSelect={onSelect}
          />
        </div>
        <div className={styles.foot}>
          <div className={styles.collabBadge} data-testid="collaborator-badge">
            <span className={styles.collabName}>
              {auth.name ?? auth.email ?? 'Collaborator'}
            </span>
            <span className="status-chip off">Collaborator</span>
          </div>
        </div>
      </div>
    )
  }

  if (sheet && settings)
    return (
      <div className={styles.panel} data-testid="session-sidebar">
        <SettingsPage frame={frame} onBack={() => setSettings(false)} />
      </div>
    )
  return (
    <div className={styles.panel} data-testid="session-sidebar">
      <div className={styles.scroll}>
        <NeedsYouSection
          slots={slots}
          currentId={currentId}
          onSelect={onSelect}
        />
        <div className={styles.glances}>
          <SystemSection />
        </div>
        <ProjectsSection
          slots={slots}
          currentId={currentId}
          onSelect={onSelect}
        />
      </div>
      <div className={styles.foot}>
        <QuotaMeter />
        {sheet ? (
          <button
            type="button"
            className={`lantern-btn ghost small ${styles.settingsWrap}`}
            onClick={() => setSettings(true)}
          >
            <Settings
              className="h-4 w-4"
              strokeWidth={1.7}
              aria-hidden="true"
            />
            Settings
          </button>
        ) : (
          <SettingsMenu frame={frame} />
        )}
      </div>
    </div>
  )
}

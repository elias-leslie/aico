'use client'

import { useState } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import type { PaneSlot, TerminalSlot } from '@/lib/utils/slot'
import { NeedsYouSection } from '../asks/NeedsYou'
import { useFrame } from './FrameContext'
import { GlobalSearch } from './GlobalSearch'
import { useSideNewSession } from './LeftSide'
import styles from './Panel.module.css'
import { ProjectsSection } from './ProjectsSection'
import { SettingsPage } from './Settings'
import { SidebarFooter } from './SidebarFooter'

/** The left side's Panel, top to bottom:
 * - Top bar: [ + ] New session + global Search (Alt+K).
 * - Unified scroll list: Needs you (top group, owner only) + Projects (heading links to /projects).
 * - Pinned footer: [System•] [Changes] [History] [Usage] [Settings] (+ P4a update slot) for owner,
 *   or [Changes] + subtle Collaborator badge for collaborators.
 * On a phone Settings opens as a page inside the sheet, with Back. */
export function Panel({
  slots,
  currentId,
  onSelect,
  onNewSession,
  onOpenWorkbench,
}: {
  slots: Array<TerminalSlot | PaneSlot>
  currentId?: string
  onSelect: (slot: TerminalSlot | PaneSlot) => void
  onNewSession?: () => void
  onOpenWorkbench?: (slot: TerminalSlot | PaneSlot) => void
}) {
  const frame = useFrame()
  const auth = useAuthSession()
  const sideNewSession = useSideNewSession()
  const startNewSession = onNewSession ?? sideNewSession ?? undefined
  const sheet = frame !== null && !frame.docked
  const [settings, setSettings] = useState(false)
  const [needsOpen, setNeedsOpen] = useState(false)

  if (!auth.isCollaborator && sheet && settings) {
    return (
      <div className={styles.panel} data-testid="session-sidebar">
        <SettingsPage frame={frame} onBack={() => setSettings(false)} />
      </div>
    )
  }

  return (
    <div className={styles.panel} data-testid="session-sidebar">
      <GlobalSearch
        slots={slots}
        onSelect={onSelect}
        onNewSession={startNewSession}
      />
      <div className={styles.scroll}>
        {!auth.isCollaborator && (
          <NeedsYouSection
            expanded={needsOpen}
            onExpandedChange={setNeedsOpen}
            slots={slots}
            currentId={currentId}
            onSelect={onSelect}
          />
        )}
        <ProjectsSection
          slots={slots}
          currentId={currentId}
          onSelect={onSelect}
          onOpenWorkbench={onOpenWorkbench}
          dedupeNeedsYou={!auth.isCollaborator && needsOpen}
        />
      </div>
      <SidebarFooter
        onOpenSettingsPage={
          !auth.isCollaborator && sheet ? () => setSettings(true) : undefined
        }
      />
    </div>
  )
}

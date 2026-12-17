'use client'

import { Folder, Plus } from 'lucide-react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import type { PaneSlot, TerminalSlot } from '@/lib/utils/slot'
import { NeedsYouLauncher } from '../asks/NeedsYou'
import { TeamButton } from '../collab/TeamPresence'
import { LogTimeButton } from '../projects/LogTimeButton'
import { GlobalSearch } from './GlobalSearch'
import { GlancePopover } from './glance/GlancePopover'
import { MyMachinesButton } from './MyMachinesButton'
import { ProjectsSection, useProjectTree } from './ProjectsSection'
import { RailPopover } from './RailPopover'
import { SidebarFooter } from './SidebarFooter'

const Divider = () => (
  <span
    aria-hidden="true"
    className="my-1 h-px w-6 flex-none"
    style={{ background: 'var(--paper-veil)' }}
  />
)

/** The 64px Rail: New session and Search popover on top, Needs you (with beacon count)
 * and Projects (popping out with a link to /projects) in the middle, and the unified footer icons below. */
export function Rail({
  slots,
  currentId,
  onSelect,
  onNewSession,
}: {
  slots: Array<TerminalSlot | PaneSlot>
  currentId?: string
  onSelect: (slot: TerminalSlot | PaneSlot) => void
  onNewSession?: () => void
}) {
  const auth = useAuthSession()
  const { tree } = useProjectTree(slots)
  const sessions = tree.groups.reduce(
    (total, group) => total + group.teams.length,
    0,
  )
  return (
    <div
      data-testid="session-sidebar"
      data-collapsed="true"
      className="flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto overscroll-contain py-1.5"
    >
      {onNewSession && (
        <button
          type="button"
          className="lantern-icon-btn compact"
          onClick={onNewSession}
          aria-label="New session"
          title="New session"
          data-testid="new-session-btn"
          style={{ color: 'var(--lantern)' }}
        >
          <Plus className="h-[18px] w-[18px]" strokeWidth={1.7} />
        </button>
      )}
      <GlobalSearch slots={slots} onSelect={onSelect} rail />
      <TeamButton compact />
      <LogTimeButton compact />
      <Divider />
      {!auth.isCollaborator && (
        <NeedsYouLauncher
          slots={slots}
          currentId={currentId}
          onSelect={onSelect}
        />
      )}
      <RailPopover
        label={
          sessions
            ? `Projects: ${sessions} ${sessions === 1 ? 'session' : 'sessions'} in ${tree.groups.length} ${tree.groups.length === 1 ? 'project' : 'projects'}`
            : 'Projects'
        }
        panelLabel="Projects"
        className="lantern-icon-btn compact relative"
        extra={{ 'data-testid': 'rail-projects' }}
        icon={
          <>
            <Folder className="h-[18px] w-[18px]" strokeWidth={1.7} />
            {sessions > 0 && (
              <span
                aria-hidden="true"
                className="lantern-rail-count"
                data-calm=""
              >
                {sessions}
              </span>
            )}
          </>
        }
      >
        <GlancePopover
          title="Projects"
          href="/projects"
          head={{
            value: tree.groups.length
              ? `${tree.groups.length} with sessions`
              : 'No sessions',
            tone: null,
          }}
        >
          <ProjectsSection
            slots={slots}
            currentId={currentId}
            onSelect={onSelect}
            bare
          />
        </GlancePopover>
      </RailPopover>
      <MyMachinesButton rail />
      <span className="flex-1" />
      <Divider />
      <SidebarFooter rail />
    </div>
  )
}

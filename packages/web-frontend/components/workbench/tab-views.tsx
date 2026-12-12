'use client'

import {
  Folder,
  GitCompare,
  Globe,
  Palette,
  SquareTerminal,
  StickyNote,
} from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import type { ComponentType } from 'react'
import { ChangesView } from '@/components/changes/ChangesView'
import { DesignsView } from '@/components/designs/DesignsView'
import { handOffNote } from '@/components/notes/NoteEditor'
import { NotesView } from '@/components/notes/NotesView'
import type { WorkbenchTab } from '@/lib/workbench'
import { workbenchHref, workbenchSession } from '@/lib/workbench-tabs'
import { FilesTab } from './FilesTab'
import { StandalonePreviewTab } from './PreviewTab'
import { ShellTab } from './ShellTab'

interface TabView {
  icon: ComponentType<{ className?: string; strokeWidth?: number }>
  Content: ComponentType
  /** Runs as the tab moves to a window of its own, with the address it had. */
  onSplit?: (params: URLSearchParams) => void
}

function StandaloneNotesTab() {
  const params = useSearchParams()
  return <NotesView base={workbenchHref('notes', workbenchSession(params))} />
}

function StandaloneChangesTab() {
  const params = useSearchParams()
  const project = params.get('project') ?? ''
  const host = params.get('host')
  const branch = params.get('branch')
  return (
    <ChangesView
      initialProject={project}
      scopeProject={project || undefined}
      scopeHost={host || undefined}
      scopeBranch={branch || undefined}
      showAllChangesLink={Boolean(project || branch || host)}
    />
  )
}

/** What each tab of the Workbench shows. A tab missing here is a type error. */
export const TAB_VIEWS: Record<WorkbenchTab, TabView> = {
  files: { icon: Folder, Content: FilesTab },
  changes: { icon: GitCompare, Content: StandaloneChangesTab },
  preview: { icon: Globe, Content: StandalonePreviewTab },
  shell: { icon: SquareTerminal, Content: ShellTab },
  designs: { icon: Palette, Content: DesignsView },
  notes: {
    icon: StickyNote,
    Content: StandaloneNotesTab,
    // The note open here is open there now: leaving it here must not delete it as blank.
    onSplit: (params) => {
      const id = params.get('id')
      if (id) handOffNote(id)
    },
  },
}

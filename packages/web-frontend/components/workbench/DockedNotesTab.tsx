'use client'

import { ArrowLeft } from 'lucide-react'
import { usePathname, useSearchParams } from 'next/navigation'
import { type MouseEvent, useEffect, useMemo, useState } from 'react'
import { CaptureLauncher } from '@/components/capture/CaptureLauncher'
import { NoteEditor, noteScreenKey } from '@/components/notes/NoteEditor'
import { NoteList } from '@/components/notes/NoteList'
import { NoteLinksProvider } from '@/components/notes/note-links'
import { OfflineBanner, ReadOnlyScope } from '@/components/ReadOnly'
import {
  isNoteId,
  type NewNoteKind,
  type NotesScope,
  newNoteKind,
  noteLinks,
  readScope,
} from '@/lib/api/notes'
import { setCapturePage } from '@/lib/capture-queue'

const DOCK_NOTES_BASE = '/workbench?tab=notes'

/**
 * Global Notes inside the docked Workbench: keeps note navigation in local state
 * so opening, creating, or editing a note never navigates away from the session.
 */
export function DockedNotesTab({
  defaultProject = null,
}: {
  defaultProject?: string | null
}) {
  const pathname = usePathname() ?? '/'
  const searchParams = useSearchParams()
  const [noteId, setNoteId] = useState<string | null>(null)
  const [fresh, setFresh] = useState<NewNoteKind | null>(null)
  const [scope, setScope] = useState<NotesScope>({
    project: defaultProject,
    all: defaultProject === null,
  })

  useEffect(() => {
    setCapturePage(scope.project)
    return () => setCapturePage(null)
  }, [scope.project])

  // Stay on the current session route if NoteEditor redirects after deleting a note.
  const stayHereHref = useMemo(() => {
    const query = searchParams.toString()
    return `${pathname}${query ? `?${query}` : ''}#workbench-notes`
  }, [pathname, searchParams])

  useEffect(() => {
    const onHash = () => {
      if (window.location.hash !== '#workbench-notes') return
      setNoteId(null)
      setFresh(null)
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      )
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const links = useMemo(() => noteLinks(DOCK_NOTES_BASE), [])
  const inNote = Boolean(noteId || fresh)

  const handleLinkCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const anchor = (event.target as HTMLElement | null)?.closest('a[href]')
    if (!anchor) return
    const href = anchor.getAttribute('href')
    if (!href) return
    if (href.endsWith('#workbench-notes')) {
      event.preventDefault()
      setNoteId(null)
      setFresh(null)
      return
    }
    if (!href.startsWith(DOCK_NOTES_BASE)) return
    event.preventDefault()
    const parsed = new URL(href, 'http://aico.invalid')
    const id = parsed.searchParams.get('id')
    const nextFresh = newNoteKind(parsed.searchParams.get('new'))
    if (isNoteId(id)) {
      setNoteId(id)
      setFresh(null)
      return
    }
    if (nextFresh) {
      setNoteId(null)
      setFresh(nextFresh)
      return
    }
    setNoteId(null)
    setFresh(null)
    setScope(readScope(parsed.searchParams))
  }

  return (
    <NoteLinksProvider value={links}>
      <div
        className="flex h-full min-h-0 flex-col overflow-hidden px-3"
        style={{ color: 'var(--bone)' }}
        onClickCapture={handleLinkCapture}
      >
        <OfflineBanner />
        <ReadOnlyScope>
          <div className="flex flex-none items-center gap-2 py-2.5">
            {inNote && (
              <button
                type="button"
                className="lantern-icon-btn compact"
                aria-label="Back to notes"
                title="Back to notes"
                onClick={() => {
                  setNoteId(null)
                  setFresh(null)
                }}
              >
                <ArrowLeft className="h-[18px] w-[18px]" strokeWidth={1.7} />
              </button>
            )}
            <div className="min-w-0 flex-1 text-sm font-medium">
              {noteId
                ? 'Note'
                : fresh === 'list'
                  ? 'New list'
                  : fresh
                    ? 'New note'
                    : ''}
            </div>
            <CaptureLauncher variant="row" />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4">
            {noteId ? (
              <NoteEditor
                key={noteScreenKey(noteId)}
                id={noteId}
                listHref={stayHereHref}
              />
            ) : fresh ? (
              <NoteEditor
                key={noteScreenKey(null)}
                id={null}
                kind={fresh}
                project={scope.project}
                listHref={stayHereHref}
                onMade={(made) => {
                  setFresh(null)
                  setNoteId(made)
                }}
              />
            ) : (
              <NoteList
                scope={scope}
                onScope={(all) => setScope({ project: scope.project, all })}
              />
            )}
          </div>
        </ReadOnlyScope>
      </div>
    </NoteLinksProvider>
  )
}

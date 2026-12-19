'use client'

import { QueryClientContext, useQuery } from '@tanstack/react-query'
import {
  Clock,
  Compass,
  Folder,
  Plus,
  Search,
  StickyNote,
  X,
} from 'lucide-react'
import {
  type KeyboardEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AgentName } from '@/components/AgentName'
import { Marked } from '@/components/history/Marked'
import { fetchNotes, noteHref } from '@/lib/api/notes'
import { apiFetch } from '@/lib/api-fetch'
import {
  buildGlobalSearchResults,
  type SearchHit,
  type SearchLiveSession,
  type SearchNote,
  type SearchPage,
  type SearchProject,
  type SearchRecentSession,
} from '@/lib/frame/global-search'
import { useLiveSessions } from '@/lib/frame/live'
import { openProjectWindow } from '@/lib/frame/project-window'
import { useGlobalSearchRequests } from '@/lib/frame/search-request'
import { shownProject } from '@/lib/frame/shown-project'
import { rowState } from '@/lib/frame/triage'
import {
  type HistorySession,
  sessionHref,
  sessionLabel,
  toolName,
} from '@/lib/history'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClickOutside } from '@/lib/hooks/use-click-outside'
import { useClock } from '@/lib/hooks/use-clock'
import { useConversationSearch } from '@/lib/hooks/use-conversation-search'
import { useProjectOverview } from '@/lib/hooks/use-projects'
import { useSessionAttention } from '@/lib/hooks/use-session-attention'
import {
  getSlotName,
  getSlotPanelId,
  getSlotSessionId,
  type PaneSlot,
  type TerminalSlot,
} from '@/lib/utils/slot'
import { openFilesWindow, openNotes, openWorkbench } from '@/lib/workbench'
import { useFrame } from './FrameContext'
import styles from './GlobalSearch.module.css'
import { useBeside } from './RailPopover'
import { slotMode } from './session-entries'
import { SETTINGS_PLACES } from './settings-places'

type Slot = TerminalSlot | PaneSlot

const OWNER_PAGES: readonly SearchPage[] = [
  {
    id: 'projects',
    label: 'Projects',
    hint: 'roadmaps and workspaces',
    href: '/projects',
    keywords: ['roadmap'],
  },
  {
    id: 'billing',
    label: 'Billing',
    hint: 'payments, costs and tax review',
    href: '/billing',
    keywords: ['invoices', 'payers', '1099'],
  },
  {
    id: 'changes',
    label: 'Changes',
    hint: 'commits and work in progress',
    href: '/changes',
    keywords: ['diffs', 'reviews', 'git'],
  },
  {
    id: 'history',
    label: 'History',
    hint: 'today, past sessions and answered asks',
    href: '/history',
    keywords: ['today', 'recent', 'answered', 'transcripts'],
  },
  {
    id: 'usage',
    label: 'Usage',
    hint: 'quota and weekly limits',
    href: '/quota',
    keywords: ['quota', 'limits', 'spend'],
  },
  {
    id: 'status',
    label: 'Status',
    hint: 'services and health checks',
    href: '/status',
    keywords: ['system', 'health'],
  },
  {
    id: 'monitoring',
    label: 'Monitoring',
    hint: 'websites, services and response times',
    href: '/status?view=monitoring',
    keywords: ['uptime', 'monitor', 'certificate', 'IP', 'FQDN', 'alerts'],
  },
  {
    id: 'backups',
    label: 'Backups',
    hint: 'copies and restore',
    href: '/backups',
    keywords: ['system', 'restore'],
  },
  {
    id: 'machines',
    label: 'Machines',
    hint: 'hosts and power',
    href: '/machines',
    keywords: ['system', 'hosts'],
  },
  {
    id: 'routines',
    label: 'Routines',
    hint: 'scheduled jobs',
    href: '/routines',
    keywords: ['system', 'cron', 'timers'],
  },
  {
    id: 'notes',
    label: 'Notes',
    hint: 'open notes',
    action: 'notes',
  },
  {
    id: 'files',
    label: 'Files',
    hint: 'open project files',
    action: 'files',
  },
  ...SETTINGS_PLACES.map((place) => ({
    id: `settings:${place.href}`,
    label: `Settings · ${place.label}`,
    hint: place.hint,
    href: place.href,
    keywords: ['settings', place.label.toLowerCase()],
  })),
]

const COLLABORATOR_PAGES: readonly SearchPage[] = [
  {
    id: 'projects',
    label: 'Projects',
    hint: 'shared projects',
    href: '/projects',
  },
  {
    id: 'changes',
    label: 'Changes',
    hint: 'commits and reviews',
    href: '/changes',
  },
  {
    id: 'workbench',
    label: 'Workbench',
    hint: 'changes, previews and designs',
    href: '/workbench',
  },
]

interface LoadedSearchData {
  billingEnabled: boolean
  recentSessions: SearchRecentSession[]
  projects: SearchProject[]
  notes: SearchNote[]
  liveConversationIds: ReadonlySet<string>
  slotStates: Map<string, SearchLiveSession['state']>
}

const EMPTY_DATA: LoadedSearchData = {
  billingEnabled: false,
  recentSessions: [],
  projects: [],
  notes: [],
  liveConversationIds: new Set(),
  slotStates: new Map(),
}

function branchOf(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null
  const value = (record as { branch?: unknown }).branch
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Lazy data loader mounted only when a QueryClient exists and search is open. */
function SearchDataLoader({
  slots,
  isCollaborator,
  onData,
}: {
  slots: Slot[]
  isCollaborator: boolean
  onData: (data: LoadedSearchData) => void
}) {
  const overview = useProjectOverview()
  const attention = useSessionAttention()
  const live = useLiveSessions()
  const now = useClock(30_000)

  const historyQuery = useQuery({
    queryKey: ['history', ''],
    enabled: !isCollaborator,
    queryFn: () =>
      apiFetch<{ items: HistorySession[] }>(
        '/api/history?limit=100',
        undefined,
        'Couldn’t load recent sessions',
      ),
    staleTime: 30_000,
    retry: false,
  })

  const notesQuery = useQuery({
    queryKey: ['notes', 'list', '', false, false, null],
    queryFn: ({ signal }) => fetchNotes({ signal }),
    enabled: !isCollaborator,
    staleTime: 30_000,
    retry: false,
  })

  const data = useMemo<LoadedSearchData>(() => {
    const slotStates = new Map<string, SearchLiveSession['state']>()
    for (const slot of slots) {
      const id = getSlotPanelId(slot)
      const sessionId = getSlotSessionId(slot)
      const st = rowState(
        attention.forSlot(slot),
        sessionId ? live.bySession.get(sessionId) : undefined,
        now,
        slotMode(slot) === 'shell',
      )
      slotStates.set(id, st.tone)
    }

    const recentSessions: SearchRecentSession[] = (
      isCollaborator ? [] : (historyQuery.data?.items ?? [])
    )
      .filter((session) => !session.test)
      .map((session) => ({
        id: session.id,
        title: sessionLabel(session),
        project: session.project,
        branch: branchOf(session),
        firstPrompt: session.title ?? session.doing ?? null,
        tool: toolName(session.tool),
        href: sessionHref(session.id),
      }))

    const projects: SearchProject[] = (overview.data ?? [])
      .filter((project) => !project.archived)
      .map((project) => ({
        id: project.id,
        name: project.name,
        branch: branchOf(project),
        summary: project.top ?? project.waiting?.title ?? null,
        href: `/projects?id=${encodeURIComponent(project.id)}`,
      }))

    const notes: SearchNote[] = isCollaborator
      ? []
      : (notesQuery.data?.notes ?? []).map((note) => ({
          id: note.id,
          title: note.title,
          project: note.project,
          labels: note.labels,
        }))

    return {
      billingEnabled: overview.data?.some((p) => p.billingEnabled) ?? false,
      recentSessions,
      projects,
      notes,
      liveConversationIds: live.conversations,
      slotStates,
    }
  }, [
    attention,
    historyQuery.data?.items,
    isCollaborator,
    live.bySession,
    live.conversations,
    notesQuery.data?.notes,
    now,
    overview.data,
    slots,
  ])

  useEffect(() => {
    onData(data)
  }, [data, onData])

  return null
}

function HitIcon({ hit }: { hit: SearchHit }) {
  if (hit.kind === 'session') {
    return (
      <span
        className="lantern-mark"
        data-tone={hit.state ?? 'idle'}
        aria-hidden="true"
      />
    )
  }
  if (hit.kind === 'recent' || hit.kind === 'message')
    return (
      <Clock
        className={`h-3.5 w-3.5 ${styles.hitIcon}`}
        strokeWidth={1.7}
        aria-hidden="true"
      />
    )
  if (hit.kind === 'project')
    return (
      <Folder
        className={`h-3.5 w-3.5 ${styles.hitIcon}`}
        strokeWidth={1.7}
        aria-hidden="true"
      />
    )
  if (hit.kind === 'note')
    return (
      <StickyNote
        className={`h-3.5 w-3.5 ${styles.hitIcon}`}
        strokeWidth={1.7}
        aria-hidden="true"
      />
    )
  return (
    <Compass
      className={`h-3.5 w-3.5 ${styles.hitIcon}`}
      strokeWidth={1.7}
      aria-hidden="true"
    />
  )
}

function useSearchNavigation({
  slots,
  onSelect,
  onDone,
}: {
  slots: Slot[]
  onSelect: (slot: Slot) => void
  onDone: () => void
}) {
  const frame = useFrame()

  return useCallback(
    (hit: SearchHit) => {
      onDone()
      if (hit.kind === 'session') {
        const match = slots.find(
          (slot) => getSlotPanelId(slot) === hit.session.id,
        )
        if (match) onSelect(match)
        return
      }
      if (hit.kind === 'note') {
        if (
          !openWorkbench('notes', {
            id: hit.note.id,
            project: hit.note.project,
          })
        ) {
          const href = noteHref(hit.note.id, { project: hit.note.project })
          window.location.assign(href)
        }
        return
      }
      if (hit.kind === 'page' && hit.action === 'notes') {
        openNotes()
        return
      }
      if (hit.kind === 'page' && hit.action === 'files') {
        openFilesWindow({ project: shownProject() })
        return
      }
      if (hit.kind === 'project' && openProjectWindow(hit.href)) return
      if ('href' in hit && hit.href) {
        if (frame) frame.open(hit.href)
        else window.location.assign(hit.href)
      }
    },
    [frame, onDone, onSelect, slots],
  )
}

function SearchResultsList({
  messageStatus,
  query,
  groups,
  activeIndex,
  onHover,
  onChoose,
}: {
  messageStatus?: string
  query: string
  groups: ReturnType<typeof buildGlobalSearchResults>
  activeIndex: number
  onHover: (id: string) => void
  onChoose: (hit: SearchHit) => void
}) {
  if (groups.length === 0) {
    return (
      <div className={styles.empty} role="status">
        {messageStatus ??
          (query.trim() ? 'No matches.' : 'Nothing to jump to yet.')}
      </div>
    )
  }
  let cursor = 0
  return (
    <div role="listbox" aria-label="Search results">
      {groups.map((group) => (
        <div key={group.id} className={styles.group}>
          <div className={styles.groupHead}>{group.title}</div>
          {group.items.map((hit) => {
            const index = cursor++
            const active = index === activeIndex
            return (
              <button
                key={hit.id}
                type="button"
                role="option"
                aria-selected={active}
                data-active={active ? 'true' : undefined}
                className={styles.hit}
                onMouseMove={() => onHover(hit.id)}
                onMouseDown={(event) => {
                  // Keep focus flow smooth so blur does not drop the click.
                  event.preventDefault()
                }}
                onClick={() => onChoose(hit)}
              >
                <HitIcon hit={hit} />
                {hit.kind === 'message' ? (
                  <span className={styles.message}>
                    <span className={styles.hitLabel}>{hit.label}</span>
                    <span>
                      <Marked text={hit.detail} query={hit.mark} />
                    </span>
                  </span>
                ) : (
                  <>
                    <span className={styles.hitLabel}>
                      {query.trim() ? (
                        <Marked text={hit.label} query={query} />
                      ) : (
                        hit.label
                      )}
                    </span>
                    {hit.detail && (
                      <span className={styles.hitDetail}>
                        {hit.kind === 'session' && hit.session.agentName ? (
                          <>
                            <AgentName name={hit.session.agentName} />
                            {hit.detail.slice(hit.session.agentName.length)}
                          </>
                        ) : (
                          hit.detail
                        )}
                      </span>
                    )}
                  </>
                )}
              </button>
            )
          })}
        </div>
      ))}
      {messageStatus && (
        <div role="status" className={styles.empty}>
          {messageStatus}
        </div>
      )}
    </div>
  )
}

/** Top-of-sidebar [ + ] and global Search input (Alt+K).
 * When `rail` is true, renders the compact 64px Rail search icon that opens a search popover. */
export function GlobalSearch({
  slots,
  onSelect,
  onNewSession,
  rail = false,
}: {
  slots: Slot[]
  onSelect: (slot: Slot) => void
  onNewSession?: () => void
  rail?: boolean
}) {
  const { isCollaborator, permissions, status, localMachine } = useAuthSession()
  const searchLabel = isCollaborator
    ? 'Search sessions, projects and pages'
    : 'Search sessions, projects, pages and notes'
  const queryClient = useContext(QueryClientContext)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<LoadedSearchData>(EMPTY_DATA)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const close = useCallback(() => {
    setOpen(false)
    setActiveId(null)
  }, [])

  const closeAndClear = useCallback(() => {
    setOpen(false)
    setQuery('')
    setActiveId(null)
  }, [])

  const outsideRefs = useMemo(
    () => (rail ? [buttonRef, dialogRef] : [rootRef]),
    [rail],
  )
  useClickOutside(outsideRefs, close, open)

  useGlobalSearchRequests(() => {
    setOpen(true)
    setActiveId(null)
    window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  })

  useEffect(() => {
    if (rail && open) {
      window.requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [rail, open])

  const liveSessions = useMemo<SearchLiveSession[]>(
    () =>
      slots.map((slot) => {
        const id = getSlotPanelId(slot)
        return {
          id,
          sessionId: getSlotSessionId(slot),
          name: getSlotName(slot),
          agentName: slot.agentName,
          project:
            slot.projectLabel ??
            (slot.type === 'project' ? slot.projectName : slot.projectKey),
          branch: branchOf(slot),
          firstPrompt: slot.doing ?? slot.chatSummary?.last ?? null,
          host: slot.host ?? localMachine ?? null,
          state: loaded.slotStates.get(id),
        }
      }),
    [loaded.slotStates, slots, localMachine],
  )

  const pages = useMemo(
    () =>
      isCollaborator
        ? COLLABORATOR_PAGES.filter(
            (page) => page.id !== 'changes' || permissions?.viewChanges,
          )
        : OWNER_PAGES.filter(
            (page) =>
              page.id !== 'billing' ||
              (status === 'ready' && loaded.billingEnabled),
          ),
    [isCollaborator, permissions?.viewChanges, status, loaded.billingEnabled],
  )

  const owner = status === 'ready' && !isCollaborator
  const messages = useConversationSearch(open && owner ? query : null)
  const groups = useMemo(
    () =>
      buildGlobalSearchResults({
        query,
        liveSessions,
        messages: messages.page,
        recentSessions: owner ? loaded.recentSessions : [],
        projects: loaded.projects,
        pages,
        notes: owner ? loaded.notes : [],
        liveConversationIds: loaded.liveConversationIds,
      }),
    [
      liveSessions,
      messages.page,
      owner,
      loaded.liveConversationIds,
      loaded.notes,
      loaded.projects,
      loaded.recentSessions,
      pages,
      query,
    ],
  )

  const flatHits = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  )
  // Async message results can insert a group above an explicit selection.
  const boundedIndex = Math.max(
    0,
    flatHits.findIndex((hit) => hit.id === activeId),
  )

  const navigate = useSearchNavigation({
    slots,
    onSelect,
    onDone: closeAndClear,
  })

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      if (rail) buttonRef.current?.focus()
      else inputRef.current?.blur()
      return
    }
    if (event.key === 'ArrowDown' && flatHits.length > 0) {
      event.preventDefault()
      setOpen(true)
      setActiveId(flatHits[(boundedIndex + 1) % flatHits.length].id)
      return
    }
    if (event.key === 'ArrowUp' && flatHits.length > 0) {
      event.preventDefault()
      setOpen(true)
      setActiveId(
        flatHits[(boundedIndex - 1 + flatHits.length) % flatHits.length].id,
      )
      return
    }
    if (event.key === 'Enter') {
      const target = flatHits[boundedIndex]
      if (!target) return
      event.preventDefault()
      navigate(target)
    }
  }

  const beside = useBeside(buttonRef, rail && open, 'beside')

  const field = (
    <div className={styles.field}>
      <label className={styles.searchTarget}>
        <Search
          className="h-3.5 w-3.5 flex-none"
          strokeWidth={1.7}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="search"
          className={styles.input}
          data-autofocus={rail ? '' : undefined}
          data-testid={rail ? undefined : 'global-search-input'}
          aria-label={searchLabel}
          aria-expanded={open}
          placeholder={rail ? 'Search…' : 'Search'}
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value)
            setOpen(true)
            setActiveId(null)
          }}
          onKeyDown={onInputKeyDown}
        />
      </label>
      {query ? (
        <button
          type="button"
          className={styles.clearBtn}
          aria-label="Clear search"
          onClick={() => {
            setQuery('')
            setActiveId(null)
            inputRef.current?.focus()
          }}
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.7} />
        </button>
      ) : (
        !rail && <kbd className={styles.kbd}>Alt K</kbd>
      )}
    </div>
  )

  if (rail) {
    return (
      <>
        {open && status === 'ready' && queryClient && (
          <SearchDataLoader
            slots={slots}
            isCollaborator={isCollaborator}
            onData={setLoaded}
          />
        )}
        <button
          ref={buttonRef}
          type="button"
          className="lantern-icon-btn compact"
          aria-label="Search"
          title="Search · Alt+K"
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="rail-search"
          onClick={() => setOpen((now) => !now)}
        >
          <Search className="h-[18px] w-[18px]" strokeWidth={1.7} />
        </button>
        {open && (
          <div
            ref={dialogRef}
            role="dialog"
            data-rail-popover=""
            aria-label="Search"
            className="lantern-sheet lantern-enter"
            style={{
              position: 'fixed',
              zIndex: 65,
              width: 'min(360px, calc(100vw - 88px))',
              borderRadius: 12,
              border: '1px solid var(--frame-edge)',
              color: 'var(--bone)',
              ...beside,
            }}
          >
            <div className={styles.popoverWrap}>
              {field}
              <div className={styles.popoverResults}>
                <SearchResultsList
                  query={query}
                  messageStatus={messages.status}
                  groups={groups}
                  activeIndex={boundedIndex}
                  onHover={setActiveId}
                  onChoose={navigate}
                />
              </div>
            </div>
          </div>
        )}
      </>
    )
  }

  return (
    <div ref={rootRef} className={styles.topRow} data-testid="sidebar-top">
      {open && status === 'ready' && queryClient && (
        <SearchDataLoader
          slots={slots}
          isCollaborator={isCollaborator}
          onData={setLoaded}
        />
      )}
      {onNewSession && (
        <button
          type="button"
          className={styles.newBtn}
          onClick={onNewSession}
          aria-label="New session"
          title="New session"
          data-testid="new-session-btn"
        >
          <Plus className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      {field}
      {open && (
        <div
          className={`lantern-sheet lantern-enter ${styles.dropdown}`}
          data-testid="global-search-results"
        >
          <SearchResultsList
            query={query}
            messageStatus={messages.status}
            groups={groups}
            activeIndex={boundedIndex}
            onHover={setActiveId}
            onChoose={navigate}
          />
        </div>
      )}
    </div>
  )
}

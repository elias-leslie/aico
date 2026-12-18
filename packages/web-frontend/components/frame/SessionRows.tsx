'use client'

import { QueryClientContext } from '@tanstack/react-query'
import { clsx } from 'clsx'
import {
  ChevronRight,
  Clock,
  CloudOff,
  Ellipsis,
  ExternalLink,
  Eye,
  Keyboard,
  LockKeyhole,
  PanelsTopLeft,
  Pencil,
  Pin,
  PinOff,
  Power,
  UserPlus,
} from 'lucide-react'
import {
  type FormEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { apiFetch } from '@/lib/api-fetch'
import { CHAT_STATE } from '@/lib/chat'
import { useLiveSessions } from '@/lib/frame/live'
import { usePinnedSessions } from '@/lib/frame/pinned-sessions'
import { useServerReach } from '@/lib/frame/server-reach'
import {
  type SessionInput,
  useShownSessionInput,
} from '@/lib/frame/session-input'
import { askText, type MarkTone, rowState } from '@/lib/frame/triage'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { timesLabel } from '@/lib/hooks/use-check-ins'
import { useClock } from '@/lib/hooks/use-clock'
import type { TerminalSession } from '@/lib/hooks/use-terminal-sessions'
import { sessionHostLabel } from '@/lib/machines'
import {
  getSlotSessionId,
  type PaneSlot,
  type TerminalSlot,
} from '@/lib/utils/slot'
import { AgentIcon, getAgentColor } from '../AgentIcon'
import { CheckInBadge } from '../CheckInBadge'
import { CheckInPanel } from '../CheckInPanel'
import { ConfirmationDialog } from '../ConfirmationDialog'
import { CoordinatorBadge } from '../CoordinatorBadge'
import { SessionJoinPanel, sessionJoinTarget } from '../collab/SessionJoinPanel'
import { HostBadge } from '../HostBadge'
import { alsoRunningText, alsoRunningTip, useTeamFolds } from '../SessionList'
import { pinKeyOf } from './project-tree'
import { usePopoverClose } from './RailPopover'
import {
  type MenuAnchor,
  RowActionButton,
  type RowActionItem,
  RowActionMenu,
  useIsActionSheet,
  useRowActionTrigger,
} from './RowActionMenu'
import {
  laneTitle,
  type TeamEntry,
  type TeamRow,
  teamMembers,
} from './session-entries'

/** The state chip a session wears: shape and colour carry the state, amber only for waiting. */
const CHIP: Record<MarkTone, { kind: string; text: string }> = {
  need: { kind: 'warn', text: 'Waiting for you' },
  work: { kind: 'running', text: 'Working' },
  quiet: { kind: 'running', text: 'Working' },
  idle: { kind: 'unknown', text: 'Idle' },
  done: { kind: 'ok', text: 'Finished' },
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }

const INPUT = {
  type: {
    icon: Keyboard,
    label: 'Can type',
    tip: 'You can type in this session.',
  },
  watch: {
    icon: Eye,
    label: 'Read only',
    tip: 'You can watch this session but can’t type.',
  },
  join: {
    icon: UserPlus,
    label: 'Can join',
    tip: 'Choose Join in this session to start typing.',
  },
  offline: {
    icon: CloudOff,
    label: 'Offline',
    tip: 'This session is disconnected.',
  },
  checking: {
    icon: Ellipsis,
    label: 'Checking',
    tip: 'Checking your access to this session.',
  },
  unavailable: {
    icon: LockKeyhole,
    label: 'Unavailable',
    tip: 'This session is unavailable to you.',
  },
} satisfies Record<
  SessionInput,
  { icon: typeof Eye; label: string; tip: string }
>

function InputBadge({ input }: { input: SessionInput }) {
  const { icon: Icon, label, tip } = INPUT[input]
  return (
    <span
      title={tip}
      className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium"
      style={{
        color:
          input === 'type'
            ? 'var(--jade)'
            : input === 'join'
              ? 'var(--lantern)'
              : 'inherit',
      }}
    >
      <Icon size={15} aria-hidden="true" />
      {label}
    </span>
  )
}

export interface RowsContext {
  currentId?: string
  onSelect: (slot: TerminalSlot | PaneSlot) => void
  onOpenWorkbench?: (slot: TerminalSlot | PaneSlot) => void
  /** Sessions run in more than one place, so where one runs is worth saying. */
  severalHosts: boolean
  /** Needs you is shown above this list, so sessions with open blocking asks stay calm here. */
  dedupeNeedsYou?: boolean
}

function paneIdOf(slot: TerminalSlot | PaneSlot): string | null {
  return 'paneId' in slot && typeof slot.paneId === 'string'
    ? slot.paneId
    : null
}

/** One session as a row: agent, name, state chip, pin mark, and right-click/long-press/⋯ actions.
 * A coordinator's row carries its team (`children`) under a fold. */
export function SessionRow({
  row,
  lead = null,
  ctx,
  prefix,
  showProject = false,
}: {
  row: TeamRow<TeamEntry>
  /** The coordinator this is a lane of: its title is trimmed of the project the coordinator names. */
  lead?: TeamEntry | null
  ctx: RowsContext
  /** A project's name in front of the title, when the row stands for the whole project. */
  prefix?: string
  /** Say which project it is in (rows that are not under their project). */
  showProject?: boolean
}) {
  const { agentTools } = useAgentTools()
  const auth = useAuthSession()
  const { isCollaborator } = auth
  const live = useLiveSessions()
  const now = useClock(30_000)
  const closePopover = usePopoverClose()
  const folds = useTeamFolds(false)
  const pinnedStore = usePinnedSessions()
  const queryClient = useContext(QueryClientContext)
  const isMobile = useIsActionSheet()

  const { entry } = row.item
  const { slot, mode, label } = entry
  const isTeam = row.children.length > 0
  const sessionKey = getSlotSessionId(slot) ?? entry.id
  const teamOpen = isTeam && folds.isOpen(sessionKey)
  const sessionId = getSlotSessionId(slot)
  const shownInput = useShownSessionInput(sessionId, slot.liveGeneration)
  const reach = useServerReach()
  const offline =
    reach.down || (slot.hostState && slot.hostState !== 'connected')
  const input =
    sessionId &&
    (offline && shownInput !== 'unavailable'
      ? 'offline'
      : (shownInput ?? slot.inputAccess))
  const pinKey = pinKeyOf(row.item)
  const isPinned =
    pinnedStore.isPinned(pinKey) || pinnedStore.isPinned(entry.id)

  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null)
  const [menuView, setMenuView] = useState<'actions' | 'check-in' | 'join'>(
    'actions',
  )
  const [renaming, setRenaming] = useState(false)
  const [draftName, setDraftName] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [endPending, setEndPending] = useState(false)
  const [endError, setEndError] = useState<string | null>(null)

  const state = rowState(
    entry.state,
    sessionId ? live.bySession.get(sessionId) : undefined,
    now,
    mode === 'shell',
  )
  const tool = agentTools.find((candidate) => candidate.slug === mode)
  const agent =
    tool?.name ?? (mode === 'shell' ? 'Shell' : mode === 'chat' ? 'Chat' : mode)

  // When Needs you is shown directly above Projects, a session whose blocking ask is already
  // surfaced in Needs you stays calm here instead of duplicating the waiting highlight.
  const askShownInNeedsYou =
    ctx.dedupeNeedsYou === true &&
    entry.state?.group === 'needs-you' &&
    entry.asks.blocking > 0
  const rawNeeds =
    entry.state?.group === 'needs-you' ||
    (isTeam && !teamOpen && row.group === 'needs-you')
  const needs = rawNeeds && !askShownInNeedsYou
  const chip = askShownInNeedsYou
    ? { kind: 'unknown', text: 'Ask open' }
    : needs
      ? CHIP.need
      : entry.state?.workerActivity
        ? { kind: 'running', text: entry.state.workerActivity }
        : CHIP[state.tone]
  const name = lead ? laneTitle(label, lead.entry.label) : label
  const chat = slot.chatSummary
  const doing =
    !entry.state?.workerActivity &&
    (state.tone === 'work' || state.tone === 'quiet')
      ? slot.doing
      : null
  const checkIns =
    isTeam && !teamOpen
      ? teamMembers(row).flatMap((member) => member.entry.slot.checkIns ?? [])
      : slot.checkIns
  const meta = chat
    ? `${chat.role} · ${chat.model ?? '—'} · ${CHAT_STATE[chat.state] ?? chat.state}`
    : [
        agent,
        state.quiet === null ? null : `quiet ${state.quiet} min`,
        askText(entry.asks),
        alsoRunningText(slot, agentTools),
        showProject ? slot.projectLabel : null,
        slot.host || !ctx.severalHosts ? null : sessionHostLabel(null),
        isTeam ? row.summary : null,
        row.orphaned ? 'coordinator ended' : null,
      ]
        .filter(Boolean)
        .join(' · ')

  const paneId = paneIdOf(slot)
  const joinSession = menuAnchor
    ? sessionJoinTarget(auth, slot, name)
    : undefined
  const canShare = !!joinSession
  const canRename =
    !isCollaborator && Boolean((slot.can?.rename && sessionId) || paneId)
  const canEnd =
    !isCollaborator && Boolean(sessionId && slot.can?.end !== false)
  const checkInUnavailable =
    mode === 'shell'
      ? 'Only agent sessions can check in later; a shell cannot report back.'
      : undefined

  const openMenu = useCallback((anchor: MenuAnchor) => {
    setMenuView('actions')
    setMenuAnchor(anchor)
  }, [])
  const closeMenu = useCallback(() => {
    setMenuAnchor(null)
    setMenuView('actions')
  }, [])
  const trigger = useRowActionTrigger(openMenu, !renaming)

  useEffect(() => {
    if (!renaming) return
    const input = renameInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [renaming])

  const commitRename = useCallback(async () => {
    const next = draftName.trim()
    setRenaming(false)
    const current = (slot.task ?? name).trim()
    if (!next || next === current) return
    try {
      if (slot.can?.rename && sessionId) {
        await apiFetch<TerminalSession>(`/api/sessions/${sessionId}`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ name: next }),
        })
      } else if (paneId) {
        await apiFetch(`/api/panes/${paneId}`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ pane_name: next }),
        })
      }
      if (queryClient) {
        void queryClient.invalidateQueries({ queryKey: ['terminal-panes'] })
        void queryClient.invalidateQueries({
          queryKey: ['terminal-detached-panes'],
        })
        void queryClient.invalidateQueries({ queryKey: ['terminal-sessions'] })
      }
    } catch {
      // Failed rename leaves the existing name intact on the next poll.
    }
  }, [
    draftName,
    name,
    paneId,
    queryClient,
    sessionId,
    slot.can?.rename,
    slot.task,
  ])

  const onRenameSubmit = (event: FormEvent) => {
    event.preventDefault()
    void commitRename()
  }

  const endSession = useCallback(
    async (keepCheckIns = false) => {
      if (!sessionId || endPending) return
      setEndPending(true)
      setEndError(null)
      try {
        await apiFetch(
          `/api/sessions/${sessionId}${keepCheckIns ? '?keepWakes=true' : ''}`,
          { method: 'DELETE' },
        )
        if (queryClient) {
          queryClient.setQueriesData<TerminalSession[]>(
            { queryKey: ['terminal-sessions'] },
            (old) => old?.filter((session) => session.id !== sessionId),
          )
          void queryClient.invalidateQueries({ queryKey: ['terminal-panes'] })
          void queryClient.invalidateQueries({
            queryKey: ['terminal-detached-panes'],
          })
          void queryClient.invalidateQueries({
            queryKey: ['terminal-sessions'],
          })
          void queryClient.invalidateQueries({ queryKey: ['kept-check-ins'] })
        }
        setConfirmEnd(false)
      } catch (error) {
        setEndError(
          error instanceof Error
            ? error.message
            : 'Could not end the session. Try again.',
        )
      } finally {
        setEndPending(false)
      }
    },
    [endPending, queryClient, sessionId],
  )

  const menuItems = useMemo<RowActionItem[]>(() => {
    const items: RowActionItem[] = [
      {
        id: 'open',
        label: 'Open',
        icon: (
          <ExternalLink
            className="h-4 w-4"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        ),
        onSelect: () => {
          ctx.onSelect(slot)
          closePopover?.()
        },
      },
      ...(ctx.onOpenWorkbench
        ? [
            {
              id: 'open-workbench',
              label: 'Open in Workbench',
              icon: (
                <PanelsTopLeft
                  className="h-4 w-4"
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
              ),
              onSelect: () => {
                ctx.onOpenWorkbench?.(slot)
                closePopover?.()
              },
            },
          ]
        : []),
      {
        id: 'pin',
        label: isPinned ? 'Unpin' : 'Pin',
        icon: isPinned ? (
          <PinOff className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ) : (
          <Pin className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        onSelect: () => {
          pinnedStore.toggle(pinKey)
        },
      },
    ]
    if (canRename) {
      items.push({
        id: 'rename',
        label: 'Rename',
        icon: (
          <Pencil className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        onSelect: () => {
          setDraftName(slot.task ?? name)
          setRenaming(true)
        },
      })
    }
    if (canShare) {
      items.push({
        id: 'join',
        label: 'Allow Join',
        icon: (
          <UserPlus className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        title: 'Choose who can type in this session or stop sharing',
        keepOpen: true,
        onSelect: () => setMenuView('join'),
      })
    }
    if (!isCollaborator && sessionId) {
      items.push({
        id: 'check-in',
        label: 'Check in later',
        icon: (
          <Clock className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        title:
          checkInUnavailable ?? 'Have the agent report back at a time you pick',
        unavailable: checkInUnavailable ? 'Agents only' : undefined,
        keepOpen: true,
        onSelect: () => setMenuView('check-in'),
      })
    }
    if (canEnd) {
      items.push({
        id: 'end',
        label: 'End session',
        icon: (
          <Power className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
        ),
        danger: true,
        dividerBefore: true,
        onSelect: () => {
          setEndError(null)
          setConfirmEnd(true)
        },
      })
    }
    return items
  }, [
    canEnd,
    canRename,
    canShare,
    checkInUnavailable,
    closePopover,
    ctx,
    isCollaborator,
    isPinned,
    name,
    pinKey,
    pinnedStore,
    sessionId,
    slot,
  ])

  const pendingCheckIns = slot.checkIns ?? []
  const severalCheckIns = pendingCheckIns.length > 1
  const checkInNote = pendingCheckIns.length
    ? ` This also cancels its check-in${severalCheckIns ? 's' : ''} at ${timesLabel(pendingCheckIns.map((c) => c.time))}.`
    : ''

  return (
    <div className={clsx('lantern-row-wrap', isTeam && 'lantern-team')}>
      {renaming ? (
        <form
          className={clsx('lantern-row', needs && 'needs', isTeam && 'lead')}
          onSubmit={onRenameSubmit}
        >
          <AgentIcon
            slug={mode}
            size={16}
            color={getAgentColor(mode, tool?.color)}
          />
          <input
            ref={renameInputRef}
            type="text"
            aria-label="Session name"
            className="lantern-rename-input"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                setRenaming(false)
              }
            }}
          />
        </form>
      ) : (
        <button
          type="button"
          onClick={() => {
            ctx.onSelect(slot)
            closePopover?.()
          }}
          aria-current={entry.id === ctx.currentId ? 'true' : undefined}
          data-testid="project-session"
          data-pinned={isPinned ? 'true' : undefined}
          className={clsx(
            'lantern-row with-actions',
            needs && 'needs',
            isTeam && 'lead',
          )}
          {...trigger}
        >
          <AgentIcon
            slug={mode}
            size={16}
            color={getAgentColor(mode, tool?.color)}
          />
          <span className="name" title={chat?.last ?? name}>
            {prefix && (
              <>
                <b style={{ fontWeight: 600 }}>{prefix}</b>
                {' · '}
              </>
            )}
            {name}
          </span>
          <span className="when">
            {isPinned && (
              <Pin
                className="lantern-pin-mark"
                strokeWidth={1.8}
                aria-label="Pinned"
              />
            )}
            {entry.state?.age ?? ''}
          </span>
          <span
            className="meta"
            style={input ? { gridColumn: '1 / 4' } : undefined}
          >
            {input && <InputBadge input={input} />}
            <span className={`status-chip ${chip.kind}`}>{chip.text}</span>
            {!(lead && slot.badge?.label.startsWith('↳')) && (
              <CoordinatorBadge badge={slot.badge} ownLine={!input} />
            )}
            <HostBadge host={slot.host} state={slot.hostState} />
            <span
              className="truncate"
              style={{ flexShrink: 100 }}
              title={alsoRunningTip(slot)}
            >
              {meta}
            </span>
            <CheckInBadge checkIns={checkIns} />
          </span>
          {doing && (
            <span className="doing" title={doing}>
              {doing}
            </span>
          )}
        </button>
      )}
      {!renaming && (
        <RowActionButton
          label={`Actions for ${name}`}
          expanded={menuAnchor !== null}
          className={clsx('lantern-row-more', isTeam && 'with-fold')}
          onOpen={openMenu}
        />
      )}
      {isTeam && (
        <button
          type="button"
          className="lantern-fold"
          aria-expanded={teamOpen}
          aria-label={`${teamOpen ? 'Hide' : 'Show'} ${name} team`}
          title={teamOpen ? 'Hide team' : 'Show team'}
          onClick={() => folds.toggle(sessionKey)}
        >
          <ChevronRight
            aria-hidden="true"
            className="h-4 w-4"
            strokeWidth={1.7}
          />
        </button>
      )}
      {teamOpen && (
        <div
          role="group"
          aria-label={`${name} team`}
          className="lantern-lanes"
          style={lead ? { marginLeft: 10 } : undefined}
        >
          {row.children.map((child) => (
            <SessionRow
              key={child.item.id}
              row={child}
              lead={row.item}
              ctx={ctx}
            />
          ))}
        </div>
      )}
      <RowActionMenu
        open={menuAnchor !== null}
        anchor={menuAnchor}
        label={`Actions for ${name}`}
        title={name}
        items={menuItems}
        subview={
          menuView === 'join' && joinSession ? (
            <SessionJoinPanel
              key={JSON.stringify([joinSession.id, joinSession.generation])}
              session={joinSession}
              onBack={() => setMenuView('actions')}
            />
          ) : menuView === 'check-in' && sessionId ? (
            <CheckInPanel
              sessionId={sessionId}
              isMobile={isMobile}
              onBack={() => setMenuView('actions')}
              onDone={closeMenu}
            />
          ) : undefined
        }
        onClose={closeMenu}
      />
      {confirmEnd && (
        <ConfirmationDialog
          isOpen={confirmEnd}
          title="End session?"
          message={`End ${name}? This stops its process in every view.${checkInNote}`}
          confirmText="End session"
          secondaryText={
            pendingCheckIns.length
              ? `End, keep check-in${severalCheckIns ? 's' : ''}`
              : undefined
          }
          onSecondary={
            pendingCheckIns.length
              ? () => {
                  void endSession(true)
                }
              : undefined
          }
          isPending={endPending}
          error={endError}
          onConfirm={() => {
            void endSession(false)
          }}
          onCancel={() => {
            setConfirmEnd(false)
            setEndError(null)
          }}
        />
      )}
    </div>
  )
}

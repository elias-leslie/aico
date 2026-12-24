'use client'

import {
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Inbox,
  MessagesSquare,
} from 'lucide-react'
import Link from 'next/link'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useNeedsYouRequests } from '@/lib/frame/needs-you-request'
import { useServerReach } from '@/lib/frame/server-reach'
import {
  type AttachedFile,
  askCounts,
  askCountsParts,
  type OwnerAsk,
  openAsks,
  snoozedAsks,
  useApprovals,
  useOwnerAsks,
  useTeamAsks,
} from '@/lib/hooks/use-asks'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { useClock } from '@/lib/hooks/use-clock'
import { useNeedsYouCounts } from '@/lib/hooks/use-needs-you'
import {
  type SessionAttention,
  useSessionAttention,
} from '@/lib/hooks/use-session-attention'
import { useTeamRequests } from '@/lib/hooks/use-team-requests'
import { useTerminalSessions } from '@/lib/hooks/use-terminal-sessions'
import { PRODUCT_NAME } from '@/lib/project-branding'
import { at, plural } from '@/lib/status'
import type { PaneSlot, TerminalSlot } from '@/lib/utils/slot'
import { useFrame } from '../frame/FrameContext'
import { GlancePopover } from '../frame/glance/GlancePopover'
import type { GlanceHead } from '../frame/glance/glance-types'
import { RailPopover, usePopoverClose } from '../frame/RailPopover'
import { SessionRow } from '../frame/SessionRows'
import {
  asTeamRow,
  type SessionListEntry,
  sortSessionEntries,
} from '../frame/session-entries'
import { ReaderConsent } from '../grants/ReaderConsent'
import { TeamDiscussionLink } from '../projects/TeamDiscussionLink'
import { ApprovalCard } from './ApprovalCard'
import { AttachedFileView } from './AskAttached'
import { AskCard } from './AskCard'
import { AsksState, askTitle, Note, useSentNote } from './ask-shared'
import styles from './NeedsYou.module.css'
import { SnoozedFold } from './SnoozedFold'

type Slot = TerminalSlot | PaneSlot

/** What the side's Needs you reads besides the asks: the sessions to open when one waits. */
interface WaitingSessions {
  slots: Slot[]
  currentId?: string
  onSelect: (slot: Slot) => void
}

/** Sessions stopped for the owner with no open ask of their own (a question is listed as itself). */
function waitingSessionEntries(
  slots: Slot[],
  attention: SessionAttention,
): SessionListEntry[] {
  return sortSessionEntries(slots, attention).filter(
    (entry) =>
      entry.state?.group === 'needs-you' &&
      entry.asks.blocking + entry.asks.other === 0,
  )
}

/** Panel ids of blocked sessions currently surfaced in Needs you (used to avoid duplicate rows in Projects). */
export function waitingSessionPanelIds(
  slots: Slot[],
  attention: SessionAttention,
): Set<string> {
  return new Set(
    waitingSessionEntries(slots, attention).map((entry) => entry.id),
  )
}

/** The Rail's Needs you icon with its count: opens the unified top group as a pop-out. */
export function NeedsYouLauncher(props: Partial<WaitingSessions>) {
  const { count, summary } = useNeedsYouCounts()
  return (
    <RailPopover
      label={summary}
      panelLabel="Needs you"
      className="lantern-icon-btn compact relative"
      extra={{ 'data-testid': 'needs-you-pill', 'data-count': count }}
      icon={
        <>
          <Inbox className="h-[18px] w-[18px]" strokeWidth={1.7} />
          {count > 0 && (
            <span aria-hidden="true" className="lantern-rail-count">
              {count}
            </span>
          )}
        </>
      }
    >
      <NeedsYouSection popout {...props} />
    </RailPopover>
  )
}

type TeamRequests = ReturnType<typeof useTeamRequests>

function ApprovalStatus({
  grants,
}: {
  grants: ReturnType<typeof useApprovals>
}) {
  if (grants.failed)
    return (
      <Note>
        Couldn’t check approvals. You can also check the Aico tray on your
        computer.{' '}
        <button
          type="button"
          className="lantern-btn ghost small"
          onClick={() => void grants.refetch()}
        >
          Try again
        </button>
      </Note>
    )
  return grants.isLoading ? <Note>Checking approvals…</Note> : null
}

function TeamRequestStatus({ team }: { team: TeamRequests }) {
  if (team.failed) {
    return (
      <Note>
        Couldn’t refresh Team requests.{' '}
        <button
          type="button"
          className="lantern-btn ghost small"
          onClick={() => void team.refetch()}
        >
          Try again
        </button>
      </Note>
    )
  }
  return team.known ? null : <Note>Loading Team requests…</Note>
}

/** Even if owner questions are unavailable, grants and Team requests stand alone. */
function PriorityRows({
  onBackup,
  taps,
  team,
}: {
  onBackup: (id: string) => void
  taps: React.ComponentProps<typeof ApprovalCard>['tap'][]
  team: TeamRequests
}) {
  const frame = useFrame()
  const close = usePopoverClose()
  return (
    <>
      {taps.map((tap) => (
        <ApprovalCard key={tap.id} tap={tap} onBackup={onBackup} />
      ))}
      {team.requests.map((request) => (
        <li key={request.project + ':' + request.threadId}>
          <TeamDiscussionLink
            className={styles.teamRequest}
            project={request.project}
            discussion={{ action: 'thread', id: request.threadId }}
            onVisit={() => {
              close?.()
              if (frame && !frame.docked) frame.setSheetOpen(false)
            }}
          >
            {request.decision?.kind === 'first-launch' ? (
              <>
                <span>
                  <ClipboardCheck size={15} aria-hidden />
                  {request.projectName} · Team decision
                </span>
                <strong>{request.title}</strong>
                Elias, Nate or Hunt can confirm launch or put it on hold. The
                first decision counts for everyone.
              </>
            ) : (
              <>
                <span>
                  <MessagesSquare size={15} aria-hidden />
                  {request.projectName} · {request.from} asked for a reply
                </span>
                <strong>{request.title || 'Shared files'}</strong>
              </>
            )}
          </TeamDiscussionLink>
        </li>
      ))}
    </>
  )
}

function TeamInbox({ inbox }: { inbox: ReturnType<typeof useTeamAsks> }) {
  const { sessions } = useTerminalSessions({ includeDetached: true })
  const [review, setReview] = useState<string | null>(null)
  const [sent, setSent] = useSentNote()
  const now = useClock(30_000)
  const active = inbox.asks.filter((ask) => ask.state === 'open')
  const team = active.filter((ask) => !ask.unassigned)
  const unassigned = active.filter((ask) => ask.unassigned)
  const waiting = sessions.filter(
    (session) =>
      session.needs_you_inbox === 'team' &&
      session.activity === 'blocked' &&
      !team.some(
        (ask) =>
          ask.session === session.id && (ask.host ?? null) === session.host,
      ),
  )
  const cards = (asks: OwnerAsk[]) =>
    asks.map((ask) => {
      const key = `${ask.host ?? ''}:${ask.id}`
      const reviewing = ask.canTakeResponsibility && review === key
      return (
        <li key={key} className="lantern-ask">
          <p className="status-muted break-words">
            {[
              ask.attribution?.recipient,
              ask.attribution?.requestedBy &&
                `From ${ask.attribution.requestedBy}`,
              ask.attribution?.host,
              ask.attribution?.project,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {reviewing ? (
            <>
              <Note>Send an answer on your own behalf.</Note>
              <AskCard
                ask={ask}
                now={now}
                inSession
                takeResponsibility
                onSent={setSent}
              />
            </>
          ) : (
            <>
              <p className="font-semibold break-words">{askTitle(ask)}</p>
              {ask.body && (
                <p className="whitespace-pre-wrap break-words">{ask.body}</p>
              )}
            </>
          )}
          {ask.canTakeResponsibility && (
            <button
              type="button"
              aria-expanded={!!reviewing}
              className="lantern-btn small ghost mt-2"
              onClick={() => setReview(reviewing ? null : key)}
            >
              {reviewing ? 'Cancel review' : 'Review and answer'}
            </button>
          )}
        </li>
      )
    })
  return (
    <AsksState
      unreachable={false}
      isLoading={inbox.isLoading}
      isError={inbox.isError}
      refetch={inbox.refetch}
    >
      <Note>
        Read-only view of questions and sessions waiting on teammates.
      </Note>
      {sent && (
        <p role="status" className={styles.sent}>
          {sent}
        </p>
      )}
      {!team.length && !waiting.length ? (
        <Note>No teammates are waiting.</Note>
      ) : (
        <ul className={styles.list} aria-label="Waiting on teammates">
          {cards(team)}
          {waiting.map((session) => (
            <li key={session.id} className="lantern-ask">
              <p className="status-muted break-words">
                {[
                  session.owner_name,
                  session.host,
                  session.project_name ?? session.project_id,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              <p className="font-semibold break-words">
                {session.name} is waiting
              </p>
            </li>
          ))}
        </ul>
      )}
      {unassigned.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer px-1 py-2">Unassigned</summary>
          <Note>Questions without a verified recipient.</Note>
          <ul className={styles.list} aria-label="Unassigned questions">
            {cards(unassigned)}
          </ul>
        </details>
      )}
    </AsksState>
  )
}

/** Needs you as a standalone page (`/needs-you`): FIDO key taps first, then open asks inline.
 * Answered asks now live in History (`/history?tab=answered`). */
export function NeedsYouPage({ focus = null }: { focus?: string | null }) {
  const auth = useAuthSession()
  return (
    <NeedsYouInbox key={`${auth.role}:${auth.email ?? ''}`} focus={focus} />
  )
}

function NeedsYouInbox({ focus }: { focus: string | null }) {
  const frame = useFrame()
  const [view, setView] = useState<'personal' | 'team'>('personal')
  const teamInbox = useTeamAsks(view === 'team')
  const reviewing = view === 'team' && teamInbox.available
  const { waitingSessions = [] } = useSessionAttention()
  const team = useTeamRequests()
  const { asks, known, isLoading, isError, refetch } = useOwnerAsks()
  const [backup, setBackup] = useState<string>()
  const grants = useApprovals()
  const unreachable = useServerReach().down && !known && !team.teamOnly
  const now = useClock(30_000)
  const waiting = orderFocused(openAsks(asks, now), focus)
  const snoozed = snoozedAsks(asks, now)
  const focusedSnoozed =
    focus !== null && snoozed.some((ask) => ask.id === focus)
  const taps = grants.approvals?.taps ?? []
  const [sent, setSent] = useSentNote()
  const [viewing, setViewing] = useState<{
    file: AttachedFile
    question: string
  } | null>(null)
  const openAttached = (ask: OwnerAsk) => (file: AttachedFile) =>
    setViewing({ file, question: askTitle(ask) })
  const backFromFile = () => {
    const path = viewing?.file.path
    setViewing(null)
    window.requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(
          `[data-testid="ask-attached"][title="${CSS.escape(path ?? '')}"]`,
        )
        ?.focus(),
    )
  }
  const blockedSessions = waitingSessions.length
  const priority = <PriorityRows onBackup={setBackup} taps={taps} team={team} />
  const waitingCount =
    taps.length + team.requests.length + waiting.length + blockedSessions
  const summary =
    waitingCount ||
    ((known || team.teamOnly) &&
      team.known &&
      !grants.failed &&
      !grants.isLoading)
      ? [
          taps.length ? plural(taps.length, 'grant') : null,
          team.requests.length
            ? plural(team.requests.length, 'Team request')
            : null,
          ...askCountsParts(askCounts(asks, now)),
          blockedSessions ? plural(blockedSessions, 'waiting session') : null,
        ]
          .filter(Boolean)
          .join(' · ') || 'Nothing waiting'
      : 'Not loaded yet'

  return (
    <section
      aria-labelledby="needs-you-page-title"
      data-testid="needs-you-panel"
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex items-center gap-2 pt-3 pr-3 pb-2 pl-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1
            id="needs-you-page-title"
            style={{ font: '500 18px/1.2 var(--font-display)' }}
          >
            Needs you
          </h1>
          {!reviewing && (
            <span className="text-[12px]" style={{ color: 'var(--mist)' }}>
              {summary}
            </span>
          )}
        </div>
        {!reviewing && !team.teamOnly && !team.isCollaborator && (
          <Link
            href="/history?tab=answered"
            className="lantern-btn ghost small"
            onClick={(event) => {
              if (!frame) return
              event.preventDefault()
              frame.open('/history?tab=answered')
            }}
          >
            Answered
          </Link>
        )}
      </div>
      {teamInbox.available && (
        <div
          className="flex gap-2 px-4 pb-2"
          role="group"
          aria-label="Inbox view"
        >
          <button
            type="button"
            aria-pressed={!reviewing}
            className={`lantern-btn small ${reviewing ? 'ghost' : ''}`}
            onClick={() => setView('personal')}
          >
            Personal
          </button>
          <button
            type="button"
            aria-pressed={reviewing}
            className={`lantern-btn small ${reviewing ? '' : 'ghost'}`}
            onClick={() => {
              setViewing(null)
              setView('team')
            }}
          >
            Team
          </button>
        </div>
      )}
      {reviewing && (
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          <TeamInbox inbox={teamInbox} />
        </div>
      )}
      {!reviewing && viewing && !team.teamOnly && (
        <AttachedFileView
          file={viewing.file}
          question={viewing.question}
          onBack={backFromFile}
        />
      )}
      <div
        hidden={reviewing || (viewing !== null && !team.teamOnly)}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-2 pb-4"
      >
        <div className="mb-2.5 empty:hidden">
          <AsOfNote />
        </div>
        <TeamRequestStatus team={team} />
        <ApprovalStatus grants={grants} />
        {backup && (
          <ReaderConsent
            request={{
              id: backup,
              state: 'signed',
              grant: 'cloudflare-backups',
            }}
          />
        )}
        {sent && !team.teamOnly && (
          <p role="status" className={`mb-2.5 ${styles.sent}`}>
            {sent}{' '}
            {!team.isCollaborator && (
              <Link
                href="/history?tab=answered"
                className="lantern-btn ghost small"
                onClick={(event) => {
                  if (!frame) return
                  event.preventDefault()
                  frame.open('/history?tab=answered')
                }}
              >
                See in History
              </Link>
            )}
          </p>
        )}
        <AsksState
          unreachable={unreachable}
          isLoading={isLoading}
          isError={isError}
          refetch={refetch}
          fallback={
            taps.length + team.requests.length > 0 && (
              <ul className={styles.list}>{priority}</ul>
            )
          }
        >
          {waitingCount === 0 ? (
            team.known &&
            !grants.failed &&
            !grants.isLoading && (
              <Note>
                {team.isCollaborator || team.teamOnly
                  ? 'Nothing waiting for you.'
                  : sent
                    ? 'Nothing else waiting.'
                    : 'Nothing waiting for you. Check results are under Status.'}
              </Note>
            )
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="Needs you items">
              {priority}
              {waitingSessions.map((session) => (
                <li key={session.id} className="lantern-ask">
                  <Link href={`/?session=${encodeURIComponent(session.id)}`}>
                    {session.name} is waiting
                  </Link>
                </li>
              ))}
              {waiting.map((ask) => (
                <AskCard
                  key={ask.id}
                  ask={ask}
                  now={now}
                  onSent={setSent}
                  onOpenFile={openAttached(ask)}
                />
              ))}
            </ul>
          )}
          {snoozed.length > 0 && (
            <div className="mt-3">
              <SnoozedFold
                asks={snoozed}
                now={now}
                defaultOpen={focusedSnoozed}
                onWoke={setSent}
              />
            </div>
          )}
        </AsksState>
      </div>
    </section>
  )
}

function orderFocused(asks: OwnerAsk[], focus: string | null): OwnerAsk[] {
  const first = asks.find((ask) => ask.id === focus)
  return first ? [first, ...asks.filter((ask) => ask !== first)] : asks
}

/** While the server can't be reached the cards are its last copy: say as of
 * when, and that answers wait (their buttons are off). */
function AsOfNote() {
  const reach = useServerReach()
  const now = useClock(30_000)
  if (!reach.down) return null
  return (
    <p
      role="status"
      data-testid="needs-you-as-of"
      className="rounded-md px-2.5 py-2 text-[13px]"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--ember) 15%, transparent)',
      }}
    >
      {reach.answered
        ? `As of ${at(reach.since, now)}. Can’t reach ${PRODUCT_NAME}, so answers wait until it is back.`
        : `Can’t reach ${PRODUCT_NAME} since ${at(reach.since, now)}.`}
    </p>
  )
}

/** Needs you at the top of the unified sidebar list (and in the rail's pop-out):
 * FIDO key taps first, then open asks and blocked sessions inline.
 * Answered asks live in History instead of a tab here. */
export function NeedsYouSection({
  popout = false,
  onListVisibleChange,
  slots = [],
  currentId,
  onSelect,
}: {
  popout?: boolean
  onListVisibleChange?: (visible: boolean) => void
} & Partial<WaitingSessions>) {
  const team = useTeamRequests()
  const auth = useAuthSession()
  const { asks, known, isLoading, isError, refetch } = useOwnerAsks()
  const attention = useSessionAttention()
  const waitingSessions = useMemo(
    () => (team.teamOnly ? [] : waitingSessionEntries(slots, attention)),
    [slots, attention, team.teamOnly],
  )
  const [backup, setBackup] = useState<string>()
  const grants = useApprovals()
  const unreachable = useServerReach().down && !known && !team.teamOnly
  const frame = useFrame()
  const closePopover = usePopoverClose()
  const ref = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [called, setCalled] = useState(false)
  const [open, setOpen] = useState(false)
  // Only deduplicate rows that are actually on screen. A loading or failed
  // request replaces the list even when the section itself is expanded.
  const listRef = useCallback(
    (node: HTMLUListElement | null) => onListVisibleChange?.(!!node),
    [onListVisibleChange],
  )
  const [sent, setSent] = useSentNote()
  const now = useClock(30_000)
  const waiting = orderFocused(openAsks(asks, now), focus)
  const snoozed = snoozedAsks(asks, now)
  const focusedSnoozed =
    focus !== null && snoozed.some((ask) => ask.id === focus)
  const taps = grants.approvals?.taps ?? []

  useNeedsYouRequests((request) => {
    setFocus(request.focus)
    setOpen(true)
    setCalled(true)
    window.setTimeout(() => setCalled(false), 1400)
    window.requestAnimationFrame(() =>
      ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
    )
  })

  const priority = <PriorityRows onBackup={setBackup} taps={taps} team={team} />
  const total =
    waiting.length + taps.length + waitingSessions.length + team.requests.length
  const problem = unreachable || isError || team.failed || grants.failed
  const checking = (isLoading && !known) || !team.known || grants.isLoading
  const head: GlanceHead =
    problem && !total
      ? { value: unreachable ? 'Can’t reach' : 'Couldn’t read', tone: 'failed' }
      : checking && !total
        ? { value: 'Checking…', tone: null }
        : total > 0
          ? { value: `${total} waiting`, tone: 'warn' }
          : { value: 'Nothing waiting', tone: null }
  const body = (
    <>
      {sent && !team.teamOnly && (
        <p role="status" className={styles.sent}>
          {sent}
        </p>
      )}
      <AsOfNote />
      <TeamRequestStatus team={team} />
      <ApprovalStatus grants={grants} />
      {backup && (
        <ReaderConsent
          request={{ id: backup, state: 'signed', grant: 'cloudflare-backups' }}
        />
      )}
      <AsksState
        unreachable={unreachable}
        isLoading={isLoading}
        isError={isError}
        refetch={refetch}
        fallback={
          taps.length + team.requests.length > 0 && (
            <ul className={styles.list}>{priority}</ul>
          )
        }
      >
        {total === 0 ? (
          team.known &&
          !grants.failed &&
          !grants.isLoading && (
            <div className={styles.quiet}>
              <Check
                className="h-3.5 w-3.5 flex-none"
                strokeWidth={1.8}
                aria-hidden="true"
              />
              <span>{sent ? 'Nothing else waiting.' : 'Nothing waiting'}</span>
            </div>
          )
        ) : (
          <ul
            ref={listRef}
            className={styles.list}
            aria-label="Needs you items"
          >
            {priority}
            {waiting.map((ask) => (
              <AskCard
                key={ask.id}
                ask={ask}
                now={now}
                compact
                onSent={setSent}
                onOpenSession={closePopover ?? undefined}
              />
            ))}
            {waitingSessions.map((entry) => (
              <li key={entry.id}>
                <SessionRow
                  row={asTeamRow(entry)}
                  showProject
                  ctx={{
                    currentId,
                    onSelect: (slot) => {
                      onSelect?.(slot)
                      if (frame && !frame.docked) frame.close()
                    },
                  }}
                />
              </li>
            ))}
          </ul>
        )}
        {snoozed.length > 0 && (
          <SnoozedFold
            asks={snoozed}
            now={now}
            defaultOpen={focusedSnoozed}
            onWoke={setSent}
          />
        )}
      </AsksState>
      {auth.status === 'ready' && !auth.isCollaborator && (
        <Link
          href="/needs-you"
          className="lantern-btn ghost small"
          onClick={(event) => {
            closePopover?.()
            if (!frame) return
            event.preventDefault()
            frame.open('/needs-you')
          }}
        >
          Open inbox
        </Link>
      )}
    </>
  )

  if (popout) {
    return (
      <div
        ref={ref}
        data-testid="needs-you-section"
        data-called={called ? 'true' : undefined}
        className="lantern-called"
      >
        <GlancePopover title="Needs you" head={head}>
          <div className="flex flex-col gap-2 px-1.5 pt-1 pb-3">{body}</div>
        </GlancePopover>
      </div>
    )
  }

  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <section
      ref={ref}
      aria-label="Needs you"
      data-testid="needs-you-section"
      data-called={called ? 'true' : undefined}
      className={`lantern-called ${styles.section}`}
    >
      <h2 className={styles.headRow}>
        <button
          type="button"
          className={styles.head}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Chevron
            className={styles.chevron}
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <span>Needs you</span>
          {total > 0 && <span className={styles.count}>{total}</span>}
          {problem && !total && (
            <span className={`status-chip failed ${styles.statusChip}`}>
              {head.value}
            </span>
          )}
          {!problem && checking && !total && (
            <span className={styles.statusValue}>{head.value}</span>
          )}
        </button>
      </h2>
      {open && body}
    </section>
  )
}

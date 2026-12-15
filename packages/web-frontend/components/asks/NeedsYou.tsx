'use client'

import { Check, ChevronDown, ChevronRight, Inbox } from 'lucide-react'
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
} from '@/lib/hooks/use-asks'
import { useClock } from '@/lib/hooks/use-clock'
import { useNeedsYouCounts } from '@/lib/hooks/use-needs-you'
import {
  type SessionAttention,
  useSessionAttention,
} from '@/lib/hooks/use-session-attention'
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

function PendingGrants({
  taps,
}: {
  taps: React.ComponentProps<typeof ApprovalCard>['tap'][]
}) {
  return taps.length ? (
    <ul className="flex flex-col gap-2.5" aria-label="Pending approvals">
      {taps.map((tap) => (
        <ApprovalCard key={tap.id} tap={tap} />
      ))}
    </ul>
  ) : null
}

/** Needs you as a standalone page (`/needs-you`): FIDO key taps first, then open asks inline.
 * Answered asks now live in History (`/history?tab=answered`). */
export function NeedsYouPage({ focus = null }: { focus?: string | null }) {
  const frame = useFrame()
  const { asks, known, isLoading, isError, refetch } = useOwnerAsks()
  const { approvals, isLoading: approvalsLoading } = useApprovals()
  const unreachable = useServerReach().down && !known
  const now = useClock(30_000)
  const waiting = orderFocused(openAsks(asks, now), focus)
  const snoozed = snoozedAsks(asks, now)
  const focusedSnoozed =
    focus !== null && snoozed.some((ask) => ask.id === focus)
  const taps = approvals?.taps ?? []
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
  const blockedSessions = new Set(
    waiting.filter((ask) => ask.blocking && ask.session).map((a) => a.session),
  ).size
  const summary = known
    ? [
        taps.length ? plural(taps.length, 'grant') : null,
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
          <span className="text-[12px]" style={{ color: 'var(--mist)' }}>
            {summary}
          </span>
        </div>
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
      </div>
      {viewing && (
        <AttachedFileView
          file={viewing.file}
          question={viewing.question}
          onBack={backFromFile}
        />
      )}
      <div
        hidden={viewing !== null}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-2 pb-4"
      >
        <div className="mb-2.5 empty:hidden">
          <AsOfNote />
        </div>
        {sent && (
          <p role="status" className={`mb-2.5 ${styles.sent}`}>
            {sent}{' '}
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
          </p>
        )}
        {!approvalsLoading && approvals && approvals.state !== 'ok' && (
          <Note>
            Can’t read grant requests right now. Open the Aico tray on your
            computer to see them.
          </Note>
        )}
        <AsksState
          unreachable={unreachable}
          isLoading={isLoading}
          isError={isError}
          refetch={refetch}
          fallback={<PendingGrants taps={taps} />}
        >
          {taps.length === 0 && waiting.length === 0 ? (
            <Note>
              {sent
                ? 'Nothing else waiting.'
                : 'Nothing waiting for you. Check results are under Status.'}
            </Note>
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="Needs you items">
              {taps.map((tap) => (
                <ApprovalCard key={tap.id} tap={tap} />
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
  const { asks, known, isLoading, isError, refetch } = useOwnerAsks()
  const attention = useSessionAttention()
  const waitingSessions = useMemo(
    () => waitingSessionEntries(slots, attention),
    [slots, attention],
  )
  const { approvals } = useApprovals()
  const unreachable = useServerReach().down && !known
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
  const taps = approvals?.taps ?? []

  useNeedsYouRequests((request) => {
    setFocus(request.focus)
    setOpen(true)
    setCalled(true)
    window.setTimeout(() => setCalled(false), 1400)
    window.requestAnimationFrame(() =>
      ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
    )
  })

  const total = waiting.length + taps.length + waitingSessions.length
  const problem = unreachable || isError
  const head: GlanceHead =
    problem && !taps.length
      ? { value: unreachable ? 'Can’t reach' : 'Couldn’t read', tone: 'failed' }
      : isLoading && !known && !taps.length
        ? { value: 'Checking…', tone: null }
        : total > 0
          ? { value: `${total} waiting`, tone: 'warn' }
          : { value: 'Nothing waiting', tone: null }
  const body = (
    <>
      {sent && (
        <p role="status" className={styles.sent}>
          {sent}
        </p>
      )}
      <AsOfNote />
      <AsksState
        unreachable={unreachable}
        isLoading={isLoading}
        isError={isError}
        refetch={refetch}
        fallback={<PendingGrants taps={taps} />}
      >
        {total === 0 ? (
          <div className={styles.quiet}>
            <Check
              className="h-3.5 w-3.5 flex-none"
              strokeWidth={1.8}
              aria-hidden="true"
            />
            <span>{sent ? 'Nothing else waiting.' : 'Nothing waiting'}</span>
          </div>
        ) : (
          <ul
            ref={listRef}
            className={styles.list}
            aria-label="Needs you items"
          >
            {taps.map((tap) => (
              <ApprovalCard key={tap.id} tap={tap} />
            ))}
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
                    severalHosts: false,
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
          {problem && (
            <span className={`status-chip failed ${styles.statusChip}`}>
              {head.value}
            </span>
          )}
          {!problem && isLoading && !known && (
            <span className={styles.statusValue}>{head.value}</span>
          )}
        </button>
      </h2>
      {open && body}
    </section>
  )
}

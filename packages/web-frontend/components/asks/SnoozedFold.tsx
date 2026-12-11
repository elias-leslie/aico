'use client'

import { ChevronDown, ChevronRight, Clock } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useServerReach } from '@/lib/frame/server-reach'
import { type OwnerAsk, useWakeAsk } from '@/lib/hooks/use-asks'
import { PRODUCT_NAME } from '@/lib/project-branding'
import { formatSnoozeRemaining, formatSnoozeTooltip } from '@/lib/snooze'
import { askTitle, useAsker } from './ask-shared'
import styles from './NeedsYou.module.css'

function SnoozedAskRow({
  ask,
  now,
  disabled,
  waitTitle,
  onWake,
}: {
  ask: OwnerAsk
  now: number
  disabled: boolean
  waitTitle: string | undefined
  onWake: () => void
}) {
  const asker = useAsker(ask)
  const title = askTitle(ask)
  const until = ask.snoozedUntil ?? now
  const remaining = formatSnoozeRemaining(until, now)
  const tip = formatSnoozeTooltip(until, now)

  return (
    <li className={styles.snoozedRow} data-testid="snoozed-ask-row">
      <div className={styles.snoozedText} title={`${title} · ${tip}`}>
        <span className={styles.snoozedQuestion}>{title}</span>
        <span className={styles.snoozedAsker}>{asker.name}</span>
      </div>
      <span
        className={styles.snoozedRemaining}
        title={tip}
        data-testid="snoozed-remaining"
      >
        {remaining}
      </span>
      <button
        type="button"
        className={`lantern-btn ghost small ${styles.wakeBtn}`}
        disabled={disabled}
        title={waitTitle ?? `Bring back “${title}” now`}
        onClick={onWake}
      >
        Bring back now
      </button>
    </li>
  )
}

/**
 * Collapsible `Snoozed N` fold at the bottom of Needs you showing locally snoozed
 * open asks with remaining time (`45m`, `3h`, `2d`) and 1-tap `Wake`.
 */
export function SnoozedFold({
  asks,
  now,
  defaultOpen = false,
  onWoke,
}: {
  asks: readonly OwnerAsk[]
  now: number
  defaultOpen?: boolean
  onWoke?: (text: string) => void
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [wakingId, setWakingId] = useState<string | null>(null)
  const wake = useWakeAsk()
  const down = useServerReach().down
  const waitTitle = down
    ? `Can’t reach ${PRODUCT_NAME}; try again once it is back`
    : undefined

  useEffect(() => {
    if (defaultOpen) setOpen(true)
  }, [defaultOpen])

  if (asks.length === 0) return null

  const Chevron = open ? ChevronDown : ChevronRight

  const handleWake = (ask: OwnerAsk) => {
    setWakingId(ask.id)
    void wake
      .mutateAsync(ask.id)
      .then(() => {
        onWoke?.(`Woke “${askTitle(ask)}”.`)
      })
      .catch(() => {
        // wake.error renders below.
      })
      .finally(() => {
        setWakingId((current) => (current === ask.id ? null : current))
      })
  }

  return (
    <div className={styles.snoozedSection} data-testid="snoozed-fold">
      <button
        type="button"
        className={styles.snoozedToggle}
        aria-expanded={open}
        data-testid="snoozed-fold-toggle"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Chevron
          className={styles.chevron}
          strokeWidth={1.8}
          aria-hidden="true"
        />
        <Clock
          className={styles.snoozeIcon}
          strokeWidth={1.7}
          aria-hidden="true"
        />
        <span>Snoozed {asks.length}</span>
      </button>
      {open && (
        <ul className={styles.snoozedList} aria-label="Snoozed questions">
          {asks.map((ask) => (
            <SnoozedAskRow
              key={ask.id}
              ask={ask}
              now={now}
              disabled={down || wakingId === ask.id}
              waitTitle={waitTitle}
              onWake={() => handleWake(ask)}
            />
          ))}
        </ul>
      )}
      {wake.isError && (
        <p
          role="alert"
          className="px-2 py-1 text-[12px]"
          style={{ color: 'var(--ember)' }}
        >
          {wake.error.message}
        </p>
      )}
    </div>
  )
}

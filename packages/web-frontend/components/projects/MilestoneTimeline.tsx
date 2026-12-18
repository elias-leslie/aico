'use client'

import { Check } from 'lucide-react'
import { type PointerEvent, type ReactNode, useRef, useState } from 'react'
import { formatDateLong } from '@/lib/api/time'
import css from './MilestoneTimeline.module.css'

type Item = {
  id: string
  title: string
  target: string | null
  confirmed: boolean
  done: boolean
}
interface Props {
  milestones: readonly Item[]
  today: string
  shared?: boolean
  renderLabel?: (id: string, date: string) => ReactNode
  onPick?: (id: string) => void
  onMove: (id: string, target: string) => void
  disabled: boolean
}

// A target is a calendar day. Work in UTC so a drag over a clock change
// always advances by exactly the number of days shown on the axis.
const DAY = 86_400_000
const day = (value: string) => Date.parse(value) / DAY
const iso = (value: number) => new Date(value * DAY).toISOString().slice(0, 10)
const position = (value: number, start: number, end: number) =>
  ((value - start) / (end - start)) * 100 + '%'

export function MilestoneTimeline({
  milestones,
  today,
  shared = false,
  renderLabel,
  onPick,
  onMove,
  disabled,
}: Props) {
  const rows = milestones
    .filter((item): item is Item & { target: string } => !!item.target)
    .sort((a, b) => a.target.localeCompare(b.target))
  if (!rows.length) return null
  const now = day(today)
  const first = Math.min(day(rows[0].target), now)
  const last = Math.max(day(rows[rows.length - 1].target), now)
  // Leave at least a week either side to move the outer dates.
  const pad = Math.max(7, Math.ceil((last - first) / 8))
  const start = Math.max(day('0001-01-01'), first - pad)
  const end = Math.min(day('9999-12-31'), last + pad)
  return (
    <figure
      className={css.chart}
      data-plan={!!renderLabel}
      aria-label={renderLabel ? 'Plan timeline' : 'Milestone timeline'}
    >
      <figcaption>
        <span>
          {shared ? 'As of ' : 'Today · '}
          {formatDateLong(today)}
        </span>
        {!renderLabel &&
          rows.some((row) => !row.done) &&
          (shared
            ? 'Drag a marker or use the arrow keys to suggest a date.'
            : 'Drag a marker or use arrow keys. Confirmed dates open for review.')}
      </figcaption>
      <div className={css.axis} aria-hidden="true">
        <span>{formatDateLong(iso(start))}</span>
        <span>{formatDateLong(iso(end))}</span>
      </div>
      {rows.map((item) => (
        <Marker
          key={item.id}
          item={item}
          shared={shared}
          start={start}
          end={end}
          now={now}
          disabled={disabled}
          onMove={onMove}
          renderLabel={renderLabel}
          onPick={onPick}
        />
      ))}
    </figure>
  )
}

function Marker({
  item,
  shared,
  start,
  end,
  now,
  disabled,
  onMove,
  renderLabel,
  onPick,
}: Pick<Props, 'disabled' | 'onMove' | 'shared' | 'renderLabel' | 'onPick'> & {
  item: Item & { target: string }
  start: number
  end: number
  now: number
}) {
  const original = day(item.target)
  const track = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<number>()
  const value = preview ?? original
  const drag = useRef<{
    pointer: number
    x: number
    y: number
    daysPerPixel: number
    from: number
  } | null>(null)
  const cancel = () => {
    drag.current = null
    setPreview(undefined)
  }
  const move = (next: number) => {
    if (!disabled && !item.done && next !== original) onMove(item.id, iso(next))
  }
  const point = (event: PointerEvent<HTMLInputElement>, finish: boolean) => {
    const active = drag.current
    if (!active || event.pointerId !== active.pointer) return
    const dx = event.clientX - active.x
    if (
      disabled ||
      original !== active.from ||
      (Math.abs(event.clientY - active.y) > Math.abs(dx) &&
        (finish || Math.abs(event.clientY - active.y) > 4))
    ) {
      cancel()
      return
    }
    const next =
      Math.abs(dx) < 4
        ? original
        : Math.min(
            end,
            Math.max(start, original + Math.round(dx * active.daysPerPixel)),
          )
    if (!finish) setPreview(next)
    else {
      cancel()
      if (Math.abs(dx) < 4 && onPick) onPick(item.id)
      else move(next)
    }
  }
  const date = iso(value)
  const confirmed = item.confirmed && value === original
  const label = formatDateLong(date)
  return (
    <div className={css.row} data-confirmed={confirmed} data-done={item.done}>
      {renderLabel ? (
        renderLabel(item.id, date)
      ) : (
        <div className={css.label} data-shared={shared}>
          <span title={item.title}>{item.title}</span>
          <time dateTime={date}>
            {item.done
              ? 'Done · '
              : shared
                ? confirmed
                  ? 'Confirmed · '
                  : 'Tentative · '
                : ''}
            {label}
          </time>
        </div>
      )}
      <div className={css.track} ref={track}>
        <span
          className={css.today}
          style={{ left: position(now, start, end) }}
        />
        <span
          className={css.handle}
          style={{ left: position(value, start, end) }}
        >
          {item.done ? (
            <Check size={12} strokeWidth={3} aria-hidden="true" />
          ) : (
            <input
              type="range"
              min={start}
              max={end}
              value={value}
              disabled={disabled}
              aria-label={
                (shared ? 'Suggest a date for ' : 'Move ') + item.title
              }
              aria-valuetext={label + (confirmed ? ' confirmed' : ' tentative')}
              title={item.title + ' · ' + label}
              onChange={(event) => {
                if (!drag.current) move(event.target.valueAsNumber)
              }}
              onPointerDown={(event) => {
                if (disabled || event.button !== 0 || drag.current) return
                const width = track.current?.getBoundingClientRect().width
                if (!width) return
                event.preventDefault()
                event.currentTarget.focus({ preventScroll: true })
                event.currentTarget.setPointerCapture?.(event.pointerId)
                drag.current = {
                  pointer: event.pointerId,
                  x: event.clientX,
                  y: event.clientY,
                  daysPerPixel: (end - start) / width,
                  from: original,
                }
              }}
              onPointerMove={(event) => point(event, false)}
              onPointerUp={(event) => point(event, true)}
              onPointerCancel={cancel}
              onLostPointerCapture={cancel}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && drag.current) {
                  event.stopPropagation()
                  cancel()
                }
              }}
            />
          )}
        </span>
      </div>
    </div>
  )
}

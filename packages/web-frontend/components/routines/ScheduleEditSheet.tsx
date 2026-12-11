'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useId, useState } from 'react'
import {
  type RoutineSchedulePatch,
  useUpdateRoutine,
} from '@/lib/hooks/use-routines'
import type { Routine } from '@/lib/routines'
import styles from './Routines.module.css'

const WEEKDAYS = [
  { value: 'sun', label: 'Sunday' },
  { value: 'mon', label: 'Monday' },
  { value: 'tue', label: 'Tuesday' },
  { value: 'wed', label: 'Wednesday' },
  { value: 'thu', label: 'Thursday' },
  { value: 'fri', label: 'Friday' },
  { value: 'sat', label: 'Saturday' },
] as const

const NTHS = [
  { value: '1st', label: 'First' },
  { value: '2nd', label: 'Second' },
  { value: '3rd', label: 'Third' },
  { value: '4th', label: 'Fourth' },
  { value: 'last', label: 'Last' },
] as const

const COMMON_ZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'UTC',
]

type DayKind = 'daily' | 'weekly' | 'nth' | 'month'

function parseInitialDay(on: string | undefined): {
  dayKind: DayKind
  weekday: string
  nth: string
  monthDay: number
} {
  if (!on) return { dayKind: 'daily', weekday: 'mon', nth: '1st', monthDay: 1 }
  if (/^(sun|mon|tue|wed|thu|fri|sat)$/.test(on))
    return { dayKind: 'weekly', weekday: on, nth: '1st', monthDay: 1 }
  const nthMatch =
    /^(1st|2nd|3rd|4th|last)-(sun|mon|tue|wed|thu|fri|sat)$/.exec(on)
  if (nthMatch)
    return {
      dayKind: 'nth',
      nth: nthMatch[1] ?? '1st',
      weekday: nthMatch[2] ?? 'mon',
      monthDay: 1,
    }
  const dayMatch = /^day-(\d{1,2})$/.exec(on)
  if (dayMatch)
    return {
      dayKind: 'month',
      weekday: 'mon',
      nth: '1st',
      monthDay: Math.min(28, Math.max(1, Number(dayMatch[1]) || 1)),
    }
  return { dayKind: 'daily', weekday: 'mon', nth: '1st', monthDay: 1 }
}

function defaultZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function initialEvery(routine: Routine): number {
  if (routine.every_min !== undefined) return routine.every_min
  const match = /every (\d+) minutes?/i.exec(routine.schedule)
  if (match) return Number(match[1]) || 30
  if (/^every minute$/i.test(routine.schedule)) return 1
  return 30
}

export function ScheduleEditSheet({
  routine,
  open,
  onClose,
}: {
  routine: Routine
  open: boolean
  onClose: () => void
}) {
  const titleId = useId()
  const tzListId = useId()
  const update = useUpdateRoutine()
  const isIntervalInitially =
    routine.every_min !== undefined || routine.at === undefined
  const initialDay = parseInitialDay(routine.on)

  const [mode, setMode] = useState<'at' | 'every'>(
    isIntervalInitially ? 'every' : 'at',
  )
  const [at, setAt] = useState(routine.at ?? '09:00')
  const [dayKind, setDayKind] = useState<DayKind>(initialDay.dayKind)
  const [weekday, setWeekday] = useState(initialDay.weekday)
  const [nth, setNth] = useState(initialDay.nth)
  const [monthDay, setMonthDay] = useState(initialDay.monthDay)
  const [tz, setTz] = useState(routine.tz ?? defaultZone())
  const [everyMin, setEveryMin] = useState(String(initialEvery(routine)))
  const [validationError, setValidationError] = useState('')

  async function save(event: React.FormEvent) {
    event.preventDefault()
    setValidationError('')
    let patch: RoutineSchedulePatch
    if (mode === 'every') {
      const minutes = Number(everyMin)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
        setValidationError('Enter whole minutes between 1 and 1440.')
        return
      }
      patch = { every_min: minutes }
    } else {
      if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(at)) {
        setValidationError('Enter a 24-hour time as HH:MM.')
        return
      }
      const trimmedTz = tz.trim()
      if (trimmedTz) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: trimmedTz })
        } catch {
          setValidationError(`Unknown time zone: ${trimmedTz}`)
          return
        }
      }
      let on: string | null = null
      if (dayKind === 'weekly') on = weekday
      else if (dayKind === 'nth') on = `${nth}-${weekday}`
      else if (dayKind === 'month') {
        if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 28) {
          setValidationError('Day of month must be between 1 and 28.')
          return
        }
        on = `day-${monthDay}`
      }
      patch = {
        at,
        on,
        tz: trimmedTz || null,
      }
    }

    try {
      await update.mutateAsync({ kind: routine.kind, patch })
      onClose()
    } catch {
      // Error surfaced via update.error below.
    }
  }

  const errorText =
    validationError || (update.isError ? update.error.message : '')

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !update.isPending) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[10000]"
          style={{ backgroundColor: 'var(--scrim)' }}
        />
        <Dialog.Content
          aria-labelledby={titleId}
          data-testid={`schedule-sheet-${routine.kind}`}
          className="fixed inset-0 z-[10001] flex items-end justify-center p-0 outline-none sm:items-center sm:p-4"
          onEscapeKeyDown={(event) => {
            event.stopPropagation()
            if (update.isPending) event.preventDefault()
          }}
        >
          <form
            onSubmit={save}
            className={`lantern-sheet lantern-enter ${styles.sheet}`}
          >
            <Dialog.Title id={titleId} className={styles.sheetTitle}>
              Edit schedule
            </Dialog.Title>
            <p className={styles.sheetSub}>{routine.what}</p>

            <div
              className={styles.modeGroup}
              role="radiogroup"
              aria-label="Schedule type"
            >
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'at'}
                className="lantern-btn small"
                data-active={mode === 'at' ? 'true' : undefined}
                onClick={() => {
                  setMode('at')
                  setValidationError('')
                }}
              >
                Time of day
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'every'}
                className="lantern-btn small"
                data-active={mode === 'every' ? 'true' : undefined}
                onClick={() => {
                  setMode('every')
                  setValidationError('')
                }}
              >
                Interval
              </button>
            </div>

            {mode === 'at' ? (
              <div className={styles.fields}>
                <label className={styles.field}>
                  <span>Time (24h)</span>
                  <input
                    type="time"
                    value={at}
                    onChange={(e) => setAt(e.target.value)}
                    required
                    className={styles.input}
                  />
                </label>

                <label className={styles.field}>
                  <span>Day</span>
                  <select
                    value={dayKind}
                    onChange={(e) => setDayKind(e.target.value as DayKind)}
                    className={styles.input}
                  >
                    <option value="daily">Every day</option>
                    <option value="weekly">Weekly</option>
                    <option value="nth">Weekday each month</option>
                    <option value="month">Day of month</option>
                  </select>
                </label>

                {dayKind === 'nth' && <p>For example, the second Tuesday.</p>}
                {(dayKind === 'weekly' || dayKind === 'nth') && (
                  <div className={styles.fieldRow}>
                    {dayKind === 'nth' && (
                      <label className={styles.field}>
                        <span>Which</span>
                        <select
                          value={nth}
                          onChange={(e) => setNth(e.target.value)}
                          className={styles.input}
                        >
                          {NTHS.map((item) => (
                            <option key={item.value} value={item.value}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className={styles.field}>
                      <span>Weekday</span>
                      <select
                        value={weekday}
                        onChange={(e) => setWeekday(e.target.value)}
                        className={styles.input}
                      >
                        {WEEKDAYS.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {dayKind === 'month' && (
                  <label className={styles.field}>
                    <span>Day of month (1–28)</span>
                    <input
                      type="number"
                      min={1}
                      max={28}
                      value={monthDay}
                      onChange={(e) => setMonthDay(Number(e.target.value))}
                      className={styles.input}
                    />
                  </label>
                )}

                <label className={styles.field}>
                  <span>Time zone</span>
                  <input
                    type="text"
                    list={tzListId}
                    value={tz}
                    onChange={(e) => setTz(e.target.value)}
                    placeholder="America/New_York"
                    className={styles.input}
                  />
                  <datalist id={tzListId}>
                    {COMMON_ZONES.map((zone) => (
                      <option key={zone} value={zone} />
                    ))}
                  </datalist>
                </label>
              </div>
            ) : (
              <div className={styles.fields}>
                <label className={styles.field}>
                  <span>Every (minutes, 1–1440)</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    step={1}
                    value={everyMin}
                    onChange={(e) => setEveryMin(e.target.value)}
                    required
                    className={styles.input}
                  />
                </label>
              </div>
            )}

            {errorText && (
              <p role="alert" className={styles.err}>
                {errorText}
              </p>
            )}

            <div className={styles.sheetActions}>
              <button
                type="button"
                className="lantern-btn ghost"
                disabled={update.isPending}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="lantern-btn primary"
                disabled={update.isPending}
              >
                {update.isPending ? 'Saving…' : 'Save schedule'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

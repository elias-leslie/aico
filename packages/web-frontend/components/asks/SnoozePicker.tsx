'use client'

import { Calendar, ChevronLeft, Clock, Moon, Sun } from 'lucide-react'
import { type FormEvent, useMemo, useState } from 'react'
import { useSnoozeAsk } from '@/lib/hooks/use-asks'
import {
  defaultCustomSnooze,
  parseSnoozeDateTimeInput,
  type SnoozePresetId,
  snoozePresets,
  toSnoozeDateTimeInput,
} from '@/lib/snooze'
import { useIsActionSheet } from '../frame/RowActionMenu'

const ICON = 'h-4 w-4 flex-none'

function PresetIcon({ id }: { id: SnoozePresetId }) {
  if (id === '1h')
    return <Clock className={ICON} strokeWidth={1.7} aria-hidden="true" />
  if (id === 'this-evening')
    return <Moon className={ICON} strokeWidth={1.7} aria-hidden="true" />
  return <Sun className={ICON} strokeWidth={1.7} aria-hidden="true" />
}

/**
 * Inline submenu inside AskCard's RowActionMenu for snoozing one open ask locally.
 * Offers quick presets (`1 hour`, `This evening`, `Tomorrow morning`) plus a custom
 * date/time picker (`Pick a time…`). Never mounts on sessions, notices, or FIDO taps.
 */
export function SnoozePicker({
  askId,
  now,
  disabled = false,
  onBack,
  onSnoozed,
}: {
  askId: string
  now: number
  disabled?: boolean
  onBack: () => void
  onSnoozed: (label: string, until: number) => void
}) {
  const isSheet = useIsActionSheet()
  const snooze = useSnoozeAsk()
  const presets = useMemo(() => snoozePresets(now), [now])
  const [pickingCustom, setPickingCustom] = useState(false)
  const [customValue, setCustomValue] = useState(() =>
    toSnoozeDateTimeInput(defaultCustomSnooze(now)),
  )
  const [validationError, setValidationError] = useState<string | null>(null)

  const rowHeight = isSheet ? 44 : 36
  const busy = disabled || snooze.isPending

  const commit = (label: string, until: number) => {
    setValidationError(null)
    void snooze
      .mutateAsync({ askId, until })
      .then((saved) => onSnoozed(label, saved.until))
      .catch(() => {
        // snooze.error renders inline below.
      })
  }

  const submitCustom = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const parsed = parseSnoozeDateTimeInput(customValue, Date.now())
    if (!parsed.ok) {
      setValidationError(parsed.error)
      return
    }
    commit('custom time', parsed.until)
  }

  const errorText =
    validationError ?? (snooze.isError ? snooze.error.message : null)

  return (
    <div role="group" aria-label="Snooze until" data-testid="snooze-picker">
      <button
        type="button"
        className="lantern-menu-item"
        style={{ minHeight: rowHeight }}
        onClick={onBack}
        aria-label="Back to question actions"
      >
        <ChevronLeft className={ICON} strokeWidth={1.7} aria-hidden="true" />
        <span style={{ fontWeight: 600 }}>Snooze until</span>
      </button>
      <hr
        className="mx-1.5 my-1 border-0 border-t"
        style={{ borderColor: 'rgb(var(--glass-rgb) / 0.08)' }}
      />

      {presets.map((preset) => (
        <button
          key={preset.id}
          type="button"
          role="menuitem"
          className="lantern-menu-item"
          style={{ minHeight: rowHeight }}
          disabled={busy}
          onClick={() => commit(preset.label, preset.until)}
        >
          <PresetIcon id={preset.id} />
          <span>{preset.label}</span>
          <span className="ml-auto text-xs" style={{ color: 'var(--mist)' }}>
            {preset.hint}
          </span>
        </button>
      ))}

      {!pickingCustom ? (
        <button
          type="button"
          role="menuitem"
          className="lantern-menu-item"
          style={{ minHeight: rowHeight }}
          disabled={busy}
          onClick={() => {
            setValidationError(null)
            setPickingCustom(true)
          }}
        >
          <Calendar className={ICON} strokeWidth={1.7} aria-hidden="true" />
          <span>Pick a time…</span>
        </button>
      ) : (
        <form className="px-1.5 pt-1.5 pb-1" noValidate onSubmit={submitCustom}>
          <label
            htmlFor={`snooze-custom-${askId}`}
            className="mb-1 block pl-1 text-xs"
            style={{ color: 'var(--mist)' }}
          >
            Pick a time
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id={`snooze-custom-${askId}`}
              type="datetime-local"
              value={customValue}
              min={toSnoozeDateTimeInput(now + 60_000)}
              onChange={(event) => {
                setCustomValue(event.target.value)
                setValidationError(null)
              }}
              className="lantern-field min-w-0 flex-1 text-[13px]"
              style={{
                height: isSheet ? 44 : 36,
                color: 'var(--bone)',
                colorScheme: 'dark',
              }}
            />
            <button
              type="submit"
              className="lantern-btn primary small"
              style={{ height: isSheet ? 44 : 36 }}
              disabled={busy}
            >
              Snooze
            </button>
          </div>
        </form>
      )}

      {errorText && (
        <p
          role="alert"
          className="px-2.5 py-1.5 text-[12px]"
          style={{ color: 'var(--ember)' }}
        >
          {errorText}
        </p>
      )}
    </div>
  )
}

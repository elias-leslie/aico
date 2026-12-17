'use client'

import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowDown,
  ArrowUp,
  ListOrdered,
  Minus,
  Monitor,
  Plus,
  RefreshCw,
} from 'lucide-react'
import { useState } from 'react'
import {
  machineStatus,
  preferredMachine,
  type useSessionMachines,
} from '@/lib/hooks/use-session-machines'
import { MachineSharing } from './MachineSharing'
import { SheetTitleBar } from './SheetChrome'

export function SessionHostOrder({
  roster,
  disabled,
  onClose,
  onSaved,
}: {
  roster: ReturnType<typeof useSessionMachines>
  disabled?: boolean
  onClose?: () => void
  onSaved?: () => void
}) {
  const {
    machines,
    order,
    saveOrder,
    hosts,
    localName,
    usableRoster,
    isError,
    refetch,
  } = roster
  const [draft, setDraft] = useState<string[] | null>(null)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const names = draft ?? order
  const unavailable = !draft && roster.orderUnavailable
  const preview = unavailable ? null : preferredMachine(names, hosts, localName)
  const destination = machines.find((m) => m.name === preview)
  const close = () => {
    setDraft(null)
    setEditing(false)
    setError('')
    onClose?.()
  }
  const others = machines.filter((m) => !names.includes(m.name))
  const move = (index: number, offset: number) => {
    const next = [...names]
    const [moved] = next.splice(index, 1)
    next.splice(index + offset, 0, moved)
    setDraft(next)
  }
  const save = async () => {
    setSaving(true)
    setError('')
    try {
      await saveOrder(names)
      onSaved?.()
      close()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t save your order.')
    } finally {
      setSaving(false)
    }
  }
  function row(name: string, rank?: number) {
    const machine = machines.find((m) => m.name === name)
    const label = machine?.label ?? name
    return (
      <li
        key={name}
        className="flex items-center gap-1 border-b border-(--paper-veil) py-1.5"
      >
        {rank !== undefined && (
          <span className="w-6 text-center text-sm font-semibold text-(--lantern) tabular-nums">
            {rank + 1}
          </span>
        )}
        <span className="min-w-0 flex-1 text-sm wrap-anywhere">
          {label}
          <span className="flex items-baseline gap-1.5 text-xs text-(--mist)">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  machine?.state === 'connected'
                    ? 'var(--jade)'
                    : machine?.canWake
                      ? 'var(--beacon)'
                      : 'var(--mist)',
              }}
            />
            <span>
              {machine?.state === 'connected'
                ? 'Online'
                : machine?.state === 'powered_off' &&
                    machine.canWake &&
                    !machine.wake
                  ? 'Off · Starts on demand'
                  : machine
                    ? machineStatus(machine)
                    : 'No longer available'}
              {machine?.detail && ` · ${machine.detail}`}
            </span>
          </span>
        </span>
        {rank !== undefined ? (
          <>
            <button
              type="button"
              aria-label={`Move ${label} up`}
              disabled={saving || rank === 0}
              className="lantern-icon-btn disabled:opacity-30"
              onClick={() => move(rank, -1)}
            >
              <ArrowUp size={18} />
            </button>
            <button
              type="button"
              aria-label={`Move ${label} down`}
              disabled={saving || rank === names.length - 1}
              className="lantern-icon-btn disabled:opacity-30"
              onClick={() => move(rank, 1)}
            >
              <ArrowDown size={18} />
            </button>
            <button
              type="button"
              aria-label={`Remove ${label} from preferred order`}
              disabled={saving}
              className="lantern-icon-btn"
              onClick={() => setDraft(names.filter((n) => n !== name))}
            >
              <Minus size={18} />
            </button>
          </>
        ) : (
          <button
            type="button"
            aria-label={`Add ${label} to preferred order`}
            disabled={saving}
            className="lantern-btn ghost"
            onClick={() => setDraft([...names, name])}
          >
            <Plus size={16} /> Add
          </button>
        )}
      </li>
    )
  }
  return (
    <Dialog.Root
      open={!!onClose || editing}
      onOpenChange={(open) => {
        if (saving) return
        if (open) setEditing(true)
        else close()
      }}
    >
      {!onClose && (
        <Dialog.Trigger className="lantern-btn small ghost" disabled={disabled}>
          <ListOrdered size={16} /> Preferred order
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[10002] bg-(--scrim)" />
        <Dialog.Content className="lantern-sheet fixed top-1/2 left-1/2 z-[10003] flex max-h-[90dvh] w-[min(94vw,460px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl text-(--bone)">
          <SheetTitleBar title={onClose ? 'My machines' : 'Preferred order'} />
          <div className="min-h-0 overflow-y-auto px-[18px] pb-3">
            <Dialog.Description className="text-sm text-(--mist)">
              Aico selects the first available machine for your new sessions. A
              VM only wakes when you start a session.
            </Dialog.Description>
            <div className="my-3 flex items-center gap-3 rounded-lg border border-(--paper-veil) bg-(--paper) p-2.5">
              <Monitor
                size={20}
                aria-hidden="true"
                className="shrink-0 text-(--lantern)"
              />
              <div className="min-w-0 flex-1" role="status">
                <p className="text-xs text-(--mist)">
                  {draft ? 'After saving' : 'Next session'}
                </p>
                <p className="text-sm font-medium wrap-anywhere">
                  {isError
                    ? 'Couldn’t load machines'
                    : !usableRoster
                      ? 'Checking machines…'
                      : (destination?.label ??
                        (machines.length
                          ? 'Choose a machine at launch'
                          : 'No machines available'))}
                </p>
              </div>
              <button
                type="button"
                aria-label="Refresh machines"
                className="lantern-icon-btn"
                onClick={() => void refetch()}
              >
                <RefreshCw size={16} />
              </button>
            </div>
            {usableRoster && (
              <>
                <h3 className="lantern-sec mt-4">Preferred order</h3>
                {unavailable ? (
                  <p className="mt-1 text-sm text-(--mist)">
                    Your preferred machines are no longer available. Add another
                    machine or{' '}
                    <button
                      type="button"
                      className="text-(--lantern) underline"
                      onClick={() => setDraft([])}
                    >
                      reset your order
                    </button>
                    .
                  </p>
                ) : names.length ? (
                  <ol aria-label="Preferred machines">{names.map(row)}</ol>
                ) : (
                  <p className="mt-1 text-sm text-(--mist)">
                    No preferences. Aico selects this server if allowed, or your
                    only linked machine.
                  </p>
                )}
                {!!others.length && (
                  <>
                    <h3 className="lantern-sec mt-4">Other machines</h3>
                    <ul>{others.map((m) => row(m.name))}</ul>
                  </>
                )}
              </>
            )}
            {onClose && roster.owner && roster.auth.multiUser && (
              <MachineSharing machines={machines} />
            )}
          </div>
          {error && (
            <p role="alert" className="px-[18px] text-sm">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 p-[18px]">
            <Dialog.Close className="lantern-btn" disabled={saving}>
              {draft ? 'Cancel' : 'Done'}
            </Dialog.Close>
            <button
              type="button"
              className="lantern-btn primary"
              onClick={() => void save()}
              disabled={!draft || !usableRoster || saving}
            >
              {saving ? 'Saving…' : 'Save order'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

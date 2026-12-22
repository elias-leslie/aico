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
  SquareTerminal,
} from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { requestShell } from '@/lib/frame/new-session-request'
import { useLinkedReleases } from '@/lib/hooks/use-aico-release'
import {
  bestMachine,
  machineStatus,
  preferredMachine,
  type useSessionMachines,
} from '@/lib/hooks/use-session-machines'
import { MachineSharing } from './MachineSharing'
import { MachineHealthDetails } from './machines/MachineHealthDetails'
import { SheetTitleBar } from './SheetChrome'

export function SessionHostOrder({
  roster,
  projectId,
  disabled,
  onClose,
  onSaved,
}: {
  roster: ReturnType<typeof useSessionMachines>
  projectId?: string | null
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
  const showReports = !!onClose && roster.owner
  const linked = useLinkedReleases(showReports)
  const [draft, setDraft] = useState<string[] | null>(null)
  const [auto, setAuto] = useState<boolean | null>(null)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const names = draft ?? order
  const best = auto ?? roster.bestAvailable
  const changed = !!draft || best !== roster.bestAvailable
  const unavailable = !draft && roster.orderUnavailable
  const preview = unavailable
    ? null
    : best
      ? bestMachine(roster.ranked, projectId)?.host
      : preferredMachine(names, hosts, localName, roster.unlinked)
  const destination = machines.find((m) => m.name === preview)
  const close = () => {
    setDraft(null)
    setAuto(null)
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
      await saveOrder(names, best)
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
    const local = name === localName
    const peer = linked.peers.find((p) => p.name === name)
    const health = local ? linked.local?.health : peer?.health
    const canStart =
      machine?.state === 'connected' ||
      (machine?.canWake &&
        (machine.state === 'powered_off' || machine.state === 'offline'))
    return (
      <li
        key={name}
        className="flex flex-wrap items-center gap-1 border-b border-(--paper-veil) py-1.5"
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
              {machine?.location && ` · ${machine.location}`}
              {machine?.detail && ` · ${machine.detail}`}
            </span>
          </span>
          {onClose && canStart && (
            <button
              type="button"
              className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-(--lantern) hover:underline disabled:opacity-50"
              aria-label={`Open shell on ${label}`}
              aria-haspopup="dialog"
              disabled={saving || changed}
              onClick={() => {
                close()
                requestShell(name)
              }}
            >
              <SquareTerminal size={15} aria-hidden="true" />
              Open shell
            </button>
          )}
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
        {showReports &&
          !linked.unavailable &&
          (health ||
            peer?.kind === 'collaborator-vm' ||
            peer?.kind === 'hosted-guest') && (
            <MachineHealthDetails
              health={health}
              name={label}
              local={local}
              offline={!local && !peer?.online}
            />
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
              {best
                ? 'Aico compares your preferred machines for each new session. Your order breaks ties and covers missing readings.'
                : 'Choose where new sessions run. A VM only wakes when you start a session.'}
            </Dialog.Description>
            {usableRoster && (
              <div className="mt-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-(--lantern)"
                    checked={best}
                    aria-describedby="machine-criteria"
                    disabled={saving || unavailable}
                    onChange={(event) => setAuto(event.target.checked)}
                  />
                  Best available
                </label>
                <p
                  id="machine-criteria"
                  className="mt-1 pl-6 text-xs text-(--mist)"
                >
                  Compare online machines in your preferred order by response
                  time, free CPU and memory.
                </p>
              </div>
            )}
            <div className="my-3 flex items-center gap-3 rounded-lg border border-(--paper-veil) bg-(--paper) p-2.5">
              <Monitor
                size={20}
                aria-hidden="true"
                className="shrink-0 text-(--lantern)"
              />
              <div className="min-w-0 flex-1" role="status">
                <p className="text-xs text-(--mist)">
                  {changed
                    ? 'After saving'
                    : best
                      ? 'Current match'
                      : destination?.state === 'unlinked'
                        ? 'First choice'
                        : 'Next session'}
                </p>
                <p className="text-sm font-medium wrap-anywhere">
                  {isError
                    ? 'Couldn’t load machines'
                    : !usableRoster
                      ? 'Checking machines…'
                      : best && changed
                        ? 'Compare online machines at launch'
                        : (destination?.label ??
                          (machines.length
                            ? 'Choose a machine at launch'
                            : 'No machines available'))}
                </p>
                {destination?.state === 'unlinked' && (
                  <p className="text-xs text-(--beacon)">
                    Not linked yet. You can pick another machine in New session.
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Refresh machines"
                className="lantern-icon-btn"
                onClick={() => {
                  void refetch()
                  if (showReports) void linked.refresh()
                }}
              >
                <RefreshCw size={16} />
              </button>
            </div>
            {usableRoster && (
              <>
                <h3 className="lantern-sec mt-4">Preferred order</h3>
                {best && !unavailable && (
                  <p className="mt-1 text-sm text-(--mist)">
                    {names.length
                      ? 'Only online machines in this list are compared.'
                      : 'All your online machines are compared. Add machines to limit the choice.'}
                  </p>
                )}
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
                ) : !best ? (
                  <p className="mt-1 text-sm text-(--mist)">
                    No preferences. Aico selects this server if allowed, or your
                    only linked machine.
                  </p>
                ) : null}
                {!!others.length && (
                  <>
                    <h3 className="lantern-sec mt-4">Other machines</h3>
                    <ul>{others.map((m) => row(m.name))}</ul>
                  </>
                )}
              </>
            )}
            {onClose && roster.auth.multiUser && (
              <Link
                className="lantern-btn mt-4"
                href="/recovery-keys"
                target="_blank"
                rel="noopener noreferrer"
              >
                Backup recovery keys
              </Link>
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
              {changed ? 'Cancel' : 'Done'}
            </Dialog.Close>
            <button
              type="button"
              className="lantern-btn primary"
              onClick={() => void save()}
              disabled={!changed || !usableRoster || saving}
            >
              {saving ? 'Saving…' : 'Save order'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useQueryClient } from '@tanstack/react-query'
import { clsx } from 'clsx'
import Link from 'next/link'
import { type ReactNode, useState } from 'react'
import {
  compactPeerDriftChip,
  type LinkedPeerRelease,
} from '@/lib/api/aico-release'
import { useLinkedReleases } from '@/lib/hooks/use-aico-release'
import { HostCallError, powerHost, trustHost } from '@/lib/hooks/use-host-admin'
import {
  type HostChoice,
  isStarting,
  useHosts,
  WAKE_STEP_LABELS,
} from '@/lib/hooks/use-hosts'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import {
  type PeerSync,
  syncLine,
  useSyncStatus,
} from '@/lib/hooks/use-sync-status'
import { plural } from '@/lib/status'
import { ConfirmationDialog } from './ConfirmationDialog'
import { SheetHandle, SheetTitleBar } from './SheetChrome'

type Tone = 'good' | 'wait' | 'quiet'
const TONE_COLOR: Record<Tone, string> = {
  good: 'var(--jade)',
  wait: 'var(--beacon)',
  quiet: 'var(--mist)',
}

/** The host's state, led by what the owner needs to know. */
function hostStatus(host: HostChoice): { text: string; tone: Tone } {
  const wake = host.wake
  if (wake?.state === 'starting') {
    const step = wake.step ? WAKE_STEP_LABELS[wake.step] : null
    return { text: step ? `Starting… ${step}` : 'Starting…', tone: 'wait' }
  }
  if (wake?.state === 'failed') {
    return {
      text: wake.error ? `Didn’t start: ${wake.error}` : 'Didn’t start',
      tone: 'wait',
    }
  }
  switch (host.state) {
    case 'connected': {
      const count = host.sessions ?? 0
      return {
        text: `Connected · ${count === 0 ? 'no sessions' : plural(count, 'session')}`,
        tone: 'good',
      }
    }
    case 'connecting':
      return { text: 'Connecting…', tone: 'wait' }
    case 'offline':
      return { text: 'Offline', tone: 'quiet' }
    case 'powered_off':
      return { text: 'Powered off', tone: 'quiet' }
    case 'identity_changed':
      return { text: 'Not the same machine as before', tone: 'wait' }
  }
}

function Chip({
  tone,
  children,
  testId,
}: {
  tone: Tone
  children: ReactNode
  testId?: string
}) {
  const color = TONE_COLOR[tone]
  return (
    <span
      data-testid={testId}
      data-tone={tone}
      className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-0.5 text-[12px] leading-4 break-words"
      style={{
        color,
        backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)`,
      }}
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 flex-none rounded-full"
        style={{ backgroundColor: color }}
      />
      <span className="min-w-0">{children}</span>
    </span>
  )
}

type Confirm =
  | { kind: 'off'; message: string; confirmText: string }
  | { kind: 'trust' }

export function HostsSheet({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const isMobile = useMediaQuery('(max-width: 767px)')
  const { hosts, isLoading, isError, refetch } = useHosts(open)
  const syncing = useSyncStatus(open)
  const linked = useLinkedReleases(open)

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 z-[10000]"
          style={{ backgroundColor: 'var(--scrim)' }}
        />
        <Dialog.Content
          data-testid="hosts-sheet"
          aria-describedby={undefined}
          className={clsx(
            'lantern-sheet fixed z-[10001] flex flex-col overflow-hidden outline-none',
            isMobile
              ? 'lantern-rise inset-x-0 bottom-0 h-[84dvh] rounded-t-[14px]'
              : 'lantern-enter top-1/2 left-1/2 max-h-[min(90dvh,720px)] w-[min(92vw,560px)] -translate-x-1/2 -translate-y-1/2 rounded-xl',
          )}
          style={{ color: 'var(--bone)' }}
        >
          {isMobile && <SheetHandle />}
          <SheetTitleBar title="Session hosts" />
          <p
            className="px-[18px] pb-2 text-[12.5px]"
            style={{ color: 'var(--mist)' }}
          >
            Machines where sessions can run. Every machine is on{' '}
            <Link
              href="/machines"
              onClick={() => onOpenChange(false)}
              style={{ color: 'var(--lantern)' }}
            >
              Machines
            </Link>
            .
          </p>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[18px] pb-[18px]">
            {isLoading ? (
              <Note>Loading hosts…</Note>
            ) : isError && hosts.length === 0 ? (
              <Note>
                Couldn’t load hosts.{' '}
                <LinkButton onClick={() => void refetch()}>
                  Try again
                </LinkButton>
              </Note>
            ) : hosts.length === 0 ? (
              <Note>No other hosts. Sessions run on the Workstation.</Note>
            ) : (
              <ul className="flex flex-col gap-3" aria-label="Hosts">
                {hosts.map((host) => (
                  <HostCard
                    key={host.name}
                    host={host}
                    sync={syncing.find((peer) => peer.name === host.name)}
                    releasePeer={linked.peers.find(
                      (peer) => peer.name === host.name,
                    )}
                    onNavigate={() => onOpenChange(false)}
                  />
                ))}
              </ul>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function HostCard({
  host,
  sync,
  releasePeer,
  onNavigate,
}: {
  host: HostChoice
  sync?: PeerSync
  releasePeer?: LinkedPeerRelease
  onNavigate: () => void
}) {
  const queryClient = useQueryClient()
  const status = hostStatus(host)
  const starting = isStarting(host)
  const connected = host.state === 'connected' && !starting
  const driftChip = connected ? compactPeerDriftChip(releasePeer, sync) : null
  const [busy, setBusy] = useState<'on' | 'off' | 'trust' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const sessions = host.sessions ?? 0

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['hosts'] })

  const powerOn = async () => {
    setBusy('on')
    setError(null)
    try {
      await powerHost(host.name, 'on')
      await refresh()
    } catch (failure) {
      setError(
        messageOf(failure, `Couldn’t power on ${host.hostname || host.name}.`),
      )
    } finally {
      setBusy(null)
    }
  }

  const powerOff = async (force: boolean) => {
    setBusy('off')
    setError(null)
    setConfirmError(null)
    try {
      await powerHost(host.name, 'off', force)
      setConfirm(null)
      await refresh()
    } catch (failure) {
      if (force) {
        setConfirmError(
          messageOf(
            failure,
            `Couldn’t power off ${host.hostname || host.name}.`,
          ),
        )
      } else if (failure instanceof HostCallError && failure.status === 409) {
        // The host says sessions are running there: offer to do it anyway.
        setConfirm({
          kind: 'off',
          message: failure.message,
          confirmText: 'Power off anyway',
        })
      } else {
        setError(
          messageOf(
            failure,
            `Couldn’t power off ${host.hostname || host.name}.`,
          ),
        )
      }
    } finally {
      setBusy(null)
    }
  }

  const askPowerOff = () => {
    setConfirmError(null)
    if (sessions > 0) {
      setConfirm({
        kind: 'off',
        message: `${plural(sessions, 'session')} running on ${host.hostname || host.name} will end.`,
        confirmText: 'Power off',
      })
    } else {
      void powerOff(false)
    }
  }

  const trust = async () => {
    setBusy('trust')
    setConfirmError(null)
    try {
      await trustHost(host.name)
      setConfirm(null)
      await refresh()
    } catch (failure) {
      setConfirmError(
        messageOf(failure, `Couldn’t trust ${host.hostname || host.name}.`),
      )
    } finally {
      setBusy(null)
    }
  }

  return (
    <li
      data-testid={`host-${host.name}`}
      className="rounded-lg p-3"
      style={{
        border: '1px solid var(--paper-veil)',
        backgroundColor: 'var(--paper)',
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3
          className="min-w-0 break-words"
          style={{ font: '500 15px/1.2 var(--font-display)' }}
        >
          {host.hostname || host.name}
        </h3>
        <Chip tone={status.tone} testId="host-status">
          {status.text}
        </Chip>
        {driftChip && (
          <span
            data-testid={`host-release-${host.name}`}
            data-drift={driftChip.drift}
            className={`status-chip ${driftChip.tone}`}
            title={driftChip.title}
          >
            {driftChip.compactLabel}
          </span>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          {host.state === 'identity_changed' && !starting && (
            <button
              type="button"
              className="lantern-btn small primary"
              disabled={busy !== null}
              onClick={() => {
                setConfirmError(null)
                setConfirm({ kind: 'trust' })
              }}
            >
              Trust
            </button>
          )}
          {host.state !== 'connected' &&
            host.state !== 'identity_changed' &&
            !starting && (
              <button
                type="button"
                className="lantern-btn small primary"
                disabled={busy !== null}
                onClick={() => void powerOn()}
              >
                {busy === 'on' ? 'Powering on…' : 'Power on'}
              </button>
            )}
          {connected && host.canSleep !== false && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={busy !== null}
              onClick={askPowerOff}
            >
              {busy === 'off' ? 'Powering off…' : 'Power off'}
            </button>
          )}
        </div>
      </div>
      {/* Powered off says it all; the link's own error (connect ECONNREFUSED…) is noise. */}
      {host.error &&
        host.state !== 'connected' &&
        host.state !== 'powered_off' &&
        !starting && (
          <p
            className="mt-1.5 text-[12px] break-words"
            style={{ color: 'var(--mist)' }}
          >
            {host.error}
          </p>
        )}
      {error && (
        <p role="alert" className="mt-2 text-[13px] break-words">
          {error}
        </p>
      )}
      {sync && <SyncState peer={sync} />}

      <div className="mt-3 flex flex-wrap gap-2">
        <Link
          href="/ai-providers"
          onClick={onNavigate}
          className="lantern-btn ghost small"
        >
          AI providers
        </Link>
        <Link
          href="/logins"
          onClick={onNavigate}
          className="lantern-btn ghost small"
        >
          Logins
        </Link>
      </div>

      <ConfirmationDialog
        isOpen={confirm !== null}
        title={
          confirm?.kind === 'trust'
            ? 'Trust this machine?'
            : `Power off ${host.hostname || host.name}?`
        }
        message={
          confirm?.kind === 'trust'
            ? `Trust the machine now answering on the ${host.name} link?`
            : (confirm?.message ?? '')
        }
        confirmText={
          confirm?.kind === 'trust'
            ? 'Trust'
            : (confirm?.confirmText ?? 'Power off')
        }
        pendingText={confirm?.kind === 'trust' ? 'Trusting…' : 'Powering off…'}
        variant={confirm?.kind === 'trust' ? 'warning' : 'danger'}
        isPending={busy === 'off' || busy === 'trust'}
        error={confirmError}
        onConfirm={() => {
          if (confirm?.kind === 'trust') void trust()
          else void powerOff(true)
        }}
        onCancel={() => {
          setConfirm(null)
          setConfirmError(null)
        }}
      />
    </li>
  )
}

function SyncState({ peer }: { peer: PeerSync }) {
  const line = syncLine(peer, Date.now())
  return (
    <p
      data-testid="host-sync"
      data-warn={line.warn}
      className="mt-1.5 text-[12px] break-words"
      style={{ color: line.warn ? 'var(--beacon)' : 'var(--mist)' }}
    >
      {line.text}
    </p>
  )
}

function messageOf(failure: unknown, fallback: string): string {
  return failure instanceof Error && failure.message
    ? failure.message
    : fallback
}

function Note({ children, flush }: { children: ReactNode; flush?: boolean }) {
  return (
    <p
      className={clsx('text-sm', !flush && 'pt-3')}
      style={{ color: 'var(--mist)' }}
    >
      {children}
    </p>
  )
}

function LinkButton({
  onClick,
  children,
}: {
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="underline"
      style={{ color: 'var(--lantern)' }}
    >
      {children}
    </button>
  )
}

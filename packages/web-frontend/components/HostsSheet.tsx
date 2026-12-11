'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useQueryClient } from '@tanstack/react-query'
import { clsx } from 'clsx'
import Link from 'next/link'
import { type ReactNode, useState } from 'react'
import { useAgentTools } from '@/lib/hooks/use-agent-tools'
import {
  HostCallError,
  type HostLogins,
  type LoginState,
  powerHost,
  type ToolLogin,
  toolAction,
  trustHost,
  useHostLogins,
  useOpenSession,
  watchSignIn,
} from '@/lib/hooks/use-host-admin'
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
import { credentialDisplayName, PROVIDER_STATE_LABELS } from './ProviderSignIn'
import { SheetHandle, SheetTitleBar } from './SheetChrome'

const LOGIN_LABELS: Record<LoginState, string> = PROVIDER_STATE_LABELS

type Tone = 'good' | 'wait' | 'quiet'
const TONE_COLOR: Record<Tone, string> = {
  good: 'var(--jade)',
  wait: 'var(--beacon)',
  quiet: 'var(--mist)',
}
const LOGIN_TONE: Record<LoginState, Tone> = {
  signed_in: 'good',
  needs_sign_in: 'wait',
  expired: 'wait',
  not_installed: 'quiet',
  unknown: 'quiet',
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

function sourceLabel(source: string): { label: string } {
  if (source.startsWith('host:')) return { label: 'This host' }
  return { label: source }
}

/** How many of a tool's credentials are signed in, when that is some but not
 * all of them (Pi with one provider of three); null otherwise. */
function partialSignIn(
  tool: ToolLogin,
): { ready: number; total: number } | null {
  const total = tool.credentials.length
  const ready = tool.credentials.filter(
    (credential) => credential.state === 'signed_in',
  ).length
  return tool.state === 'signed_in' && total > 1 && ready < total
    ? { ready, total }
    : null
}

/** A tool's sign-in line: `Signed in · Aico secrets folder`, `1 of 3 signed in`, with
 * Unknown saying why. */
function loginText(tool: ToolLogin): { text: string; tone: Tone } {
  const partial = partialSignIn(tool)
  if (partial)
    return {
      text: `${partial.ready} of ${partial.total} signed in`,
      tone: 'wait',
    }
  return {
    text: `${LOGIN_LABELS[tool.state]} · ${sourceLabel(tool.source).label}`,
    tone: LOGIN_TONE[tool.state],
  }
}

/** Whether the row offers Sign in up front: something there needs it. */
function needsSignIn(tool: ToolLogin): boolean {
  return (
    tool.state === 'needs_sign_in' ||
    tool.state === 'expired' ||
    partialSignIn(tool) !== null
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
          <SheetTitleBar title="Hosts" />
          <p
            className="px-[18px] pb-2 text-[12.5px]"
            style={{ color: 'var(--mist)' }}
          >
            Where sessions can run. Every machine is on{' '}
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

function HostCard({ host, sync }: { host: HostChoice; sync?: PeerSync }) {
  const queryClient = useQueryClient()
  const status = hostStatus(host)
  const starting = isStarting(host)
  const connected = host.state === 'connected' && !starting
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
        <Link href="/ai-providers" className="lantern-btn ghost small">
          AI providers
        </Link>
        <Link href="/logins" className="lantern-btn ghost small">
          Logins and tool sign-in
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

export function HostSignIn({
  host,
  hostname = host,
  connected,
  onOpened,
}: {
  host: string
  hostname?: string
  connected: boolean
  onOpened: () => void
}) {
  const queryClient = useQueryClient()
  const logins = useHostLogins(host, connected)
  const { enabledTools } = useAgentTools()
  const openSession = useOpenSession()
  const [busyTool, setBusyTool] = useState<string | null>(null)
  const [signOutTool, setSignOutTool] = useState<string | null>(null)
  const [toolError, setToolError] = useState<string | null>(null)
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const toolName = (slug: string) =>
    enabledTools.find((tool) => tool.slug === slug)?.name ?? slug

  if (!connected) {
    return (
      <p className="mt-3 text-[12px]" style={{ color: 'var(--mist)' }}>
        Sign-in can be checked once {hostname} is connected.
      </p>
    )
  }

  const run = async (tool: string, action: 'sign_in' | 'sign_out') => {
    setBusyTool(tool)
    setToolError(null)
    setSignOutError(null)
    setDone(null)
    try {
      const answer = await toolAction(host, tool, action)
      if (answer.session) {
        // The tool's own sign-in or sign-out runs in a session on the host.
        watchSignIn(answer.session.id, host, queryClient)
        setSignOutTool(null)
        await openSession(answer.session.id)
        onOpened()
        return
      }
      setSignOutTool(null)
      setDone(
        answer.note ??
          (answer.signedOut ? `Signed out of ${toolName(tool)}.` : null),
      )
      await logins.refetch()
    } catch (failure) {
      const message = messageOf(
        failure,
        action === 'sign_in'
          ? `Couldn’t start sign-in on ${hostname}.`
          : `Couldn’t sign out on ${hostname}.`,
      )
      if (action === 'sign_out') setSignOutError(message)
      else setToolError(message)
    } finally {
      setBusyTool(null)
    }
  }

  let body: ReactNode
  if (logins.isLoading) {
    body = <Note flush>Checking sign-in…</Note>
  } else if (logins.isError || !logins.data) {
    body = (
      <p className="text-[13px] break-words">
        Couldn’t check sign-in on {hostname}:{' '}
        {logins.error instanceof Error
          ? logins.error.message
          : 'no answer from the host'}
        . <LinkButton onClick={() => void logins.refetch()}>Retry</LinkButton>
      </p>
    )
  } else {
    body = (
      <LoginRows
        hostname={hostname}
        data={logins.data}
        busyTool={busyTool}
        toolName={toolName}
        onSignIn={(tool) => void run(tool, 'sign_in')}
        onSignOut={(tool) => {
          setSignOutError(null)
          setSignOutTool(tool)
        }}
      />
    )
  }

  return (
    <section aria-label={`Sign-in on ${hostname}`} className="mt-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h4 className="lantern-sec">Sign-in</h4>
        <button
          type="button"
          className="lantern-btn small ghost"
          disabled={logins.isFetching}
          onClick={() => void logins.refetch()}
        >
          {logins.isFetching ? 'Checking…' : 'Refresh status'}
        </button>
      </div>
      {body}
      {toolError && (
        <p role="alert" className="mt-2 text-[13px] break-words">
          {toolError}
        </p>
      )}
      {done && (
        <p
          role="status"
          className="mt-2 text-[13px] break-words"
          style={{ color: 'var(--mist)' }}
        >
          {done}
        </p>
      )}
      <ConfirmationDialog
        isOpen={signOutTool !== null}
        title={`Sign out of ${signOutTool ? toolName(signOutTool) : ''}?`}
        message={
          logins.data?.actions[signOutTool ?? '']?.signOut === 'session'
            ? `A session opens on ${hostname} to finish signing out of ${signOutTool ? toolName(signOutTool) : ''}.`
            : `Sessions on ${hostname} will need to sign in to ${signOutTool ? toolName(signOutTool) : ''} again.`
        }
        confirmText="Sign out"
        pendingText="Signing out…"
        isPending={busyTool !== null && signOutTool !== null}
        error={signOutError}
        onConfirm={() => {
          if (signOutTool) void run(signOutTool, 'sign_out')
        }}
        onCancel={() => {
          setSignOutTool(null)
          setSignOutError(null)
        }}
      />
    </section>
  )
}

function LoginRows({
  hostname,
  data,
  busyTool,
  toolName,
  onSignIn,
  onSignOut,
}: {
  hostname: string
  data: HostLogins
  busyTool: string | null
  toolName: (slug: string) => string
  onSignIn: (tool: string) => void
  onSignOut: (tool: string) => void
}) {
  if (data.tools.length === 0) {
    return <Note flush>No tools to sign in to on {hostname}.</Note>
  }
  return (
    <ul className="flex flex-col gap-2">
      {data.tools.map((tool) => {
        const { text, tone } = loginText(tool)
        const actions = data.actions[tool.tool]
        const installed = tool.state !== 'not_installed'
        // Nothing to sign out of while it needs a sign-in or is not installed; unknown may be signed in.
        const canSignOut =
          !!actions?.signOut && installed && tool.state !== 'needs_sign_in'
        const signInFirst = !!actions?.signIn && installed && needsSignIn(tool)
        const signInLater = !!actions?.signIn && installed && !signInFirst
        const busy = busyTool === tool.tool
        const name = toolName(tool.tool)
        const signedInCredNames =
          tool.tool === 'pi'
            ? tool.credentials
                .filter((c) => c.state === 'signed_in')
                .map(credentialDisplayName)
            : []
        const credentials = tool.credentials.length
          ? tool.credentials
          : [{ name: '', state: tool.state, source: tool.source }]
        return (
          <li
            key={tool.tool}
            data-testid={`login-${tool.tool}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5"
          >
            <span className="min-w-[7ch] text-[14px]">{name}</span>
            <Chip tone={tone}>{text}</Chip>
            {tool.account && (
              <span className="text-[12px]" style={{ color: 'var(--mist)' }}>
                {tool.account}
              </span>
            )}
            {signedInCredNames.length > 0 && (
              <span className="text-[12px]" style={{ color: 'var(--mist)' }}>
                {signedInCredNames.join(', ')}
              </span>
            )}
            {signInFirst && (
              <button
                type="button"
                className="lantern-btn small ml-auto"
                aria-label={`Sign in to ${name} on ${hostname}`}
                disabled={busyTool !== null}
                onClick={() => onSignIn(tool.tool)}
              >
                {busy ? 'Opening…' : 'Sign in'}
              </button>
            )}
            <details className="basis-full text-[12px]">
              <summary
                className="w-fit cursor-pointer"
                style={{ color: 'var(--mist)' }}
              >
                Details
              </summary>
              <ul className="mt-1.5 flex flex-col gap-1">
                {credentials.map((credential) => {
                  const source = sourceLabel(credential.source)
                  const extra =
                    'detail' in credential ? credential.detail : undefined
                  return (
                    <li
                      key={credential.name || 'tool'}
                      className="break-words"
                      style={{ color: 'var(--mist)' }}
                    >
                      {[
                        credential.name,
                        LOGIN_LABELS[credential.state],
                        source.label,
                        extra,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </li>
                  )
                })}
              </ul>
              {(signInLater || canSignOut) && (
                <span className="mt-2 flex flex-wrap gap-2">
                  {signInLater && (
                    <button
                      type="button"
                      className="lantern-btn small ghost"
                      aria-label={`Sign in to ${name} on ${hostname} again`}
                      disabled={busyTool !== null}
                      onClick={() => onSignIn(tool.tool)}
                    >
                      {busy
                        ? 'Opening…'
                        : tool.state === 'signed_in'
                          ? 'Sign in again'
                          : 'Sign in'}
                    </button>
                  )}
                  {canSignOut && (
                    <button
                      type="button"
                      className="lantern-btn small ghost"
                      aria-label={`Sign out of ${name} on ${hostname}`}
                      disabled={busyTool !== null}
                      onClick={() => onSignOut(tool.tool)}
                    >
                      Sign out
                    </button>
                  )}
                </span>
              )}
            </details>
          </li>
        )
      })}
    </ul>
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

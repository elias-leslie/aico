'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  modelsForTool,
  type UpdateTargetSelection,
} from '@/lib/api/provider-updates'
import {
  fetchHostLogins,
  type HostLogins,
  powerHost,
  type ToolActionOptions,
  toolAction,
} from '@/lib/hooks/use-host-admin'
import { type HostChoice, useHosts } from '@/lib/hooks/use-hosts'
import {
  useModelCatalog,
  useProviderUpdates,
} from '@/lib/hooks/use-provider-updates'
import { ConfirmationDialog } from './ConfirmationDialog'
import { UpdateConfirmSheet } from './frame/UpdateConfirmSheet'
import styles from './ProviderSignIn.module.css'
import type { ActiveSignIn } from './ProviderSignInFlow'
import {
  type PendingSignOut,
  PI_PROVIDER_LABELS,
  ProviderToolCard,
  providerDisplayName,
} from './ProviderToolCard'
import { Notice, Quiet, SectionHead } from './settings/kit'

const WAKE_STEP_LABELS: Readonly<Record<string, string>> = {
  powering_on: 'powering on',
  connecting: 'connecting',
  checking_services: 'checking services',
}

const isStarting = (host: HostChoice) => host.wake?.state === 'starting'

function dotClassForHost(host: HostChoice): string {
  if (isStarting(host) || host.state === 'connecting') return styles.dotWait
  if (host.state === 'connected') return styles.dotOk
  if (host.state === 'identity_changed') return styles.dotBad
  return styles.dotOff
}

function hostUnavailableLine(host: HostChoice): string {
  const name = host.hostname || host.name
  if (isStarting(host)) {
    const step = host.wake?.step ? WAKE_STEP_LABELS[host.wake.step] : null
    return step ? `${name} is starting (${step})…` : `${name} is starting…`
  }
  switch (host.state) {
    case 'powered_off':
      return `${name} is powered off. Power it on to check or change provider sign-ins.`
    case 'offline':
      return `${name} is offline. Power it on or reconnect it to check provider sign-ins.`
    case 'connecting':
      return `Connecting to ${name}…`
    case 'identity_changed':
      return `${name} answered as a different machine. Trust it in Hosts before signing in.`
    default:
      return `${name} is not connected.`
  }
}

export function ProviderSignInPanel({
  standalone = false,
}: {
  /** True on the dedicated `/ai-providers` Settings page; false when embedded in LoginsPage. */
  standalone?: boolean
}) {
  const {
    hostname: localHostname,
    hosts: roster,
    refetch: refetchHosts,
  } = useHosts()
  const hosts = roster.filter((host) => !host.peerHub)
  const updates = useProviderUpdates(true)
  const catalog = useModelCatalog(true)
  const [selectedHost, setSelectedHost] = useState<string>('local')
  const [logins, setData] = useState<HostLogins | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [powerBusy, setPowerBusy] = useState<boolean>(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeFlow, setActiveFlow] = useState<ActiveSignIn | null>(null)
  const [pendingSignOut, setPendingSignOut] = useState<PendingSignOut | null>(
    null,
  )
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const [piChoice, setPiChoice] = useState<string>('google-ai-ultra')
  const [updateSheetTargets, setUpdateSheetTargets] = useState<
    UpdateTargetSelection[] | null
  >(null)
  const reqIdRef = useRef(0)

  const remoteSelected =
    selectedHost === 'local'
      ? null
      : (hosts.find((h) => h.name === selectedHost) ?? null)
  const selectedConnected =
    selectedHost === 'local' ||
    (remoteSelected?.state === 'connected' && !isStarting(remoteSelected))
  // Never offer the last machine's accounts under the newly selected machine.
  const data =
    selectedConnected && logins?.host === selectedHost ? logins : null
  const hostLabel =
    selectedHost === 'local'
      ? localHostname || 'This computer'
      : remoteSelected?.hostname || selectedHost

  const versionByTool = useMemo(() => {
    const map = new Map<
      string,
      NonNullable<typeof updates.status>['hosts'][number]['tools'][number]
    >()
    const hostEntry = updates.status?.hosts.find((h) => h.host === selectedHost)
    if (hostEntry) {
      for (const item of hostEntry.tools) map.set(item.tool, item)
    }
    return map
  }, [updates.status, selectedHost])

  const loadHost = useCallback(async (hostId: string, connected: boolean) => {
    const id = ++reqIdRef.current
    if (!connected) {
      setData(null)
      setError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const result = await fetchHostLogins(hostId)
      if (reqIdRef.current !== id) return
      if (!Array.isArray(result?.tools)) {
        setData(null)
        setError(null)
      } else {
        setData(result)
      }
    } catch (failure) {
      if (reqIdRef.current !== id) return
      const msg =
        failure instanceof Error && failure.message
          ? failure.message
          : 'no answer from the host'
      setError(msg)
    } finally {
      if (reqIdRef.current === id) setLoading(false)
    }
  }, [])

  const refreshTools = updates.refresh
  useEffect(() => {
    void loadHost(selectedHost, selectedConnected)
    if (selectedConnected && selectedHost !== 'local') void refreshTools()
  }, [selectedHost, selectedConnected, loadHost, refreshTools])

  const startSignIn = async (
    tool: string,
    options?: ToolActionOptions,
    label?: string,
  ) => {
    const key = `${tool}:${options?.provider ?? options?.accountId ?? options?.mode ?? 'default'}`
    setBusyKey(key)
    setActionError(null)
    setStatusNotice(null)
    try {
      const answer = await toolAction(selectedHost, tool, 'sign_in', options)
      if (answer.session?.id) {
        setActiveFlow({
          host: selectedHost,
          tool,
          provider: options?.provider,
          sessionId: answer.session.id,
          label:
            label ??
            (options?.provider
              ? `${providerDisplayName(tool)} (${PI_PROVIDER_LABELS[options.provider] ?? options.provider})`
              : providerDisplayName(tool)),
        })
      } else {
        setStatusNotice(
          answer.note ||
            `Signed in to ${providerDisplayName(tool)} on ${hostLabel}.`,
        )
        await loadHost(selectedHost, selectedConnected)
      }
    } catch (failure) {
      setActionError(
        failure instanceof Error && failure.message
          ? failure.message
          : `Couldn’t start sign-in for ${providerDisplayName(tool)} on ${hostLabel}.`,
      )
    } finally {
      setBusyKey(null)
    }
  }

  const confirmSignOut = async () => {
    if (!pendingSignOut) return
    const target = pendingSignOut
    setBusyKey(`${target.tool}:sign_out`)
    setSignOutError(null)
    setActionError(null)
    setStatusNotice(null)
    try {
      const answer = await toolAction(
        selectedHost,
        target.tool,
        'sign_out',
        target.provider ? { provider: target.provider } : undefined,
      )
      setPendingSignOut(null)
      if (answer.session?.id) {
        setActiveFlow({
          host: selectedHost,
          tool: target.tool,
          provider: target.provider,
          sessionId: answer.session.id,
          label: `Sign out of ${target.label}`,
        })
      } else {
        setStatusNotice(answer.note || `Signed out of ${target.label}.`)
        await loadHost(selectedHost, selectedConnected)
      }
    } catch (failure) {
      setSignOutError(
        failure instanceof Error && failure.message
          ? failure.message
          : `Couldn’t sign out of ${target.label}.`,
      )
    } finally {
      setBusyKey(null)
    }
  }

  const wakeSelectedHost = async () => {
    if (!remoteSelected?.canWake) return
    setPowerBusy(true)
    setActionError(null)
    try {
      await powerHost(remoteSelected.name, 'on')
      setStatusNotice(`Starting ${hostLabel}…`)
      await refetchHosts()
    } catch (failure) {
      setActionError(
        failure instanceof Error && failure.message
          ? failure.message
          : `Couldn’t power on ${hostLabel}.`,
      )
    } finally {
      setPowerBusy(false)
    }
  }

  const refreshAll = () => {
    void loadHost(selectedHost, selectedConnected)
    void updates.checkNow()
  }

  return (
    <section
      aria-label="AI providers"
      data-testid="provider-signin-panel"
      className={standalone ? styles.wrapStandalone : styles.wrap}
    >
      {standalone ? (
        <SectionHead
          title="AI providers"
          sub="Sign in to coding tools on a machine."
        >
          <button
            type="button"
            className="lantern-btn small"
            aria-haspopup="dialog"
            onClick={() => setUpdateSheetTargets([])}
          >
            Updates
          </button>
          <button
            type="button"
            className="lantern-btn small"
            disabled={loading || updates.isChecking || !selectedConnected}
            onClick={refreshAll}
          >
            {loading || updates.isChecking ? 'Checking…' : 'Refresh status'}
          </button>
        </SectionHead>
      ) : (
        <div className={styles.toolbar}>
          <h3 className="lantern-sec">AI Providers</h3>
          <div className={styles.cardActions}>
            <Link href="/ai-providers" className="lantern-btn small">
              Full view
            </Link>
            <button
              type="button"
              className="lantern-btn small"
              disabled={loading || updates.isChecking || !selectedConnected}
              onClick={refreshAll}
            >
              {loading || updates.isChecking ? 'Checking…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      {/* Provider sign-ins are managed on this computer and its own machines. */}
      <div
        className={styles.toolbar}
        role="group"
        aria-label="Choose a machine"
      >
        <div className={styles.hosts}>
          <button
            type="button"
            className={styles.hostTab}
            aria-pressed={selectedHost === 'local'}
            data-testid="host-tab-local"
            onClick={() => {
              setSelectedHost('local')
              setActionError(null)
              setStatusNotice(null)
            }}
          >
            <span
              aria-hidden="true"
              className={`${styles.dot} ${styles.dotOk}`}
            />
            <span>
              This computer{localHostname ? ` · ${localHostname}` : ''}
            </span>
          </button>
          {hosts.map((host) => (
            <button
              key={host.name}
              type="button"
              className={styles.hostTab}
              aria-pressed={selectedHost === host.name}
              data-testid={`host-tab-${host.name}`}
              onClick={() => {
                setSelectedHost(host.name)
                setActionError(null)
                setStatusNotice(null)
              }}
            >
              <span
                aria-hidden="true"
                className={`${styles.dot} ${dotClassForHost(host)}`}
              />
              <span>{host.hostname || host.name}</span>
            </button>
          ))}
        </div>
      </div>

      {statusNotice && <Notice>{statusNotice}</Notice>}
      {actionError && <Notice failed>{actionError}</Notice>}
      {remoteSelected && selectedConnected && (
        <Quiet>
          Anyone who can run commands under the same account on {hostLabel} can
          use its AI sign-ins. Keep personal sign-ins on your own machine.
        </Quiet>
      )}

      {!selectedConnected && remoteSelected ? (
        <Notice
          actions={
            (remoteSelected.state === 'powered_off' ||
              remoteSelected.state === 'offline') &&
            remoteSelected.canWake &&
            !isStarting(remoteSelected) ? (
              <button
                type="button"
                className="lantern-btn small primary"
                disabled={powerBusy}
                onClick={() => void wakeSelectedHost()}
              >
                {powerBusy ? 'Powering on…' : 'Power on'}
              </button>
            ) : undefined
          }
        >
          {hostUnavailableLine(remoteSelected)}
        </Notice>
      ) : loading && !data ? (
        <Quiet role="status">Checking providers on {hostLabel}…</Quiet>
      ) : error && !data ? (
        <Notice
          failed
          actions={
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void loadHost(selectedHost, selectedConnected)}
            >
              Retry
            </button>
          }
        >
          Couldn’t check providers on {hostLabel}: {error}
        </Notice>
      ) : !data || data.tools.length === 0 ? (
        <Quiet>No coding providers reported on {hostLabel}.</Quiet>
      ) : (
        <ul className={styles.list} aria-label={`Providers on ${hostLabel}`}>
          {data.tools.map((tool) => {
            const flowHere =
              activeFlow &&
              activeFlow.host === selectedHost &&
              activeFlow.tool === tool.tool
                ? activeFlow
                : null
            return (
              <ProviderToolCard
                key={tool.tool}
                tool={tool}
                actions={data.actions[tool.tool]}
                selectedHost={selectedHost}
                hostLabel={hostLabel}
                busyKey={busyKey}
                piChoice={piChoice}
                onPiChoiceChange={setPiChoice}
                flowHere={flowHere}
                versionStatus={versionByTool.get(tool.tool)}
                toolModels={modelsForTool(
                  catalog.models,
                  tool.tool,
                  selectedHost,
                )}
                isUpdating={updates.activeRun?.status === 'running'}
                onStartSignIn={(t, opts, label) =>
                  void startSignIn(t, opts, label)
                }
                onRequestSignOut={(pending) => {
                  setSignOutError(null)
                  setPendingSignOut(pending)
                }}
                onRequestUpdate={(host, slug) =>
                  setUpdateSheetTargets([{ host, tool: slug }])
                }
                onFlowFinished={(label) => {
                  setActiveFlow(null)
                  setStatusNotice(
                    `${label} sign-in session finished. Status refreshed.`,
                  )
                  void loadHost(selectedHost, selectedConnected)
                }}
                onFlowDismiss={() => {
                  setActiveFlow(null)
                  void loadHost(selectedHost, selectedConnected)
                }}
              />
            )
          })}
        </ul>
      )}

      <ConfirmationDialog
        isOpen={pendingSignOut !== null}
        title={`Sign out of ${pendingSignOut?.label ?? ''}?`}
        message={
          pendingSignOut?.sessionSignOut
            ? `A session opens on ${hostLabel} to finish signing out of ${pendingSignOut.label}.`
            : `Sessions on ${hostLabel} will need to sign in to ${pendingSignOut?.label ?? ''} again.`
        }
        confirmText="Sign out"
        pendingText="Signing out…"
        isPending={busyKey !== null && pendingSignOut !== null}
        error={signOutError}
        onConfirm={() => void confirmSignOut()}
        onCancel={() => {
          setPendingSignOut(null)
          setSignOutError(null)
        }}
      />

      <UpdateConfirmSheet
        open={updateSheetTargets !== null}
        onOpenChange={(open) => {
          if (!open) setUpdateSheetTargets(null)
        }}
        status={updates.status}
        isChecking={updates.isChecking}
        needsAttention={updates.indicator?.kind === 'attention'}
        starting={updates.starting}
        error={updates.error}
        activeRun={updates.activeRun}
        lastRun={updates.lastRun}
        logLines={updates.logLines}
        initialSelection={updateSheetTargets}
        onCheckNow={updates.checkNow}
        onStartUpdate={updates.startUpdate}
        onRetryFailed={updates.retryFailed}
        onDismissAttention={updates.dismissAttention}
      />
    </section>
  )
}

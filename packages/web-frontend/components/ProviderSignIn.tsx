'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchHostLogins,
  fetchSignInFlow,
  type HostLogins,
  type LoginCredential,
  type LoginState,
  powerHost,
  type SignInFlowState,
  sendSignInInput,
  type ToolActionOptions,
  type ToolLogin,
  toolAction,
} from '@/lib/hooks/use-host-admin'
import { type HostChoice, useHosts } from '@/lib/hooks/use-hosts'
import { ConfirmationDialog } from './ConfirmationDialog'
import styles from './ProviderSignIn.module.css'
import { type Chip, Notice, Quiet, SectionHead } from './settings/kit'

const WAKE_STEP_LABELS: Readonly<Record<string, string>> = {
  powering_on: 'powering on',
  connecting: 'connecting',
  checking_services: 'checking services',
}

const isStarting = (host: HostChoice) => host.wake?.state === 'starting'

const TOOL_NAMES: Readonly<Record<string, string>> = {
  agy: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
}

const PI_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  'google-ai-ultra': 'Google AI Ultra',
  openai: 'OpenAI (ChatGPT)',
  'openai-codex': 'OpenAI Codex',
  anthropic: 'Anthropic (Claude)',
  'github-copilot': 'GitHub Copilot',
  google: 'Google (API key)',
  'google-vertex': 'Google Vertex AI',
  minimax: 'MiniMax',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  'kimi-coding': 'Kimi Code',
  meta: 'Meta Muse',
  xai: 'xAI (Grok)',
}

const PI_QUICK_PROVIDERS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'google-ai-ultra', label: 'Google AI Ultra' },
  { id: 'openai', label: 'OpenAI (ChatGPT)' },
  { id: 'openai-codex', label: 'OpenAI Codex' },
  { id: 'anthropic', label: 'Anthropic (Claude)' },
  { id: 'github-copilot', label: 'GitHub Copilot' },
  { id: 'openrouter', label: 'OpenRouter' },
]

export const PROVIDER_STATE_LABELS: Record<LoginState, string> = {
  signed_in: 'Signed in',
  needs_sign_in: 'Needs sign-in',
  expired: 'Expired',
  not_installed: 'Not installed',
  unknown: 'Unknown',
}

function providerDisplayName(slug: string): string {
  return TOOL_NAMES[slug] ?? slug
}

export function credentialDisplayName(cred: LoginCredential): string {
  return cred.label || PI_PROVIDER_LABELS[cred.name] || cred.name
}

function sourceDisplay(source: string): string {
  if (source.startsWith('host:')) return 'This host'
  return source
}

function isPiPartial(tool: ToolLogin): boolean {
  if (tool.credentials.length < 2) return false
  const ready = tool.credentials.filter((c) => c.state === 'signed_in').length
  return ready > 0 && ready < tool.credentials.length
}

function chipForTool(tool: ToolLogin): {
  chip: Chip
  text: string
  tip: string
} {
  if (isPiPartial(tool)) {
    const signedNames = tool.credentials
      .filter((c) => c.state === 'signed_in')
      .map(credentialDisplayName)
    return {
      chip: 'warn',
      text: 'Partial',
      tip: `Signed in: ${signedNames.join(', ')}`,
    }
  }
  switch (tool.state) {
    case 'signed_in':
      return {
        chip: 'ok',
        text: 'Signed in',
        tip: sourceDisplay(tool.source),
      }
    case 'needs_sign_in':
      return {
        chip: 'late',
        text: 'Needs sign-in',
        tip: sourceDisplay(tool.source),
      }
    case 'expired':
      return {
        chip: 'failed',
        text: 'Expired',
        tip: 'Sign in again to renew access.',
      }
    case 'not_installed':
      return {
        chip: 'off',
        text: 'Not installed',
        tip: tool.source,
      }
    default:
      return {
        chip: 'off',
        text: 'Unknown',
        tip: tool.source || 'Sign-in could not be verified.',
      }
  }
}

function dotClassForState(state: LoginState): string {
  switch (state) {
    case 'signed_in':
      return styles.dotOk
    case 'needs_sign_in':
      return styles.dotWait
    case 'expired':
      return styles.dotBad
    default:
      return styles.dotOff
  }
}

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

interface ActiveSignIn {
  host: string
  tool: string
  provider?: string
  sessionId: string
  label: string
}

interface PendingSignOut {
  tool: string
  provider?: string
  label: string
  sessionSignOut: boolean
}

export function ProviderSignInPanel({
  standalone = false,
}: {
  /** True on the dedicated `/ai-providers` Settings page; false when embedded in LoginsPage. */
  standalone?: boolean
}) {
  const { hostname: localHostname, hosts, refetch: refetchHosts } = useHosts()
  const [selectedHost, setSelectedHost] = useState<string>('local')
  const [data, setData] = useState<HostLogins | null>(null)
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
  const reqIdRef = useRef(0)

  const remoteSelected =
    selectedHost === 'local'
      ? null
      : (hosts.find((h) => h.name === selectedHost) ?? null)
  const selectedConnected =
    selectedHost === 'local' ||
    (remoteSelected?.state === 'connected' && !isStarting(remoteSelected))
  const hostLabel =
    selectedHost === 'local'
      ? localHostname || 'This computer'
      : remoteSelected?.hostname || selectedHost

  const loadHost = useCallback(async (hostId: string, connected: boolean) => {
    if (!connected) {
      setData(null)
      setError(null)
      setLoading(false)
      return
    }
    const id = ++reqIdRef.current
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

  useEffect(() => {
    void loadHost(selectedHost, selectedConnected)
  }, [selectedHost, selectedConnected, loadHost])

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
    if (!remoteSelected) return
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

  return (
    <section
      aria-label="AI providers"
      data-testid="provider-signin-panel"
      className={standalone ? styles.wrapStandalone : styles.wrap}
    >
      {standalone ? (
        <SectionHead
          title="AI Providers"
          sub="Sign in and check coding agents across this computer and your connected machines."
        >
          <button
            type="button"
            className="lantern-btn small"
            disabled={loading || !selectedConnected}
            onClick={() => void loadHost(selectedHost, selectedConnected)}
          >
            {loading ? 'Checking…' : 'Refresh status'}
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
              disabled={loading || !selectedConnected}
              onClick={() => void loadHost(selectedHost, selectedConnected)}
            >
              {loading ? 'Checking…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      {/* Host selector: This computer first, then every linked VM */}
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

      {!selectedConnected && remoteSelected ? (
        <Notice
          actions={
            (remoteSelected.state === 'powered_off' ||
              remoteSelected.state === 'offline') &&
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
            const name = providerDisplayName(tool.tool)
            const chip = chipForTool(tool)
            const actions = data.actions[tool.tool]
            const isPi = tool.tool === 'pi'
            const installed = tool.state !== 'not_installed'
            const canSignIn = !!actions?.signIn && installed
            const canSignOut =
              !!actions?.signOut &&
              installed &&
              tool.state !== 'needs_sign_in' &&
              tool.state !== 'not_installed'
            const flowHere =
              activeFlow &&
              activeFlow.host === selectedHost &&
              activeFlow.tool === tool.tool
                ? activeFlow
                : null
            const piHasUltra =
              isPi &&
              tool.credentials.some(
                (c) => c.name === 'google-ai-ultra' && c.state === 'signed_in',
              )
            const isRemoteClaudeGrant =
              selectedHost !== 'local' &&
              tool.tool === 'claude-code' &&
              actions?.signOut === 'revoke'

            const summaryParts: string[] = []
            if (tool.account) summaryParts.push(tool.account)
            if (tool.detail) summaryParts.push(tool.detail)
            if (isPi && tool.credentials.length > 0) {
              const readyNames = tool.credentials
                .filter((c) => c.state === 'signed_in')
                .map(credentialDisplayName)
              if (readyNames.length > 0) {
                summaryParts.push(`Signed in: ${readyNames.join(', ')}`)
              }
            } else if (summaryParts.length === 0) {
              summaryParts.push(sourceDisplay(tool.source))
            }

            return (
              <li
                key={tool.tool}
                className={styles.card}
                data-testid={`provider-card-${tool.tool}`}
              >
                <div className={styles.cardHead}>
                  <div className={styles.cardIdentity}>
                    <div className={styles.cardTitleRow}>
                      <span className={styles.cardTitle}>{name}</span>
                      <span
                        className={`status-chip ${chip.chip}`}
                        title={chip.tip}
                        data-testid={`provider-status-${tool.tool}`}
                      >
                        {chip.text}
                      </span>
                    </div>
                    <span className={styles.cardMeta}>
                      {summaryParts.join(' · ')}
                    </span>
                  </div>

                  <div className={styles.cardActions}>
                    {isPi && canSignIn && !piHasUltra && (
                      <button
                        type="button"
                        className="lantern-btn small primary"
                        disabled={busyKey !== null}
                        aria-label={`Connect Google AI Ultra in Pi on ${hostLabel}`}
                        onClick={() =>
                          void startSignIn(
                            'pi',
                            { provider: 'google-ai-ultra' },
                            'Pi (Google AI Ultra)',
                          )
                        }
                      >
                        {busyKey === 'pi:google-ai-ultra'
                          ? 'Opening…'
                          : 'Connect Google AI Ultra'}
                      </button>
                    )}

                    {canSignIn && !isPi && (
                      <button
                        type="button"
                        className={
                          tool.state === 'needs_sign_in' ||
                          tool.state === 'expired'
                            ? 'lantern-btn small primary'
                            : 'lantern-btn small'
                        }
                        disabled={busyKey !== null}
                        aria-label={`Sign in to ${name} on ${hostLabel}`}
                        onClick={() =>
                          void startSignIn(
                            tool.tool,
                            isRemoteClaudeGrant
                              ? { mode: 'interactive' }
                              : undefined,
                          )
                        }
                      >
                        {busyKey?.startsWith(`${tool.tool}:`)
                          ? 'Opening…'
                          : tool.state === 'signed_in'
                            ? 'Sign in again'
                            : 'Sign in'}
                      </button>
                    )}

                    {isRemoteClaudeGrant && installed && (
                      <button
                        type="button"
                        className="lantern-btn small"
                        disabled={busyKey !== null}
                        aria-label={`Push saved Claude Code login to ${hostLabel}`}
                        onClick={() => void startSignIn('claude-code')}
                      >
                        Push saved login
                      </button>
                    )}

                    {canSignOut && !isPi && (
                      <button
                        type="button"
                        className="lantern-btn small"
                        disabled={busyKey !== null}
                        aria-label={`Sign out of ${name} on ${hostLabel}`}
                        onClick={() => {
                          setSignOutError(null)
                          setPendingSignOut({
                            tool: tool.tool,
                            label: name,
                            sessionSignOut: actions?.signOut === 'session',
                          })
                        }}
                      >
                        Sign out
                      </button>
                    )}
                  </div>
                </div>

                {/* Pi per-provider breakdown + quick provider sign-in */}
                {isPi && installed && (
                  <>
                    {tool.credentials.length > 0 && (
                      <ul
                        className={styles.subList}
                        aria-label={`Pi providers on ${hostLabel}`}
                      >
                        {tool.credentials.map((cred) => {
                          const credLabel = credentialDisplayName(cred)
                          const credReady = cred.state === 'signed_in'
                          const fromSecrets =
                            cred.source === 'Aico secrets folder'
                          return (
                            <li
                              key={`${cred.name}:${cred.source}`}
                              className={styles.subRow}
                              data-testid={`pi-provider-${cred.name}`}
                            >
                              <span className={styles.subName}>
                                <span
                                  aria-hidden="true"
                                  className={`${styles.dot} ${dotClassForState(cred.state)}`}
                                />
                                {credLabel}
                              </span>
                              <span className={styles.subDetail}>
                                {[
                                  PROVIDER_STATE_LABELS[cred.state],
                                  cred.detail,
                                  fromSecrets ? 'Aico secrets folder' : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                              <div className={styles.subActions}>
                                {!fromSecrets && (
                                  <button
                                    type="button"
                                    className="lantern-btn small"
                                    disabled={busyKey !== null}
                                    aria-label={`Sign in to ${credLabel} in Pi on ${hostLabel}`}
                                    onClick={() =>
                                      void startSignIn(
                                        'pi',
                                        { provider: cred.name },
                                        `Pi (${credLabel})`,
                                      )
                                    }
                                  >
                                    {credReady ? 'Reconnect' : 'Sign in'}
                                  </button>
                                )}
                                {credReady && !fromSecrets && (
                                  <button
                                    type="button"
                                    className="lantern-btn small"
                                    disabled={busyKey !== null}
                                    aria-label={`Sign out of ${credLabel} in Pi on ${hostLabel}`}
                                    onClick={() => {
                                      setSignOutError(null)
                                      setPendingSignOut({
                                        tool: 'pi',
                                        provider: cred.name,
                                        label: `${credLabel} in Pi`,
                                        sessionSignOut: false,
                                      })
                                    }}
                                  >
                                    Sign out
                                  </button>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}

                    {canSignIn && (
                      <div className={styles.piQuickBar}>
                        <label
                          htmlFor={`pi-provider-select-${selectedHost}`}
                          className={styles.subDetail}
                        >
                          Provider
                        </label>
                        <select
                          id={`pi-provider-select-${selectedHost}`}
                          className={styles.select}
                          value={piChoice}
                          onChange={(e) => setPiChoice(e.target.value)}
                        >
                          {PI_QUICK_PROVIDERS.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="lantern-btn small"
                          disabled={busyKey !== null}
                          aria-label={`Sign in to selected Pi provider on ${hostLabel}`}
                          onClick={() =>
                            void startSignIn(
                              'pi',
                              { provider: piChoice },
                              `Pi (${PI_PROVIDER_LABELS[piChoice] ?? piChoice})`,
                            )
                          }
                        >
                          Sign in provider
                        </button>
                        <button
                          type="button"
                          className="lantern-btn small"
                          disabled={busyKey !== null}
                          aria-label={`Open Pi interactive sign-in on ${hostLabel}`}
                          onClick={() => void startSignIn('pi')}
                        >
                          Interactive /login
                        </button>
                      </div>
                    )}
                  </>
                )}

                {/* Multi-account profiles from ~/.config/aico/accounts.json */}
                {tool.profiles && tool.profiles.length > 0 && (
                  <div className={styles.profiles}>
                    <span className={styles.profilesLabel}>
                      Account profiles
                    </span>
                    {tool.profiles.map((profile) => (
                      <div key={profile.id} className={styles.subRow}>
                        <span className={styles.subName}>{profile.label}</span>
                        <span className={styles.subDetail}>
                          {[
                            profile.ownerEmail,
                            profile.projects?.length
                              ? `Projects: ${profile.projects.join(', ')}`
                              : null,
                            profile.shadowHome ? 'Shared history' : null,
                            profile.isDefault ? 'Default' : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        {selectedHost === 'local' && canSignIn && (
                          <div className={styles.subActions}>
                            <button
                              type="button"
                              className="lantern-btn small"
                              disabled={busyKey !== null}
                              aria-label={`Sign in profile ${profile.label}`}
                              onClick={() =>
                                void startSignIn(
                                  tool.tool,
                                  { accountId: profile.id },
                                  `${name} (${profile.label})`,
                                )
                              }
                            >
                              Sign in profile
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Inline remote / headless OAuth progress & code/URL paste box */}
                {flowHere && (
                  <ActiveSignInBox
                    flow={flowHere}
                    hostLabel={hostLabel}
                    onFinished={() => {
                      setActiveFlow(null)
                      setStatusNotice(
                        `${flowHere.label} sign-in session finished. Status refreshed.`,
                      )
                      void loadHost(selectedHost, selectedConnected)
                    }}
                    onDismiss={() => {
                      setActiveFlow(null)
                      void loadHost(selectedHost, selectedConnected)
                    }}
                  />
                )}
              </li>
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
    </section>
  )
}

function ActiveSignInBox({
  flow,
  hostLabel,
  onFinished,
  onDismiss,
}: {
  flow: ActiveSignIn
  hostLabel: string
  onFinished: () => void
  onDismiss: () => void
}) {
  const [state, setState] = useState<SignInFlowState | null>(null)
  const [copiedLink, setCopiedLink] = useState<'yes' | 'failed' | null>(null)
  const [copiedCode, setCopiedCode] = useState<'yes' | 'failed' | null>(null)
  const [callbackValue, setCallbackValue] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [sentNote, setSentNote] = useState<string | null>(null)
  const finishedRef = useRef(false)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  useEffect(() => {
    let active = true
    const poll = async () => {
      try {
        const next = await fetchSignInFlow(flow.sessionId)
        if (!active || !next) return
        setState(next)
        if (!next.alive && !finishedRef.current) {
          finishedRef.current = true
          onFinishedRef.current()
        }
      } catch {
        // Keep polling while the session starts.
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [flow.sessionId])

  const copyText = async (
    value: string,
    setter: (v: 'yes' | 'failed' | null) => void,
  ) => {
    try {
      await navigator.clipboard.writeText(value)
      setter('yes')
    } catch {
      setter('failed')
    }
  }

  const submitCallback = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = callbackValue.trim()
    if (!trimmed) return
    setSending(true)
    setSendError(null)
    setSentNote(null)
    try {
      await sendSignInInput(flow.sessionId, trimmed)
      setCallbackValue('')
      setSentNote('Sent to the sign-in session. Checking status…')
    } catch (failure) {
      setSendError(
        failure instanceof Error && failure.message
          ? failure.message
          : 'Couldn’t send that code to the sign-in session.',
      )
    } finally {
      setSending(false)
    }
  }

  const showCallbackForm =
    state?.acceptsCallback === true ||
    flow.tool === 'agy' ||
    flow.tool === 'claude-code' ||
    flow.tool === 'pi'

  const isRemoteHost = flow.host !== 'local'

  return (
    <div
      className={styles.flowBox}
      data-testid="active-signin-flow"
      role="region"
      aria-label={`${flow.label} sign-in`}
    >
      <p className={styles.flowStatus} role="status" aria-live="polite">
        {state?.url
          ? isRemoteHost && showCallbackForm && flow.tool !== 'claude-code'
            ? `Open the sign-in link in your browser. Because ${hostLabel} is a remote machine, the browser will redirect to a 127.0.0.1 “can’t be reached” error after you approve — that’s expected. Copy that tab’s full address bar URL and paste it below.`
            : `Open the sign-in link in your browser to finish signing in to ${flow.label} on ${hostLabel}.`
          : `Waiting for ${flow.label} to print its sign-in link on ${hostLabel}…`}
      </p>

      <div className={styles.flowRow}>
        {state?.url && (
          <>
            <a
              href={state.url}
              target="_blank"
              rel="noopener noreferrer"
              className="lantern-btn small primary"
            >
              Open sign-in page
            </a>
            <button
              type="button"
              className="lantern-btn small"
              onClick={() => void copyText(state.url as string, setCopiedLink)}
            >
              {copiedLink === 'yes'
                ? 'Copied link'
                : copiedLink === 'failed'
                  ? 'Couldn’t copy'
                  : 'Copy link'}
            </button>
          </>
        )}
        <Link
          href={`/?session=${encodeURIComponent(flow.sessionId)}`}
          className="lantern-btn small"
        >
          Open session
        </Link>
        <button type="button" className="lantern-btn small" onClick={onDismiss}>
          Done
        </button>
      </div>

      {state?.deviceCode && (
        <div className={styles.flowRow}>
          <span className={styles.subDetail}>One-time code:</span>
          <code className={styles.codeBadge} data-testid="signin-device-code">
            {state.deviceCode}
          </code>
          <button
            type="button"
            className="lantern-btn small"
            onClick={() =>
              void copyText(state.deviceCode as string, setCopiedCode)
            }
          >
            {copiedCode === 'yes'
              ? 'Copied code'
              : copiedCode === 'failed'
                ? 'Couldn’t copy'
                : 'Copy code'}
          </button>
        </div>
      )}

      {showCallbackForm && (
        <form className={styles.callbackForm} onSubmit={submitCallback}>
          <label className={styles.callbackField}>
            {flow.tool === 'claude-code'
              ? 'Paste the authorization code from claude.ai'
              : isRemoteHost
                ? 'Paste the full 127.0.0.1 redirect URL from that browser tab (or authorization code)'
                : 'If the browser redirects to a localhost page or shows a code, paste it here'}
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                flow.tool === 'claude-code'
                  ? 'Authorization code'
                  : 'http://127.0.0.1:…/oauth2callback?code=… or authorization code'
              }
              value={callbackValue}
              disabled={sending}
              onChange={(e) => setCallbackValue(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="lantern-btn small primary"
            disabled={sending || !callbackValue.trim()}
          >
            {sending ? 'Sending…' : 'Finish sign-in'}
          </button>
        </form>
      )}

      {sentNote && (
        <p className={styles.subDetail} role="status">
          {sentNote}
        </p>
      )}
      {sendError && (
        <p className={styles.subDetail} role="alert">
          {sendError}
        </p>
      )}
    </div>
  )
}

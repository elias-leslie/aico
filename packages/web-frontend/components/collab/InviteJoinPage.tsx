'use client'

import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Laptop,
  Terminal,
} from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import {
  fetchInviteDetail,
  type InviteDetailResponse,
  type OnboardingOs,
  type OnboardingVmMode,
  saveInviteSetup,
  submitInviteEnrollment,
} from '@/lib/api/collab'
import {
  Actions,
  Form,
  Group,
  Notice,
  Quiet,
  Row,
  SectionHead,
} from '../settings/kit'
import kit from '../settings/kit.module.css'

export function InviteJoinPage({ inviteId }: { inviteId: string }) {
  const [detail, setDetail] = useState<InviteDetailResponse | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [savingSetup, setSavingSetup] = useState(false)
  const [enrolling, setEnrolling] = useState(false)

  // Collaborator choices
  const [displayName, setDisplayName] = useState('')
  const [os, setOs] = useState<OnboardingOs>('macos')
  const [vmMode, setVmMode] = useState<OnboardingVmMode>('fresh_vm')
  const [deviceSlug, setDeviceSlug] = useState('')
  const [domainMode, setDomainMode] = useState<'host' | 'custom'>('host')
  const [customDomain, setCustomDomain] = useState('')
  const [agentPrompt, setAgentPrompt] = useState<string | null>(null)
  const [manualCommand, setManualCommand] = useState('')
  const [bundleUrl, setBundleUrl] = useState('')
  const [bundleFilename, setBundleFilename] = useState('')
  const [pairingString, setPairingString] = useState('')

  const load = useCallback(async () => {
    if (!inviteId) {
      setError('Missing invite id in the link.')
      return
    }
    try {
      const res = await fetchInviteDetail(inviteId)
      setDetail(res)
      setDisplayName(res.invite.name)
      setOs((res.invite.enrolledOs as OnboardingOs | null) ?? 'macos')
      setVmMode(
        (res.invite.enrolledVmMode as OnboardingVmMode | null) ?? 'fresh_vm',
      )
      setDeviceSlug(res.invite.enrolledDevice ?? res.invite.deviceSlug ?? '')
      setDomainMode(res.invite.domainMode)
      setCustomDomain(res.invite.customDomain ?? '')
      setAgentPrompt(res.agentPrompt)
      setManualCommand(res.manualCommand)
      setBundleUrl(res.bundleUrl)
      setBundleFilename(res.bundleFilename)
      setError('')
    } catch (err) {
      setError((err as Error).message || 'Could not load this invite')
    }
  }, [inviteId])

  useEffect(() => {
    void load()
  }, [load])

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000)
    } catch {
      setMessage('Could not access clipboard; select and copy the text below.')
    }
  }

  const handleGenerate = async (event: FormEvent) => {
    event.preventDefault()
    if (!detail) return
    setSavingSetup(true)
    setError('')
    setMessage('')
    try {
      const res = await saveInviteSetup(detail.invite.id, {
        name: displayName.trim() || detail.invite.name,
        os,
        vmMode,
        deviceSlug: deviceSlug.trim() || detail.invite.deviceSlug || 'dev',
        domainMode,
        customDomain: domainMode === 'custom' ? customDomain.trim() : undefined,
      })
      setAgentPrompt(res.agentPrompt)
      setManualCommand(res.manualCommand)
      setBundleUrl(res.bundleUrl)
      setBundleFilename(res.bundleFilename)
      setDetail((prev) => (prev ? { ...prev, invite: res.invite } : prev))
      setMessage(
        'Tailored instructions ready. Download the join bundle and paste the prompt into your agent.',
      )
    } catch (err) {
      setError(
        (err as Error).message || 'Could not generate setup instructions',
      )
    } finally {
      setSavingSetup(false)
    }
  }

  const handleEnroll = async (event: FormEvent) => {
    event.preventDefault()
    if (!detail || !pairingString.trim()) return
    setEnrolling(true)
    setError('')
    setMessage('')
    try {
      const res = await submitInviteEnrollment(
        detail.invite.id,
        pairingString.trim(),
      )
      setDetail((prev) => (prev ? { ...prev, invite: res.invite } : prev))
      setPairingString('')
      setMessage(res.message)
    } catch (err) {
      setError((err as Error).message || 'Could not submit pairing string')
    } finally {
      setEnrolling(false)
    }
  }

  if (error && !detail) {
    return (
      <div className={kit.page}>
        <SectionHead title="Join Aico Collab" />
        <Notice failed>{error}</Notice>
      </div>
    )
  }

  if (!detail) {
    return (
      <div className={kit.page}>
        <SectionHead title="Join Aico Collab" />
        <Quiet>Loading your invite…</Quiet>
      </div>
    )
  }

  const { invite, hub, projects } = detail

  return (
    <div className={kit.page}>
      <SectionHead
        title={`Welcome, ${invite.name}`}
        sub={
          invite.status === 'revoked'
            ? `Invite revoked on ${hub.name} (${invite.email})`
            : `${hub.url} is your single workspace for sessions, projects, and changes (${invite.email})`
        }
      >
        {invite.status !== 'revoked' && (
          <>
            <a href="/changes" className="lantern-btn primary small">
              <ExternalLink size={14} aria-hidden="true" />
              Open Changes
            </a>
            <a href="/workbench" className="lantern-btn small">
              <Terminal size={14} aria-hidden="true" />
              Open Workbench
            </a>
          </>
        )}
      </SectionHead>

      {error && <Notice failed>{error}</Notice>}
      {message && <Notice>{message}</Notice>}

      {invite.status === 'revoked' ? (
        <Notice failed>
          This invite has been revoked. Contact the hub owner if you still need
          access.
        </Notice>
      ) : invite.expired ? (
        <Notice failed>
          This invite has expired. Ask the hub owner for a fresh invite link to
          set up a peer hub.
        </Notice>
      ) : null}

      {invite.status !== 'revoked' && (
        <Group title="Your browser access is active now">
          <Row
            name="Shared hub"
            meta={`${hub.url} — use this single workspace in any browser for projects, sessions, and changes`}
            chip="ok"
            chipText="active"
          />
          <Row
            name="Projects"
            meta={
              invite.permissions.projects === 'all'
                ? 'All current and future projects on this hub'
                : projects.length > 0
                  ? projects.map((p) => p.name).join(', ')
                  : 'No projects assigned yet'
            }
            chip="ok"
            chipText="ready"
          />
          <Row
            name="Capabilities"
            meta={[
              invite.permissions.interactiveTerminals
                ? 'Interactive terminals'
                : 'Watch-only terminals',
              invite.permissions.managePreviews
                ? 'Manage previews'
                : 'View previews',
              invite.permissions.linkPeerHub
                ? 'Can connect peer hub'
                : 'Browser-only',
            ].join(' · ')}
          />
        </Group>
      )}

      {invite.permissions.linkPeerHub &&
        invite.status !== 'revoked' &&
        !invite.expired && (
          <section className={kit.group} aria-label="Connect your own machine">
            <h3 className="lantern-sec">
              Connect your own machine (optional — local offline capability &
              local previews)
            </h3>
            <Quiet>
              Everything works right here at {hub.url} in one place. Connecting
              your own machine adds local offline capability and local previews
              alongside this hub.
            </Quiet>

            {invite.status === 'paired' ? (
              <Notice>
                Your peer hub (<code>collab-{invite.enrolledDevice}</code>) is
                paired with {hub.name}.
              </Notice>
            ) : invite.status === 'enrolled' ? (
              <Notice>
                Pairing key submitted (fingerprint{' '}
                <code>{invite.enrolledCode ?? 'verified'}</code>). Waiting for
                the hub owner to click Approve & Pair.
              </Notice>
            ) : null}

            <Form onSubmit={(e) => void handleGenerate(e)}>
              <label>
                <span>Your display name</span>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
              <label>
                <span>Operating system</span>
                <select
                  value={os}
                  onChange={(e) => setOs(e.target.value as OnboardingOs)}
                >
                  <option value="macos">macOS (Apple Silicon / Intel)</option>
                  <option value="linux">Linux</option>
                  <option value="windows">Windows (WSL2 / VM)</option>
                </select>
              </label>
              <label>
                <span>VM / environment setup</span>
                <select
                  value={vmMode}
                  onChange={(e) =>
                    setVmMode(e.target.value as OnboardingVmMode)
                  }
                >
                  <option value="fresh_vm">
                    Create a fresh isolated VM (Recommended)
                  </option>
                  <option value="existing_vm">
                    Use my existing VM / WSL environment
                  </option>
                  {os === 'linux' && (
                    <option value="direct">
                      Install directly on this Linux host
                    </option>
                  )}
                </select>
              </label>
              <label>
                <span>Device name</span>
                <input
                  type="text"
                  value={deviceSlug}
                  placeholder="nate-mbp"
                  onChange={(e) => setDeviceSlug(e.target.value)}
                />
              </label>
              <label>
                <span>Domain for your hub</span>
                <select
                  value={domainMode}
                  onChange={(e) =>
                    setDomainMode(e.target.value as 'host' | 'custom')
                  }
                >
                  <option value="host">
                    Use {hub.domain} (zero Cloudflare setup)
                  </option>
                  <option value="custom">
                    Bring my own domain / Cloudflare tunnel
                  </option>
                </select>
              </label>
              {domainMode === 'custom' && (
                <label>
                  <span>Your domain</span>
                  <input
                    type="text"
                    required
                    value={customDomain}
                    placeholder="mydomain.dev"
                    onChange={(e) => setCustomDomain(e.target.value)}
                  />
                </label>
              )}
              <div style={{ gridColumn: '1 / -1' }}>
                <Actions>
                  <button
                    type="submit"
                    className="lantern-btn primary small"
                    disabled={savingSetup}
                  >
                    <Laptop size={14} aria-hidden="true" />
                    {savingSetup
                      ? 'Preparing instructions…'
                      : 'Generate setup instructions'}
                  </button>
                </Actions>
              </div>
            </Form>

            {agentPrompt && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.85rem',
                  marginTop: '1rem',
                }}
              >
                <Actions>
                  {invite.domainMode === 'host' && (
                    <a
                      href={bundleUrl}
                      download={bundleFilename}
                      className="lantern-btn primary small"
                    >
                      <Download size={14} aria-hidden="true" />
                      Download join bundle ({bundleFilename})
                    </a>
                  )}
                  <button
                    type="button"
                    className="lantern-btn small"
                    onClick={() => void copyText('agent-prompt', agentPrompt)}
                  >
                    {copiedKey === 'agent-prompt' ? (
                      <>
                        <Check size={14} aria-hidden="true" />
                        Copied agent prompt
                      </>
                    ) : (
                      <>
                        <Copy size={14} aria-hidden="true" />
                        Copy prompt for your agent
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    className="lantern-btn small"
                    onClick={() => void copyText('manual-cmd', manualCommand)}
                  >
                    {copiedKey === 'manual-cmd' ? (
                      <>
                        <Check size={14} aria-hidden="true" />
                        Copied CLI command
                      </>
                    ) : (
                      <>
                        <Copy size={14} aria-hidden="true" />
                        Copy 1-line script fallback
                      </>
                    )}
                  </button>
                </Actions>

                <pre
                  style={{
                    margin: 0,
                    padding: '0.85rem',
                    borderRadius: '8px',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--ink-2)',
                    color: 'var(--paper)',
                    fontSize: '0.82rem',
                    lineHeight: 1.45,
                    whiteSpace: 'pre-wrap',
                    overflowX: 'auto',
                  }}
                >
                  {agentPrompt}
                </pre>

                <Form onSubmit={(e) => void handleEnroll(e)}>
                  <label style={{ gridColumn: '1 / -1' }}>
                    <span>
                      Step 2 — Paste the <code>aico-peer:…</code> pairing string
                      from your agent
                    </span>
                    <input
                      type="text"
                      value={pairingString}
                      placeholder="aico-peer:eyJuYW1lIjoiY29sbGFiLW5hdGUtbWJwIi..."
                      onChange={(e) => setPairingString(e.target.value)}
                    />
                  </label>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <Actions>
                      <button
                        type="submit"
                        className="lantern-btn primary small"
                        disabled={enrolling || !pairingString.trim()}
                      >
                        {enrolling
                          ? 'Submitting…'
                          : 'Submit peer key for approval'}
                      </button>
                    </Actions>
                  </div>
                </Form>
              </div>
            )}
          </section>
        )}
    </div>
  )
}

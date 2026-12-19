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
import { setupAssistHref } from './setup-assist/protocol'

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
      setDeviceSlug(res.invite.enrolledDevice ?? res.invite.deviceSlug ?? '')
      setDetail((prev) => (prev ? { ...prev, invite: res.invite } : prev))
      setMessage('Setup instructions are ready.')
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
  const assignedDevice =
    invite.enrolledDevice ??
    (invite.domainMode === 'host' ? invite.deviceSlug : null)
  const canPair =
    invite.domainMode === 'custom' &&
    hub.name.startsWith('collab-') &&
    hub.publicKey &&
    hub.fleetHostname
  const grants = invite.permissions
  const hasHost = grants.hosts === 'all' || Boolean(grants.hosts?.length)
  const sharing = projects.map(
    (p) =>
      grants.yourSessionsByProject?.[p.id.toLowerCase()] ??
      grants.yourSessions ??
      'hidden',
  )
  const access =
    !hasHost || !sharing.some((v) => v !== 'hidden')
      ? 'No sessions shared with you yet.'
      : grants.interactiveTerminals && sharing.includes('join')
        ? 'You can type in sessions shared for input'
        : 'You can watch shared sessions'

  return (
    <div className={kit.page}>
      <SectionHead
        title={`Welcome, ${invite.name}`}
        sub={
          invite.status === 'revoked'
            ? `Setup link canceled on ${hub.name} (${invite.email})`
            : `${hub.url} is your shared workspace (${invite.email})`
        }
      >
        {invite.status !== 'revoked' && (
          <>
            {hasHost && sharing.some((v) => v !== 'hidden') && (
              <a href="/" className="lantern-btn primary small">
                Open sessions
              </a>
            )}
            {grants.viewChanges && (
              <a href="/changes" className="lantern-btn primary small">
                <ExternalLink size={14} aria-hidden="true" />
                Open Changes
              </a>
            )}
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
          This setup link was canceled. Ask the owner about browser access.
        </Notice>
      ) : invite.expired ? (
        <Notice failed>
          This link has expired. Ask the owner for a new link to connect a
          computer.
        </Notice>
      ) : null}

      {invite.status !== 'revoked' && (
        <Group title="Shared projects">
          <Quiet>
            Use Aico in this browser on your computer or phone. No installation
            or coding agent needed.
          </Quiet>
          <Row
            name={
              projects.length
                ? projects.map((p) => p.name).join(', ')
                : 'Waiting for project access'
            }
            meta={
              grants.projects === 'all'
                ? 'All current and future projects on this hub'
                : undefined
            }
          />
          <Row name="Session access" meta={access} />
          <Row
            name="Other access"
            meta={[
              grants.viewChanges &&
                (grants.reviewChanges
                  ? 'View and review changes'
                  : 'View changes'),
              grants.managePreviews ? 'Manage previews' : 'View previews',
              grants.linkPeerHub ? 'Connect a computer' : 'Browser only',
            ]
              .filter(Boolean)
              .join(' · ')}
          />
          {!invite.expired && projects.length > 0 && (
            <Row
              name="Mac setup assistance"
              meta={projects.map((project) => (
                <a
                  key={project.id}
                  href={setupAssistHref(project.id, invite.id)}
                  className="lantern-btn small"
                >
                  {project.name} setup
                </a>
              ))}
            />
          )}
        </Group>
      )}

      {invite.status === 'paired' ? (
        <Notice>
          Your peer hub (<code>collab-{invite.enrolledDevice}</code>) is paired
          with {hub.name}. Pairing doesn’t give the other hub remote control.
          You manage session access in your own Aico.
        </Notice>
      ) : invite.status === 'enrolled' ? (
        <Notice>
          Pairing key submitted (fingerprint{' '}
          <code>{invite.enrolledCode ?? 'unavailable'}</code>). Waiting for the
          owner to approve this computer.
        </Notice>
      ) : null}

      {invite.permissions.linkPeerHub &&
        invite.status !== 'revoked' &&
        !invite.expired && (
          <details className={kit.group}>
            <summary>Connect my computer</summary>
            <Quiet>
              Optional. Run your own sessions and previews in Linux. Syncing
              records and Team messages keeps session access separate. For a new
              Mac VM, start in an Aico checkout on the Mac. The setup script
              copies the files into Ubuntu.
            </Quiet>
            <Form
              onChange={() => {
                setAgentPrompt(null)
                setMessage('')
              }}
              onSubmit={(e) => void handleGenerate(e)}
            >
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
                  value={
                    assignedDevice ? `collab-${assignedDevice}` : deviceSlug
                  }
                  readOnly={Boolean(assignedDevice)}
                  placeholder="nate-mbp"
                  onChange={(e) => setDeviceSlug(e.target.value)}
                />
              </label>
              <label>
                <span>Where to open Aico</span>
                <select
                  value={domainMode}
                  onChange={(e) =>
                    setDomainMode(e.target.value as 'host' | 'custom')
                  }
                >
                  <option value="host">Shared workspace ({hub.url})</option>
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
                {invite.domainMode === 'host' && (
                  <Quiet>
                    This bundle installs Aico locally. Use Setup Assist to
                    connect your VM, then choose it under Runs on in the shared
                    workspace.
                  </Quiet>
                )}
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
                  {invite.domainMode === 'host' && manualCommand && (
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
                          Copy setup command
                        </>
                      )}
                    </button>
                  )}
                </Actions>

                <pre
                  style={{
                    margin: 0,
                    padding: '0.85rem',
                    borderRadius: '8px',
                    border: '1px solid var(--frame-edge)',
                    backgroundColor: 'var(--ink)',
                    color: 'var(--bone)',
                    fontSize: '0.82rem',
                    lineHeight: 1.45,
                    whiteSpace: 'pre-wrap',
                    overflowX: 'auto',
                  }}
                >
                  {agentPrompt}
                </pre>

                {canPair ? (
                  <Form onSubmit={(e) => void handleEnroll(e)}>
                    <label style={{ gridColumn: '1 / -1' }}>
                      <span>
                        Paste the <code>aico-peer:…</code> pairing string from
                        the setup script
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
                ) : invite.domainMode === 'custom' ? (
                  <Quiet>
                    This computer runs Aico locally. Keep using the shared
                    workspace in your browser. Pairing is unavailable on this
                    hub.
                  </Quiet>
                ) : null}
              </div>
            )}
          </details>
        )}
    </div>
  )
}

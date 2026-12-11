'use client'

import { ArrowUp } from 'lucide-react'
import type {
  CatalogModelItem,
  ProviderToolUpdateStatus,
} from '@/lib/api/provider-updates'
import type {
  LoginCredential,
  LoginState,
  ToolActionOptions,
  ToolActions,
  ToolLogin,
} from '@/lib/hooks/use-host-admin'
import styles from './ProviderSignIn.module.css'
import { type ActiveSignIn, ActiveSignInBox } from './ProviderSignInFlow'
import type { Chip } from './settings/kit'

const TOOL_NAMES: Readonly<Record<string, string>> = {
  agy: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
}

export const PI_PROVIDER_LABELS: Readonly<Record<string, string>> = {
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

const PROVIDER_STATE_LABELS: Record<LoginState, string> = {
  signed_in: 'Signed in',
  needs_sign_in: 'Needs sign-in',
  expired: 'Expired',
  not_installed: 'Not installed',
  unknown: 'Unknown',
}

export function providerDisplayName(slug: string): string {
  return TOOL_NAMES[slug] ?? slug
}

function credentialDisplayName(cred: LoginCredential): string {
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

export interface PendingSignOut {
  tool: string
  provider?: string
  label: string
  sessionSignOut: boolean
}

export interface ProviderToolCardProps {
  tool: ToolLogin
  actions?: ToolActions
  selectedHost: string
  hostLabel: string
  busyKey: string | null
  piChoice: string
  onPiChoiceChange: (value: string) => void
  flowHere: ActiveSignIn | null
  versionStatus?: ProviderToolUpdateStatus
  toolModels: readonly CatalogModelItem[]
  isUpdating: boolean
  onStartSignIn: (
    tool: string,
    options?: ToolActionOptions,
    label?: string,
  ) => void
  onRequestSignOut: (pending: PendingSignOut) => void
  onRequestUpdate: (host: string, tool: string) => void
  onFlowFinished: (label: string) => void
  onFlowDismiss: () => void
}

export function ProviderToolCard({
  tool,
  actions,
  selectedHost,
  hostLabel,
  busyKey,
  piChoice,
  onPiChoiceChange,
  flowHere,
  versionStatus,
  toolModels,
  isUpdating,
  onStartSignIn,
  onRequestSignOut,
  onRequestUpdate,
  onFlowFinished,
  onFlowDismiss,
}: ProviderToolCardProps) {
  const name = providerDisplayName(tool.tool)
  const chip = chipForTool(tool)
  const isPi = tool.tool === 'pi'
  const installed = tool.state !== 'not_installed'
  const canSignIn = !!actions?.signIn && installed
  const canSignOut =
    !!actions?.signOut &&
    installed &&
    tool.state !== 'needs_sign_in' &&
    tool.state !== 'not_installed'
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

  const newModelCount = toolModels.filter((m) => m.isNew).length
  const showUpdateBtn =
    Boolean(versionStatus?.behind) && Boolean(versionStatus?.canUpdate)

  return (
    <li className={styles.card} data-testid={`provider-card-${tool.tool}`}>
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
            {versionStatus?.installedVersion && (
              <span
                className={`${styles.versionChip} ${versionStatus.behind ? styles.versionBehind : ''}`}
                data-testid={`provider-version-${tool.tool}`}
                title={
                  versionStatus.behind && versionStatus.latestVersion
                    ? `Installed ${versionStatus.installedVersion} · latest ${versionStatus.latestVersion}`
                    : `Installed ${versionStatus.installedVersion}`
                }
              >
                {versionStatus.behind && versionStatus.latestVersion
                  ? `${versionStatus.installedVersion} → ${versionStatus.latestVersion}`
                  : `v${versionStatus.installedVersion}`}
              </span>
            )}
            {toolModels.length > 0 && (
              <span
                className={styles.modelsBadge}
                data-testid={`provider-models-${tool.tool}`}
                title={toolModels.map((m) => m.name).join(', ')}
              >
                <span>
                  {toolModels.length}{' '}
                  {toolModels.length === 1 ? 'model' : 'models'}
                </span>
                {newModelCount > 0 && (
                  <span
                    className={styles.newBadge}
                    data-testid={`provider-models-new-${tool.tool}`}
                  >
                    +{newModelCount} new
                  </span>
                )}
              </span>
            )}
          </div>
          <span className={styles.cardMeta}>{summaryParts.join(' · ')}</span>
        </div>

        <div className={styles.cardActions}>
          {showUpdateBtn && versionStatus && (
            <button
              type="button"
              className="lantern-btn small primary"
              disabled={isUpdating}
              data-testid={`provider-update-${tool.tool}`}
              aria-label={`Update ${name} on ${hostLabel}`}
              onClick={() => onRequestUpdate(versionStatus.host, tool.tool)}
            >
              <ArrowUp size={13} aria-hidden="true" />
              {isUpdating ? 'Updating…' : 'Update'}
            </button>
          )}

          {isPi && canSignIn && !piHasUltra && (
            <button
              type="button"
              className="lantern-btn small primary"
              disabled={busyKey !== null}
              aria-label={`Connect Google AI Ultra in Pi on ${hostLabel}`}
              onClick={() =>
                onStartSignIn(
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
                tool.state === 'needs_sign_in' || tool.state === 'expired'
                  ? 'lantern-btn small primary'
                  : 'lantern-btn small'
              }
              disabled={busyKey !== null}
              aria-label={`Sign in to ${name} on ${hostLabel}`}
              onClick={() =>
                onStartSignIn(
                  tool.tool,
                  isRemoteClaudeGrant ? { mode: 'interactive' } : undefined,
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
              aria-label={`Send saved Claude Code login to ${hostLabel}`}
              onClick={() => onStartSignIn('claude-code')}
            >
              Send saved Claude Code login to {hostLabel}
            </button>
          )}

          {canSignOut && !isPi && (
            <button
              type="button"
              className="lantern-btn small"
              disabled={busyKey !== null}
              aria-label={`Sign out of ${name} on ${hostLabel}`}
              onClick={() =>
                onRequestSignOut({
                  tool: tool.tool,
                  label: name,
                  sessionSignOut: actions?.signOut === 'session',
                })
              }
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
                const fromSecrets = cred.source === 'Aico secrets folder'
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
                            onStartSignIn(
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
                          onClick={() =>
                            onRequestSignOut({
                              tool: 'pi',
                              provider: cred.name,
                              label: `${credLabel} in Pi`,
                              sessionSignOut: false,
                            })
                          }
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
                onChange={(e) => onPiChoiceChange(e.target.value)}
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
                  onStartSignIn(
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
                onClick={() => onStartSignIn('pi')}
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
          <span className={styles.profilesLabel}>Account profiles</span>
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
                    aria-label={`Sign in as ${profile.label}`}
                    onClick={() =>
                      onStartSignIn(
                        tool.tool,
                        { accountId: profile.id },
                        `${name} (${profile.label})`,
                      )
                    }
                  >
                    Sign in as {profile.label}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {flowHere && (
        <ActiveSignInBox
          flow={flowHere}
          hostLabel={hostLabel}
          onFinished={() => onFlowFinished(flowHere.label)}
          onDismiss={onFlowDismiss}
        />
      )}
    </li>
  )
}

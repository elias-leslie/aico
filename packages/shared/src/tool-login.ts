/** Sessions without a work role use this role when asking for saved logins. */
export const DEFAULT_LOGIN_ROLE = 'agent'

/** A tool's sign-in state on a host. `unknown` is never "signed out". */
export type ToolLoginState = 'signed_in' | 'needs_sign_in' | 'expired' | 'not_installed' | 'unknown'

/** One underlying credential or provider login inside a tool (e.g., Pi's `google-ai-ultra`, `openai`). */
export interface ToolLoginCredential {
  name: string
  /** Plain display label for the provider or credential (e.g. "Google AI Ultra"). */
  label?: string
  rotates: boolean
  state: ToolLoginState
  /** `Aico secrets folder` (served at launch) or `host:<path>` (a login on the host's disk). */
  source: string
  detail?: string
  expires_at?: string | null
  kind?: 'oauth' | 'api_key'
}

/** Non-secret multi-account profile metadata from `~/.config/aico/accounts.json`. */
export interface ToolAccountProfile {
  id: string
  provider: string
  label: string
  ownerEmail?: string
  projects?: string[]
  isDefault?: boolean
  shadowHome?: boolean
}

/** Reported sign-in status for one coding tool on a host. */
export interface ToolLoginStatus {
  tool: string
  state: ToolLoginState
  source: string
  /** Signed-in account summary (email, plan, or method — never a token/secret). */
  account?: string | null
  /** Extra non-secret detail (plan tier, reason not installed, etc.). */
  detail?: string | null
  credentials: ToolLoginCredential[]
  /** Configured multi-account profiles for this tool on the host (metadata only). */
  profiles?: ToolAccountProfile[]
}

/** How one tool signs in and out on a host. `signIn` and a `session` sign-out are shell
 * lines typed into a new session there; `command` runs over ssh. The tool adapters
 * (session-engine) declare one per tool; the fleet hub reads them. */
export interface ToolLogin {
  signIn: string | null
  signOut:
    | { kind: 'revoke' }
    | { kind: 'command'; line: string }
    | { kind: 'session'; line: string }
    | null
  /** A served tool: sign-in grants it to the host first (push needs the grant). */
  grant?: boolean
  /** The tool's command and its own login file (home-relative), for a host
   * without a sign-in service: Aico checks the file is there instead. */
  local?: { bin: string; authFile: string }
  /** The sign-in screen prints a URL to open in a browser: its host (or comma-separated
   * hosts for multi-provider tools like Pi). Aico then shows the URL as one clean link
   * (session-engine lifecycle/tui/sign-in-link.ts). */
  signInLink?: {
    host: string
    /** True when remote/headless sign-in may require pasting a code or localhost redirect URL back. */
    acceptsCallback?: boolean
  }
}

/** Human-friendly display labels for Pi's built-in provider IDs. */
export const PI_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  'google-ai-ultra': 'Google AI Ultra',
  openai: 'OpenAI (ChatGPT)',
  'openai-codex': 'OpenAI Codex',
  anthropic: 'Anthropic (Claude)',
  'github-copilot': 'GitHub Copilot',
  google: 'Google (API key)',
  'google-vertex': 'Google Vertex AI',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax CN',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  'kimi-coding': 'Kimi Code',
  meta: 'Meta Muse',
  xai: 'xAI (Grok)',
  zai: 'Z.AI GLM',
  'zai-coding-cn': 'Z.AI GLM CN',
}

/** Plain display label for a Pi provider ID, preserving unknown IDs cleanly. */
export function piProviderLabel(id: string): string {
  return PI_PROVIDER_LABELS[id] ?? id
}

/** The title of a sign-in session opened for `<tool>` (hub/host-admin.ts). */
export const SIGN_IN_TITLE = 'Sign in: '

/** The tool a sign-in session title names, else null. */
export function signInToolOf(title: string | null | undefined): string | null {
  return title?.startsWith(SIGN_IN_TITLE) ? title.slice(SIGN_IN_TITLE.length) : null
}

const EDGE = /^[\s─-▟]+|[\s─-▟]+$/g
const TRAILING_PUNCT = /[.,)>]+$/
const CODE_CUE = /\b(?:one[- ]time|device|verification|user|enter(?: this)?|paste)?\s*code\b/i
const DEVICE_CODE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/g

function allowedHosts(host: string | readonly string[]): Set<string> {
  const parts = typeof host === 'string' ? host.split(',') : host
  return new Set(parts.map((item) => item.trim().toLowerCase()).filter(Boolean))
}

/** The last URL on `screen` (visible pane text) whose host matches `host`
 * (a single hostname, comma-separated hostnames, or an array), joined across
 * wrapped lines; null when there is none. */
export function extractSignInLink(screen: string, host: string | readonly string[]): string | null {
  const hosts = allowedHosts(host)
  if (hosts.size === 0) return null
  const lines = screen.split('\n').map((line) => line.replace(EDGE, ''))
  let found: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i]?.match(/https:\/\/\S+/)
    if (!start) continue
    let url = start[0]
    let width = 0
    if (start.index !== undefined && start.index + url.length === (lines[i]?.length ?? 0)) {
      for (let j = i + 1; j < lines.length; j++) {
        const piece = lines[j] ?? ''
        if (!piece || /\s/.test(piece)) break
        url += piece
        if (piece.length < width) break
        width = piece.length
      }
    }
    const cleaned = url.replace(TRAILING_PUNCT, '')
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol === 'https:' && hosts.has(parsed.hostname.toLowerCase())) found = cleaned
    } catch {
      // Not a URL.
    }
  }
  return found
}

/** A one-time device verification code printed on `screen` (e.g. `codex login --device-auth`
 * or GitHub Copilot / xAI device flows), only when near a device-code prompt cue. */
export function extractDeviceCode(screen: string): string | null {
  const lines = screen.split('\n').map((line) => line.replace(EDGE, ''))
  let found: string | null = null
  for (let i = 0; i < lines.length; i++) {
    if (!CODE_CUE.test(lines[i] ?? '')) continue
    for (let j = i; j < Math.min(lines.length, i + 4); j++) {
      const candidateLine = lines[j] ?? ''
      if (/https?:\/\//i.test(candidateLine)) continue
      for (const match of candidateLine.matchAll(DEVICE_CODE)) {
        const code = match[1]
        if (code && /[A-Z]/.test(code) && /[0-9A-Z]/.test(code)) found = code
      }
    }
  }
  return found
}

// Zero-secret provider sign-in probing for coding agent tools (`agy`, `claude-code`,
// `codex`, `pi`), used both locally (by `tether fleet login-status` and web-server's
// local host routes) and over the fleet exec channel for remote VMs.
//
// Security invariant: never read, log, print, or return any token, API key, refresh
// token, or private JWK material. Only structural presence, expiry timestamps, and
// non-secret account/plan metadata (email, plan tier, provider IDs) leave this module.

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  piProviderLabel,
  type ToolAccountProfile,
  type ToolLogin,
  type ToolLoginCredential,
  type ToolLoginState,
  type ToolLoginStatus,
} from '@aico/shared/tool-login'
import { machineName } from '../identity'
import { loadToolSecrets, secretsDir } from '../secrets'

export interface ProbeRunResult {
  code: number | null
  stdout: string
  output: string
}
export type ProbeRunner = (argv: string[], timeoutMs: number) => Promise<ProbeRunResult>

export const PROVIDER_PROBE_VERSION = 2

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const CLI_PROBE_TIMEOUT_MS = 4_000

/** Canonical display order for coding tools in provider login lists. */
const PROVIDER_TOOL_ORDER = ['agy', 'claude-code', 'codex', 'pi'] as const

/** Preferred sort order for Pi's multi-provider credentials. */
const PI_PROVIDER_ORDER = [
  'google-ai-ultra',
  'openai',
  'openai-codex',
  'anthropic',
  'github-copilot',
  'opencode-go',
  'minimax',
  'openrouter',
]

/** Default `ToolLogin` definitions matching the session-engine adapters.
 * Used when a caller (such as web-server's local host route) does not carry a
 * Tether `HubTools` handle. */
export const DEFAULT_PROVIDER_LOGINS: Readonly<Record<string, ToolLogin>> = {
  agy: {
    signIn: 'agy login --no-browser',
    signOut: { kind: 'command', line: 'agy logout' },
    local: { bin: 'agy', authFile: '.gemini/antigravity-cli/antigravity-oauth-token' },
    signInLink: { host: 'accounts.google.com', acceptsCallback: true },
  },
  'claude-code': {
    signIn: 'claude auth login',
    signOut: { kind: 'revoke' },
    grant: true,
    local: { bin: 'claude', authFile: '.claude/.credentials.json' },
    signInLink: { host: 'claude.ai', acceptsCallback: true },
  },
  codex: {
    signIn: 'codex login --device-auth',
    signOut: { kind: 'command', line: 'codex logout' },
    local: { bin: 'codex', authFile: '.codex/auth.json' },
    signInLink: { host: 'auth.openai.com', acceptsCallback: false },
  },
  pi: {
    signIn: "echo 'In pi, type /login (or /login google-ai-ultra) and pick a provider.'; pi",
    signOut: { kind: 'session', line: "echo 'In pi, type /logout.'; pi" },
    local: { bin: 'pi', authFile: '.pi/agent/auth.json' },
    signInLink: {
      host: 'accounts.google.com,auth.openai.com,claude.ai,github.com,openrouter.ai,auth.kimi.com,auth.meta.com,auth.x.ai',
      acceptsCallback: true,
    },
  },
}

const PROVIDER_CONFIG_ENV: Readonly<Record<string, string>> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  agy: 'ANTIGRAVITY_DATA_DIR',
  antigravity: 'ANTIGRAVITY_DATA_DIR',
  pi: 'PI_CODING_AGENT_DIR',
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function normalizeToolId(provider: string): string {
  const clean = provider.trim().toLowerCase()
  if (clean === 'claude' || clean === 'claude-code') return 'claude-code'
  if (clean === 'antigravity' || clean === 'agy') return 'agy'
  return clean
}

function normalizeExpiryMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : null
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return isAbsolute(path) ? path : resolve(home, path)
}

function fileNonEmpty(path: string): boolean {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Locate an installed CLI binary across `PATH` plus common standalone install locations. */
function findToolBinary(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME || homedir(),
): string | null {
  const pathDirs = (env.PATH ?? '').split(':').filter(Boolean)
  const extraDirs = [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'bin'),
    join(home, '.codex', 'bin'),
    join(home, '.pi', 'agent', 'bin'),
  ]
  const seen = new Set<string>()
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, bin)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

interface PiAuthSummaryRow {
  name: string
  type: 'oauth' | 'api_key' | 'unknown'
  expiresMs: number | null
  hasCred: boolean
  hasRefresh: boolean
  hasDpop: boolean
  email?: string
}

function piCredentialFromSummary(
  row: PiAuthSummaryRow,
  source: string,
  now: number,
): ToolLoginCredential {
  const isOAuth = row.type === 'oauth'
  const isUltra = row.name === 'google-ai-ultra'
  const expired = row.expiresMs !== null && row.expiresMs <= now && (!isOAuth || !row.hasRefresh)
  let state: ToolLoginState = 'needs_sign_in'
  if (row.hasCred && (!isUltra || !isOAuth || row.hasDpop)) {
    state = expired ? 'expired' : 'signed_in'
  }
  const detailParts: string[] = []
  if (row.email) detailParts.push(row.email)
  if (isUltra) detailParts.push('Google AI Ultra 3rd-party harness pilot')
  else if (row.type === 'oauth') detailParts.push('OAuth')
  else if (row.type === 'api_key') detailParts.push('API key')
  if (state === 'expired') detailParts.push('token expired')
  else if (isUltra && isOAuth && !row.hasDpop) detailParts.push('incomplete sign-in')

  return {
    name: row.name,
    label: piProviderLabel(row.name),
    rotates: isOAuth,
    state,
    source,
    ...(row.type === 'oauth' || row.type === 'api_key' ? { kind: row.type } : {}),
    ...(detailParts.length ? { detail: detailParts.join(' · ') } : {}),
    ...(row.expiresMs !== null ? { expires_at: new Date(row.expiresMs).toISOString() } : {}),
  }
}

function sortPiCredentials(creds: ToolLoginCredential[]): ToolLoginCredential[] {
  const rank = (name: string) => {
    const idx = PI_PROVIDER_ORDER.indexOf(name)
    return idx === -1 ? PI_PROVIDER_ORDER.length : idx
  }
  return [...creds].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

/** Parse Pi's `~/.pi/agent/auth.json` into zero-secret credential status rows.
 * Never copies or emits token/key strings. */
export function parsePiAuthFile(
  raw: string,
  source: string,
  now = Date.now(),
): ToolLoginCredential[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const obj = record(parsed)
  if (!obj) return []
  const rows: ToolLoginCredential[] = []
  for (const [name, entry] of Object.entries(obj)) {
    const item = record(entry)
    if (!item) continue
    const rawType = typeof item.type === 'string' ? item.type : ''
    const type: PiAuthSummaryRow['type'] =
      rawType === 'oauth' ? 'oauth' : rawType === 'api_key' ? 'api_key' : 'unknown'
    const hasAccess = typeof item.access === 'string' && item.access.trim().length > 0
    const hasRefresh = typeof item.refresh === 'string' && item.refresh.trim().length > 0
    const hasKey = typeof item.key === 'string' && item.key.trim().length > 0
    const dpop = record(item.dpopKey)
    const hasDpop =
      !!dpop &&
      typeof dpop.kty === 'string' &&
      typeof dpop.crv === 'string' &&
      typeof dpop.x === 'string' &&
      typeof dpop.y === 'string'
    const email =
      typeof item.email === 'string' && item.email.includes('@') ? item.email.trim() : undefined
    rows.push(
      piCredentialFromSummary(
        {
          name,
          type,
          expiresMs: normalizeExpiryMs(item.expires),
          hasCred: hasAccess || hasRefresh || hasKey,
          hasRefresh,
          hasDpop,
          email,
        },
        source,
        now,
      ),
    )
  }
  return sortPiCredentials(rows)
}

/** Read non-secret multi-account profile summaries from `~/.config/aico/accounts.json`,
 * grouped by canonical Aico tool slug (`claude-code`, `codex`, `agy`, `pi`). */
export function readAccountProfiles(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME || homedir(),
): Record<string, ToolAccountProfile[]> {
  const path = env.AICO_ACCOUNTS_CONFIG?.trim()
    ? resolve(env.AICO_ACCOUNTS_CONFIG.trim())
    : join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'aico', 'accounts.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const obj = record(parsed)
  if (!obj || !Array.isArray(obj.accounts)) return {}
  const grouped: Record<string, ToolAccountProfile[]> = {}
  for (const row of obj.accounts) {
    const entry = record(row)
    if (!entry) continue
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : ''
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    if (!ACCOUNT_ID.test(id) || !provider || !label) continue
    const tool = normalizeToolId(provider)
    const profile: ToolAccountProfile = {
      id,
      provider,
      label,
      ...(typeof entry.ownerEmail === 'string' && entry.ownerEmail.includes('@')
        ? { ownerEmail: entry.ownerEmail.trim().toLowerCase() }
        : {}),
      ...(Array.isArray(entry.projects)
        ? {
            projects: entry.projects.filter(
              (p): p is string => typeof p === 'string' && p.length > 0,
            ),
          }
        : {}),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      ...(typeof entry.shadowHome === 'string' && entry.shadowHome.trim()
        ? { shadowHome: true }
        : {}),
    }
    const list = grouped[tool] ?? []
    list.push(profile)
    grouped[tool] = list
  }
  return grouped
}

/** Resolve the non-secret config-dir environment assignment for a configured account profile,
 * so signing in targets that profile's isolated config directory. */
export function resolveProfileSignInEnv(
  tool: string,
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME || homedir(),
): Record<string, string> | null {
  if (!ACCOUNT_ID.test(accountId)) return null
  const path = env.AICO_ACCOUNTS_CONFIG?.trim()
    ? resolve(env.AICO_ACCOUNTS_CONFIG.trim())
    : join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'aico', 'accounts.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  const obj = record(parsed)
  if (!obj || !Array.isArray(obj.accounts)) return null
  const wantTool = normalizeToolId(tool)
  for (const row of obj.accounts) {
    const entry = record(row)
    if (!entry) continue
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : ''
    if (id !== accountId || normalizeToolId(provider) !== wantTool) continue
    const envVar = PROVIDER_CONFIG_ENV[provider] ?? PROVIDER_CONFIG_ENV[wantTool]
    const dir =
      wantTool === 'codex' && typeof entry.shadowHome === 'string' && entry.shadowHome.trim()
        ? entry.shadowHome.trim()
        : typeof entry.configDir === 'string' && entry.configDir.trim()
          ? entry.configDir.trim()
          : null
    if (!envVar || !dir) return {}
    return { [envVar]: expandHome(dir, home) }
  }
  return null
}

/** Build the shell command to sign into a tool, supporting optional Pi provider IDs
 * (e.g. `google-ai-ultra` -> `pi auth login 'google-ai-ultra' --no-browser`) and
 * optional config-dir env prefixes for multi-account profiles. */
export function buildSignInCommand(
  tool: string,
  login: ToolLogin,
  options: { provider?: string; envPrefix?: Record<string, string> } = {},
): string | null {
  let line = login.signIn
  if (tool === 'pi' && options.provider) {
    if (!PROVIDER_ID.test(options.provider)) return null
    line = `pi auth login ${shellQuote(options.provider)} --no-browser`
  }
  if (!line) return null
  const exports = Object.entries(options.envPrefix ?? {})
    .filter(([k]) => /^[A-Z][A-Z0-9_]{0,63}$/.test(k))
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
  return exports.length ? `export ${exports.join(' ')}; ${line}` : line
}

/** Build the sign-out action for a tool, supporting Pi per-provider CLI logout and
 * local CLI logout (e.g. `claude auth logout` on this machine). */
export function buildSignOutAction(
  tool: string,
  login: ToolLogin,
  options: { provider?: string; local?: boolean } = {},
): ToolLogin['signOut'] {
  if (tool === 'pi' && options.provider) {
    if (!PROVIDER_ID.test(options.provider)) return null
    return { kind: 'command', line: `pi auth logout ${shellQuote(options.provider)}` }
  }
  if (options.local && tool === 'claude-code') {
    return { kind: 'command', line: 'claude auth logout' }
  }
  return login.signOut
}

function parseAgyStatus(stdout: string): { account: string | null; detail: string | null } | null {
  const line = stdout.trim().split('\n')[0]?.trim() ?? ''
  const match = /^Signed in as ([^\s(]+)(?:\s*\(([^)]+)\))?\.?$/i.exec(line)
  if (!match) return null
  return { account: match[1] ?? null, detail: match[2]?.trim() ?? null }
}

function parseClaudeStatus(
  stdout: string,
  now: number,
): {
  state: ToolLoginState
  account: string | null
  detail: string | null
  expiresAt: string | null
} | null {
  const start = stdout.indexOf('{')
  if (start < 0) return null
  let raw: unknown
  try {
    raw = JSON.parse(stdout.slice(start))
  } catch {
    return null
  }
  const obj = record(raw)
  if (!obj || typeof obj.loggedIn !== 'boolean') return null
  const email = typeof obj.email === 'string' && obj.email.includes('@') ? obj.email.trim() : null
  const rawAuthMethod =
    typeof obj.authMethod === 'string' && obj.authMethod.trim() ? obj.authMethod.trim() : null
  const authMethod = rawAuthMethod && rawAuthMethod.toLowerCase() !== 'none' ? rawAuthMethod : null
  const plan =
    typeof obj.subscriptionType === 'string' && obj.subscriptionType.trim()
      ? obj.subscriptionType.trim()
      : typeof obj.planTier === 'string' && obj.planTier.trim()
        ? obj.planTier.trim()
        : authMethod
  const expiresMs = normalizeExpiryMs(obj.loginExpiresAt)
  const expiresAt = expiresMs !== null ? new Date(expiresMs).toISOString() : null
  if (obj.loggedIn) {
    return { state: 'signed_in', account: email, detail: plan, expiresAt }
  }
  const expired = obj.storedClaudeAiLogin === true && expiresMs !== null && expiresMs <= now
  return {
    state: expired ? 'expired' : 'needs_sign_in',
    account: email,
    detail: expired ? 'login expired' : plan,
    expiresAt,
  }
}

function parseCodexStatus(
  stdout: string,
): { account: string | null; detail: string | null } | null {
  const line = stdout.trim().split('\n')[0]?.trim() ?? ''
  const match = /^Logged in using (.+)$/i.exec(line)
  if (!match) return null
  return { account: match[1]?.trim() ?? null, detail: null }
}

function formatActions(
  logins: Record<string, ToolLogin>,
  local = false,
): Record<string, { signIn: boolean; signOut: string | null }> {
  return Object.fromEntries(
    Object.entries(logins).map(([tool, login]) => {
      const signOut = buildSignOutAction(tool, login, { local })
      return [tool, { signIn: !!login.signIn, signOut: signOut?.kind ?? null }]
    }),
  )
}

function sortTools(tools: ToolLoginStatus[]): ToolLoginStatus[] {
  const rank = (tool: string) => {
    const idx = PROVIDER_TOOL_ORDER.indexOf(tool as (typeof PROVIDER_TOOL_ORDER)[number])
    return idx === -1 ? PROVIDER_TOOL_ORDER.length : idx
  }
  return [...tools].sort((a, b) => rank(a.tool) - rank(b.tool) || a.tool.localeCompare(b.tool))
}

export interface LocalProbeOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  hostName?: string
  logins?: Record<string, ToolLogin>
  run: ProbeRunner
  now?: number
  localActions?: boolean
}

/** Probe all coding tool sign-in states on this machine (zero secrets exposed). */
export async function probeLocalProviders(options: LocalProbeOptions): Promise<{
  host: string
  probeVersion: number
  tools: ToolLoginStatus[]
  checkedAt: number
  actions: Record<string, { signIn: boolean; signOut: string | null }>
}> {
  const env = options.env ?? process.env
  const home = options.home ?? env.HOME ?? homedir()
  const now = options.now ?? Date.now()
  const logins: Record<string, ToolLogin> = {
    ...DEFAULT_PROVIDER_LOGINS,
    ...(options.logins ?? {}),
  }
  const host = options.hostName ?? machineName(hostname())
  const profilesByTool = readAccountProfiles(env, home)

  let secretEntries: ReturnType<typeof loadToolSecrets> = []
  try {
    secretEntries = loadToolSecrets(env)
  } catch {
    secretEntries = []
  }
  const secretRoot = secretsDir(env)

  const toolIds = new Set<string>([
    ...Object.keys(logins).filter((id) => logins[id]?.local || logins[id]?.signIn),
    ...secretEntries.map((entry) => entry.tool),
  ])

  const results = await Promise.all(
    [...toolIds].map(async (tool): Promise<ToolLoginStatus> => {
      const login = logins[tool]
      const toolSecrets = secretEntries.filter((entry) => entry.tool === tool)
      const secretCreds: ToolLoginCredential[] = toolSecrets.map((entry) => ({
        name: entry.name,
        ...(tool === 'pi' ? { label: piProviderLabel(entry.name) } : {}),
        rotates: false,
        state: existsSync(join(secretRoot, entry.file)) ? 'signed_in' : 'needs_sign_in',
        source: 'Aico secrets folder',
      }))
      const profiles = profilesByTool[tool] ?? []
      const local = login?.local
      const binPath = local ? findToolBinary(local.bin, env, home) : null
      const authPath = local ? join(home, local.authFile) : null
      const hasAuthFile = authPath ? fileNonEmpty(authPath) : false

      if (!local) {
        const allReady = secretCreds.length > 0 && secretCreds.every((c) => c.state === 'signed_in')
        return {
          tool,
          state: secretCreds.length === 0 ? 'unknown' : allReady ? 'signed_in' : 'needs_sign_in',
          source: secretCreds.length ? 'Aico secrets folder' : 'not checked',
          credentials: secretCreds,
          ...(profiles.length ? { profiles } : {}),
        }
      }

      if (!binPath && secretCreds.length === 0) {
        return {
          tool,
          state: 'not_installed',
          source: `not installed on ${host}`,
          credentials: [],
          ...(profiles.length ? { profiles } : {}),
        }
      }

      const hostSource = `host:~/${local.authFile}`

      if (tool === 'agy') {
        if (binPath) {
          const check = await options.run([binPath, 'login', '--status'], CLI_PROBE_TIMEOUT_MS)
          if (check.code === 0) {
            const parsed = parseAgyStatus(check.stdout)
            return {
              tool,
              state: 'signed_in',
              source: hostSource,
              account: parsed?.account ?? null,
              detail: parsed?.detail ?? null,
              credentials: [
                {
                  name: 'google-oauth',
                  label: parsed?.account || 'Google OAuth',
                  rotates: true,
                  state: 'signed_in',
                  source: hostSource,
                  kind: 'oauth',
                  ...(parsed?.detail ? { detail: parsed.detail } : {}),
                },
              ],
              ...(profiles.length ? { profiles } : {}),
            }
          }
          if (check.code !== null) {
            return {
              tool,
              state: 'needs_sign_in',
              source: hostSource,
              credentials: [],
              ...(profiles.length ? { profiles } : {}),
            }
          }
        }
        return {
          tool,
          state: hasAuthFile ? 'signed_in' : 'needs_sign_in',
          source: hostSource,
          credentials: [],
          ...(profiles.length ? { profiles } : {}),
        }
      }

      if (tool === 'claude-code') {
        let localState: ToolLoginState = hasAuthFile ? 'signed_in' : 'needs_sign_in'
        let account: string | null = null
        let detail: string | null = null
        let expiresAt: string | null = null
        if (binPath) {
          const check = await options.run(
            [binPath, 'auth', 'status', '--json'],
            CLI_PROBE_TIMEOUT_MS,
          )
          const parsed = parseClaudeStatus(check.stdout, now)
          if (parsed) {
            localState = parsed.state
            account = parsed.account
            detail = parsed.detail
            expiresAt = parsed.expiresAt
          }
        }
        const secretReady =
          secretCreds.length > 0 && secretCreds.every((c) => c.state === 'signed_in')
        const creds: ToolLoginCredential[] = [
          ...secretCreds,
          ...(binPath && (localState === 'signed_in' || localState === 'expired' || !secretReady)
            ? [
                {
                  name: 'claude-account',
                  label: account || 'Claude account',
                  rotates: true,
                  state: localState,
                  source: hostSource,
                  kind: 'oauth' as const,
                  ...(detail ? { detail } : {}),
                  ...(expiresAt ? { expires_at: expiresAt } : {}),
                },
              ]
            : []),
        ]
        const state: ToolLoginState =
          localState === 'signed_in' || secretReady
            ? 'signed_in'
            : localState === 'expired'
              ? 'expired'
              : binPath
                ? 'needs_sign_in'
                : 'not_installed'
        return {
          tool,
          state,
          source:
            localState === 'signed_in'
              ? hostSource
              : secretReady
                ? 'Aico secrets folder'
                : hostSource,
          account,
          detail: localState === 'signed_in' || localState === 'expired' ? detail : null,
          credentials: creds,
          ...(profiles.length ? { profiles } : {}),
        }
      }

      if (tool === 'codex') {
        if (binPath) {
          const check = await options.run([binPath, 'login', 'status'], CLI_PROBE_TIMEOUT_MS)
          if (check.code === 0) {
            const parsed = parseCodexStatus(check.stdout || check.output)
            return {
              tool,
              state: 'signed_in',
              source: hostSource,
              account: parsed?.account ?? null,
              credentials: [
                {
                  name: 'codex-login',
                  label: parsed?.account || 'OpenAI account',
                  rotates: true,
                  state: 'signed_in',
                  source: hostSource,
                  kind: 'oauth',
                },
              ],
              ...(profiles.length ? { profiles } : {}),
            }
          }
          if (check.code !== null) {
            return {
              tool,
              state: 'needs_sign_in',
              source: hostSource,
              credentials: [],
              ...(profiles.length ? { profiles } : {}),
            }
          }
        }
        return {
          tool,
          state: hasAuthFile ? 'signed_in' : 'needs_sign_in',
          source: hostSource,
          credentials: [],
          ...(profiles.length ? { profiles } : {}),
        }
      }

      if (tool === 'pi') {
        let authCreds: ToolLoginCredential[] = []
        if (authPath && hasAuthFile) {
          try {
            authCreds = parsePiAuthFile(readFileSync(authPath, 'utf8'), hostSource, now)
          } catch {
            authCreds = []
          }
        }
        // Merge Aico secrets folder entries without duplicating providers already in auth.json.
        const byName = new Map<string, ToolLoginCredential>()
        for (const cred of secretCreds) byName.set(cred.name, cred)
        for (const cred of authCreds) {
          const prev = byName.get(cred.name)
          if (!prev || cred.state === 'signed_in' || prev.state !== 'signed_in') {
            byName.set(cred.name, cred)
          }
        }
        const credentials = sortPiCredentials([...byName.values()])
        const anySignedIn = credentials.some((c) => c.state === 'signed_in')
        const anyExpired = credentials.some((c) => c.state === 'expired')
        const state: ToolLoginState = anySignedIn
          ? 'signed_in'
          : anyExpired
            ? 'expired'
            : binPath
              ? 'needs_sign_in'
              : 'not_installed'
        return {
          tool,
          state,
          source:
            authCreds.length > 0
              ? hostSource
              : secretCreds.length > 0
                ? 'Aico secrets folder'
                : hostSource,
          credentials,
          ...(profiles.length ? { profiles } : {}),
        }
      }

      return {
        tool,
        state: hasAuthFile ? 'signed_in' : 'needs_sign_in',
        source: hostSource,
        credentials: secretCreds,
        ...(profiles.length ? { profiles } : {}),
      }
    }),
  )

  return {
    host,
    probeVersion: PROVIDER_PROBE_VERSION,
    tools: sortTools(results),
    checkedAt: now,
    actions: formatActions(logins, options.localActions),
  }
}

/** Remote shell command that checks tool binaries, auth files, and non-secret CLI/Pi metadata
 * in one round trip. Never prints any secret or token value to stdout. */
export function buildRemoteProbeCommand(logins: Record<string, ToolLogin>): string {
  const parts: string[] = [
    'PATH="$HOME/.local/bin:$HOME/.claude/bin:$HOME/.codex/bin:$HOME/.pi/agent/bin:$PATH"',
  ]
  for (const [tool, login] of Object.entries(logins)) {
    if (!login.local) continue
    const { bin, authFile } = login.local
    parts.push(
      `printf '%s %s %s\\n' ${shellQuote(tool)} "$(command -v ${shellQuote(bin)} >/dev/null 2>&1 && echo y || echo n)" "$(test -s "$HOME"/${shellQuote(authFile)} && echo y || echo n)"`,
    )
  }
  // Safe, zero-secret metadata probes (each bounded with `timeout 4` when available).
  parts.push(
    'if command -v agy >/dev/null 2>&1; then _s=$(timeout 4 agy login --status 2>/dev/null || true); [ -n "$_s" ] && printf \'AGY_STATUS %s\\n\' "$(printf %s "$_s" | head -n 1)"; fi',
  )
  parts.push(
    'if command -v codex >/dev/null 2>&1; then _s=$(timeout 4 codex login status 2>/dev/null || true); [ -n "$_s" ] && printf \'CODEX_STATUS %s\\n\' "$(printf %s "$_s" | head -n 1)"; fi',
  )
  // For Pi auth.json, inspect keys + structural fields only (never token/key values!).
  parts.push(
    `if [ -s "$HOME/.pi/agent/auth.json" ] && command -v node >/dev/null 2>&1; then node -e ${shellQuote(
      'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.env.HOME+"/.pi/agent/auth.json","utf8"));const out=[];for(const[k,v]of Object.entries(j||{})){if(!v||typeof v!=="object")continue;const d=v.dpopKey&&typeof v.dpopKey==="object";out.push({name:k,type:v.type==="oauth"||v.type==="api_key"?v.type:"unknown",expires:typeof v.expires==="number"?v.expires:null,hasCred:Boolean(v.access||v.refresh||v.key),hasRefresh:Boolean(v.refresh),hasDpop:Boolean(d&&v.dpopKey.kty&&v.dpopKey.crv&&v.dpopKey.x&&v.dpopKey.y),...(typeof v.email==="string"&&v.email.includes("@")?{email:v.email}:{})});}console.log("PI_AUTH "+JSON.stringify(out));}catch{}',
    )} 2>/dev/null || true; fi`,
  )
  return parts.join('; ')
}

/** Parse stdout from `buildRemoteProbeCommand` (and backwards-compatible `tool y/n y/n` mocks). */
export function parseRemoteProbeOutput(
  host: string,
  stdout: string,
  logins: Record<string, ToolLogin>,
  now = Date.now(),
): ToolLoginStatus[] {
  const seen = new Map<string, { bin: boolean; file: boolean }>()
  let agyStatus: { account: string | null; detail: string | null } | null = null
  let codexStatus: { account: string | null; detail: string | null } | null = null
  let piSummary: PiAuthSummaryRow[] | null = null

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('AGY_STATUS ')) {
      agyStatus = parseAgyStatus(line.slice('AGY_STATUS '.length))
      continue
    }
    if (line.startsWith('CODEX_STATUS ')) {
      codexStatus = parseCodexStatus(line.slice('CODEX_STATUS '.length))
      continue
    }
    if (line.startsWith('PI_AUTH ')) {
      try {
        const parsed = JSON.parse(line.slice('PI_AUTH '.length)) as unknown
        if (Array.isArray(parsed)) {
          piSummary = parsed
            .map((item) => record(item))
            .filter(
              (item): item is Record<string, unknown> => !!item && typeof item.name === 'string',
            )
            .map((item) => ({
              name: String(item.name),
              type:
                item.type === 'oauth' || item.type === 'api_key' ? item.type : ('unknown' as const),
              expiresMs: normalizeExpiryMs(item.expires),
              hasCred: item.hasCred === true,
              hasRefresh: item.hasRefresh === true,
              hasDpop: item.hasDpop === true,
              ...(typeof item.email === 'string' ? { email: item.email } : {}),
            }))
        }
      } catch {
        // Ignore malformed summary line.
      }
      continue
    }
    const [tool, bin, file] = line.split(' ')
    if (tool && (bin === 'y' || bin === 'n') && (file === 'y' || file === 'n')) {
      seen.set(tool, { bin: bin === 'y', file: file === 'y' })
    }
  }

  return sortTools(
    Object.entries(logins)
      .filter(([, login]) => login.local || login.signIn)
      .map(([tool, login]): ToolLoginStatus => {
        const found = seen.get(tool)
        const authFile = login.local?.authFile
        if (!found || !authFile) {
          return { tool, state: 'unknown', source: 'not checked', credentials: [] }
        }
        if (!found.bin) {
          return {
            tool,
            state: 'not_installed',
            source: `not installed on ${host}`,
            credentials: [],
          }
        }
        const hostSource = `host:~/${authFile}`
        if (tool === 'agy' && agyStatus) {
          return {
            tool,
            state: 'signed_in',
            source: hostSource,
            account: agyStatus.account,
            detail: agyStatus.detail,
            credentials: [
              {
                name: 'google-oauth',
                label: agyStatus.account || 'Google OAuth',
                rotates: true,
                state: 'signed_in',
                source: hostSource,
                kind: 'oauth',
                ...(agyStatus.detail ? { detail: agyStatus.detail } : {}),
              },
            ],
          }
        }
        if (tool === 'codex' && codexStatus) {
          return {
            tool,
            state: 'signed_in',
            source: hostSource,
            account: codexStatus.account,
            credentials: [
              {
                name: 'codex-login',
                label: codexStatus.account || 'OpenAI account',
                rotates: true,
                state: 'signed_in',
                source: hostSource,
                kind: 'oauth',
              },
            ],
          }
        }
        if (tool === 'pi' && piSummary) {
          const credentials = sortPiCredentials(
            piSummary.map((row) => piCredentialFromSummary(row, hostSource, now)),
          )
          const anySignedIn = credentials.some((c) => c.state === 'signed_in')
          const anyExpired = credentials.some((c) => c.state === 'expired')
          return {
            tool,
            state: anySignedIn ? 'signed_in' : anyExpired ? 'expired' : 'needs_sign_in',
            source: hostSource,
            credentials,
          }
        }
        return {
          tool,
          state: found.file ? 'signed_in' : 'needs_sign_in',
          source: hostSource,
          credentials: [],
        }
      }),
  )
}

/** Merge legacy `tether fleet login-status` results (which only checked Aico's secrets folder)
 * with remote local probe results so all 4 coding tools + Pi providers always appear. */
export function mergeToolStatuses(
  primary: ToolLoginStatus[],
  probed: ToolLoginStatus[],
): ToolLoginStatus[] {
  const byTool = new Map<string, ToolLoginStatus>()
  for (const item of probed) byTool.set(item.tool, item)
  for (const item of primary) {
    const existing = byTool.get(item.tool)
    if (!existing) {
      byTool.set(item.tool, item)
      continue
    }
    // Merge credentials (e.g. Aico secrets folder + Pi auth.json) without dropping either.
    const credByName = new Map<string, ToolLoginCredential>()
    for (const c of item.credentials ?? []) credByName.set(c.name, c)
    for (const c of existing.credentials ?? []) {
      const prev = credByName.get(c.name)
      if (!prev || c.state === 'signed_in' || prev.state !== 'signed_in') {
        credByName.set(c.name, c)
      }
    }
    const credentials =
      item.tool === 'pi' ? sortPiCredentials([...credByName.values()]) : [...credByName.values()]
    const state: ToolLoginState =
      existing.state === 'signed_in' || item.state === 'signed_in'
        ? 'signed_in'
        : existing.state === 'expired' || item.state === 'expired'
          ? 'expired'
          : existing.state === 'not_installed' && item.source !== 'Aico secrets folder'
            ? 'not_installed'
            : existing.state === 'needs_sign_in' || item.state === 'needs_sign_in'
              ? 'needs_sign_in'
              : existing.state
    byTool.set(item.tool, {
      ...existing,
      state,
      source: existing.state === 'signed_in' ? existing.source : item.source,
      account: existing.account ?? item.account,
      detail: existing.detail ?? item.detail,
      credentials,
      ...(existing.profiles?.length
        ? { profiles: existing.profiles }
        : item.profiles?.length
          ? { profiles: item.profiles }
          : {}),
    })
  }
  return sortTools([...byTool.values()])
}

// Multi-subscription provider & per-project account profiles (`~/.config/aico/accounts.json`).
//
// Non-secret routing/profile metadata lives here; actual API keys/tokens live
// in Aico Logins (referenced via `loginName`). Supports:
// - Claude Code multiple subs (`CLAUDE_CONFIG_DIR`)
// - Codex multiple subs (`CODEX_HOME`, plus shadow-home symlink overlays so
//   Codex accounts can switch mid-thread without losing native session history)
// - Antigravity / Gemini multiple Google accounts (`ANTIGRAVITY_DATA_DIR`, `GEMINI_CLI_HOME`)
// - Per-project GitHub & Cloudflare accounts (`GH_CONFIG_DIR`, `CLOUDFLARE_CONFIG_DIR`, git env)

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export interface ProviderAccount {
  id: string
  provider: string
  label: string
  ownerEmail?: string
  projects?: string[]
  /** Dedicated config directory for this account (e.g. ~/.claude-sub2, ~/.codex-sub2, ~/.config/gh-sys). */
  configDir?: string
  /** Optional Codex shadow-home directory holding its own `auth.json` while sharing `configDir` sessions. */
  shadowHome?: string
  /** Non-secret env overrides (e.g. GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, CLOUDFLARE_ACCOUNT_ID). */
  env?: Record<string, string>
  /** Optional Aico Logins entry name holding this account's secret/API key (never stored here). */
  loginName?: string
  isDefault?: boolean
}

export interface AccountsConfig {
  accounts: ProviderAccount[]
}

const ACCOUNT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const PROVIDER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/

const PROVIDER_CONFIG_ENV: Readonly<Record<string, string>> = {
  claude: 'CLAUDE_CONFIG_DIR',
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  antigravity: 'ANTIGRAVITY_DATA_DIR',
  agy: 'ANTIGRAVITY_DATA_DIR',
  pi: 'PI_CODING_AGENT_DIR',
  gemini: 'GEMINI_CLI_HOME',
  github: 'GH_CONFIG_DIR',
  cloudflare: 'CLOUDFLARE_CONFIG_DIR',
}

/** Shared Codex files symlinked from base CODEX_HOME into a shadow overlay while keeping auth.json private. */
const CODEX_SHARED_ENTRIES = [
  'sessions',
  'history.jsonl',
  'config.toml',
  'instructions.md',
  'skills',
]

export function accountsFile(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.AICO_ACCOUNTS_CONFIG?.trim()) return resolve(env.AICO_ACCOUNTS_CONFIG.trim())
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return join(base, 'aico', 'accounts.json')
}

export function expandPath(path: string, home = homedir()): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return isAbsolute(path) ? path : resolve(home, path)
}

export function loadAccounts(path: string): AccountsConfig {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: [] }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${path} must be a JSON object with an "accounts" array`)
  const rows = (parsed as { accounts?: unknown }).accounts
  if (!Array.isArray(rows)) throw new Error(`${path} must contain an "accounts" array`)

  const seen = new Set<string>()
  const accounts: ProviderAccount[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new Error(`${path}: each account must be an object`)
    const entry = row as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : ''
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    if (!ACCOUNT_ID.test(id)) throw new Error(`${path}: invalid account id "${id}"`)
    if (!PROVIDER_NAME.test(provider)) throw new Error(`${path}: invalid provider "${provider}"`)
    if (!label || label.length > 100) throw new Error(`${path}: account ${id} needs a label`)
    if (seen.has(id)) throw new Error(`${path}: duplicate account id "${id}"`)
    seen.add(id)

    const account: ProviderAccount = { id, provider, label }
    if (entry.ownerEmail !== undefined) {
      const email =
        typeof entry.ownerEmail === 'string' ? entry.ownerEmail.trim().toLowerCase() : ''
      if (!EMAIL.test(email)) throw new Error(`${path}: account ${id} has invalid ownerEmail`)
      account.ownerEmail = email
    }
    if (entry.projects !== undefined) {
      if (
        !Array.isArray(entry.projects) ||
        entry.projects.some(
          (p) => typeof p !== 'string' || !PROJECT_ID.test(p.trim().toLowerCase()),
        )
      )
        throw new Error(`${path}: account ${id} has invalid projects list`)
      account.projects = [...new Set(entry.projects.map((p) => (p as string).trim().toLowerCase()))]
    }
    if (entry.configDir !== undefined) {
      if (typeof entry.configDir !== 'string' || !entry.configDir.trim())
        throw new Error(`${path}: account ${id} has invalid configDir`)
      account.configDir = entry.configDir.trim()
    }
    if (entry.shadowHome !== undefined) {
      if (typeof entry.shadowHome !== 'string' || !entry.shadowHome.trim())
        throw new Error(`${path}: account ${id} has invalid shadowHome`)
      if (provider !== 'codex')
        throw new Error(`${path}: shadowHome is supported for codex accounts only`)
      account.shadowHome = entry.shadowHome.trim()
    }
    if (entry.env !== undefined) {
      if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env))
        throw new Error(`${path}: account ${id} env must be a string map`)
      const cleanEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        if (!ENV_KEY.test(k) || typeof v !== 'string')
          throw new Error(`${path}: account ${id} has invalid env entry ${k}`)
        cleanEnv[k] = v
      }
      account.env = cleanEnv
    }
    if (entry.loginName !== undefined) {
      if (typeof entry.loginName !== 'string' || !entry.loginName.trim())
        throw new Error(`${path}: account ${id} has invalid loginName`)
      account.loginName = entry.loginName.trim()
    }
    if (entry.isDefault === true) account.isDefault = true
    accounts.push(account)
  }
  return { accounts }
}

/**
 * Prepare a Codex shadow-home overlay so two Codex subscriptions share native
 * session history (`sessions`, `history.jsonl`, `config.toml`) while keeping
 * `auth.json` isolated per account.
 */
export function prepareCodexShadowHome(
  baseCodexHome: string,
  shadowHome: string,
  overlayDir: string,
): string {
  const authPath = join(shadowHome, 'auth.json')
  if (!existsSync(authPath)) {
    throw new Error(`Codex shadow home ${shadowHome} is missing auth.json`)
  }
  mkdirSync(overlayDir, { recursive: true, mode: 0o700 })
  const link = (target: string, dest: string) => {
    try {
      const st = lstatSync(dest)
      if (st.isSymbolicLink() && readlinkSync(dest) === target) return
      unlinkSync(dest)
    } catch {
      // absent
    }
    symlinkSync(target, dest)
  }
  for (const name of CODEX_SHARED_ENTRIES) {
    const src = join(baseCodexHome, name)
    if (existsSync(src)) link(src, join(overlayDir, name))
  }
  link(authPath, join(overlayDir, 'auth.json'))
  return overlayDir
}

function normalizeProvider(provider: string): string {
  const clean = provider.trim().toLowerCase()
  if (clean === 'claude-code') return 'claude'
  if (clean === 'agy') return 'antigravity'
  return clean
}

function matchesScope(
  account: ProviderAccount,
  owner: string | null,
  project: string | null,
): boolean {
  // Project-restricted accounts must never leak into another project or an unscoped session.
  if (account.projects?.length) {
    if (!project || !account.projects.includes(project)) return false
  }
  // Owner-scoped accounts must never leak across owners.
  if (owner && account.ownerEmail && account.ownerEmail !== owner) return false
  return true
}

function preferDefault(list: readonly ProviderAccount[]): ProviderAccount | null {
  return list.find((a) => a.isDefault) ?? list[0] ?? null
}

/** Pick the best matching account for a provider + optional explicit id, owner, or project. */
export function pickAccount(
  accounts: readonly ProviderAccount[],
  query: {
    provider: string
    accountId?: string | null
    ownerEmail?: string | null
    projectId?: string | null
  },
): ProviderAccount | null {
  const want = normalizeProvider(query.provider)
  const matching = accounts.filter((a) => normalizeProvider(a.provider) === want)
  if (!matching.length) return null

  const owner = query.ownerEmail?.trim().toLowerCase() || null
  const project = query.projectId?.trim().toLowerCase() || null

  if (query.accountId) {
    const exact = matching.find((a) => a.id === query.accountId?.trim().toLowerCase())
    if (!exact || !matchesScope(exact, owner, project)) return null
    return exact
  }

  const candidates = matching.filter((a) => matchesScope(a, owner, project))
  if (!candidates.length) return null

  if (project) {
    const byProject = candidates.filter((a) => a.projects?.includes(project))
    if (byProject.length) {
      if (owner) {
        const ownedProject = byProject.filter((a) => a.ownerEmail === owner)
        if (ownedProject.length) return preferDefault(ownedProject)
      }
      const sharedProject = byProject.filter((a) => !a.ownerEmail)
      if (!owner && sharedProject.length) return preferDefault(sharedProject)
      return preferDefault(byProject)
    }
  }

  // Only non-project-restricted accounts remain eligible beyond this point.
  if (owner) {
    const ownerOwned = candidates.filter((a) => a.ownerEmail === owner)
    if (ownerOwned.length) return preferDefault(ownerOwned)
    return preferDefault(candidates.filter((a) => !a.ownerEmail))
  }

  // When no owner is specified, prefer shared/unscoped accounts before personal ones.
  const unscoped = candidates.filter((a) => !a.ownerEmail)
  if (unscoped.length) return preferDefault(unscoped)
  return preferDefault(candidates)
}

export interface ResolveEnvOptions {
  home?: string
  runtimeDir?: string
}

/** Build the environment variables to inject into a Tether session for one account profile. */
export function resolveAccountEnv(
  account: ProviderAccount,
  options: ResolveEnvOptions = {},
): Record<string, string> {
  const home = options.home ?? homedir()
  const runtimeDir =
    options.runtimeDir ??
    process.env.XDG_RUNTIME_DIR ??
    join(home, '.local', 'state', 'aico', 'runtime')
  const env: Record<string, string> = { ...(account.env ?? {}) }

  const configVar = PROVIDER_CONFIG_ENV[account.provider]
  if (account.provider === 'codex' && account.shadowHome) {
    const base = expandPath(account.configDir ?? '~/.codex', home)
    const shadow = expandPath(account.shadowHome, home)
    const overlay = join(runtimeDir, 'aico', 'codex-shadow', account.id)
    env.CODEX_HOME = prepareCodexShadowHome(base, shadow, overlay)
  } else if (configVar && account.configDir) {
    env[configVar] = expandPath(account.configDir, home)
  }

  if (account.provider !== 'github' && account.provider !== 'cloudflare') {
    env.AICO_ACCOUNT_ID = account.id
  }
  return env
}

/**
 * Resolve all project-bound tooling accounts (GitHub, Cloudflare) for `projectId`,
 * so every Tether session in that project automatically uses the project's own
 * GitHub/Cloudflare credentials and never leaks into another project's org/zone.
 */
export function projectToolingEnv(
  accounts: readonly ProviderAccount[],
  projectId: string,
  options: ResolveEnvOptions & { ownerEmail?: string | null } = {},
): Record<string, string> {
  const cleanProject = projectId.trim().toLowerCase()
  const env: Record<string, string> = {}
  for (const provider of ['github', 'cloudflare']) {
    const scoped = accounts.filter(
      (a) => a.provider === provider && a.projects?.includes(cleanProject),
    )
    const chosen = pickAccount(scoped, {
      provider,
      ownerEmail: options.ownerEmail,
      projectId: cleanProject,
    })
    if (chosen) Object.assign(env, resolveAccountEnv(chosen, options))
  }
  return env
}

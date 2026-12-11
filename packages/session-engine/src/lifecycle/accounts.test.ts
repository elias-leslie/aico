import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  loadAccounts,
  type ProviderAccount,
  pickAccount,
  prepareCodexShadowHome,
  projectToolingEnv,
  resolveAccountEnv,
} from './accounts'

describe('Multi-account provider profiles and Codex shadow homes', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aico-accounts-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('loads and validates accounts.json and returns empty when absent', () => {
    expect(loadAccounts(join(root, 'missing.json'))).toEqual({ accounts: [] })

    const file = join(root, 'accounts.json')
    writeFileSync(
      file,
      JSON.stringify({
        accounts: [
          {
            id: 'claude-k1',
            provider: 'claude',
            label: 'Claude Max #1',
            ownerEmail: 'owner@gmail.com',
            configDir: '~/.claude-k1',
            isDefault: true,
          },
          {
            id: 'codex-k2',
            provider: 'codex',
            label: 'Codex Shadow #2',
            ownerEmail: 'owner@gmail.com',
            configDir: '~/.codex',
            shadowHome: '~/.codex-k2',
          },
          {
            id: 'gh-seeyousunday',
            provider: 'github',
            label: 'SeeYouSunday Org',
            projects: ['seeyousunday'],
            configDir: '~/.config/gh-seeyousunday',
            env: { GIT_AUTHOR_EMAIL: 'dev@seeyousunday.org' },
          },
          {
            id: 'cf-seeyousunday',
            provider: 'cloudflare',
            label: 'SeeYouSunday CF',
            projects: ['seeyousunday'],
            configDir: '~/.config/cf-seeyousunday',
            env: { CLOUDFLARE_ACCOUNT_ID: 'acc-sys' },
          },
        ],
      }),
    )

    const loaded = loadAccounts(file)
    expect(loaded.accounts).toHaveLength(4)

    // Pick by owner, explicit accountId, and alias normalization.
    expect(
      pickAccount(loaded.accounts, { provider: 'claude-code', ownerEmail: 'owner@gmail.com' })?.id,
    ).toBe('claude-k1')
    expect(pickAccount(loaded.accounts, { provider: 'codex', accountId: 'codex-k2' })?.label).toBe(
      'Codex Shadow #2',
    )

    // Rejects shadowHome on non-codex provider.
    const bad = join(root, 'bad.json')
    writeFileSync(
      bad,
      JSON.stringify({
        accounts: [{ id: 'c1', provider: 'claude', label: 'Bad', shadowHome: '~/.claude-shadow' }],
      }),
    )
    expect(() => loadAccounts(bad)).toThrow(/codex/)
  })

  it('prepares a Codex shadow-home overlay sharing sessions while isolating auth.json', () => {
    const baseCodex = join(root, '.codex')
    const shadow = join(root, '.codex-sub2')
    const overlay = join(root, 'runtime', 'aico', 'codex-shadow', 'codex-k2')
    mkdirSync(join(baseCodex, 'sessions'), { recursive: true })
    writeFileSync(join(baseCodex, 'config.toml'), 'model = "gpt-5"')
    writeFileSync(join(baseCodex, 'auth.json'), '{"token":"primary"}')
    mkdirSync(shadow, { recursive: true })
    writeFileSync(join(shadow, 'auth.json'), '{"token":"secondary"}')

    const result = prepareCodexShadowHome(baseCodex, shadow, overlay)
    expect(result).toBe(overlay)
    expect(lstatSync(join(overlay, 'sessions')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(overlay, 'config.toml')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(overlay, 'auth.json'), 'utf8')).toBe('{"token":"secondary"}')
    expect(readFileSync(join(baseCodex, 'auth.json'), 'utf8')).toBe('{"token":"primary"}')
  })

  it('resolves provider env vars and isolates per-project GitHub/Cloudflare bindings', () => {
    const home = join(root, 'home')
    const runtimeDir = join(root, 'run')
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true })
    mkdirSync(join(home, '.codex-k2'), { recursive: true })
    writeFileSync(join(home, '.codex-k2', 'auth.json'), '{"token":"sub2"}')

    const accounts: ProviderAccount[] = [
      {
        id: 'claude-k2',
        provider: 'claude',
        label: 'Claude #2',
        configDir: '~/.claude-k2',
      },
      {
        id: 'codex-k2',
        provider: 'codex',
        label: 'Codex #2',
        configDir: '~/.codex',
        shadowHome: '~/.codex-k2',
      },
      {
        id: 'agy-k1',
        provider: 'antigravity',
        label: 'Agy Work',
        configDir: '~/.agy-work',
      },
      {
        id: 'pi-k1',
        provider: 'pi',
        label: 'Pi Work',
        configDir: '~/.pi-work',
      },
      {
        id: 'gh-sys',
        provider: 'github',
        label: 'SYS GitHub',
        projects: ['seeyousunday'],
        configDir: '~/.config/gh-sys',
        env: { GIT_AUTHOR_EMAIL: 'sys@example.org' },
      },
      {
        id: 'cf-sys',
        provider: 'cloudflare',
        label: 'SYS Cloudflare',
        projects: ['seeyousunday'],
        configDir: '~/.config/cf-sys',
        env: { CLOUDFLARE_ACCOUNT_ID: 'cf-123' },
      },
    ]

    expect(resolveAccountEnv(accounts[0], { home, runtimeDir })).toEqual({
      CLAUDE_CONFIG_DIR: join(home, '.claude-k2'),
      AICO_ACCOUNT_ID: 'claude-k2',
    })

    const codexEnv = resolveAccountEnv(accounts[1], { home, runtimeDir })
    expect(codexEnv.AICO_ACCOUNT_ID).toBe('codex-k2')
    expect(existsSync(join(codexEnv.CODEX_HOME, 'auth.json'))).toBe(true)

    expect(resolveAccountEnv(accounts[2], { home, runtimeDir })).toEqual({
      ANTIGRAVITY_DATA_DIR: join(home, '.agy-work'),
      AICO_ACCOUNT_ID: 'agy-k1',
    })

    expect(resolveAccountEnv(accounts[3], { home, runtimeDir })).toEqual({
      PI_CODING_AGENT_DIR: join(home, '.pi-work'),
      AICO_ACCOUNT_ID: 'pi-k1',
    })

    expect(projectToolingEnv(accounts, 'seeyousunday', { home, runtimeDir })).toEqual({
      GH_CONFIG_DIR: join(home, '.config/gh-sys'),
      GIT_AUTHOR_EMAIL: 'sys@example.org',
      CLOUDFLARE_CONFIG_DIR: join(home, '.config/cf-sys'),
      CLOUDFLARE_ACCOUNT_ID: 'cf-123',
    })
    expect(projectToolingEnv(accounts, 'other-project', { home, runtimeDir })).toEqual({})
  })
})

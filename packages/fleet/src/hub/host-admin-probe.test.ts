import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildSignInCommand,
  buildSignOutAction,
  DEFAULT_PROVIDER_LOGINS,
  parsePiAuthFile,
  probeLocalProviders,
  readAccountProfiles,
  resolveProfileSignInEnv,
} from './host-admin-probe'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aico-provider-probe-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

describe('parsePiAuthFile', () => {
  it('parses Google AI Ultra OAuth + other Pi providers without ever leaking secret values', () => {
    const now = Date.parse('2026-12-11T12:00:00Z')
    const raw = JSON.stringify({
      'google-ai-ultra': {
        type: 'oauth',
        access: 'SECRET-ULTRA-ACCESS-TOKEN',
        refresh: 'SECRET-ULTRA-REFRESH-TOKEN',
        expires: now - 60_000, // short-lived access token expired, refresh + dpopKey valid
        dpopKey: { kty: 'EC', crv: 'P-256', x: 'PUB_X', y: 'PUB_Y', d: 'SECRET-DPOP-PRIV' },
      },
      openai: {
        type: 'oauth',
        access: 'SECRET-OPENAI-TOKEN',
        refresh: 'SECRET-OPENAI-REFRESH',
        expires: now + 3600_000,
      },
      anthropic: {
        type: 'oauth',
        access: 'SECRET-CLAUDE-TOKEN',
        expires: now - 3600_000, // expired with no refresh token
      },
      'opencode-go': {
        type: 'api_key',
        key: 'SECRET-OPENCODE-KEY',
      },
    })
    const creds = parsePiAuthFile(raw, 'host:~/.pi/agent/auth.json', now)
    const serialized = JSON.stringify(creds)
    expect(serialized).not.toContain('SECRET-')
    expect(serialized).not.toContain('PUB_X')

    expect(creds.map((c) => c.name)).toEqual([
      'google-ai-ultra',
      'openai',
      'anthropic',
      'opencode-go',
    ])
    expect(creds[0]).toMatchObject({
      name: 'google-ai-ultra',
      label: 'Google AI Ultra',
      state: 'signed_in',
      kind: 'oauth',
      detail: 'Google AI Ultra 3rd-party harness pilot',
    })
    expect(creds[1]).toMatchObject({
      name: 'openai',
      label: 'OpenAI (ChatGPT)',
      state: 'signed_in',
    })
    expect(creds[2]).toMatchObject({
      name: 'anthropic',
      label: 'Anthropic (Claude)',
      state: 'expired',
    })
    expect(creds[3]).toMatchObject({
      name: 'opencode-go',
      label: 'OpenCode Go',
      state: 'signed_in',
      kind: 'api_key',
    })
  })

  it('marks google-ai-ultra as needs_sign_in when dpopKey is incomplete', () => {
    const raw = JSON.stringify({
      'google-ai-ultra': {
        type: 'oauth',
        access: 'SECRET',
        refresh: 'SECRET',
      },
    })
    const [cred] = parsePiAuthFile(raw, 'host:~/.pi/agent/auth.json')
    expect(cred).toMatchObject({
      name: 'google-ai-ultra',
      state: 'needs_sign_in',
      detail: expect.stringContaining('incomplete'),
    })
  })
})

describe('probeLocalProviders', () => {
  it('probes all 4 coding tools, reports not_installed honestly, and attaches accounts.json profiles', async () => {
    const home = tempDir()
    const binDir = join(home, '.local', 'bin')
    mkdirSync(binDir, { recursive: true })
    for (const bin of ['agy', 'claude', 'pi']) {
      const p = join(binDir, bin)
      writeFileSync(p, '#!/bin/sh\n')
      chmodSync(p, 0o755)
    }
    // codex intentionally absent -> not_installed
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'auth.json'),
      JSON.stringify({
        'google-ai-ultra': {
          type: 'oauth',
          access: 'SECRET-A',
          refresh: 'SECRET-R',
          expires: Date.now() + 60_000,
          dpopKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'SECRET-D' },
        },
      }),
    )
    mkdirSync(join(home, '.config', 'aico'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'aico', 'accounts.json'),
      JSON.stringify({
        accounts: [
          {
            id: 'claude-work',
            provider: 'claude',
            label: 'Claude Work',
            ownerEmail: 'dev@example.com',
            configDir: '~/.claude-work',
            isDefault: true,
          },
          {
            id: 'codex-alt',
            provider: 'codex',
            label: 'Codex Alt',
            configDir: '~/.codex',
            shadowHome: '~/.codex-alt',
          },
        ],
      }),
    )

    const result = await probeLocalProviders({
      env: { HOME: home, PATH: '' },
      home,
      hostName: 'workstation',
      localActions: true,
      run: async (argv) => {
        if (argv[0]?.endsWith('/agy')) {
          return { code: 0, stdout: 'Signed in as owner@example.com (Google OAuth).\n', output: '' }
        }
        if (argv[0]?.endsWith('/claude')) {
          return {
            code: 0,
            stdout: JSON.stringify({
              loggedIn: true,
              email: 'owner@example.com',
              subscriptionType: 'max',
              planTier: 'max_20x',
            }),
            output: '',
          }
        }
        return { code: 1, stdout: '', output: '' }
      },
    })

    const byTool = Object.fromEntries(result.tools.map((t) => [t.tool, t]))
    expect(byTool.agy).toMatchObject({
      state: 'signed_in',
      account: 'owner@example.com',
      detail: 'Google OAuth',
    })
    expect(byTool['claude-code']).toMatchObject({
      state: 'signed_in',
      account: 'owner@example.com',
      detail: 'max',
      profiles: [expect.objectContaining({ id: 'claude-work', label: 'Claude Work' })],
    })
    expect(byTool.codex).toMatchObject({
      state: 'not_installed',
      profiles: [expect.objectContaining({ id: 'codex-alt', shadowHome: true })],
    })
    expect(byTool.pi).toMatchObject({
      state: 'signed_in',
      credentials: [
        expect.objectContaining({
          name: 'google-ai-ultra',
          label: 'Google AI Ultra',
          state: 'signed_in',
        }),
      ],
    })
    expect(result.actions['claude-code']).toEqual({ signIn: true, signOut: 'command' })
    expect(JSON.stringify(result)).not.toContain('SECRET-')
  })
})

describe('accounts & sign-in commands', () => {
  it('resolves non-secret config dir env for profile sign-in and builds provider commands', () => {
    const home = tempDir()
    mkdirSync(join(home, '.config', 'aico'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'aico', 'accounts.json'),
      JSON.stringify({
        accounts: [
          { id: 'claude-2', provider: 'claude', label: 'Sub 2', configDir: '~/.claude-2' },
          {
            id: 'codex-2',
            provider: 'codex',
            label: 'Codex 2',
            configDir: '~/.codex',
            shadowHome: '~/.codex-2',
          },
        ],
      }),
    )
    expect(readAccountProfiles({ HOME: home }, home)['claude-code']).toHaveLength(1)
    expect(resolveProfileSignInEnv('claude-code', 'claude-2', { HOME: home }, home)).toEqual({
      CLAUDE_CONFIG_DIR: join(home, '.claude-2'),
    })
    expect(resolveProfileSignInEnv('codex', 'codex-2', { HOME: home }, home)).toEqual({
      CODEX_HOME: join(home, '.codex-2'),
    })
    expect(
      buildSignInCommand('pi', DEFAULT_PROVIDER_LOGINS.pi, { provider: 'google-ai-ultra' }),
    ).toBe("pi auth login 'google-ai-ultra' --no-browser")
    expect(
      buildSignOutAction('pi', DEFAULT_PROVIDER_LOGINS.pi, { provider: 'google-ai-ultra' }),
    ).toEqual({ kind: 'command', line: "pi auth logout 'google-ai-ultra'" })
  })
})

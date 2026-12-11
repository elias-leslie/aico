import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_TOOLS } from '@aico/session-engine/tools'
import { afterEach, describe, expect, it } from 'vitest'
import {
  deriveHostToolUpdateConfig,
  loadToolUpdateOverrides,
  probeHostToolVersions,
} from './tool-versions'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tether-tool-versions-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true })
  }
})

describe('per-host tool versions and update config discovery', () => {
  it('derives update commands and inPlaceNpm from host binary layouts without adapter heuristics', () => {
    // Codex wrapper pointing to ~/.local/bin/codex-real -> ../lib/node_modules/@openai/codex/...
    const codex = deriveHostToolUpdateConfig(
      'codex',
      'davion-sidarli',
      {
        installPath: '/home/kasadis/.codex/bin/codex',
        resolvedPath: '/srv/workspaces/projects/codex-config/bin/codex',
        underlyingPath: '/home/kasadis/.local/lib/node_modules/@openai/codex/bin/codex.js',
      },
      {},
    )
    expect(codex).toEqual({
      installPath: '/home/kasadis/.codex/bin/codex',
      updateCommand: [
        'npm',
        'install',
        '-g',
        '--prefix',
        '/home/kasadis/.local',
        '@openai/codex@latest',
      ],
      inPlaceNpm: true,
      latestPackage: '@openai/codex',
      source: 'discovered',
    })

    // Versioned native Claude install is NOT inPlaceNpm
    const claude = deriveHostToolUpdateConfig(
      'claude-code',
      'davion-sidarli',
      {
        installPath: '/home/kasadis/.claude/bin/claude',
        resolvedPath: '/home/kasadis/.local/share/claude/versions/2.1.345',
        underlyingPath: '/home/kasadis/.local/share/claude/versions/2.1.345',
      },
      {},
    )
    expect(claude).toEqual({
      installPath: '/home/kasadis/.claude/bin/claude',
      updateCommand: ['/home/kasadis/.claude/bin/claude', 'update'],
      inPlaceNpm: false,
      latestPackage: '@anthropic-ai/claude-code',
      source: 'discovered',
    })

    // Managed Pi install under ~/.pi/agent/bin/pi uses versioned releases (not inPlaceNpm)
    const pi = deriveHostToolUpdateConfig(
      'pi',
      'davion-sidarli',
      {
        installPath: '/home/kasadis/.local/bin/pi',
        resolvedPath: '/home/kasadis/.pi/agent/bin/pi',
        underlyingPath: null,
      },
      {},
    )
    expect(pi).toEqual({
      installPath: '/home/kasadis/.local/bin/pi',
      updateCommand: ['/home/kasadis/.local/bin/pi', 'update'],
      inPlaceNpm: false,
      latestPackage: '@earendil-works/pi-coding-agent',
      source: 'discovered',
    })
  })

  it('prefers explicit per-host JSON config rows over discovered defaults (e.g. Lima VM)', () => {
    const dir = makeTempDir()
    const cfgFile = join(dir, 'provider-updates.json')
    writeFileSync(
      cfgFile,
      JSON.stringify({
        hosts: {
          'nate-lima': {
            codex: {
              installPath: '~/bin/codex',
              updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
              inPlaceNpm: true,
              latestPackage: '@openai/codex',
            },
            agy: {
              installPath: '/opt/agy/bin/agy',
              updateCommand: ['brew', 'upgrade', 'agy'],
              inPlaceNpm: false,
              latestPackage: null,
            },
          },
        },
      }),
      'utf8',
    )

    const overrides = loadToolUpdateOverrides({ HOME: '/home/nate' }, cfgFile)
    const limaCodex = deriveHostToolUpdateConfig(
      'codex',
      'nate-lima',
      { installPath: '/usr/bin/codex', resolvedPath: '/usr/bin/codex', underlyingPath: null },
      overrides,
    )
    expect(limaCodex).toEqual({
      installPath: '/home/nate/bin/codex',
      updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
      inPlaceNpm: true,
      latestPackage: '@openai/codex',
      source: 'host-config',
    })

    const limaAgy = deriveHostToolUpdateConfig(
      'agy',
      'nate-lima',
      { installPath: null, resolvedPath: null, underlyingPath: null },
      overrides,
    )
    expect(limaAgy.updateCommand).toEqual(['brew', 'upgrade', 'agy'])
    expect(limaAgy.source).toBe('host-config')
  })

  it('probes versions and discovered models for non-shell tools', async () => {
    const tools = DEFAULT_TOOLS.map((seed, index) => ({
      ...seed,
      id: `t-${index}`,
      command: seed.argv.join(' '),
      createdAt: 1,
      updatedAt: 1,
    }))
    const snapshot = await probeHostToolVersions(tools, {
      hostname: 'davion-sidarli',
      includeModels: true,
      now: () => 12345,
      checkAvailable: async (spec) => spec.slug === 'claude-code' || spec.slug === 'pi',
      resolvePaths: (spec) =>
        spec.slug === 'claude-code'
          ? {
              installPath: '/home/k/.local/bin/claude',
              resolvedPath: '/home/k/.local/share/claude/versions/2.1.345',
              underlyingPath: null,
            }
          : spec.slug === 'pi'
            ? {
                installPath: '/home/k/.local/bin/pi',
                resolvedPath: '/home/k/.pi/agent/bin/pi',
                underlyingPath: null,
              }
            : { installPath: null, resolvedPath: null, underlyingPath: null },
      probeVersion: async (spec) =>
        spec.slug === 'claude-code'
          ? { version: '2.1.345', raw: '2.1.345 (Claude Code)' }
          : { version: '1.9.1', raw: '1.9.1' },
      probeModels: async (spec) =>
        spec.slug === 'pi'
          ? [{ id: 'openai/gpt-7-test', provider: 'openai', model: 'gpt-7-test' }]
          : null,
    })

    expect(snapshot.hostname).toBe('davion-sidarli')
    expect(snapshot.checkedAt).toBe(12345)
    expect(snapshot.items.some((item) => item.slug === 'shell')).toBe(false)
    const claude = snapshot.items.find((item) => item.slug === 'claude-code')
    const pi = snapshot.items.find((item) => item.slug === 'pi')
    expect(claude?.installedVersion).toBe('2.1.345')
    expect(claude?.updateConfig.inPlaceNpm).toBe(false)
    expect(pi?.installedVersion).toBe('1.9.1')
    expect(pi?.discoveredModels).toEqual([
      { id: 'openai/gpt-7-test', provider: 'openai', model: 'gpt-7-test' },
    ])
  })
})

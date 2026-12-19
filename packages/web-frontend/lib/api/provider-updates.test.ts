// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  behindToolsOf,
  type CatalogModelItem,
  computeVersionFingerprint,
  deriveIndicatorState,
  formatLiveSessionsLabel,
  modelsForTool,
  offHostsOf,
  type ProviderUpdateRun,
  type ProviderUpdatesSnapshot,
  retryableToolsOf,
} from './provider-updates'

const SNAPSHOT: ProviderUpdatesSnapshot = {
  checkedAt: 1000,
  checking: false,
  behindCount: 2,
  hosts: [
    {
      host: 'local',
      hostname: 'davion-sidarli',
      owned: true,
      online: true,
      state: 'connected',
      rawState: 'connected',
      liveSessions: 3,
      tools: [
        {
          host: 'local',
          hostname: 'davion-sidarli',
          tool: 'claude-code',
          name: 'Claude Code',
          installedVersion: '2.1.345',
          latestVersion: '2.1.350',
          behind: true,
          liveSessions: 2,
          installPath: '/home/k/.local/bin/claude',
          updateCommand: ['claude', 'update'],
          inPlaceNpm: false,
          warnInPlaceNpm: false,
          latestPackage: '@anthropic-ai/claude-code',
          configSource: 'discovered',
          canUpdate: true,
          hostOnline: true,
          hostState: 'connected',
        },
        {
          host: 'local',
          hostname: 'davion-sidarli',
          tool: 'codex',
          name: 'Codex',
          installedVersion: '0.174.0',
          latestVersion: '0.175.0',
          behind: true,
          liveSessions: 1,
          installPath: '/home/k/.codex/bin/codex',
          updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
          inPlaceNpm: true,
          warnInPlaceNpm: true,
          latestPackage: '@openai/codex',
          configSource: 'discovered',
          canUpdate: true,
          hostOnline: true,
          hostState: 'connected',
        },
      ],
    },
    {
      host: 'agent-work',
      hostname: 'agent-work',
      owned: true,
      online: false,
      state: 'off',
      rawState: 'powered_off',
      liveSessions: 0,
      tools: [],
    },
  ],
  activeRun: null,
  lastRun: null,
  models: { total: 10, discoveredCount: 1, newCount: 1, byProvider: {} },
}

describe('provider-updates pure state machine', () => {
  it('derives hidden, available, running, success, and dismissible attention states', () => {
    expect(
      deriveIndicatorState({
        status: null,
        activeRun: null,
        lastRun: null,
        successVisible: false,
        dismissedFingerprint: null,
      }),
    ).toEqual({ kind: 'hidden' })

    // Available when owned online tools are behind
    const avail = deriveIndicatorState({
      status: SNAPSHOT,
      activeRun: null,
      lastRun: null,
      successVisible: false,
      dismissedFingerprint: null,
    })
    expect(avail).toEqual({
      kind: 'available',
      behindCount: 2,
      label: 'Updates ready · Claude Code and Codex',
    })

    // Running shows N of M progress
    const runningRun: ProviderUpdateRun = {
      runId: 'r1',
      status: 'running',
      outcome: 'running',
      completed: 1,
      total: 2,
      startedAt: 10,
      finishedAt: null,
      targets: [],
    }
    expect(
      deriveIndicatorState({
        status: SNAPSHOT,
        activeRun: runningRun,
        lastRun: runningRun,
        successVisible: false,
        dismissedFingerprint: null,
      }),
    ).toEqual({
      kind: 'running',
      completed: 1,
      total: 2,
      label: 'Updating tools (1 of 2)',
    })

    // Success clears after timer (when successVisible=true)
    expect(
      deriveIndicatorState({
        status: SNAPSHOT,
        activeRun: null,
        lastRun: {
          ...runningRun,
          status: 'done',
          outcome: 'updated',
          completed: 2,
          finishedAt: 20,
        },
        successVisible: true,
        dismissedFingerprint: null,
      }),
    ).toEqual({ kind: 'success', label: 'Tools updated' })

    // Failure or unchanged enters sticky ember attention until dismissed for the same version state
    const failedRun: ProviderUpdateRun = {
      ...runningRun,
      status: 'done',
      outcome: 'failed',
      targets: [
        {
          ...SNAPSHOT.hosts[0]!.tools[0]!,
          beforeVersion: '2.1.345',
          afterVersion: null,
          startedAt: 10,
          finishedAt: 20,
          outcome: 'failed',
          error: 'exit 1',
        },
      ],
      completed: 2,
      finishedAt: 20,
    }
    const attention = deriveIndicatorState({
      status: SNAPSHOT,
      activeRun: null,
      lastRun: failedRun,
      successVisible: false,
      dismissedFingerprint: null,
    })
    expect(attention.kind).toBe('attention')
    const resolved = structuredClone(SNAPSHOT)
    resolved.hosts[0]!.tools[0]!.behind = false
    expect(retryableToolsOf(resolved, failedRun)).toEqual([])
    expect(
      deriveIndicatorState({
        status: resolved,
        activeRun: null,
        lastRun: failedRun,
        successVisible: false,
        dismissedFingerprint: null,
      }),
    ).toMatchObject({
      kind: 'available',
      behindCount: 1,
      label: 'Updates ready · Codex',
    })
    const fp = computeVersionFingerprint(SNAPSHOT)
    expect(
      deriveIndicatorState({
        status: SNAPSHOT,
        activeRun: null,
        lastRun: failedRun,
        successVisible: false,
        dismissedFingerprint: fp,
      }).kind,
    ).toBe('available')

    // Changing version state invalidates the dismissed fingerprint so attention/update surfaces cleanly
    const changedSnapshot: ProviderUpdatesSnapshot = {
      ...SNAPSHOT,
      hosts: [
        {
          ...SNAPSHOT.hosts[0]!,
          tools: [
            { ...SNAPSHOT.hosts[0]!.tools[0]!, latestVersion: '2.1.351' },
            SNAPSHOT.hosts[0]!.tools[1]!,
          ],
        },
        SNAPSHOT.hosts[1]!,
      ],
    }
    expect(computeVersionFingerprint(changedSnapshot)).not.toBe(fp)
    expect(
      deriveIndicatorState({
        status: changedSnapshot,
        activeRun: null,
        lastRun: failedRun,
        successVisible: false,
        dismissedFingerprint: fp,
      }).kind,
    ).toBe('attention')
  })

  it('distinguishes a failed registry check from a current version', () => {
    const status = structuredClone(SNAPSHOT)
    for (const tool of status.hosts[0]!.tools) {
      tool.latestVersion = null
      tool.behind = false
    }
    expect(
      deriveIndicatorState({
        status,
        activeRun: null,
        lastRun: null,
        successVisible: false,
        dismissedFingerprint: null,
      }).kind,
    ).toBe('unavailable')
  })

  it('separates off hosts from behind online tools and formats live session counts', () => {
    expect(behindToolsOf(SNAPSHOT)).toHaveLength(2)
    expect(offHostsOf(SNAPSHOT).map((h) => h.host)).toEqual(['agent-work'])
    expect(formatLiveSessionsLabel(0)).toBe('no sessions')
    expect(formatLiveSessionsLabel(1)).toBe('1 live session')
    expect(formatLiveSessionsLabel(3)).toBe('3 live sessions')
  })

  it('filters catalog models per tool and places newly discovered models first', () => {
    const models: CatalogModelItem[] = [
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        provider: 'claude',
        family: 'claude-sonnet',
        aliases: ['sonnet'],
        isNew: false,
      },
      {
        id: 'openai/gpt-7-new',
        name: 'GPT-7 New',
        provider: 'codex',
        family: 'gpt-7',
        aliases: [],
        discovered: true,
        firstSeenAt: '2026-12-10T00:00:00.000Z',
        discoveredBy: 'pi',
        isNew: true,
      },
    ]
    expect(modelsForTool(models, 'claude-code').map((m) => m.id)).toEqual([
      'claude-sonnet-5-5',
    ])
    expect(modelsForTool(models, 'codex').map((m) => m.id)).toEqual([
      'openai/gpt-7-new',
    ])
    expect(modelsForTool(models, 'pi').map((m) => m.id)).toEqual([
      'openai/gpt-7-new',
      'claude-sonnet-5-5',
    ])
    models[1]!.listed = { codex: false, pi: true, 'other/codex': true }
    expect(modelsForTool(models, 'codex')).toEqual([])
    expect(modelsForTool(models, 'codex', 'other')).toEqual([models[1]])
    expect(modelsForTool(models, 'pi')).toContain(models[1])
  })
})

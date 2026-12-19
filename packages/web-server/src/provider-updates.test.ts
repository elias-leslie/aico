import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoveredModelsPath, readDiscoveredModels } from '@aico/context'
import type { HostInfo, SessionDescriptor } from '@aico/tether-client'
import { afterEach, describe, expect, it } from 'vitest'
import { Router } from './http'
import {
  buildLocalSystemdUpdateArgv,
  buildRemoteSystemdUpdateArgv,
  compareSemver,
  isVersionBehind,
  type ProviderUpdatesDeps,
  type ProviderUpdatesSnapshot,
  registerProviderUpdateRoutes,
  type TetherToolVersionsPayload,
} from './provider-updates'
import type { RequestUser } from './users'

const tempDirs: string[] = []
const servers: Server[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aico-provider-updates-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true })
  }
})

async function startRouter(router: Router, user?: RequestUser): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void router.handle(req, res, url, user).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.statusCode = 404
        res.end('not found')
      }
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

function makeFakeTether(state: {
  hostname: string
  hosts: Array<HostInfo & { peerHub?: boolean }>
  sessions: Partial<SessionDescriptor>[]
  toolVersions: Record<string, TetherToolVersionsPayload>
}): ProviderUpdatesDeps['tether'] {
  return {
    hostRoster: async () => ({ hostname: state.hostname, items: state.hosts }),
    listSessions: async () => state.sessions as SessionDescriptor[],
    request: async <T>(_method: string, path: string) => {
      const url = new URL(path, 'http://tether.local')
      const host = url.searchParams.get('host') ?? 'local'
      const body = state.toolVersions[host]
      if (!body) throw new Error(`missing tool versions for ${host}`)
      return { status: 200, body: body as unknown as T }
    },
  }
}

describe('semver helpers and transient systemd argv builders', () => {
  it('compares semver versions including prereleases and rejects unknown strings', () => {
    expect(compareSemver('2.1.345', '2.1.350')).toBe(-1)
    expect(compareSemver('v1.9.1', '1.9.1')).toBe(0)
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1)
    expect(isVersionBehind('0.174.0', '0.175.0')).toBe(true)
    expect(isVersionBehind('0.175.0', '0.175.0')).toBe(false)
    expect(isVersionBehind(null, '0.175.0')).toBe(false)
    expect(isVersionBehind('unknown', '0.175.0')).toBe(false)
  })

  it('builds transient systemd-run commands with no timeout for local and remote hosts', () => {
    const local = buildLocalSystemdUpdateArgv('aico-cli-update-test', ['claude', 'update'])
    expect(local).toEqual([
      'systemd-run',
      '--user',
      '--no-ask-password',
      '--collect',
      '--wait',
      '--pipe',
      '--unit=aico-cli-update-test',
      '--',
      'claude',
      'update',
    ])
    const remote = buildRemoteSystemdUpdateArgv('/run/user/1000/aico/fleet/gem/exec.sock', 'u1', [
      'npm',
      'install',
      '-g',
      '@openai/codex@latest',
    ])
    expect(remote.slice(1, 5)).toEqual([
      'fleet',
      'exec',
      '/run/user/1000/aico/fleet/gem/exec.sock',
      '--',
    ])
    expect(remote.join(' ')).toContain(
      'systemd-run --user --no-ask-password --collect --wait --pipe',
    )
    expect(remote.join(' ')).toContain('@openai/codex@latest')
  })
})

describe('provider-updates API and workflow', () => {
  it('automatically refreshes the catalog, preserves history and distinguishes an unavailable probe', async () => {
    const dataDir = makeTempDir()
    let now = Date.parse('2026-12-13T15:00:00Z')
    let calls = 0
    let model: string | undefined = 'gpt-6.2-sol'
    const service = registerProviderUpdateRoutes(new Router(), {
      tether: makeFakeTether({ hostname: 'local', hosts: [], sessions: [], toolVersions: {} }),
      dataDir,
      localHostName: 'local',
      now: () => now,
      codexModels: () => {
        calls++
        return model ? [{ model, isDefault: true, efforts: ['xhigh'] }] : undefined
      },
    })
    const lookup = (id: string) => service.modelCatalog().models.find((item) => item.id === id)
    await Promise.all([service.refreshIfDue(), service.refreshIfDue()])
    await service.refreshIfDue()
    expect(calls).toBe(1)
    expect(lookup('codex/gpt-6.2-sol')?.listed?.codex).toBe(true)
    model = 'new-sol'
    now += 60 * 60 * 1000
    await service.refreshIfDue()
    expect(lookup('codex/gpt-6.2-sol')?.listed?.codex).toBe(false)
    expect(lookup('codex/new-sol')).toMatchObject({
      discovered: true,
      isNew: true,
      listed: { codex: true },
    })
    model = undefined
    now += 60 * 60 * 1000
    await service.refreshIfDue()
    expect(lookup('codex/new-sol')?.discovered).toBe(true)
    expect(lookup('codex/gpt-6.2-sol')?.listed?.codex).toBeUndefined()
  })

  it('tracks behind tools across owned hubs, skips peerHubs, treats off hosts calmly, warns on inPlaceNpm with live sessions, and writes models.discovered.json', async () => {
    const dataDir = makeTempDir()
    const nowMs = Date.parse('2026-12-11T15:00:00.000Z')
    // Per-host override for a Lima VM style host
    writeFileSync(
      join(dataDir, 'provider-updates.json'),
      JSON.stringify({
        hosts: {
          'kasadis-gem': {
            codex: {
              installPath: '/usr/local/bin/codex',
              updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
              inPlaceNpm: true,
              latestPackage: '@openai/codex',
            },
          },
        },
      }),
      'utf8',
    )

    const state = {
      hostname: 'davion-sidarli',
      hosts: [
        {
          name: 'kasadis-gem',
          hostname: 'kasadis-gem',
          ssh: 'kasadis-gem',
          control: '/run/user/1000/aico/fleet/kasadis-gem/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
        {
          name: 'agent-work',
          hostname: 'agent-work',
          ssh: 'agent-work',
          control: '/run/user/1000/aico/fleet/agent-work/exec.sock',
          state: 'powered_off' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
        {
          name: 'nate-mbp',
          hostname: 'nate-mbp',
          ssh: 'nate-mbp',
          control: '/run/user/1000/aico/fleet/nate-mbp/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 1,
          error: null,
          wake: null,
          peerHub: true,
        },
      ],
      sessions: [
        { id: 's1', tool: 'claude', status: 'running' as const, host: null },
        { id: 's2', tool: 'claude-code', status: 'running' as const, host: null },
        { id: 's3', tool: 'codex', status: 'running' as const, host: null },
        { id: 's4', tool: 'codex', status: 'uncertain' as const, host: null },
      ],
      toolVersions: {
        local: {
          hostname: 'davion-sidarli',
          checkedAt: nowMs,
          items: [
            {
              slug: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              aliases: ['claude'],
              launchable: true,
              installedVersion: '2.1.345',
              rawVersion: '2.1.345 (Claude Code)',
              installPath: '/home/kasadis/.claude/bin/claude',
              resolvedPath: '/home/kasadis/.local/share/claude/versions/2.1.345',
              updateConfig: {
                installPath: '/home/kasadis/.claude/bin/claude',
                updateCommand: ['/home/kasadis/.claude/bin/claude', 'update'],
                inPlaceNpm: false,
                latestPackage: '@anthropic-ai/claude-code',
                source: 'discovered' as const,
              },
            },
            {
              slug: 'codex',
              name: 'Codex',
              enabled: true,
              aliases: [],
              launchable: true,
              installedVersion: '0.174.0',
              rawVersion: 'codex-cli 0.174.0',
              installPath: '/home/kasadis/.codex/bin/codex',
              resolvedPath: '/home/kasadis/.local/lib/node_modules/@openai/codex/bin/codex.js',
              updateConfig: {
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
                source: 'discovered' as const,
              },
            },
            {
              slug: 'pi',
              name: 'Pi',
              enabled: true,
              aliases: [],
              launchable: true,
              installedVersion: '1.9.1',
              rawVersion: '1.9.1',
              installPath: '/home/kasadis/.local/bin/pi',
              resolvedPath: '/home/kasadis/.pi/agent/bin/pi',
              updateConfig: {
                installPath: '/home/kasadis/.local/bin/pi',
                updateCommand: ['/home/kasadis/.local/bin/pi', 'update'],
                inPlaceNpm: false,
                latestPackage: '@earendil-works/pi-coding-agent',
                source: 'discovered' as const,
              },
              discoveredModels: [
                {
                  id: 'openai/gpt-7-discovered',
                  provider: 'codex',
                  model: 'gpt-7-discovered',
                  contextWindow: 512_000,
                },
              ],
            },
          ],
        },
        'kasadis-gem': {
          hostname: 'kasadis-gem',
          checkedAt: nowMs,
          items: [
            {
              slug: 'codex',
              name: 'Codex',
              enabled: true,
              aliases: [],
              launchable: true,
              installedVersion: '0.174.0',
              rawVersion: 'codex-cli 0.174.0',
              installPath: '/usr/local/bin/codex',
              resolvedPath: '/usr/local/bin/codex',
              updateConfig: {
                installPath: '/usr/local/bin/codex',
                updateCommand: null,
                inPlaceNpm: false,
                latestPackage: null,
                source: 'none' as const,
              },
            },
          ],
        },
      },
    }

    const router = new Router()
    let registryCalls = 0
    const service = registerProviderUpdateRoutes(router, {
      tether: makeFakeTether(state),
      dataDir,
      localHostName: 'davion-sidarli',
      now: () => nowMs,
      fetchLatestVersion: async (pkg) => {
        registryCalls++
        if (pkg === '@anthropic-ai/claude-code') return '2.1.350'
        if (pkg === '@openai/codex') return '0.175.0'
        if (pkg === '@earendil-works/pi-coding-agent') return '1.9.1'
        return null
      },
    })
    const base = await startRouter(router)

    const res = await fetch(`${base}/api/provider-updates`)
    expect(res.status).toBe(200)
    const snap = (await res.json()) as ProviderUpdatesSnapshot

    // Independent collaborator peerHub (nate-mbp) is excluded.
    expect(snap.hosts.map((h) => h.host)).toEqual(['local', 'kasadis-gem', 'agent-work'])

    // Off host is calmly Off (never failed/late).
    const offHost = snap.hosts.find((h) => h.host === 'agent-work')
    expect(offHost?.online).toBe(false)
    expect(offHost?.state).toBe('off')

    // Local host counts live sessions and flags warnInPlaceNpm only for in-place npm CLIs.
    const localHost = snap.hosts.find((h) => h.host === 'local')
    const claude = localHost?.tools.find((t) => t.tool === 'claude-code')
    const codex = localHost?.tools.find((t) => t.tool === 'codex')
    const pi = localHost?.tools.find((t) => t.tool === 'pi')
    expect(claude?.behind).toBe(true)
    expect(claude?.liveSessions).toBe(2)
    expect(claude?.warnInPlaceNpm).toBe(false)
    expect(codex?.behind).toBe(true)
    expect(codex?.liveSessions).toBe(1)
    expect(codex?.warnInPlaceNpm).toBe(true)
    expect(pi?.behind).toBe(false)

    // Per-host JSON config applied to kasadis-gem.
    const gemCodex = snap.hosts.find((h) => h.host === 'kasadis-gem')?.tools[0]
    expect(gemCodex?.configSource).toBe('host-config')
    expect(gemCodex?.updateCommand).toEqual(['npm', 'install', '-g', '@openai/codex@latest'])
    expect(gemCodex?.behind).toBe(true)
    expect(snap.behindCount).toBe(3)

    // Discovered model persisted to models.discovered.json with 7-day `new` badge.
    const discovered = readDiscoveredModels(discoveredModelsPath(dataDir))
    expect(discovered.map((m) => m.id)).toEqual(['openai/gpt-7-discovered'])
    const modelsRes = await fetch(`${base}/api/models`)
    expect(modelsRes.status).toBe(200)
    const catalogBody = (await modelsRes.json()) as {
      models: Array<{ id: string; discovered?: boolean; isNew: boolean }>
    }
    const newModel = catalogBody.models.find((m) => m.id === 'openai/gpt-7-discovered')
    expect(newModel).toMatchObject({ id: 'openai/gpt-7-discovered', discovered: true, isNew: true })

    // A machine can wake, restart or become independently managed during the registry cache window.
    expect(snap.checking).toBe(false)
    const initialCalls = registryCalls
    const guest = state.hosts[0]!
    guest.state = 'powered_off'
    expect((await service.getStatus()).behindCount).toBe(2)
    guest.state = 'connected'
    const online = await service.getStatus()
    expect(online.hosts[1]).toMatchObject({ online: true, tools: [{ behind: true }] })
    expect(online.behindCount).toBe(3)
    expect(registryCalls).toBe(initialCalls)
    // Older workers can run sessions before supporting the versions endpoint.
    guest.since++
    Reflect.deleteProperty(state.toolVersions, guest.name)
    const missing = await service.getStatus()
    expect(missing.hosts[1]).toMatchObject({ online: true, versionsUnavailable: true, tools: [] })
    expect(missing.behindCount).toBe(2)
    guest.peerHub = true
    await expect(service.startRun([{ host: guest.name, tool: 'codex' }])).rejects.toThrow(
      'not managed by this hub',
    )
  })

  it('runs updates via transient systemd unit, streams SSE logs, distinguishes updated/unchanged/failed, and skips off hosts', async () => {
    const dataDir = makeTempDir()
    let nowMs = Date.parse('2026-12-11T15:00:00.000Z')
    const ranArgvs: string[][] = []

    const state = {
      hostname: 'davion-sidarli',
      hosts: [
        {
          name: 'agent-work',
          hostname: 'agent-work',
          ssh: 'agent-work',
          control: '/run/user/1000/aico/fleet/agent-work/exec.sock',
          state: 'powered_off' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
      ],
      sessions: [],
      toolVersions: {
        local: {
          hostname: 'davion-sidarli',
          checkedAt: nowMs,
          items: [
            {
              slug: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              aliases: ['claude'],
              launchable: true,
              installedVersion: '2.1.345',
              rawVersion: '2.1.345',
              installPath: '/home/k/.local/bin/claude',
              resolvedPath: '/home/k/.local/share/claude/versions/2.1.345',
              updateConfig: {
                installPath: '/home/k/.local/bin/claude',
                updateCommand: ['/home/k/.local/bin/claude', 'update'],
                inPlaceNpm: false,
                latestPackage: '@anthropic-ai/claude-code',
                source: 'discovered' as const,
              },
            },
            {
              slug: 'codex',
              name: 'Codex',
              enabled: true,
              aliases: [],
              launchable: true,
              installedVersion: '0.174.0',
              rawVersion: '0.174.0',
              installPath: '/home/k/.local/bin/codex',
              resolvedPath: '/home/k/.local/lib/node_modules/@openai/codex/bin/codex.js',
              updateConfig: {
                installPath: '/home/k/.local/bin/codex',
                updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
                inPlaceNpm: true,
                latestPackage: '@openai/codex',
                source: 'discovered' as const,
              },
            },
          ],
        },
      },
    }

    let mode: 'update' | 'unchanged' | 'fail' | 'downgrade' | 'missing' | 'reject' = 'update'
    const router = new Router()
    const service = registerProviderUpdateRoutes(router, {
      tether: makeFakeTether(state),
      dataDir,
      localHostName: 'davion-sidarli',
      now: () => ++nowMs,
      fetchLatestVersion: async (pkg) =>
        pkg === '@anthropic-ai/claude-code' ? '2.1.350' : '0.175.0',
      runCommand: async (argv, onLine) => {
        ranArgvs.push(argv)
        onLine('downloading update…')
        if (mode === 'reject') throw new Error('runner unavailable')
        if (mode === 'missing' || mode === 'downgrade') {
          const item = state.toolVersions.local.items.find((i) => i.slug === 'codex')
          if (item) item.installedVersion = mode === 'missing' ? '' : '0.173.0'
        }
        if (mode === 'fail') {
          onLine('network error')
          return { code: 1, error: 'exited with code 1' }
        }
        if (mode === 'update') {
          const item = state.toolVersions.local.items.find((i) => i.slug === 'claude-code')
          if (item) item.installedVersion = '2.1.350'
        }
        onLine('finished')
        return { code: 0 }
      },
    })
    const base = await startRouter(router)

    // A stale, now-off selection must not turn into an update of all online tools.
    const skipped = await service.startRun([{ host: 'agent-work', tool: 'codex' }])
    expect(skipped.run.outcome).toBe('skipped')
    await expect(service.startRun([])).rejects.toThrow('No updatable tools selected')
    expect(ranArgvs).toEqual([])

    // 1. Successful update + off-host skipped calmly
    const start1 = await fetch(`${base}/api/provider-updates/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { host: 'local', tool: 'claude-code' },
          { host: 'agent-work', tool: 'claude-code' },
        ],
      }),
    })
    expect(start1.status).toBe(202)
    const { runId: run1 } = (await start1.json()) as { runId: string }

    // Stream SSE log until completion
    const sseText = await (await fetch(`${base}/api/provider-updates/log/${run1}?stream=1`)).text()
    expect(sseText).toContain('event: log')
    expect(sseText).toContain('downloading update…')
    expect(sseText).toContain('event: done')

    const log1 = (await (await fetch(`${base}/api/provider-updates/log/${run1}`)).json()) as {
      run: {
        outcome: string
        targets: Array<{ host: string; outcome: string; afterVersion: string | null }>
      }
      lines: string[]
    }
    expect(log1.run.outcome).toBe('updated')
    expect(log1.run.targets).toEqual([
      expect.objectContaining({ host: 'local', outcome: 'updated', afterVersion: '2.1.350' }),
      expect.objectContaining({ host: 'agent-work', outcome: 'skipped_off' }),
    ])
    expect(ranArgvs[0]?.slice(0, 6)).toEqual([
      'systemd-run',
      '--user',
      '--no-ask-password',
      '--collect',
      '--wait',
      '--pipe',
    ])

    // 2. Unchanged exit 0 (version didn't advance)
    mode = 'unchanged'
    const start2 = await fetch(`${base}/api/provider-updates/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: [{ host: 'local', tool: 'codex' }] }),
    })
    const { runId: run2 } = (await start2.json()) as { runId: string }
    await (await fetch(`${base}/api/provider-updates/log/${run2}?stream=1`)).text()
    const log2 = (await (await fetch(`${base}/api/provider-updates/log/${run2}`)).json()) as {
      run: { outcome: string }
    }
    expect(log2.run.outcome).toBe('unchanged')

    // 3. Failed command
    mode = 'fail'
    const start3 = await fetch(`${base}/api/provider-updates/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: [{ host: 'local', tool: 'codex' }] }),
    })
    const { runId: run3 } = (await start3.json()) as { runId: string }
    await (await fetch(`${base}/api/provider-updates/log/${run3}?stream=1`)).text()
    const log3 = (await (await fetch(`${base}/api/provider-updates/log/${run3}`)).json()) as {
      run: { outcome: string; targets: Array<{ outcome: string; error: string | null }> }
    }
    expect(log3.run.outcome).toBe('failed')
    expect(log3.run.targets[0]?.outcome).toBe('failed')

    // A successful process exit alone is not evidence of a successful upgrade.
    for (const result of ['downgrade', 'missing', 'reject'] as const) {
      const codexItem = state.toolVersions.local.items.find((i) => i.slug === 'codex')
      if (codexItem) codexItem.installedVersion = '0.174.0'
      mode = result
      const { runId } = await service.startRun([{ host: 'local', tool: 'codex' }])
      await (await fetch(`${base}/api/provider-updates/log/${runId}?stream=1`)).text()
      const run = service.getRunLog(runId)?.run
      expect(run).toMatchObject({ completed: 1, status: 'done', outcome: 'failed' })
      expect(run?.targets[0]?.error).toBeTruthy()
      expect((await service.getStatus()).activeRun).toBeNull()
    }
  })

  it('preserves manual forceLatest across in-flight background checks, never caches failed npm lookups, and marks failed lookups visibly unknown', async () => {
    const dataDir = makeTempDir()
    let nowMs = Date.parse('2026-12-19T12:00:00.000Z')
    let latest: string | null | 'throw' = '2.1.350'
    let fetchCalls = 0
    let gateProbe: () => void = () => {}
    let probeGate: Promise<void> | null = null

    const state = {
      hostname: 'davion-sidarli',
      hosts: [
        {
          name: 'kasadis-gem',
          hostname: 'kasadis-gem',
          ssh: 'kasadis-gem',
          control: '/run/user/1000/aico/fleet/kasadis-gem/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
      ],
      sessions: [] as Partial<SessionDescriptor>[],
      toolVersions: {
        local: {
          hostname: 'davion-sidarli',
          checkedAt: nowMs,
          items: [
            {
              slug: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              aliases: ['claude'],
              launchable: true,
              installedVersion: '2.1.350',
              rawVersion: '2.1.350',
              installPath: '/home/k/.local/bin/claude',
              resolvedPath: '/home/k/.local/share/claude/versions/2.1.350',
              updateConfig: {
                installPath: '/home/k/.local/bin/claude',
                updateCommand: ['/home/k/.local/bin/claude', 'update'],
                inPlaceNpm: false,
                latestPackage: '@anthropic-ai/claude-code',
                source: 'discovered' as const,
              },
            },
          ],
        },
        'kasadis-gem': {
          hostname: 'kasadis-gem',
          checkedAt: nowMs,
          items: [
            {
              slug: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              aliases: ['claude'],
              launchable: true,
              installedVersion: '2.1.350',
              rawVersion: '2.1.350',
              installPath: '/home/k/.local/bin/claude',
              resolvedPath: '/home/k/.local/share/claude/versions/2.1.350',
              updateConfig: {
                installPath: '/home/k/.local/bin/claude',
                updateCommand: ['/home/k/.local/bin/claude', 'update'],
                inPlaceNpm: false,
                latestPackage: '@anthropic-ai/claude-code',
                source: 'discovered' as const,
              },
            },
          ],
        },
      },
    }

    const baseTether = makeFakeTether(state)
    const service = registerProviderUpdateRoutes(new Router(), {
      tether: {
        hostRoster: () => baseTether.hostRoster(),
        listSessions: () => baseTether.listSessions(),
        request: async <T>(method: string, path: string) => {
          if (probeGate) await probeGate
          return baseTether.request<T>(method, path)
        },
      },
      dataDir,
      localHostName: 'davion-sidarli',
      fleetConfigPath: join(dataDir, 'no-fleet.json'),
      fleetAllowlistPath: join(dataDir, 'no-pins.json'),
      now: () => nowMs,
      fetchLatestVersion: async () => {
        fetchCalls++
        if (latest === 'throw') throw new Error('dns failure')
        return latest
      },
    })

    // Seed valid cache (currently up to date at 2.1.350).
    const initial = await service.getStatus()
    expect(initial.behindCount).toBe(0)
    expect(initial.hosts[0]?.tools[0]).toMatchObject({
      installedVersion: '2.1.350',
      latestVersion: '2.1.350',
      behind: false,
    })
    expect(fetchCalls).toBe(1)

    // Start a slow non-forced check while a newer version publishes; two concurrent manual forces
    // must NOT be swallowed by the in-flight cached lookup and should coalesce into one forced run.
    probeGate = new Promise<void>((resolve) => {
      gateProbe = resolve
    })
    latest = '2.1.351'
    const bgCheck = service.check({ forceLatest: false })
    const forced1 = service.check({ forceLatest: true })
    const forced2 = service.check({ forceLatest: true })
    gateProbe()
    probeGate = null

    const [bgSnap, f1Snap, f2Snap] = await Promise.all([bgCheck, forced1, forced2])
    expect(bgSnap.hosts[0]?.tools[0]?.latestVersion).toBe('2.1.350')
    expect(f1Snap.hosts[0]?.tools[0]).toMatchObject({ latestVersion: '2.1.351', behind: true })
    expect(f2Snap.hosts[0]?.tools[0]).toMatchObject({ latestVersion: '2.1.351', behind: true })
    expect(f1Snap.behindCount).toBe(2)
    expect(fetchCalls).toBe(2)

    // Take remote offline, then fail npm lookup on manual force (null and throw):
    // stale cached latestVersion must clear to null (visibly unknown, not current).
    const remoteHost = state.hosts[0]
    if (remoteHost) remoteHost.state = 'powered_off' as unknown as 'connected'
    for (const failure of [null, 'throw'] as const) {
      latest = failure
      const failed = await service.check({ forceLatest: true })
      expect(failed.behindCount).toBe(0)
      expect(failed.hosts[0]?.versionsUnavailable).toBe(false)
      expect(failed.hosts[0]?.tools[0]).toMatchObject({
        latestPackage: '@anthropic-ai/claude-code',
        latestVersion: null,
        behind: false,
      })
      expect(failed.hosts[1]?.tools[0]).toMatchObject({
        latestPackage: '@anthropic-ai/claude-code',
        latestVersion: null,
        behind: false,
      })
    }

    // Only 5s later (well inside 30m TTL), npm recovers: a non-forced check must immediately retry
    // instead of serving a 30-minute negative cache.
    nowMs += 5_000
    latest = '2.1.352'
    const callsBeforeRecovery = fetchCalls
    const recovered = await service.check({ forceLatest: false })
    expect(fetchCalls).toBe(callsBeforeRecovery + 1)
    expect(recovered.behindCount).toBe(1)
    expect(recovered.hosts[0]?.tools[0]).toMatchObject({
      latestVersion: '2.1.352',
      behind: true,
    })
  })

  it('blocks overlapping starts through post-check and clears running with accurate outcome on post-check or runner failure', async () => {
    const dataDir = makeTempDir()
    let nowMs = Date.parse('2026-12-19T12:00:00.000Z')
    let stallRoster: () => void = () => {}
    let rosterGate: Promise<void> | null = null
    let stallPostCheck: () => void = () => {}
    let postCheckGate: Promise<void> | null = null
    let failPostCheck = false
    let syncThrowCmd = false
    let updatedOnce = false

    const state = {
      hostname: 'davion-sidarli',
      hosts: [] as Array<HostInfo & { peerHub?: boolean }>,
      sessions: [] as Partial<SessionDescriptor>[],
      toolVersions: {
        local: {
          hostname: 'davion-sidarli',
          checkedAt: nowMs,
          items: [
            {
              slug: 'claude-code',
              name: 'Claude Code',
              enabled: true,
              aliases: ['claude'],
              launchable: true,
              installedVersion: '2.1.345',
              rawVersion: '2.1.345',
              installPath: '/home/k/.local/bin/claude',
              resolvedPath: '/home/k/.local/share/claude/versions/2.1.345',
              updateConfig: {
                installPath: '/home/k/.local/bin/claude',
                updateCommand: ['/home/k/.local/bin/claude', 'update'],
                inPlaceNpm: false,
                latestPackage: '@anthropic-ai/claude-code',
                source: 'discovered' as const,
              },
            },
          ],
        },
      },
    }

    const baseTether = makeFakeTether(state)
    const router = new Router()
    const service = registerProviderUpdateRoutes(router, {
      tether: {
        hostRoster: async () => {
          if (rosterGate) await rosterGate
          if (failPostCheck && updatedOnce) throw new Error('tether restarting')
          return baseTether.hostRoster()
        },
        listSessions: () => baseTether.listSessions(),
        request: async <T>(method: string, path: string) => {
          if (postCheckGate && updatedOnce && path.includes('models=1')) await postCheckGate
          return baseTether.request<T>(method, path)
        },
      },
      dataDir,
      localHostName: 'davion-sidarli',
      fleetConfigPath: join(dataDir, 'no-fleet.json'),
      fleetAllowlistPath: join(dataDir, 'no-pins.json'),
      now: () => ++nowMs,
      fetchLatestVersion: async () => '2.1.350',
      runCommand: (_argv, onLine) => {
        if (syncThrowCmd) throw new Error('spawn exploded synchronously')
        onLine('upgrading…')
        const claude = state.toolVersions.local.items[0]
        if (claude) claude.installedVersion = '2.1.350'
        updatedOnce = true
        return Promise.resolve({ code: 0 })
      },
    })
    const base = await startRouter(router)

    // 1. Overlap during async startRun setup is rejected with 409; overlap during post-check is also 409.
    rosterGate = new Promise<void>((resolve) => {
      stallRoster = resolve
    })
    postCheckGate = new Promise<void>((resolve) => {
      stallPostCheck = resolve
    })
    const firstStart = service.startRun([{ host: 'local', tool: 'claude-code' }])
    await expect(service.startRun([{ host: 'local', tool: 'claude-code' }])).rejects.toThrow(
      'already running',
    )
    stallRoster()
    rosterGate = null
    const { runId: run1 } = await firstStart

    // Wait for target command + single-tool verification to reach post-check stall.
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(service.getRunLog(run1)?.run.status).toBe('running')
    await expect(service.startRun([{ host: 'local', tool: 'claude-code' }])).rejects.toThrow(
      'already running',
    )

    const streamPromise = fetch(`${base}/api/provider-updates/log/${run1}?stream=1`).then((r) =>
      r.text(),
    )
    stallPostCheck()
    postCheckGate = null
    const sse1 = await streamPromise
    expect(sse1).toContain('event: done')
    expect(service.getRunLog(run1)?.run).toMatchObject({ status: 'done', outcome: 'updated' })
    const afterRun1 = await service.getStatus()
    expect(afterRun1.activeRun).toBeNull()
    expect(afterRun1.behindCount).toBe(0)

    // 2. Post-check failure after a successful update still clears activeRun and retains outcome: 'updated'.
    const localClaude = state.toolVersions.local.items[0]
    if (localClaude) localClaude.installedVersion = '2.1.345'
    updatedOnce = false
    failPostCheck = true
    const { runId: run2 } = await service.startRun([{ host: 'local', tool: 'claude-code' }])
    const sse2 = await (await fetch(`${base}/api/provider-updates/log/${run2}?stream=1`)).text()
    expect(sse2).toContain('event: done')
    expect(service.getRunLog(run2)?.run).toMatchObject({ status: 'done', outcome: 'updated' })
    failPostCheck = false
    expect((await service.getStatus()).activeRun).toBeNull()

    // 3. Synchronous runner throw clears activeRun with outcome: 'failed' instead of wedging at 409.
    if (localClaude) localClaude.installedVersion = '2.1.345'
    updatedOnce = false
    syncThrowCmd = true
    const { runId: run3 } = await service.startRun([{ host: 'local', tool: 'claude-code' }])
    const sse3 = await (await fetch(`${base}/api/provider-updates/log/${run3}?stream=1`)).text()
    expect(sse3).toContain('event: done')
    expect(service.getRunLog(run3)?.run).toMatchObject({ status: 'done', outcome: 'failed' })
    expect((await service.getStatus()).activeRun).toBeNull()

    // Next run is not wedged after failure.
    syncThrowCmd = false
    const { runId: run4 } = await service.startRun([{ host: 'local', tool: 'claude-code' }])
    await (await fetch(`${base}/api/provider-updates/log/${run4}?stream=1`)).text()
    expect(service.getRunLog(run4)?.run).toMatchObject({ status: 'done', outcome: 'updated' })
  })

  it('rejects explicit targets that are already current or unverified, refreshes sessions on cached GET, keeps nonzero remote errors after disconnect, and enforces effective Fleet pins', async () => {
    const dataDir = makeTempDir()
    const fleetConfigPath = join(dataDir, 'fleet.json')
    const fleetAllowlistPath = join(dataDir, 'fleet-peers.json')
    const nowMs = Date.parse('2026-12-19T12:00:00.000Z')

    writeFileSync(
      fleetConfigPath,
      JSON.stringify({
        machine: 'davion-sidarli',
        allowlist: fleetAllowlistPath,
        peers: [
          { name: 'wan-legacy', wan: true },
          { name: 'personal-wan', wan: true, personal: true },
          { name: 'kasadis-gem' },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      fleetAllowlistPath,
      JSON.stringify({
        pins: [
          { name: 'collab-pin', role: 'collaborator' },
          { name: 'wan-legacy', role: 'full' },
          { name: 'personal-wan', role: 'full' },
          { name: 'kasadis-gem', role: 'worker' },
        ],
      }),
      'utf8',
    )

    let latestCodex: string | null = '0.175.0'
    let failSessions = false
    let toolVersionReads = 0
    let remoteMode: 'fail-disconnect' | 'ok-disconnect' = 'fail-disconnect'
    const ranArgvs: string[][] = []

    const state = {
      hostname: 'davion-sidarli',
      hosts: [
        {
          name: 'collab-pin',
          hostname: 'collab-pin',
          ssh: 'collab-pin',
          control: '/run/user/1000/aico/fleet/collab-pin/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
        {
          name: 'wan-legacy',
          hostname: 'wan-legacy',
          ssh: 'wan-legacy',
          control: '/run/user/1000/aico/fleet/wan-legacy/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
        {
          name: 'personal-wan',
          hostname: 'personal-wan',
          ssh: 'personal-wan',
          control: '/run/user/1000/aico/fleet/personal-wan/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
        {
          name: 'kasadis-gem',
          hostname: 'kasadis-gem',
          ssh: 'kasadis-gem',
          control: '/run/user/1000/aico/fleet/kasadis-gem/exec.sock',
          state: 'connected' as const,
          since: 1,
          listedAt: 1,
          sessions: 0,
          error: null,
          wake: null,
        },
      ],
      sessions: [] as Partial<SessionDescriptor>[],
      toolVersions: {
        local: {
          hostname: 'davion-sidarli',
          checkedAt: nowMs,
          items: [
            {
              slug: 'codex',
              name: 'Codex',
              enabled: true,
              aliases: ['openai-codex'],
              launchable: true,
              installedVersion: '0.174.0',
              rawVersion: '0.174.0',
              installPath: '/home/k/.local/bin/codex',
              resolvedPath: '/home/k/.local/lib/node_modules/@openai/codex/bin/codex.js',
              updateConfig: {
                installPath: '/home/k/.local/bin/codex',
                updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
                inPlaceNpm: true,
                latestPackage: '@openai/codex',
                source: 'discovered' as const,
              },
            },
          ],
        },
        'personal-wan': {
          hostname: 'personal-wan',
          checkedAt: nowMs,
          items: [],
        },
        'kasadis-gem': {
          hostname: 'kasadis-gem',
          checkedAt: nowMs,
          items: [
            {
              slug: 'codex',
              name: 'Codex',
              enabled: true,
              aliases: [],
              launchable: true,
              installedVersion: '0.174.0',
              rawVersion: '0.174.0',
              installPath: '/usr/local/bin/codex',
              resolvedPath: '/usr/local/bin/codex',
              updateConfig: {
                installPath: '/usr/local/bin/codex',
                updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
                inPlaceNpm: true,
                latestPackage: '@openai/codex',
                source: 'discovered' as const,
              },
            },
          ],
        },
      } as Record<string, TetherToolVersionsPayload>,
    }

    const baseTether = makeFakeTether(state)
    const router = new Router()
    const service = registerProviderUpdateRoutes(router, {
      tether: {
        hostRoster: () => baseTether.hostRoster(),
        listSessions: async () => {
          if (failSessions) throw new Error('tether busy')
          return baseTether.listSessions()
        },
        request: async <T>(method: string, path: string) => {
          toolVersionReads++
          return baseTether.request<T>(method, path)
        },
      },
      dataDir,
      localHostName: 'davion-sidarli',
      fleetConfigPath,
      fleetAllowlistPath,
      now: () => nowMs,
      fetchLatestVersion: async () => latestCodex,
      runCommand: async (argv) => {
        ranArgvs.push(argv)
        const gem = state.hosts.find((h) => h.name === 'kasadis-gem')
        if (gem) gem.state = 'offline' as unknown as 'connected'
        Reflect.deleteProperty(state.toolVersions, 'kasadis-gem')
        if (remoteMode === 'fail-disconnect') {
          return { code: 1, error: 'npm ERR! EACCES' }
        }
        return { code: 0 }
      },
    })
    const base = await startRouter(router)

    // #8: Collaborator pin and non-personal WAN peer are excluded even without peerHub on HostInfo.
    const snap = await service.getStatus()
    expect(snap.hosts.map((h) => h.host)).toEqual(['local', 'personal-wan', 'kasadis-gem'])
    await expect(service.startRun([{ host: 'collab-pin', tool: 'codex' }])).rejects.toThrow(
      'not managed by this hub',
    )
    await expect(service.startRun([{ host: 'wan-legacy', tool: 'codex' }])).rejects.toThrow(
      'not managed by this hub',
    )

    // #3: Cached GET refreshes live sessions (including aliases) without re-probing tool versions,
    // and surfaces sessionsUnavailable + fail-safe warnInPlaceNpm when listSessions() fails.
    const readsBefore = toolVersionReads
    state.sessions = [{ id: 's1', tool: 'openai-codex', status: 'running', host: null }]
    const withSession = await service.getStatus()
    expect(toolVersionReads).toBe(readsBefore)
    expect(withSession.sessionsUnavailable).toBeUndefined()
    expect(withSession.hosts[0]).toMatchObject({ liveSessions: 1 })
    expect(withSession.hosts[0]?.tools[0]).toMatchObject({
      liveSessions: 1,
      warnInPlaceNpm: true,
    })

    failSessions = true
    const unavailableSessions = await service.getStatus()
    expect(unavailableSessions.sessionsUnavailable).toBe(true)
    expect(unavailableSessions.hosts[0]).toMatchObject({
      sessionsUnavailable: true,
      liveSessions: 0,
    })
    expect(unavailableSessions.hosts[0]?.tools[0]).toMatchObject({
      liveSessions: 0,
      warnInPlaceNpm: true,
    })
    failSessions = false
    state.sessions = []
    expect((await service.getStatus()).sessionsUnavailable).toBeUndefined()

    // #6: Nonzero exit + remote disconnect stays 'failed' (never swallowed as skipped_off).
    remoteMode = 'fail-disconnect'
    const { runId: failRun } = await service.startRun([{ host: 'kasadis-gem', tool: 'codex' }])
    await (await fetch(`${base}/api/provider-updates/log/${failRun}?stream=1`)).text()
    expect(service.getRunLog(failRun)?.run).toMatchObject({ status: 'done', outcome: 'failed' })
    expect(service.getRunLog(failRun)?.run.targets[0]).toMatchObject({
      outcome: 'failed',
      error: 'npm ERR! EACCES',
    })

    // The command already ran before disconnect. Do not claim it was skipped or verified.
    const gem = state.hosts.find((h) => h.name === 'kasadis-gem')
    if (gem) gem.state = 'connected'
    state.toolVersions['kasadis-gem'] = {
      hostname: 'kasadis-gem',
      checkedAt: nowMs,
      items: [
        {
          slug: 'codex',
          name: 'Codex',
          enabled: true,
          aliases: [],
          launchable: true,
          installedVersion: '0.174.0',
          rawVersion: '0.174.0',
          installPath: '/usr/local/bin/codex',
          resolvedPath: '/usr/local/bin/codex',
          updateConfig: {
            installPath: '/usr/local/bin/codex',
            updateCommand: ['npm', 'install', '-g', '@openai/codex@latest'],
            inPlaceNpm: true,
            latestPackage: '@openai/codex',
            source: 'discovered',
          },
        },
      ],
    }
    remoteMode = 'ok-disconnect'
    const { runId: okDisconnectRun } = await service.startRun([
      { host: 'kasadis-gem', tool: 'codex' },
    ])
    await (await fetch(`${base}/api/provider-updates/log/${okDisconnectRun}?stream=1`)).text()
    expect(service.getRunLog(okDisconnectRun)?.run).toMatchObject({
      outcome: 'unverified',
      targets: [{ outcome: 'unverified', afterVersion: null, error: null }],
    })

    // #2: Explicit targets require fresh behind && canUpdate (prevents known-current retries).
    const runsBeforeRejects = ranArgvs.length
    const localCodex = state.toolVersions.local?.items[0]
    if (localCodex) localCodex.installedVersion = '0.175.0'
    await expect(service.startRun([{ host: 'local', tool: 'codex' }])).rejects.toThrow(
      'already up to date',
    )
    if (localCodex) localCodex.installedVersion = '0.174.0'
    latestCodex = null
    await service.check({ forceLatest: true })
    await expect(service.startRun([{ host: 'local', tool: 'codex' }])).rejects.toThrow(
      'Latest version of Codex on davion-sidarli is unavailable',
    )
    latestCodex = '0.175.0'
    if (localCodex) localCodex.installedVersion = ''
    await expect(service.startRun([{ host: 'local', tool: 'codex' }])).rejects.toThrow(
      'Installed version of Codex on davion-sidarli is unavailable',
    )
    expect(ranArgvs.length).toBe(runsBeforeRejects)

    // #8 fail-closed: unreadable/corrupt allowlist excludes remote peers.
    writeFileSync(fleetAllowlistPath, '{broken json', 'utf8')
    const failClosed = await service.getStatus()
    expect(failClosed.hosts.map((h) => h.host)).toEqual(['local'])
  })

  it('restricts /api/provider-updates* to hub owners while allowing collaborators to read /api/models', async () => {
    const dataDir = makeTempDir()
    const router = new Router()
    registerProviderUpdateRoutes(router, {
      tether: makeFakeTether({
        hostname: 'davion-sidarli',
        hosts: [],
        sessions: [],
        toolVersions: { local: { hostname: 'davion-sidarli', checkedAt: 1, items: [] } },
      }),
      dataDir,
      localHostName: 'davion-sidarli',
    })
    const collaborator: RequestUser = {
      email: 'nate@example.com',
      name: 'Nate',
      role: 'collaborator',
      mode: 'cloudflare-access',
      multiUser: true,
      permissions: {
        projects: [],
        hosts: [],
        interactiveTerminals: false,
        managePreviews: false,
        linkPeerHub: false,
        viewChanges: false,
        reviewChanges: false,
        yourSessions: 'hidden',
        yourSessionsByProject: {},
      },
    }
    const base = await startRouter(router, collaborator)

    expect((await fetch(`${base}/api/provider-updates`)).status).toBe(403)
    expect((await fetch(`${base}/api/provider-updates/check`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${base}/api/provider-updates/run`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${base}/api/provider-updates/log/abc`)).status).toBe(403)
    expect((await fetch(`${base}/api/models`)).status).toBe(200)
  })
})

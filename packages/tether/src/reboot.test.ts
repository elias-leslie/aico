import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Placement } from '@aico/fleet/hub/placement'
import {
  getWidget,
  insertWidget,
  removeWidget,
  reserveRootRequest,
  setWidgetName,
  setWidgetProject,
} from '@aico/session-engine/catalog'
import {
  type ContinuitySnapshot,
  currentBootId,
  RESUME_PROMPT,
  type RestoreReport,
  readJsonFile,
  writeJsonFile,
} from '@aico/session-engine/continuity'
import type { AbandonedScope } from '@aico/session-engine/engine'
import { rootLaunchEnvironment } from '@aico/session-engine/root-launch'
import { generationOf } from '@aico/session-engine/running-session'
import { initStore } from '@aico/session-engine/testing'
import { agentName } from '@aico/shared/agent-name'
import { AgentAdmissionDenied } from '@aico/shared/host-pressure'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LifecycleApiContext } from './lifecycle-api'
import { Continuity } from './reboot'
import { Recovery } from './recovery'
import { MACHINE_DOWN, SERVER_LOST } from './recovery-facts'

const h = vi.hoisted(() => ({
  status: 'pending',
  exit: 78,
  agent: false,
  stopping: false,
  bootId: 'current-boot',
  probe: null as
    | null
    | { kind: 'waiting'; reason: string }
    | { kind: 'running'; pid: number; resumeId: string },
  launches: [] as string[],
  ensure: vi.fn(),
  respawn: vi.fn(),
}))
vi.mock('@aico/session-engine/engine', () => ({
  ensureSessionSerialized: (...args: unknown[]) => h.ensure(...args),
  respawnAndRelaunch: (...args: unknown[]) => h.respawn(...args),
  lastEnsureFailure: () => undefined,
  verifiedCurrentManagedPane: async () => (h.status === 'running' ? { pid: 99999999 } : null),
  verifySessionStatus: async () => h.status,
  agentExitOf: () => (h.agent ? { state: 'started' } : { state: 'exit', status: h.exit }),
  whenReady: async () => {},
}))
vi.mock('@aico/session-engine/continuity', async (original) => ({
  ...(await original<typeof import('@aico/session-engine/continuity')>()),
  observeAgent: () =>
    h.agent
      ? { pid: 7, resumeId: '3e0161b0-9591-4f68-a80a-656951537274', idle: null, blocked: false }
      : null,
  currentBootId: () => h.bootId,
}))
vi.mock('@aico/session-engine/entry-agent', () => ({
  probeEntryAgent: async () => h.probe ?? { kind: 'unconfigured' },
}))

const ID = 'b0070001'
const RESUME = '3e0161b0-9591-4f68-a80a-656951537274'
let dir: string
let now: number
let service: Continuity

function continuity(
  sleep: (ms: number) => Promise<void> = async (ms) => {
    now += ms
  },
  changed?: (id: string) => void,
) {
  return new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
    headless: true,
    now: () => now,
    changed,
    sleep,
    log: () => {},
    hostStopping: async () => h.stopping,
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tether-reboot-'))
  initStore(join(dir, 'catalog.db'))
  insertWidget(ID, 'pi')
  mkdirSync(join(dir, 'state'))
  now = 1000
  h.status = 'pending'
  h.exit = 78
  h.agent = false
  h.stopping = false
  h.bootId = 'current-boot'
  h.probe = null
  h.launches = []
  h.ensure.mockReset().mockImplementation(async () => {
    h.status = 'running'
    h.launches.push(rootLaunchEnvironment(ID).AICO_ROOT_RESUME_SESSION_ID ?? '')
    return true
  })
  h.respawn.mockReset().mockImplementation(async () => {
    h.launches.push(rootLaunchEnvironment(ID).AICO_ROOT_RESUME_SESSION_ID ?? '')
    return { status: 'replaced' }
  })
  writeJsonFile(join(dir, 'continuity.json'), {
    v: 1,
    bootId: 'old',
    updatedAt: now,
    sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now }],
  })
  service = continuity()
})

it('an unreadable session record is kept and said out loud, not read as nothing running', async () => {
  writeFileSync(join(dir, 'continuity.json'), '')
  const logged: string[] = []
  const service = new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
    headless: true,
    now: () => now,
    sleep: async () => {},
    log: (line: string) => logged.push(line),
  })
  await service.restoreAfterStart()
  expect(existsSync(join(dir, 'continuity.json'))).toBe(false)
  expect(readFileSync(join(dir, 'continuity.json.unreadable'), 'utf8')).toBe('')
  expect(logged.join('\n')).toMatch(/can't be read/)
})

it('rebooks durable needs before resuming when both the booking and runtime are initially unavailable', async () => {
  removeWidget(ID)
  reserveRootRequest(
    {
      requestId: 'synthetic-root',
      digest: 'a'.repeat(64),
      widgetId: ID,
      logicalSessionId: 'synthetic-logical',
      role: 'test',
      leadRootReference: null,
      facetCapsuleRef: null,
      createdAt: now,
      origin: 'aico',
    },
    'pi',
    'synthetic',
    dir,
  )
  const settings = new Map<string, string>([
    [
      'placement_intents',
      JSON.stringify({
        'synthetic-root': {
          host: 'local',
          needs: { memBytes: 1024 ** 3, cpu: 1, caps: [] },
        },
      }),
    ],
  ])
  let healthy = false
  const placement = new Placement({
    env: { TETHER_PLACEMENT_FILE: join(dir, 'placement.json'), XDG_RUNTIME_DIR: join(dir, 'run') },
    settings: {
      get: (key) => settings.get(key) ?? null,
      put: (key, value) => {
        settings.set(key, value)
      },
    },
    hostNames: () => [],
    peer: () => null,
    existingHost: () => null,
    localRoot: () => 'live',
    now: () => now,
    log: () => {},
    cpu: () => ({ cpus: 8, load5: 0 }),
    readText: async () =>
      JSON.stringify({
        v: 1,
        state: healthy ? 'green' : 'red',
        admit: healthy,
        mem_available_gib: 20,
        updated_at: now / 1000,
        expires_at: now / 1000 + 60,
        reason: 'synthetic readiness',
      }),
  })
  h.exit = 75
  h.respawn.mockImplementation(async () => {
    h.agent = true
    return { status: 'replaced' }
  })
  service = new Continuity({ paths: { stateDir: dir }, placement } as LifecycleApiContext, {
    headless: true,
    now: () => now,
    log: () => {},
    sleep: async (ms) => {
      now += ms
      expect(now).toBeLessThan(120_000)
      expect(readJsonFile<RestoreReport>(join(dir, 'restore.json'))?.restored).toEqual([])
      if (!healthy) {
        expect(h.ensure).not.toHaveBeenCalled()
        healthy = true
      }
    },
  })
  const report = await service.restoreAfterStart()
  expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
  expect(placement.list()).toMatchObject([
    { requestId: 'synthetic-root', memBytes: 1024 ** 3, cpu: 1, state: 'held' },
  ])
  expect(h.launches.every((id) => id === RESUME)).toBe(true)
})
afterEach(() => {
  service.stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('the account a restored session wakes to', () => {
  const restored = (settle = vi.fn(), lostNote = vi.fn(async () => null as never)) => {
    const account = vi.fn(async () => ({ prompt: 'TRUE ACCOUNT', settle }))
    h.probe = { kind: 'running', pid: 7, resumeId: RESUME }
    service.setRecovery({
      bootAccount: account,
      lostNote,
      retains: () => false,
      hasActiveCrash: () => false,
      inspect: async () => {},
    } as unknown as Recovery)
    const prompts: string[] = []
    h.respawn.mockImplementation(async () => {
      prompts.push(rootLaunchEnvironment(ID).AICO_ROOT_INITIAL_PROMPT ?? '')
      h.agent = true
      return { status: 'replaced' }
    })
    h.ensure.mockImplementation(async () => {
      prompts.push(rootLaunchEnvironment(ID).AICO_ROOT_INITIAL_PROMPT ?? '')
      h.status = 'running'
      h.agent = true
      return true
    })
    return { account, prompts, settle }
  }

  it('a power cut gets the true account, and text counts as shown once the agent is back', async () => {
    const { account, prompts, settle } = restored()
    const report = await service.restoreAfterStart()
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(prompts).toEqual(['TRUE ACCOUNT'])
    expect(account).toHaveBeenCalledWith(ID, RESUME, 1000, MACHINE_DOWN)
    expect(settle).toHaveBeenCalledOnce()
  })

  it('a normal shutdown resumes quietly after vacation without a preparation command', async () => {
    const { account, prompts } = restored()
    h.status = 'running'
    await service.observe()
    h.stopping = true
    await service.shutdown()
    now += 30 * 24 * 3600_000
    h.bootId = 'next-boot'
    h.stopping = false
    h.status = 'pending'
    service = continuity()
    const resumed = restored()
    const report = await service.restoreAfterStart()
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(account).not.toHaveBeenCalled()
    expect(prompts).toEqual([])
    expect(resumed.account).not.toHaveBeenCalled()
    expect(resumed.prompts).toEqual([RESUME_PROMPT])
    expect(RESUME_PROMPT).toMatch(/last turn was complete.*stay idle/i)
    expect(RESUME_PROMPT).not.toMatch(/crash|restart|commit|relaunch/i)
  })

  it('a saved normal shutdown never becomes a crash account at startup', async () => {
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: 'previous-boot',
      updatedAt: now,
      sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now, shutdownAt: now }],
    })
    now += 30 * 24 * 3600_000
    const { account, prompts } = restored()
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
    expect(prompts).toEqual([RESUME_PROMPT])
  })

  it('consumes each successful restore before an immediate subsequent loss', async () => {
    const other = 'b0070002'
    insertWidget(other, 'pi')
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: 'old',
      updatedAt: now,
      sessions: [ID, other].map((id) => ({
        id,
        tool: 'pi',
        resumeId: RESUME,
        observedAt: now,
        shutdownAt: now,
      })),
    })
    const { account } = restored()
    const launch = h.ensure.getMockImplementation()
    h.ensure.mockImplementation(async (id: string) => {
      if (id === other) throw new Error('simulate loss before the second restore finishes')
      return launch?.()
    })
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
    expect(
      readJsonFile<{ sessions: { id: string; shutdownAt?: number }[] }>(
        join(dir, 'continuity.json'),
      )?.sessions.find((s) => s.id === ID)?.shutdownAt,
    ).toBeUndefined()
  })

  it('records normal shutdown even while the disappearing pane is being classified', async () => {
    h.status = 'running'
    h.agent = true
    await service.observe()
    let releaseProbe: (state: string) => void = () => {}
    const probing = new Promise<string>((resolve) => {
      releaseProbe = resolve
    })
    const recovery = new Recovery(
      { paths: { stateDir: dir, runtimeDir: join(dir, 'run') } } as LifecycleApiContext,
      {
        now: () => now,
        log: () => {},
        run: async () => probing,
        engine: { agentExitMarkers: () => [], removeAgentExitMarker: () => {} },
      },
    )
    const event: AbandonedScope = {
      widgetId: ID,
      scopeUnit: `tmux-spawn-${ID}.scope`,
      scopeInvocationId: null,
      tmuxServerId: 'test-server',
      serverUnit: null,
      serverInvocationId: null,
      serverDead: false,
      startup: false,
      at: now,
    }
    const classifying = recovery.onAbandoned(event)
    expect(recovery.retains(ID)).toBe(true)
    service.setRecovery(recovery)
    h.stopping = true
    await service.shutdown()
    releaseProbe('stopping')
    await classifying
    expect(recovery.retains(ID)).toBe(false)
    h.status = 'pending'
    service = continuity()
    const { account } = restored()
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
  })

  it('keeps a session that confirms while the observer is probing shutdown', async () => {
    let finishProbe: (stopping: boolean) => void = () => {}
    let reachedProbe: () => void = () => {}
    const probing = new Promise<void>((resolve) => {
      reachedProbe = resolve
    })
    const answer = new Promise<boolean>((resolve) => {
      finishProbe = resolve
    })
    let probes = 0
    service = new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
      headless: true,
      now: () => now,
      log: () => {},
      hostStopping: async () => {
        if (++probes !== 2) return false
        reachedProbe()
        return answer
      },
    })
    restored()
    h.ensure.mockImplementation(async () => {
      void service.observe()
      await probing
      h.status = 'running'
      h.agent = true
      return true
    })
    const report = await service.restoreAfterStart()
    expect(report?.restored).toHaveLength(1)
    const observation = service.observe()
    finishProbe(false)
    await observation
    expect(
      readJsonFile<ContinuitySnapshot>(join(dir, 'continuity.json'))?.sessions.map((s) => s.id),
    ).toContain(ID)
  })

  it('handles another normal shutdown immediately after a successful restore', async () => {
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: 'previous-boot',
      updatedAt: now,
      sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now, shutdownAt: now }],
    })
    service = new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
      headless: true,
      now: () => now,
      log: () => {},
      hostStopping: async () => true,
    })
    const first = restored()
    expect((await service.restoreAfterStart())?.restored).toHaveLength(1)
    await service.shutdown()
    h.bootId = 'third-boot'
    h.status = 'pending'
    service = continuity()
    const second = restored()
    expect((await service.restoreAfterStart())?.restored).toHaveLength(1)
    expect(first.account).not.toHaveBeenCalled()
    expect(second.account).not.toHaveBeenCalled()
  })

  it('does not discard the saved session when its pane stops before the daemon', async () => {
    h.status = 'running'
    h.agent = true
    await service.observe()
    h.status = 'pending'
    h.stopping = true
    await service.observe()
    await service.shutdown()
    expect(
      readJsonFile<{ sessions: unknown[] }>(join(dir, 'continuity.json'))?.sessions,
    ).toHaveLength(1)
    h.stopping = false
    service = continuity()
    const { account } = restored()
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
  })

  it('freezes the previous snapshot when shutdown begins during an observation', async () => {
    h.status = 'running'
    h.agent = true
    await service.observe()
    h.status = 'pending'
    let probes = 0
    service = new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
      headless: true,
      now: () => now,
      sleep: async () => {},
      log: () => {},
      hostStopping: async () => ++probes > 1,
    })
    await service.observe()
    h.bootId = 'next-boot'
    service = continuity()
    const { account } = restored()
    const report = await service.restoreAfterStart()
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(account).not.toHaveBeenCalled()
  })

  it('a daemon stop while the host is running does not excuse a lost tmux server', async () => {
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: currentBootId(),
      updatedAt: now,
      sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now }],
    })
    await service.shutdown()
    service = continuity()
    const { account } = restored()
    await service.restoreAfterStart()
    expect(account).toHaveBeenCalledWith(ID, RESUME, now, SERVER_LOST)
  })

  it('does not mark an unavailable shutdown probe as an intentional stop', async () => {
    service = new Continuity({ paths: { stateDir: dir } } as LifecycleApiContext, {
      headless: true,
      now: () => now,
      sleep: async () => {},
      log: () => {},
      hostStopping: async () => {
        throw new Error('bus unavailable')
      },
    })
    await service.shutdown()
    service = continuity()
    const { account } = restored()
    await service.restoreAfterStart()
    expect(account).toHaveBeenCalledWith(ID, RESUME, now, MACHINE_DOWN)
  })

  it('does not let a shutdown record older than the session observation hide a failure', async () => {
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: 'old',
      updatedAt: now,
      sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now, shutdownAt: now - 1 }],
    })
    const { account } = restored()
    await service.restoreAfterStart()
    expect(account).toHaveBeenCalledWith(ID, RESUME, now, MACHINE_DOWN)
  })

  it('keeps the normal-stop evidence when restore waits through another daemon restart', async () => {
    writeJsonFile(join(dir, 'continuity.json'), {
      v: 1,
      bootId: 'old',
      updatedAt: now,
      sessions: [{ id: ID, tool: 'pi', resumeId: RESUME, observedAt: now, shutdownAt: now }],
    })
    h.ensure.mockRejectedValue(new AgentAdmissionDenied('busy'))
    service = continuity(async (ms) => {
      now += ms
      service.stop()
    })
    const lost = vi.fn(async () => null as never)
    const recovery = {
      lostNote: lost,
      bootAccount: vi.fn(),
      retains: () => false,
      hasActiveCrash: () => false,
      inspect: async () => {},
    }
    service.setRecovery(recovery as unknown as Recovery)
    const report = await service.restoreAfterStart()
    expect(report?.pending).toHaveLength(1)
    // The observer rebases the file to this boot while retaining pending sessions.
    const snapshot = readJsonFile<ContinuitySnapshot>(join(dir, 'continuity.json'))
    writeJsonFile(join(dir, 'continuity.json'), {
      ...snapshot,
      bootId: currentBootId(),
      updatedAt: now,
    })
    service = continuity()
    const { account, prompts } = restored()
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
    expect(prompts).toEqual([RESUME_PROMPT])
  })

  it('a checkpointed reboot still puts back what was sent, and counts it once shown', async () => {
    writeJsonFile(join(dir, 'checkpoint.json'), { at: now - 60_000 })
    const settle = vi.fn()
    const lostNote = vi.fn(async () => ({ prompt: 'SHORT PLUS LOST', settle }) as never)
    const { prompts } = restored(vi.fn(), lostNote)
    await service.restoreAfterStart()
    expect(lostNote).toHaveBeenCalledWith(ID, RESUME_PROMPT, expect.any(Number))
    expect(prompts).toEqual(['SHORT PLUS LOST'])
    expect(settle).toHaveBeenCalledOnce()
  })

  it('a reboot the agents checkpointed for keeps its short prompt', async () => {
    writeJsonFile(join(dir, 'checkpoint.json'), { at: now - 60_000 })
    const { account, prompts } = restored()
    await service.restoreAfterStart()
    expect(account).not.toHaveBeenCalled()
    expect(prompts).toEqual([RESUME_PROMPT])
    expect(existsSync(join(dir, 'checkpoint.json'))).toBe(false)
  })

  it('an old checkpoint says nothing about this shutdown', async () => {
    writeJsonFile(join(dir, 'checkpoint.json'), { at: now - 3 * 3600_000 })
    const { prompts } = restored()
    await service.restoreAfterStart()
    expect(prompts).toEqual(['TRUE ACCOUNT'])
  })

  it('still resumes on the short prompt when no account can be made', async () => {
    const { prompts, account } = restored()
    account.mockRejectedValue(new Error('no'))
    const report = await service.restoreAfterStart()
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(prompts).toEqual([RESUME_PROMPT])
  })
})

describe('reboot agent readiness', () => {
  it('requires the live probe rather than an old conversation observation from the entry', async () => {
    h.agent = true
    h.probe = { kind: 'waiting', reason: 'no native process yet' }
    service = continuity(async (ms) => {
      now += ms
      expect(readJsonFile<RestoreReport>(join(dir, 'restore.json'))?.restored).toEqual([])
      h.probe = { kind: 'running', pid: 123, resumeId: RESUME }
    })
    expect((await service.restoreAfterStart())?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(now).toBeGreaterThan(1000)
  })

  it('leaves a different live conversation untouched and reports failure', async () => {
    h.agent = true
    h.probe = { kind: 'running', pid: 123, resumeId: '5a7741ea-e6b1-4062-853b-0d9d2e03d549' }
    const report = await service.restoreAfterStart()
    expect(report?.restored).toEqual([])
    expect(report?.failed).toMatchObject([
      { reason: expect.stringContaining('different conversation') },
    ])
    expect(h.respawn).not.toHaveBeenCalled()
  })
  it('keeps confirming when an early probe still names another conversation', async () => {
    h.agent = true
    h.probe = { kind: 'running', pid: 123, resumeId: '5a7741ea-e6b1-4062-853b-0d9d2e03d549' }
    service = continuity(async (ms) => {
      now += ms
      // The resumed conversation shows up on the next look.
      h.probe = { kind: 'running', pid: 123, resumeId: RESUME }
    })
    const report = await service.restoreAfterStart()
    expect(report?.failed).toEqual([])
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(h.respawn).not.toHaveBeenCalled()
  })

  it('reports an entry that exited 78 as failed, never as a restored Pi', async () => {
    const report = await service.restoreAfterStart()
    expect(report?.restored).toEqual([])
    expect(report?.failed).toMatchObject([{ id: ID, reason: expect.stringContaining('78') }])
    expect(getWidget(ID)).toBeDefined()
  })

  it('keeps retrying a transient entry beyond fifteen minutes and resumes the same conversation', async () => {
    h.exit = 75
    service = continuity(async (ms) => {
      now += ms
      await service.observe()
      expect(readJsonFile<RestoreReport>(join(dir, 'restore.json'))?.restored).toEqual([])
      if (now > 20 * 60_000) h.agent = true
    })
    const report = await service.restoreAfterStart()
    expect(now).toBeGreaterThan(20 * 60_000)
    expect(report?.restored).toEqual([{ id: ID, name: null, tool: 'pi', resumed: true }])
    expect(h.respawn).toHaveBeenCalled()
    expect(h.launches.every((id) => id === RESUME)).toBe(true)
  })

  it('settles restoreFinished after the first full pass while a session is still retrying', async () => {
    h.exit = 75
    let finished = false
    let finishedWhileRetrying = false
    service = continuity(async (ms) => {
      now += ms
      await new Promise((resolve) => setImmediate(resolve))
      if (finished) finishedWhileRetrying = true
      h.agent = true
    })
    void service.restoreFinished.then(() => {
      finished = true
    })
    const report = await service.restoreAfterStart()
    // Dead-shell cleanup waits on this; a pending session must not hold it.
    expect(finishedWhileRetrying).toBe(true)
    expect(report?.restored).toMatchObject([{ id: ID }])
  })

  it('resumes a durable pending attempt after Tether restarts at a fallback shell', async () => {
    h.status = 'running'
    h.exit = 75
    writeJsonFile(join(dir, 'restore.json'), {
      v: 1,
      bootId: 'old',
      startedAt: 1,
      finishedAt: null,
      restored: [],
      failed: [],
      pending: [{ id: ID, name: null, tool: 'pi', reason: 'entry exited 75' }],
    })
    h.respawn.mockImplementation(async () => {
      h.agent = true
      return { status: 'replaced' }
    })
    const report = await service.restoreAfterStart()
    expect(report?.restored).toMatchObject([{ id: ID, resumed: true }])
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.respawn).toHaveBeenCalledOnce()
  })
})

describe('controlled maintenance', () => {
  async function exited(changed?: (id: string) => void) {
    h.status = 'running'
    h.agent = true
    setWidgetName(ID, 'Review copy')
    setWidgetProject(ID, 'example', dir)
    await service.restoreAfterStart()
    await service.observe()
    h.agent = false
    h.exit = 0
    const current = continuity(undefined, changed)
    await current.restoreAfterStart()
    return { current, generation: generationOf(getWidget(ID)!) }
  }

  it('does not re-use a conversation from an earlier pane, an active process or a failed exit', async () => {
    const { current, generation } = await exited()
    await expect(current.resumeMaintenance(ID, 'earlier')).rejects.toThrow()
    h.agent = true
    await expect(current.resumeMaintenance(ID, generation)).rejects.toThrow()
    h.agent = false
    h.exit = 1
    await expect(current.resumeMaintenance(ID, generation)).rejects.toThrow()
    h.exit = 0
    const snapshot = readJsonFile<ContinuitySnapshot>(join(dir, 'continuity.json'))!
    snapshot.sessions[0].generation = 'earlier'
    writeJsonFile(join(dir, 'continuity.json'), snapshot)
    await current.observe()
    await expect(current.resumeMaintenance(ID, generation)).rejects.toThrow()
    expect(h.respawn).not.toHaveBeenCalled()
  })

  it('publishes lineage only for the same verified native conversation and retains it across restart', async () => {
    const { current, generation } = await exited()
    const row = getWidget(ID)!
    const saved = readJsonFile<ContinuitySnapshot>(join(dir, 'continuity.json'))!
    saved.sessions[0].generation = 'original'
    writeJsonFile(join(dir, 'continuity.json'), saved)
    current.confirmedResume(row, 'different')
    expect(current.sessionContinuity(row)).toEqual({})
    current.confirmedResume(row, RESUME)
    expect(current.sessionContinuity(row)).toEqual({ continuityGeneration: 'original' })
    expect(current.sessionContinuity({ ...row, scopeInvocationId: 'changed' })).toEqual({})
    const restarted = continuity()
    await restarted.restoreAfterStart()
    expect(restarted.sessionContinuity(row)).toEqual({ continuityGeneration: 'original' })
    expect(
      readJsonFile<ContinuitySnapshot>(join(dir, 'continuity.json'))!.sessions[0].generation,
    ).toBe(generation)
  })

  it('refuses to replace a busy fallback shell or follow an unverified launch', async () => {
    const { current, generation } = await exited()
    h.respawn.mockResolvedValueOnce({ status: 'blocked' })
    await expect(current.resumeMaintenance(ID, generation)).rejects.toThrow()
    expect(h.respawn).toHaveBeenCalledWith(
      ID,
      expect.anything(),
      expect.objectContaining({
        maintenance: true,
        expectedGeneration: generation,
        initialLaunch: true,
      }),
    )
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it('keeps the original session, name, ownership, title and project after an update', async () => {
    const changed = vi.fn()
    const { current, generation } = await exited(changed)
    changed.mockImplementation((id) => {
      expect(current.sessionContinuity(getWidget(id)!)).not.toHaveProperty('continuityPending')
    })
    const before = getWidget(ID)!
    h.respawn.mockImplementationOnce(async () => {
      h.agent = true
      h.launches.push(rootLaunchEnvironment(ID).AICO_ROOT_RESUME_SESSION_ID ?? '')
      return { status: 'replaced' }
    })
    expect(await current.resumeMaintenance(ID, generation)).toEqual({ id: ID, resumed: true })
    expect(changed).toHaveBeenCalledWith(ID)
    expect(h.launches).toEqual([RESUME])
    expect(getWidget(ID)).toEqual(before)
    expect(agentName(getWidget(ID)!.id)).toEqual(agentName(before.id))
    expect(getWidget(ID)).toMatchObject({ name: 'Review copy', projectId: 'example' })
    await expect(current.resumeMaintenance(ID, generation)).rejects.toThrow()
    expect(h.respawn).toHaveBeenCalledTimes(1)
  })
})

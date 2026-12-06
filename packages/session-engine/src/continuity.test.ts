import { describe, expect, it } from 'vitest'
import {
  type ContinuitySnapshot,
  mergeSnapshot,
  observeAgent,
  restoreCandidates,
  snapshotResumeId,
} from './continuity'
import { observeClaude } from './lifecycle/tui/adapters/claude-code'
import { observeCodex } from './lifecycle/tui/adapters/codex'
import { observeChosenSession, type ProcFs, processTree } from './proc-fs'

const CLAUDE = '5a7741ea-e6b1-4062-853b-0d9d2e03d549'
const CODEX = '01a130a3-ac80-74c1-8728-7cc6a6085327'
const SUBAGENT = '01a130a6-a89b-7533-b413-46951175576a'
const ROLLOUT = (id: string) =>
  `/home/u/.codex/sessions/2026/10/12/rollout-2026-10-12T11-03-15-${id}.jsonl`

function procfs(files: Record<string, string>, links: Record<string, string> = {}): ProcFs {
  const dirs = new Map<string, Set<string>>()
  for (const path of [...Object.keys(files), ...Object.keys(links)]) {
    // Register every ancestor directory with its child entry.
    let child = path
    for (let slash = child.lastIndexOf('/'); slash > 0; slash = child.lastIndexOf('/')) {
      const dir = child.slice(0, slash)
      if (!dirs.has(dir)) dirs.set(dir, new Set())
      dirs.get(dir)?.add(child.slice(slash + 1))
      child = dir
    }
  }
  const missing = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' })
  return {
    readFile: (path) => {
      if (path in files) return files[path] as string
      throw missing(path)
    },
    readHead: (path, bytes) => {
      if (path in files) return (files[path] as string).slice(0, bytes)
      throw missing(path)
    },
    readdir: (path) => {
      const entries = dirs.get(path)
      if (!entries) throw missing(path)
      return [...entries]
    },
    readlink: (path) => {
      if (path in links) return links[path] as string
      throw missing(path)
    },
  }
}

describe('agent observation', () => {
  it('reads a Tether-chosen conversation ID from the first process that carries it', () => {
    const PI = '01a16927-f86d-712d-ba90-b9f5c9ac553b'
    const fs = procfs({
      '/proc/20/environ': 'HOME=/home/u\0',
      '/proc/21/environ': `HOME=/home/u\0TETHER_AGENT_SESSION_ID=${PI}\0`,
      '/proc/22/environ': 'TETHER_AGENT_SESSION_ID=00000000-0000-4000-8000-000000000009\0',
      '/proc/23/environ': 'TETHER_AGENT_SESSION_ID=not-a-uuid\0',
    })
    expect(observeChosenSession(fs, [20, 21, 22])).toEqual({
      pid: 21,
      resumeId: PI,
      idle: null,
      blocked: false,
    })
    expect(observeChosenSession(fs, [19, 20, 23])).toBeNull()
  })

  it('walks the pane process tree through every task', () => {
    const fs = procfs({
      '/proc/10/task/10/children': '11 12',
      '/proc/11/task/11/children': '',
      '/proc/11/task/13/children': '14',
      '/proc/12/task/12/children': '',
      '/proc/14/task/14/children': '',
    })
    expect(processTree(fs, 10).sort()).toEqual([10, 11, 12, 14])
  })

  it("reads Claude Code's session file for its pid and busy state", () => {
    const state = (status: string) =>
      JSON.stringify({ pid: 20, sessionId: CLAUDE, cwd: '/p', status })
    expect(
      observeClaude(procfs({ '/h/.claude/sessions/20.json': state('busy') }), '/h', [19, 20]),
    ).toEqual({
      pid: 20,
      resumeId: CLAUDE,
      idle: false,
      blocked: false,
    })
    expect(
      observeClaude(procfs({ '/h/.claude/sessions/20.json': state('idle') }), '/h', [20]),
    ).toEqual({
      pid: 20,
      resumeId: CLAUDE,
      idle: true,
      blocked: false,
    })
    expect(
      observeClaude(procfs({ '/h/.claude/sessions/20.json': state('waiting') }), '/h', [20]),
    ).toEqual({
      pid: 20,
      resumeId: CLAUDE,
      idle: true,
      blocked: true,
    })
    // A stale file left by a reused pid names another process.
    const stale = JSON.stringify({ pid: 99, sessionId: CLAUDE })
    expect(observeClaude(procfs({ '/h/.claude/sessions/20.json': stale }), '/h', [20])).toBeNull()
  })

  it('reads a parked Claude Code session from its background job', () => {
    // Parked, the pane's process keeps its last status (busy) for good; the
    // job, under Claude's daemon, holds the live conversation and status.
    const JOB = '53c6069b-bd56-4fb2-9c1e-ac2b32b48b7b'
    const front = JSON.stringify({
      pid: 20,
      sessionId: CLAUDE,
      status: 'busy',
      parkedJobId: '53c6069b',
    })
    const job = (pid: number, status: string) =>
      JSON.stringify({ pid, sessionId: JOB, kind: 'bg', jobId: '53c6069b', status })
    const parked = { resumeId: JOB, idle: true, blocked: false }
    // The session's own daemon hosts the job, so it sits in the pane's tree.
    expect(
      observeClaude(
        procfs({
          '/h/.claude/sessions/20.json': front,
          '/h/.claude/sessions/24.json': job(24, 'idle'),
        }),
        '/h',
        [20, 21, 24],
      ),
    ).toEqual({ pid: 24, ...parked })
    // A shared daemon outside the tree: any live job file that names it.
    const shared = procfs({
      '/h/.claude/sessions/20.json': front,
      '/h/.claude/sessions/77.json': job(77, 'idle'),
      '/h/.claude/sessions/78.json': job(78, 'busy'),
      '/proc/77/stat': '77 (claude) S',
    })
    expect(observeClaude(shared, '/h', [20])).toEqual({ pid: 77, ...parked })
    // No live job: the pane's own file is all there is.
    const gone = procfs({
      '/h/.claude/sessions/20.json': front,
      '/h/.claude/sessions/78.json': job(78, 'idle'),
    })
    expect(observeClaude(gone, '/h', [20])).toMatchObject({ pid: 20, idle: false })
  })

  it("takes the Codex user thread, never a subagent's", () => {
    const meta = (id: string, extra: Record<string, unknown>) =>
      `${JSON.stringify({ type: 'session_meta', payload: { id, ...extra } })}\n{"type":"event"}\n`
    const fs = procfs(
      {
        [ROLLOUT(SUBAGENT)]: meta(SUBAGENT, { parent_thread_id: CODEX, thread_source: 'subagent' }),
        [ROLLOUT(CODEX)]: meta(CODEX, { thread_source: 'user' }),
      },
      {
        '/proc/30/fd/3': '/dev/null',
        '/proc/30/fd/92': ROLLOUT(SUBAGENT),
        '/proc/30/fd/53': ROLLOUT(CODEX),
      },
    )
    expect(observeCodex(fs, [30])).toEqual({ pid: 30, resumeId: CODEX, idle: null, blocked: false })
  })

  it('skips a Codex user rollout without a UUID thread ID', () => {
    const meta = (id: string) =>
      `${JSON.stringify({ type: 'session_meta', payload: { id } })}\n{"type":"event"}\n`
    const fs = procfs(
      { [ROLLOUT('odd')]: meta('odd'), [ROLLOUT(CODEX)]: meta(CODEX) },
      { '/proc/30/fd/4': ROLLOUT('odd'), '/proc/30/fd/5': ROLLOUT(CODEX) },
    )
    expect(observeCodex(fs, [30])).toEqual({ pid: 30, resumeId: CODEX, idle: null, blocked: false })
  })

  it('skips a Claude session file without a UUID session ID', () => {
    const fs = procfs({
      '/h/.claude/sessions/20.json': JSON.stringify({ pid: 20, sessionId: 'not-a-uuid' }),
      '/h/.claude/sessions/21.json': JSON.stringify({ pid: 21, sessionId: CLAUDE }),
    })
    expect(observeClaude(fs, '/h', [20, 21])).toEqual({
      pid: 21,
      resumeId: CLAUDE,
      idle: true,
      blocked: false,
    })
  })

  it('skips a Claude session file holding JSON null', () => {
    const fs = procfs({
      '/h/.claude/sessions/20.json': 'null',
      '/h/.claude/sessions/21.json': JSON.stringify({ pid: 21, sessionId: CLAUDE }),
    })
    expect(observeClaude(fs, '/h', [20, 21])).toEqual({
      pid: 21,
      resumeId: CLAUDE,
      idle: true,
      blocked: false,
    })
  })

  it('skips a Codex rollout whose thread_source alone marks a subagent', () => {
    const meta = (id: string, extra: Record<string, unknown>) =>
      `${JSON.stringify({ type: 'session_meta', payload: { id, ...extra } })}\n{"type":"event"}\n`
    const fs = procfs(
      {
        [ROLLOUT(SUBAGENT)]: meta(SUBAGENT, { thread_source: 'subagent' }),
        [ROLLOUT(CODEX)]: meta(CODEX, { thread_source: 'user' }),
      },
      { '/proc/30/fd/4': ROLLOUT(SUBAGENT), '/proc/30/fd/5': ROLLOUT(CODEX) },
    )
    expect(observeCodex(fs, [30])).toEqual({ pid: 30, resumeId: CODEX, idle: null, blocked: false })
  })

  it('finds the agent anywhere under the pane', () => {
    const fs = procfs({
      '/proc/40/task/40/children': '41',
      '/proc/41/task/41/children': '',
      '/h/.claude/sessions/41.json': JSON.stringify({ pid: 41, sessionId: CLAUDE, status: 'idle' }),
    })
    expect(observeAgent(fs, '/h', 40)?.resumeId).toBe(CLAUDE)
    expect(observeAgent(procfs({}), '/h', 40)).toBeNull()
  })
})

describe('snapshot', () => {
  const previous: ContinuitySnapshot = {
    v: 1,
    bootId: 'old',
    updatedAt: 1,
    sessions: [
      { id: 'aaaaaaaa', tool: 'claude-code', resumeId: CLAUDE, observedAt: 1 },
      { id: 'bbbbbbbb', tool: 'codex', resumeId: CODEX, observedAt: 1 },
      { id: 'cccccccc', tool: 'shell', resumeId: null, observedAt: 1 },
    ],
  }

  it('reads the resume ID the snapshot last saw for a session of the same tool', () => {
    expect(snapshotResumeId(previous, 'aaaaaaaa', 'claude-code')).toBe(CLAUDE)
    expect(snapshotResumeId(previous, 'bbbbbbbb', 'codex')).toBe(CODEX)
    expect(snapshotResumeId(previous, 'aaaaaaaa', 'codex')).toBeNull()
    expect(snapshotResumeId(previous, 'cccccccc', 'shell')).toBeNull()
    expect(snapshotResumeId(previous, 'missing', 'codex')).toBeNull()
    expect(snapshotResumeId(null, 'aaaaaaaa', 'claude-code')).toBeNull()
  })

  it('keeps a known resume ID while the agent is between conversations', () => {
    const next = mergeSnapshot(
      previous,
      [{ id: 'aaaaaaaa', tool: 'claude-code', resumeId: null }],
      () => false,
      'boot',
      5,
    )
    expect(next.sessions).toEqual([
      { id: 'aaaaaaaa', tool: 'claude-code', resumeId: CLAUDE, observedAt: 1 },
    ])
  })

  it('drops a resume ID when the tool changed', () => {
    const next = mergeSnapshot(
      previous,
      [{ id: 'aaaaaaaa', tool: 'codex', resumeId: null }],
      () => false,
      'boot',
      5,
    )
    expect(next.sessions[0]?.resumeId).toBeNull()
  })

  it('retains sessions still waiting to be restored', () => {
    const next = mergeSnapshot(previous, [], (id) => id === 'bbbbbbbb', 'boot', 5)
    expect(next.sessions.map((s) => s.id)).toEqual(['bbbbbbbb'])
  })

  it('keeps shutdown evidence only while a session is still awaiting restore', () => {
    const stopped: ContinuitySnapshot = {
      ...previous,
      sessions: previous.sessions.map((session) => ({ ...session, shutdownAt: 2 })),
    }
    const next = mergeSnapshot(
      stopped,
      [{ id: 'aaaaaaaa', tool: 'claude-code', resumeId: CLAUDE }],
      (id) => id === 'bbbbbbbb',
      'new-boot',
      5,
    )
    expect(next.sessions.find((session) => session.id === 'aaaaaaaa')?.shutdownAt).toBeUndefined()
    expect(next.sessions.find((session) => session.id === 'bbbbbbbb')?.shutdownAt).toBe(2)
  })

  it('restores only sessions whose workload is gone', () => {
    const status: Record<string, string> = { aaaaaaaa: 'pending', bbbbbbbb: 'running' }
    expect(restoreCandidates(previous, (id) => status[id] ?? null).map((s) => s.id)).toEqual([
      'aaaaaaaa',
    ])
    expect(restoreCandidates(null, () => 'pending')).toEqual([])
  })
})

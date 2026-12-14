// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { buildActiveSessions, fromPane } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import {
  afterSessionEnds,
  agentNeedsStart,
  deriveActiveSessionId,
  modeChangeTarget,
  modeSwitchFailure,
  newPaneSessionId,
  parsePersistedSessionId,
  projectLinkSessionId,
  projectLinkStartMode,
  projectPaneName,
} from './use-session-view'
import type { TerminalPane } from './use-terminal-panes'
import type { TerminalSession } from './use-terminal-sessions'

const session = (
  id: string,
  overrides: Partial<TerminalSession> = {},
): TerminalSession => ({
  ...SESSION_BASE,
  id,
  name: id,
  working_dir: null,
  mode: 'shell',
  is_alive: true,
  ...overrides,
})

const pane = (
  id: string,
  sessions: TerminalSession[],
  overrides: Partial<TerminalPane> = {},
): TerminalPane => ({
  id,
  pane_type: 'project',
  project_id: 'aico',
  pane_order: 0,
  pane_name: 'Aico',
  active_mode: 'shell',
  is_detached: true,
  created_at: null,
  sessions,
  ...overrides,
})

describe('the session a link or this browser opens', () => {
  const own = session('own', { project_id: 'aico' })
  const other = session('other', { project_id: 'aico', is_external: true })
  const all = [other, own]

  it('opens the linked session, or nothing when it is gone', () => {
    expect(deriveActiveSessionId(all, 'other', null)).toBe('other')
    expect(deriveActiveSessionId(all, 'gone', 'aico', 'own')).toBeNull()
  })

  it("opens the user's own session for a project link, else the remembered one", () => {
    expect(deriveActiveSessionId(all, null, 'aico')).toBe('own')
    expect(deriveActiveSessionId(all, null, null, 'own')).toBe('own')
  })

  it("never picks a session on its own, nor reopens another agent's remembered View", () => {
    expect(deriveActiveSessionId(all, null, null)).toBeNull()
    expect(deriveActiveSessionId(all, null, null, 'other')).toBeNull()
    expect(deriveActiveSessionId([], 'own', null)).toBeNull()
  })

  it('reads the remembered id in the current and the older format', () => {
    expect(parsePersistedSessionId('"own"')).toBe('own')
    expect(parsePersistedSessionId('own')).toBe('own')
    expect(parsePersistedSessionId('{"id":1}')).toBeNull()
    expect(parsePersistedSessionId(null)).toBeNull()
  })
})

describe('the switcher list', () => {
  it('lists panes first, then each session no pane shows, once', () => {
    const shell = session('shell', { project_id: 'aico' })
    const agent = session('agent', { project_id: 'aico', mode: 'claude' })
    const view = session('view', { project_id: 'aico', is_external: true })
    const loose = session('loose')
    const list = buildActiveSessions(
      [pane('p1', [shell, agent])],
      [shell, agent, view, loose],
      [{ id: 'aico', name: 'Aico', root_path: null }],
    )
    expect(list.map((s) => s.id)).toEqual([
      'pane-p1',
      'session-view',
      'session-loose',
    ])
    // Another agent's View: listed, but never offers Reset.
    expect(list[1]).toMatchObject({
      canSwitchMode: true,
      isExternal: true,
      can: { reset: false },
    })
    expect(list[2]).toMatchObject({ canSwitchMode: false, isExternal: false })
  })
})

describe('opening a project link', () => {
  const project = { id: 'aico', mode: 'claude' }
  const at = (iso: string) => ({ created_at: iso, project_id: 'aico' })

  it("opens the project's own session in its mode, else its shell, else its oldest", () => {
    const oldShell = session('old-shell', at('2026-01-01T00:00:00Z'))
    const newShell = session('new-shell', at('2026-02-01T00:00:00Z'))
    const agent = session('agent', {
      ...at('2026-03-01T00:00:00Z'),
      mode: 'claude',
    })
    const codex = session('codex', {
      ...at('2026-01-01T00:00:00Z'),
      mode: 'codex',
    })
    expect(projectLinkSessionId(project, [newShell, agent, oldShell])).toBe(
      'agent',
    )
    expect(projectLinkSessionId(project, [newShell, oldShell])).toBe(
      'old-shell',
    )
    expect(projectLinkSessionId(project, [codex])).toBe('codex')
  })

  it("starts a new session rather than open another agent's, or for a project not enabled", () => {
    const view = session('view', { project_id: 'aico', is_external: true })
    expect(projectLinkSessionId(project, [view])).toBeNull()
    expect(
      projectLinkSessionId(undefined, [session('x', at('2026-01-01'))]),
    ).toBeNull()
  })

  it('starts only what the project is in: a shell alone, or its agent', () => {
    expect(projectLinkStartMode({ mode: 'shell' })).toBe('shell')
    expect(projectLinkStartMode({ mode: 'claude-code' })).toBe('claude-code')
    expect(projectLinkStartMode(undefined)).toBeUndefined()
  })

  it('numbers a new pane after the project panes it already has', () => {
    expect(projectPaneName('aico', [])).toBe('Aico')
    expect(projectPaneName('aico', [pane('a', []), pane('b', [])])).toBe(
      'Aico [3]',
    )
  })

  it("opens a new pane on its mode's session, else its shell", () => {
    const shell = session('shell')
    const agent = session('agent', { mode: 'claude' })
    expect(
      newPaneSessionId(pane('p', [shell, agent], { active_mode: 'claude' })),
    ).toBe('agent')
    expect(newPaneSessionId(pane('p', [shell], { active_mode: 'codex' }))).toBe(
      'shell',
    )
  })
})

describe('session actions', () => {
  it('only navigates or starts the first agent without explicit replacement', () => {
    const shell = session('s')
    const empty = pane('p', [shell])
    const p = pane('p', [
      shell,
      session('a', { mode: 'claude', generation: 'g1' }),
    ])
    const onShell = fromPane(p)
    expect(modeChangeTarget(onShell, 'claude', [p]).kind).toBe('show')
    expect(
      modeChangeTarget(fromPane({ ...p, active_mode: 'claude' }), 'shell', [p])
        .kind,
    ).toBe('show')
    expect(modeChangeTarget(fromPane(empty), 'codex', [empty]).kind).toBe(
      'start',
    )
    expect(() => modeChangeTarget(fromPane(empty), 'codex', [p])).toThrow()
    expect(() => modeChangeTarget(onShell, 'codex', [p])).toThrow()
    expect(() => modeChangeTarget(onShell, 'claude', [empty])).toThrow()
    const change = { action: 'replace', mode: 'codex' } as const
    expect(modeChangeTarget(onShell, change, [p])).toEqual({
      kind: 'replace',
      paneId: 'p',
      replace: { id: 'a', mode: 'claude', generation: 'g1' },
    })
    const now = pane('p', [
      shell,
      session('a', { mode: 'claude', generation: 'g2' }),
    ])
    expect(() => modeChangeTarget(onShell, change, [now])).toThrow()
  })

  it('never targets a different session in the same project', () => {
    const owned = pane('owned', [session('s')])
    const other = pane('other', [session('elsewhere')])
    const [external] = buildActiveSessions(
      [],
      [session('linked', { is_external: true, project_id: 'aico' })],
      [],
    )
    expect(() => modeChangeTarget(fromPane(owned), 'codex', [other])).toThrow()
    expect(() => modeChangeTarget(external, 'codex', [other])).toThrow()
    expect(() =>
      modeChangeTarget(fromPane(owned), 'codex', [{ ...other, id: 'owned' }]),
    ).toThrow()
  })

  it('says plainly what failed when the shell/agent switch is refused', () => {
    expect(
      modeSwitchFailure('Codex', new Error("Mode 'codex' not available.")),
    ).toEqual({
      message: "Couldn’t switch to Codex. Mode 'codex' not available.",
    })
    expect(modeSwitchFailure('Codex', 'boom')).toEqual({
      message: 'Couldn’t switch to Codex.',
    })
  })

  it('starts an agent unless it runs or is starting', () => {
    expect(agentNeedsStart('running')).toBe(false)
    expect(agentNeedsStart('starting')).toBe(false)
    expect(agentNeedsStart('stopped')).toBe(true)
    expect(agentNeedsStart(undefined)).toBe(true)
  })

  it("after ending a session, opens its pane's other session, else shows none, never another pane", () => {
    expect(afterSessionEnds({ next_session_id: 'mate' }, 'a', 'a')).toEqual({
      open: 'mate',
    })
    expect(afterSessionEnds({ next_session_id: null }, 'a', 'a')).toBe('clear')
    expect(afterSessionEnds({ next_session_id: null }, 'a', 'b')).toBe('stay')
  })
})

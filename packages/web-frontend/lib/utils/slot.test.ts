// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { TerminalPane } from '@/lib/hooks/use-terminal-panes'
import type { TerminalSession } from '@/lib/hooks/use-terminal-sessions'
import {
  OWN_TMUX_CAN,
  ROOT_CAN,
  SESSION_BASE,
  TETHER_CAN,
} from '@/test-stubs/session-fixtures'
import {
  buildActiveSessions,
  filesSourceFor,
  fromPane,
  fromSession,
  getShownSession,
  getSlotName,
  getSlotPanelId,
  getSlotSessionId,
  isPaneSlot,
  renameTarget,
  sessionTitle,
} from './slot'

// One session per kind, as the backend lists it: `source`, the informational
// flags and the capability flags (packages/web-server/src/sessions.ts).
const KINDS = {
  tether: { source: 'tether', ...TETHER_CAN },
  root: { source: 'tether', is_root: true, ...ROOT_CAN },
  ownTmux: { source: 'tmux_external', ...OWN_TMUX_CAN },
} satisfies Record<string, Partial<TerminalSession>>
type Kind = keyof typeof KINDS

function makeSession(
  kind: Kind,
  overrides: Partial<TerminalSession> = {},
): TerminalSession {
  return {
    ...SESSION_BASE,
    id: `${kind}-session`,
    name: 'Incident review',
    project_id: 'neri',
    working_dir: '/workspace/neri',
    mode: 'codex',
    session_number: 1,
    is_alive: true,
    is_external: false,
    agent_state: 'running',
    claude_state: 'running',
    ...KINDS[kind],
    ...overrides,
  }
}

function makePane(
  paneType: TerminalPane['pane_type'],
  sessions: TerminalSession[],
  overrides: Partial<TerminalPane> = {},
): TerminalPane {
  return {
    id: 'pane-1',
    pane_type: paneType,
    project_id: paneType === 'project' ? 'neri' : null,
    pane_order: 0,
    pane_name: 'Pane name',
    active_mode: sessions[0]?.mode ?? 'shell',
    is_detached: false,
    created_at: '2026-10-01T00:00:00Z',
    sessions,
    ...overrides,
  }
}

describe('sessionTitle', () => {
  it.each([
    ['tether', 'Incident review', 'Incident review', 'Incident review'],
    ['root', 'Incident review', 'Incident review', 'Incident review'],
    ['ownTmux', 'Pane name', 'Neri · Incident review', 'Neri'],
  ] as const)('titles a %s session by place', (kind, pane, free, unloaded) => {
    const session = makeSession(kind)
    expect(
      sessionTitle(session, { place: 'pane', paneName: 'Pane name' }),
    ).toBe(pane)
    expect(sessionTitle(session, { place: 'free', projectName: 'Neri' })).toBe(
      free,
    )
    expect(
      sessionTitle(session, { place: 'unloaded', projectName: 'Neri' }),
    ).toBe(unloaded)
  })

  it('falls back to the session name when the project display name is unknown', () => {
    expect(sessionTitle(makeSession('ownTmux'), { place: 'unloaded' })).toBe(
      'Incident review',
    )
    expect(sessionTitle(makeSession('ownTmux'), { place: 'free' })).toBe(
      'Incident review',
    )
  })

  it.each([
    ['Neri - Label/description', 'Neri - Label/description'],
    ['Neri · Label/description', 'Neri · Label/description'],
    ['Label/description', 'Neri · Label/description'],
    ['Nerium - Label', 'Neri · Nerium - Label'],
    ['Neri -Label', 'Neri · Neri -Label'],
    ['Neri', 'Neri'],
    ['neri', 'Neri'],
  ])(
    'prefixes the project on a free-standing session %s as %s',
    (name, expected) => {
      expect(
        sessionTitle(makeSession('ownTmux', { name }), {
          place: 'free',
          projectName: 'Neri',
        }),
      ).toBe(expected)
    },
  )

  it('keeps a free-standing name when there is no project', () => {
    expect(
      sessionTitle(makeSession('ownTmux', { project_id: null }), {
        place: 'free',
        projectName: 'Neri',
      }),
    ).toBe('Incident review')
  })
})

describe('fromSession', () => {
  it.each([
    ['tether', 'free', true, false, true],
    ['tether', 'unloaded', true, true, true],
    ['root', 'free', true, false, true],
    ['root', 'unloaded', true, false, true],
    ['ownTmux', 'free', false, false, false],
  ] as const)(
    'maps a %s session shown %s to the backend capabilities',
    (kind, place, rename, reset, end) => {
      const session = makeSession(kind, { is_external: place === 'free' })
      for (const as of ['project', 'adhoc'] as const) {
        expect(
          fromSession(session, { as, place, projectName: 'Neri' }).can,
        ).toEqual({ rename, reset, end })
      }
    },
  )

  it('never offers Reset on a free-standing View, even when the session can be respawned', () => {
    const session = makeSession('tether', { is_external: true })
    expect(session.can_respawn).toBe(true)
    expect(fromSession(session, { as: 'adhoc', place: 'free' }).can.reset).toBe(
      false,
    )
  })

  it.each([
    ['root', 'project', null, true],
    ['root', 'adhoc', null, false],
    ['root', 'adhoc', 'Focus', true],
    ['tether', 'project', null, false],
    ['tether', 'project', 'Focus', true],
    ['tether', 'adhoc', 'Focus', true],
    ['ownTmux', 'adhoc', 'Focus', false],
  ] as const)(
    'shows the session title for a %s %s session with task %s: %s',
    (kind, as, task, shows) => {
      const session = makeSession(kind, { task, is_external: true })
      expect(
        fromSession(session, { as, place: 'free' }).showsSessionTitle,
      ).toBe(shows)
    },
  )

  it('carries model switch and coordinator chip to ActiveSession', () => {
    const change = {
      key: 'k1',
      kind: 'changed',
      from: 'claude-opus-5-5',
      to: 'claude-sonnet-5',
      category: null,
      at: 1,
      stopped: false,
      commit: null,
      worktree_changed: null,
      checked: true,
      rewind_to: null,
    } as const
    const active = fromSession(
      makeSession('tether', {
        model_switch: change,
        badge: { kind: 'coordinator', text: 'Coordinator', color: '#f0a35e' },
      }),
      { as: 'adhoc', place: 'unloaded' },
    )
    expect(active.modelSwitch).toEqual(change)
    expect(active.showsSessionTitle).toBe(true)
    expect(active.badge).toEqual({ label: 'Coordinator', color: '#f0a35e' })
    expect(
      fromSession(makeSession('tether', { model_switch: null }), {
        as: 'adhoc',
        place: 'unloaded',
      }).modelSwitch,
    ).toBeUndefined()
  })

  it('builds a unified project ActiveSession for an unloaded project session', () => {
    const session = makeSession('ownTmux', { mode: 'shell' })
    const active = fromSession(session, {
      as: 'project',
      place: 'unloaded',
      projectName: 'Neri',
      slotId: 'session-ownTmux-session',
    })
    expect(active).toMatchObject({
      id: 'session-ownTmux-session',
      sessionId: 'ownTmux-session',
      title: 'Neri',
      mode: 'shell',
      workingDir: '/workspace/neri',
      projectId: 'neri',
      canSwitchMode: true,
      companions: [],
      isExternal: false,
      can: { rename: false, reset: false, end: false },
      showsSessionTitle: false,
    })
    expect(active.paneId).toBeUndefined()
  })

  it('builds a free-standing ad-hoc ActiveSession with project context preserved', () => {
    const session = makeSession('ownTmux', { is_external: true })
    const active = fromSession(session, {
      as: 'adhoc',
      place: 'free',
      projectName: 'Neri',
    })
    expect(active).toMatchObject({
      id: 'adhoc-ownTmux-session',
      sessionId: 'ownTmux-session',
      title: 'Neri · Incident review',
      mode: 'codex',
      workingDir: '/workspace/neri',
      projectId: 'neri',
      canSwitchMode: false,
      companions: [],
      isExternal: true,
    })
  })

  it('disables mode switching when a session has no project_id even if asked as project', () => {
    const active = fromSession(makeSession('tether', { project_id: null }), {
      as: 'project',
      place: 'unloaded',
    })
    expect(active).toMatchObject({
      canSwitchMode: false,
      type: 'adhoc',
      projectId: null,
      isExternal: false,
    })
  })
})

describe('fromPane', () => {
  it.each(['Focus', 'Project X — Focus'])(
    'shows a root container under the title Tether gives it: %s',
    (name) => {
      const root = makeSession('root', { name, project_id: 'project-x' })
      const pane = makePane('project', [root], {
        project_id: 'project-x',
        pane_name: 'Root: exact-request',
      })
      expect(fromPane(pane)).toMatchObject({
        id: 'pane-pane-1',
        paneId: 'pane-1',
        title: name,
        sessionId: 'root-session',
        can: { rename: true, reset: false, end: true },
        showsSessionTitle: true,
      })
    },
  )

  it('keeps the container name for a session Tether does not own', () => {
    const pane = makePane('project', [makeSession('ownTmux')], {
      pane_name: 'Root: exact-request',
    })
    expect(fromPane(pane)).toMatchObject({
      title: 'Root: exact-request',
      can: { rename: false, reset: false, end: false },
      showsSessionTitle: false,
    })
  })

  it('tracks live companion sessions (for workbench Shell tab and sidebar copy)', () => {
    const shell = makeSession('tether', { id: 's1', mode: 'shell' })
    const agent = makeSession('tether', { id: 's2', mode: 'claude' })
    const both = makePane('project', [agent, shell], { active_mode: 'claude' })

    const onAgent = fromPane(both)
    expect(onAgent).toMatchObject({
      sessionId: 's2',
      mode: 'claude',
      companions: [{ sessionId: 's1', mode: 'shell' }],
      alsoRunning: ['shell'],
    })

    const onShell = fromPane({ ...both, active_mode: 'shell' })
    expect(onShell).toMatchObject({
      sessionId: 's1',
      mode: 'shell',
      companions: [{ sessionId: 's2', mode: 'claude' }],
      alsoRunning: ['claude'],
    })

    // Single session or dead companion produces no companions or alsoRunning.
    const solo = fromPane({ ...both, sessions: [agent] })
    expect(solo.companions).toEqual([])
    expect(solo).not.toHaveProperty('alsoRunning')

    const deadCompanion = fromPane({
      ...both,
      sessions: [agent, { ...shell, is_alive: false }],
    })
    expect(deadCompanion.companions).toEqual([])
    expect(deadCompanion).not.toHaveProperty('alsoRunning')
  })

  it("opens a project container on its active mode's session, else its shell", () => {
    const shell = makeSession('tether', { id: 's1', mode: 'shell' })
    const agent = makeSession('tether', { id: 's2', mode: 'claude' })
    const pane = makePane('project', [shell, agent], { active_mode: 'claude' })
    expect(fromPane(pane)).toMatchObject({
      paneId: 'pane-1',
      mode: 'claude',
      sessionId: 's2',
    })
    expect(
      fromPane({ ...pane, active_mode: 'codex', sessions: [shell] }),
    ).toMatchObject({ mode: 'shell', sessionId: 's1' })
  })

  it('maps an ad-hoc container and handles empty containers safely', () => {
    const shell = makeSession('ownTmux', { id: 's3', mode: 'shell' })
    expect(
      fromPane(makePane('adhoc', [shell], { pane_name: 'Ad-Hoc' })),
    ).toMatchObject({
      id: 'pane-pane-1',
      paneId: 'pane-1',
      sessionId: 's3',
      title: 'Ad-Hoc',
      workingDir: '/workspace/neri',
      mode: 'shell',
      canSwitchMode: false,
    })

    expect(fromPane(makePane('project', []))).toMatchObject({
      title: 'Pane name',
      sessionId: null,
      can: { rename: false, reset: false, end: false },
      showsSessionTitle: false,
    })
    expect(fromPane(makePane('adhoc', []))).toMatchObject({
      sessionId: '',
      title: 'Pane name',
      can: { rename: false, reset: false, end: false },
    })
  })

  it('offers no Reset on an ad-hoc container holding a root session, nor its title without a task', () => {
    const active = fromPane(
      makePane('adhoc', [makeSession('root', { project_id: null })]),
    )
    expect(active).toMatchObject({
      canSwitchMode: false,
      can: { rename: true, reset: false, end: true },
      showsSessionTitle: false,
    })
  })
})

describe('buildActiveSessions and selectors', () => {
  it('lists container-backed sessions first, then standalone sessions once each', () => {
    const shell = makeSession('tether', { id: 'shell', mode: 'shell' })
    const agent = makeSession('tether', { id: 'agent', mode: 'claude' })
    const view = makeSession('tether', {
      id: 'view',
      is_external: true,
      mode: 'codex',
    })
    const loose = makeSession('tether', { id: 'loose', project_id: null })

    const list = buildActiveSessions(
      [makePane('project', [shell, agent], { id: 'p1', active_mode: 'shell' })],
      [shell, agent, view, loose],
      [{ id: 'neri', name: 'Neri', root_path: null }],
    )
    expect(list.map((s) => s.id)).toEqual([
      'pane-p1',
      'session-view',
      'session-loose',
    ])
    expect(list[0]?.companions).toEqual([
      { sessionId: 'agent', mode: 'claude' },
    ])
    expect(list[0].projectLabel).toBe('Neri')
    expect(list[1].projectLabel).toBe('Neri')
    expect(list[1]).toMatchObject({
      canSwitchMode: true,
      isExternal: true,
      can: { reset: false },
    })
    expect(list[2]).toMatchObject({
      canSwitchMode: false,
      isExternal: false,
    })
  })

  it('matches native chats to the nearest project without treating a similar directory as a child', () => {
    const chat = (path: string) =>
      makeSession('tether', {
        id: path,
        backend: 'aico-agent',
        project_id: null,
        working_dir: path,
      })
    const [inside, other] = buildActiveSessions(
      [],
      [chat('/work/site/web/app'), chat('/work/site-old')],
      [
        { id: 'web', name: 'Website', root_path: '/work/site/web/' },
        { id: 'site', name: 'Site', root_path: '/work/site' },
      ],
    )
    expect(inside).toMatchObject({
      projectKey: 'web',
      projectLabel: 'Website',
      projectId: null,
      canSwitchMode: false,
    })
    expect(other.projectLabel).toBeNull()
  })

  it('getShownSession picks the active id, else first container session, never an external View unasked', () => {
    const own = fromPane(
      makePane('project', [makeSession('tether', { id: 's1' })], { id: 'p1' }),
    )
    const external = fromSession(
      makeSession('ownTmux', { id: 'ext', is_external: true }),
      { as: 'adhoc', place: 'free' },
    )
    expect(getShownSession([external, own], 'ext')?.sessionId).toBe('ext')
    expect(getShownSession([external, own], 'missing-child')).toBeUndefined()
    expect(getShownSession([external, own], undefined)?.sessionId).toBe('s1')
    expect(getShownSession([external], undefined)).toBeUndefined()
    expect(getShownSession([external, own], null)).toBeUndefined()
  })

  it('renameTarget routes to Tether session when allowed, else container, else null', () => {
    const tetherPane = fromPane(
      makePane('project', [makeSession('tether', { id: 's1' })], { id: 'p1' }),
    )
    const ownTmuxPane = fromPane(
      makePane('project', [makeSession('ownTmux', { id: 's2' })], { id: 'p2' }),
    )
    const freeTether = fromSession(
      makeSession('tether', { id: 's3', is_external: true }),
      { as: 'adhoc', place: 'free' },
    )
    const freeOwnTmux = fromSession(
      makeSession('ownTmux', { id: 's4', is_external: true }),
      { as: 'adhoc', place: 'free' },
    )

    expect(renameTarget(tetherPane)).toEqual({ kind: 'session', id: 's1' })
    expect(renameTarget(ownTmuxPane)).toEqual({ kind: 'pane', id: 'p2' })
    expect(renameTarget(freeTether)).toEqual({ kind: 'session', id: 's3' })
    expect(renameTarget(freeOwnTmux)).toBeNull()
  })

  it('filesSourceFor picks container folder when pane-backed, else session folder', () => {
    const backed = fromPane(
      makePane('project', [makeSession('tether', { id: 's1' })], { id: 'p1' }),
    )
    const free = fromSession(
      makeSession('tether', { id: 's2', is_external: true }),
      { as: 'project', place: 'free' },
    )
    expect(filesSourceFor(backed)).toEqual({ kind: 'pane', paneId: 'p1' })
    expect(filesSourceFor(free)).toEqual({ kind: 'session', sessionId: 's2' })
  })

  it('keeps legacy slot accessors consistent with canonical ActiveSession fields', () => {
    const backed = fromPane(
      makePane('project', [makeSession('tether', { id: 's1' })], { id: 'p1' }),
    )
    const free = fromSession(
      makeSession('ownTmux', { id: 's2', is_external: true }),
      { as: 'adhoc', place: 'free', projectName: 'Neri' },
    )

    expect(getSlotPanelId(backed)).toBe(backed.id)
    expect(getSlotSessionId(backed)).toBe(backed.sessionId)
    expect(getSlotName(backed)).toBe(backed.title)
    expect(isPaneSlot(backed)).toBe(true)

    expect(getSlotPanelId(free)).toBe(free.id)
    expect(getSlotSessionId(free)).toBe(free.sessionId)
    expect(getSlotName(free)).toBe(free.title)
    expect(isPaneSlot(free)).toBe(false)
  })
})

it('keeps a linked live companion visible when the other viewer switches modes', () => {
  const shell = makeSession('tether', { mode: 'shell', id: 'shell-id' })
  const agent = makeSession('tether', { id: 'agent-id' })
  const pane = makePane('project', [shell, agent])
  const rows = buildActiveSessions([pane], [shell, agent], [], agent.id)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    sessionId: agent.id,
    mode: 'codex',
    companions: [{ sessionId: shell.id, mode: 'shell' }],
  })
  expect(pane.active_mode).toBe('shell')
  expect(buildActiveSessions([pane], [shell, agent], [])[0].sessionId).toBe(
    shell.id,
  )
})

it('lists a temporarily shared shell separately while its companion is active', () => {
  const shell = makeSession('tether', {
    id: 'shared',
    mode: 'shell',
    temporary_join: true,
    input_access: 'join',
    can_end: false,
    can_respawn: false,
    can_rename: false,
  })
  const agent = makeSession('tether', {
    id: 'agent',
    mode: 'codex',
    input_access: 'watch',
  })
  const pane = makePane('project', [shell, agent], { active_mode: 'codex' })
  const rows = buildActiveSessions([pane], [shell, agent], [])
  expect(rows.map((row) => row.sessionId)).toEqual(['agent', 'shared'])
  expect(rows.map((row) => row.inputAccess)).toEqual(['watch', 'join'])
  expect(rows[1]).toMatchObject({
    canSwitchMode: false,
    companions: [],
    can: { end: false, reset: false, rename: false },
  })
  expect(pane.active_mode).toBe('codex')
})

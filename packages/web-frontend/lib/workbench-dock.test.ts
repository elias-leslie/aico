// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  AUTO_FOLD_VIEWPORT_PX,
  clampDockWidth,
  getWorkbenchDockState,
  isOutputFindKey,
  openDockedWorkbench,
  readSessionDockState,
  resolveModeSwitchAction,
  type StorageLike,
  setDockedWorkbenchTab,
  shouldAutoFoldPanel,
  WORKBENCH_DEFAULT_WIDTH,
  WORKBENCH_DOCK_STORAGE_KEY,
  WORKBENCH_MAX_WIDTH,
  WORKBENCH_MIN_WIDTH,
  writeSessionDockState,
} from './workbench-dock'
import {
  defaultWorkbenchTab,
  groupedWorkbenchTabs,
  resolveWorkbenchTab,
  visibleWorkbenchTabs,
} from './workbench-tabs'

function memoryStorage(): StorageLike {
  const store = new Map<string, string>()
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
  }
}

describe('workbench tab grouping and role/viewport filtering', () => {
  it('drops Changes from restored tabs and defaults without View changes', () => {
    const access = { isCollaborator: true, viewChanges: false }
    expect(visibleWorkbenchTabs(access).map((t) => t.id)).toEqual([
      'preview',
      'designs',
    ])
    expect(resolveWorkbenchTab('changes', access)).toBe('preview')
    expect(defaultWorkbenchTab(access)).toBe('preview')
  })
  it('groups session-scoped Files · Changes · Preview · Shell apart from global Designs · Notes for desktop owners', () => {
    const grouped = groupedWorkbenchTabs({
      isCollaborator: false,
      isPhone: false,
    })
    expect(grouped.session.map((t) => t.id)).toEqual([
      'files',
      'changes',
      'preview',
      'shell',
    ])
    expect(grouped.global.map((t) => t.id)).toEqual(['designs', 'notes'])
  })

  it('hides Shell on phone because ModeToggle already covers it', () => {
    const grouped = groupedWorkbenchTabs({
      isCollaborator: false,
      isPhone: true,
    })
    expect(grouped.session.map((t) => t.id)).toEqual([
      'files',
      'changes',
      'preview',
    ])
    expect(grouped.global.map((t) => t.id)).toEqual(['designs', 'notes'])
    expect(
      resolveWorkbenchTab('shell', { isCollaborator: false, isPhone: true }),
    ).toBe('files')
  })

  it('limits collaborators to Changes, Preview, and Designs (hiding Files, Shell, and Notes)', () => {
    for (const isPhone of [false, true]) {
      const visible = visibleWorkbenchTabs({
        isCollaborator: true,
        viewChanges: true,
        isPhone,
      })
      expect(visible.map((t) => t.id)).toEqual([
        'changes',
        'preview',
        'designs',
      ])
      expect(
        defaultWorkbenchTab({
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('changes')
      expect(
        resolveWorkbenchTab('files', {
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('changes')
      expect(
        resolveWorkbenchTab('shell', {
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('changes')
      expect(
        resolveWorkbenchTab('notes', {
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('changes')
      expect(
        resolveWorkbenchTab('preview', {
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('preview')
      expect(
        resolveWorkbenchTab('designs', {
          isCollaborator: true,
          viewChanges: true,
          isPhone,
        }),
      ).toBe('designs')
    }
  })
})

describe('workbench-dock persistence and sizing', () => {
  it('persists open, tab, and width per session and falls back cleanly on corrupt data', () => {
    const storage = memoryStorage()
    expect(readSessionDockState('s1', {}, storage)).toEqual({
      open: false,
      tab: 'files',
      width: WORKBENCH_DEFAULT_WIDTH,
    })

    writeSessionDockState(
      's1',
      { open: true, tab: 'changes', width: 540 },
      storage,
      100,
    )
    writeSessionDockState(
      's2',
      { open: false, tab: 'shell', width: 420 },
      storage,
      200,
    )

    expect(readSessionDockState('s1', {}, storage)).toEqual({
      open: true,
      tab: 'changes',
      width: 540,
    })
    expect(readSessionDockState('s2', {}, storage)).toEqual({
      open: false,
      tab: 'shell',
      width: 420,
    })
    // Collaborators reading a session previously saved on shell resolve to changes.
    expect(
      readSessionDockState(
        's2',
        { isCollaborator: true, viewChanges: true },
        storage,
      ).tab,
    ).toBe('changes')

    storage.setItem(WORKBENCH_DOCK_STORAGE_KEY, '{not-json')
    expect(readSessionDockState('s1', {}, storage)).toEqual({
      open: false,
      tab: 'files',
      width: WORKBENCH_DEFAULT_WIDTH,
    })
  })

  it('clamps docked width to usable bounds and container share', () => {
    expect(clampDockWidth(100)).toBe(WORKBENCH_MIN_WIDTH)
    expect(clampDockWidth(2000)).toBe(WORKBENCH_MAX_WIDTH)
    expect(clampDockWidth(700, 1000)).toBe(600)
    expect(clampDockWidth(Number.NaN)).toBe(WORKBENCH_DEFAULT_WIDTH)
  })
})

describe('<1600px Panel -> Rail auto-fold rule', () => {
  it('folds Panel to Rail only when docked on Panel below 1600px', () => {
    expect(shouldAutoFoldPanel(1440, true, 'panel')).toBe(true)
    expect(shouldAutoFoldPanel(AUTO_FOLD_VIEWPORT_PX - 1, true, 'panel')).toBe(
      true,
    )
    expect(shouldAutoFoldPanel(AUTO_FOLD_VIEWPORT_PX, true, 'panel')).toBe(
      false,
    )
    expect(shouldAutoFoldPanel(2560, true, 'panel')).toBe(false)
    expect(shouldAutoFoldPanel(1280, true, 'rail')).toBe(false)
    expect(shouldAutoFoldPanel(1280, true, 'full')).toBe(false)
    expect(shouldAutoFoldPanel(390, false, 'panel')).toBe(false)
  })
})

describe('Alt+F output find shortcut', () => {
  const key = (overrides: Partial<Parameters<typeof isOutputFindKey>[0]>) => ({
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    code: 'KeyF',
    key: 'f',
    ...overrides,
  })

  it('matches Alt+F and leaves Ctrl+F untouched for the session PTY', () => {
    expect(isOutputFindKey(key({ altKey: true }))).toBe(true)
    expect(isOutputFindKey(key({ altKey: true, code: '', key: 'F' }))).toBe(
      true,
    )
    expect(isOutputFindKey(key({ ctrlKey: true }))).toBe(false)
    expect(isOutputFindKey(key({ metaKey: true }))).toBe(false)
    expect(isOutputFindKey(key({ altKey: true, shiftKey: true }))).toBe(false)
    expect(isOutputFindKey(key({ altKey: true, ctrlKey: true }))).toBe(false)
    expect(isOutputFindKey(key({ altKey: true, code: 'KeyK', key: 'k' }))).toBe(
      false,
    )
  })
})

describe('ModeToggle <-> Shell focus rule (SizeHolder safety)', () => {
  const agentWithShell = {
    mode: 'claude-code',
    companions: [{ sessionId: 'shell-1', mode: 'shell' }],
  }

  it('focuses the docked Shell tab instead of mounting a competing second shell view', () => {
    expect(
      resolveModeSwitchAction({
        targetMode: 'shell',
        canDock: true,
        dockOpen: true,
        dockTab: 'shell',
        session: agentWithShell,
      }),
    ).toEqual({ kind: 'focus-workbench-shell', shellSessionId: 'shell-1' })
  })

  it('allows normal mode switching when dock is closed, on another tab, on phone, switching agents, or without a companion shell', () => {
    expect(
      resolveModeSwitchAction({
        targetMode: 'shell',
        canDock: true,
        dockOpen: false,
        dockTab: 'shell',
        session: agentWithShell,
      }),
    ).toEqual({ kind: 'switch-session-mode' })

    expect(
      resolveModeSwitchAction({
        targetMode: 'shell',
        canDock: true,
        dockOpen: true,
        dockTab: 'files',
        session: agentWithShell,
      }),
    ).toEqual({ kind: 'switch-session-mode' })

    expect(
      resolveModeSwitchAction({
        targetMode: 'shell',
        canDock: false,
        dockOpen: true,
        dockTab: 'shell',
        session: agentWithShell,
      }),
    ).toEqual({ kind: 'switch-session-mode' })

    expect(
      resolveModeSwitchAction({
        targetMode: 'codex',
        canDock: true,
        dockOpen: true,
        dockTab: 'shell',
        session: agentWithShell,
      }),
    ).toEqual({ kind: 'switch-session-mode' })

    expect(
      resolveModeSwitchAction({
        targetMode: 'shell',
        canDock: true,
        dockOpen: true,
        dockTab: 'shell',
        session: { mode: 'claude-code', companions: [] },
      }),
    ).toEqual({ kind: 'switch-session-mode' })
  })
})

it('returns to Shared without replaying the last file link', () => {
  const key = 'shared-reader'
  openDockedWorkbench(key, 'files', {
    filesRequest: { kind: 'shared', showId: 'demo' },
  })
  expect(getWorkbenchDockState(key).filesRequest).toEqual({
    kind: 'shared',
    showId: 'demo',
  })
  setDockedWorkbenchTab(key, 'changes')
  setDockedWorkbenchTab(key, 'files')
  expect(getWorkbenchDockState(key).filesRequest).toEqual({ kind: 'shared' })
})

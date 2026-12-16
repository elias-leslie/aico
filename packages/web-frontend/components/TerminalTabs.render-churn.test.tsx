import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetClocksForTest, useClock } from '@/lib/hooks/use-clock'
import { type ActiveSession, fromSession } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { TerminalTabs } from './TerminalTabs'

const renders = vi.hoisted(() => ({ content: 0, attentionCalls: 0 }))

const session = fromSession(
  {
    ...SESSION_BASE,
    id: 'session-a',
    name: 'Work shell',
    working_dir: '/tmp',
    mode: 'shell',
    is_alive: true,
    source: 'tether',
  },
  { as: 'adhoc', place: 'unloaded' },
)

const stableView = {
  isLoading: false,
  sessions: [{ id: 'session-a', name: 'Work shell' }],
  activeSessions: [session] as ActiveSession[],
  fontSize: 14 as const,
  setFontSize: () => {},
  isMobile: false,
  setTerminalRef: () => {},
  handleStatusChange: () => {},
  terminalStatuses: new Map(),
  activeSessionId: 'session-a',
  handleKeyboardInput: () => {},
  handleKeyboardPaste: () => {},
  handleNewTerminalForProject: async () => {},
  showTerminalManager: false,
  handleOpenTerminalManager: () => {},
  handleCloseTerminalManager: () => {},
  handleSwitchSession: () => {},
  handleResetSession: async () => {},
  handleCloseSession: async () => {},
  handleModeSwitch: async () => {},
  isModeSwitching: false,
  modeSwitchError: null,
  clearModeSwitchError: () => {},
  fileInputRef: { current: null },
  progress: null,
  isUploading: false,
  uploadError: null,
  clearUploadError: () => {},
  uploadDone: null,
  clearUploadDone: () => {},
  handleUploadClick: () => {},
  handleFileSelect: async () => {},
  handleFileInputChange: async () => {},
}

vi.mock('@/lib/hooks/use-session-view', () => ({
  useSessionView: () => stableView,
}))
vi.mock('@/lib/hooks/use-agent-tools', () => ({
  useAgentTools: () => ({ agentTools: [], enabledTools: [] }),
}))
vi.mock('@/lib/hooks/use-host-admin', () => ({
  useSignInWatch: () => {},
}))
vi.mock('@/lib/hooks/use-visual-viewport-height', () => ({
  useVisualViewportHeight: () => undefined,
}))
vi.mock('@/lib/hooks/use-session-attention', () => ({
  useMarkActiveSeen: () => {},
  useAttentionTitle: () => {},
  useSessionAttention: () => {
    useClock(30_000)
    renders.attentionCalls++
    return {
      forSlot: () => null,
      asksFor: () => ({ blocking: 0, other: 0 }),
      needsYouCount: 0,
      waitingNoAsk: 0,
    }
  },
}))
vi.mock('./TerminalContent', () => ({
  TerminalContent: () => {
    renders.content++
    return <div data-testid="terminal-content" />
  },
}))

describe('TerminalTabs attention clock isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'))
    resetClocksForTest()
    renders.content = 0
    renders.attentionCalls = 0
  })

  afterEach(() => {
    resetClocksForTest()
    vi.useRealTimers()
  })

  it('does not re-render TerminalContent when the 30s attention clock ticks', () => {
    const { unmount } = render(<TerminalTabs />)
    expect(renders.content).toBe(1)
    expect(renders.attentionCalls).toBe(1)

    act(() => {
      vi.advanceTimersByTime(90_000)
    })

    // The leaf AttentionTitle updates on clock ticks, while TerminalTabs/TerminalContent stay untouched.
    expect(renders.attentionCalls).toBeGreaterThan(1)
    expect(renders.content).toBe(1)

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

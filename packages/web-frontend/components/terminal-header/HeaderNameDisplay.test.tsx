import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { fromSession } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { HeaderNameDisplay } from './HeaderNameDisplay'

const state = vi.hoisted(() => ({
  frame: null as { docked: boolean; tier: string } | null,
}))
vi.mock('../frame/FrameContext', () => ({ useFrame: () => state.frame }))

const session = fromSession(
  {
    ...SESSION_BASE,
    id: 'lead',
    name: 'Neri — Daybreak lead',
    working_dir: null,
    mode: 'claude-code',
    is_alive: true,
    source: 'tether',
    can_rename: false,
    badge: { kind: 'coordinator', text: 'Coordinator', color: '#6fa8ff' },
  },
  { as: 'adhoc', place: 'unloaded' },
)

const show = () =>
  render(<HeaderNameDisplay session={session} isActive isMobile={false} />)

describe('HeaderNameDisplay', () => {
  it('drops the role chip while the rail is showing, since the rail marks it', () => {
    state.frame = { docked: true, tier: 'rail' }
    show()
    expect(screen.queryByTestId('coordinator-badge')).toBeNull()
    expect(screen.getByText(/Daybreak lead/)).toBeVisible()
  })

  it('keeps the role chip beside the panel and outside a frame', () => {
    state.frame = { docked: true, tier: 'panel' }
    const { unmount } = show()
    expect(screen.getByTestId('coordinator-badge')).toHaveTextContent(
      'Coordinator',
    )
    unmount()
    state.frame = null
    show()
    expect(screen.getByTestId('coordinator-badge')).toBeVisible()
  })
})

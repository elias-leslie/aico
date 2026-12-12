import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AgentTool } from '@/lib/hooks/use-agent-tools'
import { fromPane } from '@/lib/utils/slot'
import { SESSION_BASE } from '@/test-stubs/session-fixtures'
import { ModeToggle } from './ModeToggle'

const mockTool = (overrides: Partial<AgentTool>): AgentTool => ({
  id: 'tool-id',
  name: 'Claude',
  slug: 'claude-code',
  command: 'claude',
  argv: ['claude'],
  process_name: 'claude',
  description: null,
  color: null,
  display_order: 0,
  is_default: true,
  enabled: true,
  aliases: ['claude'],
  context_hook: null,
  status_line: false,
  created_at: null,
  updated_at: null,
  ...overrides,
})

const tools = [
  mockTool({ name: 'Claude Code' }),
  mockTool({ name: 'Codex', slug: 'codex' }),
]

function shown(mode = 'claude-code', withAgent = true, canReplace = true) {
  const shell = {
    ...SESSION_BASE,
    id: 's',
    mode: 'shell',
    is_alive: true,
    name: 'Testing',
    working_dir: null,
  }
  const agent = {
    ...shell,
    id: 'a',
    mode: 'claude-code',
    generation: 'first',
    can_respawn: canReplace,
  }
  return fromPane({
    id: 'p',
    pane_type: 'project',
    pane_order: 0,
    pane_name: 'Testing',
    project_id: 'aico',
    active_mode: mode,
    is_detached: false,
    created_at: null,
    sessions: withAgent ? [shell, agent] : [shell],
  })
}

function open(session = shown()) {
  const onChange = vi.fn()
  render(
    <ModeToggle session={session} onChange={onChange} agentTools={tools} />,
  )
  const trigger = screen.getByTestId('mode-toggle')
  trigger.focus()
  fireEvent.click(trigger)
  return { onChange, trigger }
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))

describe('ModeToggle', () => {
  it('offers an immediate way to open Shell and keep the current agent', () => {
    const { onChange, trigger } = open()
    expect(trigger).toHaveTextContent('RunsClaude Code')
    expect(trigger).toHaveAccessibleName(
      'Runs Claude Code. Change what runs here.',
    )
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Opening Shell keeps Claude Code running.',
    )
    expect(
      screen
        .getByRole('button', { name: 'Codex' })
        .querySelector('[data-agent-icon="codex"]'),
    ).toHaveAttribute('aria-hidden', 'true')
    click('Open Shell')
    expect(onChange).toHaveBeenCalledWith('shell')
  })

  it('returns to the existing agent from Shell, even without a tool catalogue', () => {
    const onChange = vi.fn()
    render(
      <ModeToggle
        session={shown('shell')}
        onChange={onChange}
        agentTools={[]}
        toolsFailed
      />,
    )
    fireEvent.click(screen.getByTestId('mode-toggle'))
    expect(screen.getByRole('status')).toHaveTextContent(
      'Couldn’t load agents.',
    )
    click('Return to claude-code')
    expect(onChange).toHaveBeenCalledWith('claude-code')
  })

  it('stages even a first start and leaves Shell running', () => {
    const { onChange } = open(shown('shell', false))
    click('Codex')
    expect(screen.getByText(/Shell stays open/)).toBeVisible()
    expect(screen.queryByText(/Replace/)).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    click('Start Codex')
    expect(onChange).toHaveBeenCalledWith('codex')
  })

  it.each(['shell', 'claude-code'])(
    'keeps the agent by default from %s',
    (mode) => {
      const { onChange } = open(shown(mode))
      click('Codex')
      click('Codex')
      expect(onChange).not.toHaveBeenCalled()
      click('Start Codex in a new session')
      expect(onChange).toHaveBeenCalledWith({ action: 'new', mode: 'codex' })
    },
  )

  it.each(['shell', 'claude-code'])(
    'requires explicit confirmation from %s, with initial focus on Cancel',
    async (mode) => {
      const { onChange } = open(shown(mode))
      click('Codex')
      click('Replace Claude Code here…')
      expect(screen.getByText(/stops the work Claude Code/)).toBeVisible()
      expect(screen.getByText('Cancel')).toHaveFocus()
      click('Cancel')
      expect(onChange).not.toHaveBeenCalled()
      click('Replace Claude Code here…')
      expect(onChange).not.toHaveBeenCalled()
      click('Stop Claude Code and start Codex')
      expect(onChange).toHaveBeenCalledExactlyOnceWith({
        action: 'replace',
        mode: 'codex',
      })
    },
  )

  it('never offers to replace a retained agent', () => {
    open(shown('shell', true, false))
    click('Codex')
    expect(screen.getByText('Start Codex in a new session')).toBeVisible()
    expect(screen.queryByText(/Replace/)).toBeNull()
  })

  it('lets Escape dismiss confirmation and picker without starting anything', async () => {
    const { trigger, onChange } = open()
    click('Codex')
    click('Replace Claude Code here…')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('confirm-dialog')).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps the phone mark passive and labels the busy and unavailable states', () => {
    const props = { session: shown(), onChange: vi.fn(), agentTools: [] }
    const view = render(
      <ModeToggle
        {...props}
        agentTools={tools}
        phone={{ open: false, close: vi.fn() }}
      />,
    )
    expect(screen.getByRole('img', { name: 'Runs Claude Code' })).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
    view.rerender(<ModeToggle {...props} isLoading />)
    expect(screen.getByRole('button')).toBeDisabled()
    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true')
    view.rerender(<ModeToggle {...props} session={shown('shell', false)} />)
    fireEvent.click(screen.getByTestId('mode-toggle'))
    expect(screen.getByRole('status')).toHaveTextContent(
      'No agents are available.',
    )
  })
})

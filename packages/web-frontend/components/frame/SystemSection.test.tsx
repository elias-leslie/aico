import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GlanceHead } from './glance/glance-types'
import { SystemSection, useSystemState } from './SystemSection'

const heads = vi.hoisted(
  () => ({}) as Record<string, GlanceHead & { problems?: number | null }>,
)
vi.mock('./glance/glance-heads', () => ({
  useStatusGlance: () => heads.status,
  useBackupsGlance: () => heads.backups,
  useMachinesGlance: () => heads.machines,
  useRoutinesHead: () => heads.routines,
}))
vi.mock('./glance/GlanceStatus', () => ({
  GlanceStatus: () => <p>status body</p>,
}))
vi.mock('./glance/GlanceBackups', () => ({
  GlanceBackups: () => <p>backups body</p>,
}))
vi.mock('./glance/GlanceMachines', () => ({
  GlanceMachines: () => <p>machines body</p>,
}))
vi.mock('../routines/Routines', () => ({
  RoutinesBody: () => <p>routines body</p>,
}))

function VerdictProbe() {
  const state = useSystemState()
  return <output data-testid="worst">{state.worst}</output>
}

beforeEach(() => {
  localStorage.clear()
  heads.status = { value: 'All healthy', tone: 'ok', problems: 0 }
  heads.backups = { value: 'All current', tone: 'ok' }
  heads.machines = { value: '4 of 8 up', tone: null }
  heads.routines = { value: '12 · all ran', tone: 'ok' }
})

describe('SystemSection popover and worst-state rollup', () => {
  it('renders Status, Backups, Machines and Routines in the footer glance popover', () => {
    render(<SystemSection popout />)
    for (const section of ['Status', 'Backups', 'Machines', 'Routines']) {
      expect(
        screen.getByRole('button', { name: new RegExp(`^${section}`) }),
      ).toBeVisible()
    }
    expect(screen.getByRole('link', { name: 'System' })).toHaveAttribute(
      'href',
      '/status',
    )
  })

  it('keeps worst state ok when machines are intentionally off (tone=off or null)', () => {
    heads.status = { value: '2 problems', tone: 'off', problems: 2, needs: 0 }
    heads.machines = { value: '2 of 5 up', tone: null }
    render(<VerdictProbe />)
    expect(screen.getByTestId('worst')).toHaveTextContent('ok')
  })

  it('escalates worst state to warn on degraded/late and failed on failures', () => {
    heads.backups = { value: '1 late', tone: 'late', needs: 1 }
    const { rerender } = render(<VerdictProbe />)
    expect(screen.getByTestId('worst')).toHaveTextContent('warn')

    heads.status = { value: '1 problem', tone: 'failed', problems: 1, needs: 1 }
    rerender(<VerdictProbe />)
    expect(screen.getByTestId('worst')).toHaveTextContent('failed')
  })

  it('reports pending while any subsystem is still checking', () => {
    heads.machines = { value: 'Checking…', tone: null }
    render(<VerdictProbe />)
    expect(screen.getByTestId('worst')).toHaveTextContent('pending')
  })
})

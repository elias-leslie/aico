import type { MachineHealth } from '@aico/shared/backup-targets'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { PeerReleaseSnapshot } from '@/lib/api/aico-release'
import { MachineHealthDetails } from './MachineHealthDetails'

const health: MachineHealth<PeerReleaseSnapshot> = {
  observedAt: 1731234567890,
  release: {
    sequence: 9,
    commit: null,
    available: '11-aaaaaaaaaaaa',
    teamVersion: 3,
    mode: 'manual',
    state: 'Deferred',
  },
  agents: ['codex', 'gemini'],
  skills: { codex: 23, gemini: 0 },
  toolkit: true,
  platform: 'lima',
  projects: [
    {
      project: 'app',
      observedAt: 1731234567890,
      lastSyncAt: 1731234567800,
      pending: 2,
      lastPublishedAt: null,
      lastReceivedAt: null,
      backup: null,
    },
  ],
}

it('keeps project sync, staging, independent recovery, and tool discovery separate', () => {
  const { rerender } = render(
    <MachineHealthDetails name="guest" health={health} local />,
  )
  const item = screen.getByText('Project backup unconfirmed')
  expect(item.closest('details')?.open).toBe(false)
  fireEvent.click(item)
  expect(item.closest('details')?.open).toBe(true)
  expect(screen.getByText(/2 unpublished/)).toBeVisible()
  expect(screen.getByText(/Time Machine/)).toBeVisible()
  expect(screen.getByText(/Codex 23, Gemini CLI 0/)).toBeVisible()
  expect(screen.getByText(/Aico 9 · Offered 11/)).toBeVisible()
  rerender(
    <MachineHealthDetails
      name="guest"
      offline
      health={{
        ...health,
        projects: [
          {
            ...health.projects[0],
            backup: {
              capturedAt: 1731234567000,
              pending: 0,
              state: 'local',
              uploadedAt: null,
              verifiedAt: null,
            },
          },
        ],
      }}
    />,
  )
  expect(screen.getByText('Last backup and sync report')).toBeVisible()
  expect(screen.getByText(/Offline · Last report/)).toBeVisible()
  expect(screen.getByText(/Time Machine/)).toBeVisible()
  expect(screen.getByText('Local backup on guest')).toBeVisible()
  expect(screen.getByText(/Manual updates/)).toBeVisible()
  expect(screen.getByText('Stored locally')).toBeVisible()
  expect(screen.getByText('Unconfirmed')).toBeVisible()
  rerender(<MachineHealthDetails name="guest" />)
  expect(screen.getByText('No project backup or sync report yet')).toBeVisible()
})

it('shows the last checked schedule and oldest queued change without warning on sleeping machines', () => {
  const backup = {
    state: 'protected' as const,
    capturedAt: 1,
    uploadedAt: 1,
    pending: 0,
    verifiedAt: 1,
    verifiedTarget: 'replica' as const,
    intervalMinutes: 5,
    targetMinutes: 15,
    checkedAt: health.observedAt - 16 * 60_000,
  }
  const delayed = { ...health, projects: [{ ...health.projects[0], backup }] }
  const { rerender } = render(
    <MachineHealthDetails name="guest" health={delayed} />,
  )
  expect(screen.getByLabelText('Check backup schedule for guest')).toBeVisible()
  const pending = {
    ...health,
    projects: [
      {
        ...health.projects[0],
        backup: {
          ...backup,
          state: 'pending' as const,
          pending: 2,
          oldestPendingAt: backup.checkedAt,
        },
      },
    ],
  }
  rerender(<MachineHealthDetails name="guest" health={pending} />)
  fireEvent.click(screen.getByLabelText('Backup past target for guest'))
  expect(screen.getByText(/15 min target/)).toBeVisible()
  expect(screen.getByText(/Every 5 min/)).toBeVisible()
  expect(screen.getByText('Replica restore test')).toBeVisible()
  rerender(<MachineHealthDetails name="guest" health={pending} offline />)
  expect(screen.getByText('Last backup and sync report')).toBeVisible()
  expect(screen.queryByText('Backup past target')).toBeNull()
  expect(screen.queryByText('Check backup schedule')).toBeNull()
})

it('distinguishes replica coverage, legacy reports, verified uploads and a previous failure while offline', () => {
  const base = {
    capturedAt: 123,
    uploadedAt: null,
    verifiedAt: null,
    pending: 0,
  }
  const project = {
    ...health.projects[0],
    lastPublishedAt: 120,
    lastReceivedAt: 100,
  }
  const view = (
    backup: NonNullable<(typeof project)['backup']>,
    offline = false,
  ) => (
    <MachineHealthDetails
      name="guest"
      offline={offline}
      health={{ ...health, projects: [{ ...project, backup }] }}
    />
  )
  const { rerender } = render(
    view({ ...base, state: 'replicated', replicaAt: 123 }),
  )
  fireEvent.click(screen.getByText('Second copy · Off-site unconfirmed'))
  expect(screen.getByText('Location unconfirmed')).toBeVisible()
  expect(screen.getByText('Second copy through')).toBeVisible()
  expect(screen.getByText('Last sent record')).toBeVisible()
  expect(screen.getByText('Last received record')).toBeVisible()
  rerender(view({ ...base, state: 'protected', uploadedAt: 123 }))
  expect(screen.getByText('Location unconfirmed')).toBeVisible()
  expect(screen.queryByText(/Uploaded/)).toBeNull()
  rerender(
    view({ ...base, state: 'protected', uploadedAt: 456, replicaAt: 123 }),
  )
  expect(screen.getByText(/Uploaded/)).toBeVisible()
  rerender(view({ ...base, state: 'failed' }, true))
  expect(
    screen.getByText('Last report · Backup needed attention'),
  ).toBeVisible()
  expect(screen.getByText('Last check unsuccessful')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

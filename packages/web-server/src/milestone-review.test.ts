import { expect, it, vi } from 'vitest'
import { milestoneReminders, reviewMilestone } from './milestone-review'
import type { Milestone } from './project-milestones'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))
vi.mock('@aico/agent', () => ({ ask }))
vi.mock('./billing-drafts', () => ({ billingPrompt: () => 'Project review' }))

const phase: Milestone = {
  id: 'a',
  version: 'v',
  title: 'Launch',
  done: false,
  scope: 'Public forms',
  waitingOn: 'Test feedback',
  checkOn: null,
  confirmed: false,
  target: null,
}

it('reviews only this project’s phases and changes and cannot promise a missing or elapsed date', async () => {
  const assessment = {
    outlook: 'on-track',
    why: 'Working forms.',
    steps: ['Review the mobile flow.'],
    question: 'When can you test?',
  }
  ask.mockResolvedValue({ outcome: { kind: 'done', model: 'test', data: assessment } })
  const run = (target: string | null) =>
    reviewMilestone(
      { ...phase, target },
      { name: 'Pilot', root_path: null },
      [
        {
          date: '2028-02-02',
          commits: [{ sha: 'private-hash', subject: 'Fixed signup', at: '2028-02-02' }],
        },
      ],
      [{ ...phase, id: 'b', title: 'Design feedback', waitingOn: 'Private note' }],
      Date.parse('2028-02-03T14:00Z'),
    )
  expect(await run(null)).toMatchObject({ outlook: 'unknown', asOf: '2028-02-03' })
  expect(await run('2028-02-01')).toMatchObject({ outlook: 'at-risk' })
  expect(await run('2028-02-18')).toMatchObject(assessment)
  const { question } = ask.mock.calls[0][0]
  expect(question).toContain('Design feedback')
  expect(question).toContain('Test feedback')
  expect(question).toContain('Fixed signup')
  expect(question).not.toMatch(/private-hash|Private note/)
})

it('uses the normal reminder route and keeps details behind the owner link', async () => {
  const receive = vi.fn()
  const requests = milestoneReminders(
    { create: vi.fn(async () => 'phase-id'), close: vi.fn() },
    { receive },
    'owner.example',
  )
  await requests.create({
    origin: 'notice',
    options: [],
    command: null,
    open: null,
    requester: 'Roadmap',
    question: 'Private launch?',
    body: 'Private detail',
  })
  expect(receive).toHaveBeenCalledWith(
    expect.objectContaining({ interrupt: 'reminder', open: 'https://owner.example/?ask=phase-id' }),
    'local',
  )
  expect(JSON.stringify(receive.mock.calls)).not.toContain('Private')
})

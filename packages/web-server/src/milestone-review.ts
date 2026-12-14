import type { AskPort, Notifier } from '@aico/notify'
import { maskSecrets } from '@aico/shared/secrets'
import { readingDay } from '@aico/shared/time'
import { readRoadmap } from '@aico/tasks'
import { billingPrompt } from './billing-drafts'
import { billingResponse } from './invoice-work'
import { reminderNotice } from './note-reminders'
import type { Milestone } from './project-milestones'
import type { Day } from './projects'

type Assessment = NonNullable<Milestone['review']>
const outlooks = ['on-track', 'at-risk', 'unknown', 'blocked'] as const
const fields = {
  outlook: { type: 'string', enum: outlooks },
  why: { type: 'string' },
  steps: { type: 'array', items: { type: 'string' } },
  question: { type: 'string' },
}

// Read the same roadmap and dated changes as the owner. Only explicit readiness
// reviews use a model. Rendering the project or checking dates never starts one.
export async function reviewMilestone(
  milestone: Milestone,
  project: { name: string; root_path: string | null },
  days: Day[],
  related: Milestone[],
  now = Date.now(),
): Promise<Assessment> {
  const roadmap = project.root_path ? readRoadmap(project.root_path) : null
  const { title, scope, target, confirmed, waitingOn, checkOn } = milestone
  const asOf = new Date(readingDay(now)).toISOString().slice(0, 10)
  const input = {
    asOf,
    project: project.name,
    phase: { title, scope, target, confirmed, waitingOn, checkOn },
    otherPhases: related
      .filter((m) => m.id !== milestone.id)
      .map(({ title, target, confirmed, done }) => ({ title, target, confirmed, done })),
    roadmap: roadmap ? { overview: roadmap.overview, now: roadmap.now, next: roadmap.next } : null,
    changes: days.map((d) => ({ date: d.date, changes: d.commits.map((c) => c.subject) })),
  }
  const answer = await billingResponse(
    'summary',
    {
      cwd: project.root_path ?? process.cwd(),
      question:
        billingPrompt('project-milestone-review') + '\n' + maskSecrets(JSON.stringify(input)),
      schema: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(fields),
        properties: fields,
      },
    },
    (raw) => {
      const value = raw as Assessment
      if (
        !value ||
        !outlooks.includes(value.outlook) ||
        typeof value.why !== 'string' ||
        !value.why.trim() ||
        typeof value.question !== 'string' ||
        !Array.isArray(value.steps) ||
        !value.steps.length ||
        !value.steps.every((s) => typeof s === 'string' && s.trim()) ||
        maskSecrets(JSON.stringify(value)) !== JSON.stringify(value)
      )
        return
      // Completion is an owner action. An undated phase cannot be "on track".
      const outlook: Assessment['outlook'] = !target
        ? 'unknown'
        : target < asOf && value.outlook === 'on-track'
          ? 'at-risk'
          : value.outlook
      return {
        outlook,
        asOf,
        steps: value.steps,
        why: value.why.trim(),
        question: value.question.trim(),
      }
    },
  )
  return answer.result
}

// Non-blocking asks don't push. Use Aico's normal reminder preference, with
// private review details available behind the authenticated Needs you link.
export function milestoneReminders(
  asks: AskPort,
  notifier: Pick<Notifier, 'receive'>,
  publicHost: string | null,
): AskPort {
  return {
    async create(ask) {
      const id = await asks.create(ask)
      notifier.receive(
        reminderNotice(publicHost, '/?ask=' + encodeURIComponent(id), {
          key: 'reminder:milestone:' + id,
          title: 'Project milestone due for review',
          body: 'Open Needs you to check the target date and next steps.',
        }),
        'local',
      )
      return id
    },
    close: (id, how) => asks.close(id, how),
  }
}

import type { PlanItem } from '@aico/shared/project-plan'
import type { ThreadSnapshot } from '@aico/shared/team-threads'
import { threadSubject } from '@aico/shared/team-threads'
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Link2,
  MessagesSquare,
  Plus,
} from 'lucide-react'
import type { ReactNode } from 'react'
import type { PlanDiscussion } from '@/lib/api/team-threads'
import { plural } from '@/lib/status'
import { ThreadReferences } from '../collab/ThreadReferences'
import css from './Plan.module.css'
import { TeamDiscussionLink } from './TeamDiscussionLink'

/** Team owns the discussion, references and agent forms. Plan only links to them. */
export function PlanDiscussionRow({
  item,
  team,
  expanded,
  toggle,
  onDiscuss,
}: {
  item: PlanItem
  team: ThreadSnapshot
  expanded: boolean
  toggle: () => void
  onDiscuss?: (action: PlanDiscussion) => void
}) {
  const plan = item.id
  const entry = team.plans.find((x) => x.id === plan)
  if (!entry) return null
  const threads = team.threads.filter((thread) => thread.planIds.includes(plan))
  const refs = [
    ...entry.references,
    ...threads.flatMap((thread) => thread.references),
  ]
  const references = [...new Map(refs.map((ref) => [ref.id, ref])).values()]
  if (!team.canSend && !references.length && !threads.length) return null

  function action(target: PlanDiscussion, children: ReactNode, title?: string) {
    return onDiscuss ? (
      <button type="button" title={title} onClick={() => onDiscuss(target)}>
        {children}
      </button>
    ) : (
      <TeamDiscussionLink
        project={team.project}
        discussion={target}
        title={title}
      >
        {children}
      </TeamDiscussionLink>
    )
  }
  const Arrow = expanded ? ChevronDown : ChevronRight
  return (
    <div
      className={css.discussion}
      role="group"
      aria-label={'Discussion for ' + item.title}
    >
      {team.canSend &&
        team.canAskAgent &&
        action(
          { action: 'ask', plan },
          <>
            <Bot size={17} aria-hidden /> Ask agent
          </>,
        )}
      {(team.canSend || !!references.length) && (
        <button type="button" aria-expanded={expanded} onClick={toggle}>
          <Link2 size={16} aria-hidden />
          {references.length
            ? plural(references.length, 'reference')
            : 'Attach'}
          <Arrow size={15} aria-hidden />
        </button>
      )}
      {threads.map((thread) => (
        <div className={css.thread} key={thread.id}>
          {action(
            { action: 'thread', id: thread.id },
            <>
              <MessagesSquare size={16} aria-hidden />
              <span>
                {thread.settled ? 'Settled thread' : 'Open thread'}
                {threads.length > 1 && ' · ' + threadSubject(thread)}
              </span>
            </>,
            threadSubject(thread),
          )}
        </div>
      ))}
      {expanded && (
        <>
          {!!references.length && (
            <div className={css.refs}>
              <ThreadReferences
                project={team.project}
                references={references}
                members={team.members}
              />
            </div>
          )}
          {team.canSend && (
            <div className={css.discussActions}>
              {action(
                { action: 'reference', plan },
                <>
                  <Plus size={16} aria-hidden /> Add reference
                </>,
              )}
              {action({ action: 'request', plan }, 'Request a reply')}
              {action({ action: 'link', plan }, 'Link thread')}
            </div>
          )}
        </>
      )}
    </div>
  )
}

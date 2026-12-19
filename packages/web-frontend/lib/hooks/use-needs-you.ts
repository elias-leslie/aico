'use client'

import {
  type AskCounts,
  askCounts,
  askCountsParts,
  useApprovals,
  useOwnerAsks,
} from '@/lib/hooks/use-asks'
import { useClock } from '@/lib/hooks/use-clock'
import { plural } from '@/lib/status'
import { useSessionAttention } from './use-session-attention'
import { useTeamRequests } from './use-team-requests'

export interface NeedsYouCounts {
  /** Agent questions, notices and failed checks open now, each by itself. */
  asks: AskCounts
  /** Everything open in the Asks tab: all three kinds. */
  questions: number
  approvals: number
  requests: number
  /** Sessions waiting on the owner with no question of their own. */
  sessions: number
  count: number
  /** The lists have been read. False means the count is not known, which is
   * not the same as none waiting. */
  known: boolean
  /** What the count says in words, for labels and tooltips. */
  summary: string
}

/** One personal count for the side button, Rail and popover. */
export function useNeedsYouCounts(): NeedsYouCounts {
  const team = useTeamRequests()
  const { asks, known: asksKnown } = useOwnerAsks()
  const { approvals, known: approvalsKnown } = useApprovals()
  const now = useClock(30_000)
  const kinds = askCounts(asks, now)
  const questions = kinds.questions + kinds.notices + kinds.checks
  const taps = approvals?.taps.length ?? 0
  const attention = useSessionAttention()
  const sessions = team.teamOnly ? 0 : attention.waitingNoAsk
  const requests = team.requests.length
  const count = questions + taps + sessions + requests
  const known =
    count > 0 ||
    (team.known && asksKnown && (team.isCollaborator || approvalsKnown))
  const summary = !known
    ? 'Needs you: not loaded yet'
    : count === 0
      ? 'Needs you: nothing waiting'
      : `Needs you: ${[
          ...askCountsParts(kinds),
          taps ? plural(taps, 'grant') : null,
          requests ? plural(requests, 'Team request') : null,
          sessions ? plural(sessions, 'waiting session') : null,
        ]
          .filter(Boolean)
          .join(', ')} waiting`
  return {
    asks: kinds,
    questions,
    approvals: taps,
    requests,
    sessions,
    count,
    known,
    summary,
  }
}

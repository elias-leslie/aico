import type { SessionDescriptor } from '@aico/tether-client'
import { expect, it } from 'vitest'
import { agentTarget, listAgents } from './agents'

const session = {
  id: 'aaaa0000',
  tool: 'codex',
  projectId: 'one',
  rootRequestId: 'inspect-repo',
  taskName: 'Review',
  available: true,
  status: 'running' as const,
}
const sibling = {
  ...session,
  id: 'bbbb0000',
  host: 'collab-mac',
  rootRequestId: null,
  projectId: 'two',
}
it('refuses name collisions, offline rerouting and matching a task title', () => {
  expect(agentTarget([session], 'novA')).toBe(session.id)
  expect(agentTarget([session, sibling], 'Nova@collab-mac')).toBe('bbbb0000@collab-mac')
  expect(agentTarget([session, sibling], 'Nova@local')).toBe('aaaa0000')
  expect(() => agentTarget([session, sibling], 'Nova')).toThrow(/aaaa0000, bbbb0000@collab-mac/)
  expect(() => agentTarget([session, { ...sibling, available: false }], 'Nova')).toThrow(
    /Ambiguous/,
  )
  expect(() =>
    agentTarget([session, { ...sibling, rootRequestId: 'Nova', id: 'cccc0001' }], 'Nova'),
  ).toThrow(/Ambiguous/)
  expect(() => agentTarget([session], 'Review')).toThrow()
  expect(() => agentTarget([session], 'Nov')).toThrow()
  expect(() =>
    agentTarget([{ ...session, peer: { state: 'offline' } as SessionDescriptor['peer'] }], 'Nova'),
  ).toThrow(/unavailable/)
})
it('keeps IDs, scope, routing and compact session context', () => {
  expect(
    listAgents([session, sibling, { ...session, id: 'cccc0001', tool: 'shell' }], undefined, 'one'),
  ).toEqual(['Nova aaaa0000 codex open one inspect-repo Review'])
  expect(listAgents([{ ...session, taskName: 'title\nsecond line' }], session.id)).toEqual([
    'Nova aaaa0000 codex open one inspect-repo title second line',
  ])
})

import { parseArgs } from 'node:util'
import { agentName, isAgentName } from '@aico/shared/agent-name'
import { maskSecrets } from '@aico/shared/secrets'
import { type SessionDescriptor, TetherClient, tetherSocketPath } from '@aico/tether-client'

import type { approvedPeers } from './coordinate'

type Agent = Pick<
  SessionDescriptor,
  | 'id'
  | 'host'
  | 'tool'
  | 'projectId'
  | 'rootRequestId'
  | 'available'
  | 'status'
  | 'peer'
  | 'state'
  | 'taskName'
  | 'workRole'
  | 'coordinator'
> & { linked?: boolean; unread?: number; awaitingRead?: number }
const address = (s: Agent) => s.id + (s.host ? '@' + s.host : '')
const label = (s: Agent) => agentName(s.id, s.tool)
const online = (s: Agent) => !s.peer && s.available && s.status === 'running'

export async function directory(env: NodeJS.ProcessEnv): Promise<Agent[]> {
  const tether = new TetherClient(tetherSocketPath(env, process.getuid?.()))
  const [sessions, chats] = await Promise.all([
    tether.listSessions(),
    tether.request<{ ids: string[] }>('GET', '/v1/history/aico-agent/open'),
  ])
  return [
    ...sessions,
    ...chats.body.ids.map((id) => ({
      id,
      tool: 'aico-agent',
      available: true,
      status: 'running' as const,
      projectId: null,
      rootRequestId: null,
    })),
  ]
}

export function namedTarget(target: string) {
  return isAgentName(target.split('@')[0])
}

// Supplement display only. Never let an approved guest link change the
// canonical address or permissions of a direct send.
export function includePeers(sessions: Agent[], links: Awaited<ReturnType<typeof approvedPeers>>) {
  for (const link of links) {
    const found = sessions.find((s) => s.id === link.peer && s.host === link.host)
    if (found) {
      found.linked = true
      found.unread = link.unread
      found.awaitingRead = link.awaitingRead
      found.state ??= link.peerState
    } else
      sessions.push({
        id: link.peer,
        host: link.host,
        projectId: link.project,
        tool: 'agent',
        status: 'running',
        available: true,
        workRole: link.role,
        rootRequestId: null,
        linked: true,
        state: link.peerState,
        unread: link.unread,
        awaitingRead: link.awaitingRead,
      })
  }
}

export function agentFilters(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      role: { type: 'string' },
      live: { type: 'boolean' },
    },
  })
  if (positionals.length > 1 || values.host === '' || values.role === '')
    throw new Error(
      'Use st -P PROJECT sessions agents [NAME@HOST] [--host HOST] [--role ROLE] [--live].',
    )
  return { ...values, target: positionals[0] }
}
const role = (s: Agent) => s.workRole || (s.coordinator ? 'coordinator' : 'agent')

export function listAgents(
  sessions: Agent[],
  target?: string,
  project?: string | null,
  filters: { host?: string; role?: string; live?: boolean } = {},
) {
  const rows = sessions.filter(
    (s) =>
      label(s) &&
      (!project || s.projectId === project) &&
      (!filters.host || (s.host || 'local') === filters.host) &&
      (!filters.role ||
        role(s) === filters.role ||
        (filters.role === 'coordinator' && s.coordinator)) &&
      (!filters.live || online(s)),
  )
  return (target ? [resolveAgent(rows, target)] : rows).map((s) => {
    const text = [
      label(s),
      address(s),
      s.tool,
      online(s) ? (s.state ?? 'open') : 'unavailable',
      s.projectId,
      (s.workRole || s.coordinator) && 'role=' + role(s),
      s.linked
        ? 'coordinate list · unread=' +
          (s.unread ?? 0) +
          (s.awaitingRead ? ' awaitingRead=' + s.awaitingRead : '')
        : s.host?.startsWith('collab-')
          ? 'coordinate list'
          : undefined,
      s.rootRequestId,
      s.taskName && maskSecrets(s.taskName).slice(0, 90),
    ]
    return maskSecrets(
      text
        .filter(Boolean)
        .join(' ')
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '),
    )
  })
}

// A name is a convenience for selecting a canonical address, never an
// authorization. Count stale peers too so an outage cannot retarget a send.
function resolveAgent(rows: Agent[], target: string) {
  const [name, host, ...extra] = target.split('@')
  if (extra.length || host === '') throw new Error('Use NAME or NAME@HOST.')
  const matches = rows.filter(
    (s) =>
      (!host || (s.host ?? 'local') === host) &&
      (label(s)?.toLowerCase() === name.toLowerCase() || s.id === name || s.rootRequestId === name),
  )
  if (matches.length > 1)
    throw new Error(`Ambiguous agent name. Use a session ID: ${matches.map(address).join(', ')}`)
  if (!matches.length) throw new Error('No matching agent. See st sessions agents.')
  return matches[0]
}

export function agentTarget(rows: Agent[], target: string) {
  const agent = resolveAgent(rows, target)
  if (!label(agent) || !online(agent)) throw new Error('Agent unavailable. See st sessions agents.')
  if (
    !agent.host &&
    rows.some((s) => s !== agent && (s.rootRequestId === agent.id || s.id === agent.id))
  )
    throw new Error('Conflicting session ID. See st sessions agents.')
  return address(agent)
}

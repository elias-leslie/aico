import { collabGuest } from '@aico/fleet/trust'
import { agentName } from '@aico/shared/agent-name'
import { maskSecrets } from '@aico/shared/secrets'
import type { SessionDescriptor, TetherClient } from '@aico/tether-client'
import type { WebStore } from './db'
import type { GrantCall } from './grants'
import type { GuestTeamClient } from './guest-team'
import type { teamAgentCaller } from './team-agent-caller'
import { HttpError } from './tether'
import { canAccessHost, canAccessProject, type UserDirectory } from './users'

export type Endpoint = {
  id: string
  generation: string
  project: string
  host: string
  owner: string
  person: string
  workRole: string | null | undefined
  role: string
  tool: string
  label: string
}
export type AgentOptions = {
  host: string
  tether: Pick<TetherClient, 'getSession' | 'listSessions' | 'request'>
  users: () => UserDirectory
  store: Pick<WebStore, 'sessionOwner'> & Partial<Pick<WebStore, 'meta' | 'setSessionState'>>
  guest?: GuestTeamClient
  grant?: GrantCall
  prove?: typeof teamAgentCaller
  decisionIntervalMs?: number
}
const denied = () => new HttpError(403, 'This live agent has no matching permission.')
const malformed = () => new HttpError(422, 'Check the session and command.')
const widget = /^[a-f0-9]{8}$/
const safe = (s: string) =>
  maskSecrets(s)
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()
    .slice(0, 54)
export const same = (x: Endpoint, y: Endpoint) =>
  x.id === y.id &&
  x.generation === y.generation &&
  x.project === y.project &&
  x.owner === y.owner &&
  x.host === y.host &&
  x.workRole === y.workRole &&
  x.role === y.role &&
  x.tool === y.tool
export function live(s: SessionDescriptor, id: string) {
  if (
    s.id !== id ||
    s.peer ||
    s.status !== 'running' ||
    !s.available ||
    !s.generation ||
    !s.tool ||
    s.tool === 'shell' ||
    !s.projectId
  )
    throw denied()
  return s.projectId
}
export function agentEndpoint(opts: AgentOptions) {
  async function lookup(id: unknown) {
    if (typeof id !== 'string' || !widget.test(id)) throw malformed()
    const session = await opts.tether.getSession(id).catch(() => null)
    if (!session) throw denied()
    live(session, id)
    return session
  }
  function endpoint(
    s: SessionDescriptor,
    mode: 'master' | 'guest' | 'peer' = 'peer',
    approved?: Endpoint,
  ): Endpoint {
    const project = live(s, s.id)
    const users = opts.users()
    const saved = opts.store.sessionOwner(s.id, true)
    const host = s.host || opts.host
    const email = saved?.email ?? users.dedicatedHosts[host]
    const identity = email
      ? users.resolve({ viaCloudflare: true, email })
      : users.resolve({ viaCloudflare: false, email: null })
    const scope = (s as SessionDescriptor & { visibility?: string }).visibility
    if (
      !identity.ok ||
      saved?.machineScoped ||
      (!email && (s.host || (scope !== 'owner' && scope !== 'shared')))
    )
      throw denied()
    const u = identity.user
    if (
      !canAccessProject(u, project) ||
      !canAccessHost(u, host, opts.host) ||
      (u.role !== 'owner' && (!u.permissions.interactiveTerminals || !email)) ||
      (mode === 'master' &&
        (!s.coordinator || s.host || u.role !== 'owner' || scope === 'collaborator')) ||
      (mode === 'guest' &&
        (!s.host || !collabGuest.test(s.host) || !saved?.email || u.role !== 'collaborator'))
    )
      throw denied()
    const actor = {
      id: s.id,
      generation: s.generation,
      project,
      host,
      owner: u.email ?? '',
      person: safe(u.name || u.role),
      role: u.role,
      workRole: s.workRole,
      tool: s.tool,
      label: safe(
        [agentName(s.id, s.tool), s.name || s.taskName || s.tool].filter(Boolean).join(' · '),
      ),
    }
    // Tether can default to the owner audience after a verified restore.
    // Only an already-approved link can supply the original guest identity.
    if (mode === 'guest' && scope !== 'collaborator') {
      if (
        !approved ||
        scope !== 'owner' ||
        s.continuityPending ||
        !s.continuityGeneration ||
        s.continuityGeneration === s.generation ||
        (users.dedicatedHosts[host] && users.dedicatedHosts[host] !== saved?.email) ||
        !same(approved, { ...actor, generation: s.continuityGeneration })
      )
        throw denied()
    }
    return actor
  }
  return { lookup, endpoint }
}

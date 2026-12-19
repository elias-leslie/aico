import { type AskSessionScope, isOwnerOnlyAsk } from '@aico/tether-client/asks'
import type { WebStore } from './db'
import type { SessionControl } from './session-control'
import type { WebSession } from './sessions'
import {
  canAccessHost,
  canAccessProject,
  isOwnSession,
  isPersonalWorkstationHost,
  type RequestUser,
  type UserDirectory,
} from './users'

type Inbox = 'personal' | 'team' | 'unassigned' | 'hidden'
type InboxAsk = Parameters<typeof isOwnerOnlyAsk>[0] & {
  session: string | null
  sessionScope?: AskSessionScope | null
  host?: string
}

export class NeedsYouRouting {
  constructor(
    readonly host: string,
    private readonly users: UserDirectory,
    private readonly store: Pick<WebStore, 'sessionOwner' | 'getLink' | 'getPane'>,
    private readonly control: Pick<SessionControl, 'work'>,
  ) {}

  get owner(): RequestUser | undefined {
    const resolved = this.users.resolve({ email: null, viaCloudflare: false })
    return resolved.ok ? resolved.user : undefined
  }

  private recipient(
    viewer: RequestUser | undefined,
    host: string | null | undefined,
    project: string | null,
    email: string | null | undefined,
    scoped: boolean,
    legacyLocal: boolean,
  ): Inbox {
    const owner = viewer?.role === 'owner'
    if (!email) {
      if (!owner) return 'hidden'
      if (!legacyLocal) return 'unassigned'
      const primary = this.owner
      return !primary?.email || isOwnSession(viewer, primary.email) ? 'personal' : 'team'
    }
    if (!isOwnSession(viewer, email)) {
      return owner
        ? this.users.list().some((user) => user.email === email)
          ? 'team'
          : 'unassigned'
        : 'hidden'
    }
    if (owner) return 'personal'
    if (
      !viewer ||
      isPersonalWorkstationHost(host, this.host) ||
      !canAccessHost(viewer, host, this.host) ||
      !canAccessProject(viewer, project)
    )
      return 'hidden'
    if (
      scoped &&
      !this.control
        .work(viewer)
        .some((grant) => grant.host === (host ?? this.host) && grant.project === project)
    )
      return 'hidden'
    return 'personal'
  }

  session(viewer: RequestUser | undefined, session: WebSession): Inbox {
    const host = session.host ?? this.host
    return this.recipient(
      viewer ?? this.owner,
      session.host,
      session.project_id,
      session.owner_email,
      session.machine_scoped === true,
      !session.host && session.visibility !== 'collaborator' && !this.users.dedicatedHosts[host],
    )
  }

  ask(viewer: RequestUser | undefined, ask: InboxAsk) {
    const user = viewer ?? this.owner
    const record = ask.session ? this.store.sessionOwner(ask.session, true) : null
    const scope = ask.sessionScope
    const scopeEmail = scope?.ownerEmail
    const host = ask.host ?? this.host
    const assigned = this.users.dedicatedHosts[host]
    // An unrelated host's ask cannot use a local session ID as its sole attribution.
    // A dedicated host's assertion about another user needs a verified hub record.
    const ambiguous = !!(
      scopeEmail &&
      (record?.email ? record.email !== scopeEmail : assigned && assigned !== scopeEmail)
    )
    const email = ambiguous ? null : (scopeEmail ?? (ask.host ? null : record?.email))
    const link = !scope && !ask.host && ask.session ? this.store.getLink(ask.session) : null
    const project =
      scope?.projectId ?? (link ? (this.store.getPane(link.pane_id)?.project_id ?? null) : null)
    const legacyLocal =
      !ask.host &&
      !ambiguous &&
      scope?.visibility !== 'collaborator' &&
      !this.users.dedicatedHosts[host]
    const ownerOnly = isOwnerOnlyAsk(ask)
    let inbox = this.recipient(
      user,
      ask.host,
      project,
      email,
      record?.machineScoped === true,
      legacyLocal,
    )
    const requester = email && this.users.list().find((person) => person.email === email)?.name
    let recipient = requester
    if (ownerOnly) {
      const owner = this.owner
      const personal = !ask.host || Boolean(requester)
      inbox =
        user?.role !== 'owner'
          ? 'hidden'
          : personal
            ? !owner?.email || isOwnSession(user, owner.email)
              ? 'personal'
              : 'team'
            : 'unassigned'
      recipient = personal ? (owner?.name === 'local' ? 'You' : owner?.name) : recipient
    } else if (inbox === 'personal' && !recipient)
      recipient = user?.name === 'local' ? 'You' : user?.name
    return {
      inbox,
      canTakeResponsibility:
        inbox === 'unassigned' && Boolean(ask.host) && !ownerOnly && !email && !ambiguous,
      attribution: {
        recipient: inbox === 'unassigned' ? null : recipient || null,
        ...(requester && requester !== recipient && { requestedBy: requester }),
        host,
        project,
      },
    }
  }
}

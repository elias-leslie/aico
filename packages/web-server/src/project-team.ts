// User-to-user project chat. This never enters agent conversations, billing,
// session transcripts or executable workflows. Live presence stays in memory.
import { createHash } from 'node:crypto'
import { maskSecrets } from '@aico/shared/secrets'
import type { TetherClient } from '@aico/tether-client'
import type { TeamMessage, WebStore } from './db'
import {
  objectBody,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import type { NoticeSink } from './notice'
import { active, memberFor, type RecordProject } from './project-record-config'
import { decodeChange, plainText, recordId } from './project-record-format'
import type { registerProjectRecords } from './project-records'
import type { Sync } from './sync/start'
import { registerTeamFiles, type TeamFile } from './team-files'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canReviewChanges,
  canViewChanges,
  canViewSession,
  type RequestUser,
  type UserDirectory,
} from './users'

interface Project {
  id: string
  name: string
  archived?: boolean
  retired_at?: number | null
}
interface Deps {
  store: WebStore
  records: ReturnType<typeof registerProjectRecords>
  registry: { list(): Project[]; get(id: string): Project | null | undefined }
  users(): UserDirectory
  dataDir: string
  maxBytes: number
  hostName: string
  publicHost: string | null
  notifier: Pick<NoticeSink, 'receive'>
  tether: Pick<TetherClient, 'listSessions'>
  teamPeers: Sync['teamPeers']
  now?: () => number
  heartbeatMs?: number
  refreshMs?: number
}
interface Room {
  id: string
  scope: string
  config?: RecordProject
  me: string
  canSend: boolean
  owner: string
  names: Map<string, string>
  emails: Map<string, string>
}
interface Pulse {
  active: boolean
  at: number
  focus: string | null
  author: string
  peer?: string
}
interface Stored {
  text: string
  notify: string[]
  files: string[]
  local: TeamFile[]
  origin?: string
}

const denied = () => new HttpError(403, 'You don’t have access to this project chat.')
const access = { collaborator: true }
const localId = (project: string, email: string) =>
  createHash('sha256')
    .update(project + '\0' + email)
    .digest('hex')
    .slice(0, 24)
const nameFor = (name: string, id: string) => (name.includes('@') || name === 'local' ? id : name)

function focusText(text: string) {
  plainText(text)
  if (text.length > 160 || /[\r\n]/.test(text))
    throw new HttpError(422, 'Use a short status on one line.')
  return text.trim() || null
}

function stringList(raw: unknown) {
  if (!Array.isArray(raw) || !raw.every((value) => typeof value === 'string'))
    throw new HttpError(422, 'Check the selected items.')
  return [...new Set(raw)] as string[]
}

export function registerProjectTeam(router: Router, deps: Deps) {
  const { store, records, registry, hostName, users } = deps
  const now = deps.now ?? Date.now
  const heartbeatMs = deps.heartbeatMs ?? 5000
  const refreshMs = deps.refreshMs ?? 30000
  const live = new Map<string, Map<string, Pulse>>()
  const refresh = new Map<string, number>()
  const peerReads = new Set<string>()
  const announcedTips = new Map<string, string>()
  const loaded = new Set<string>()

  function room(id: string, user?: RequestUser, resolve = records.actor): Room {
    const project = registry.get(id)
    if (!project || project.archived || project.retired_at != null || !canAccessProject(user, id))
      throw denied()
    const directory = users()
    let account: ReturnType<typeof records.actor>
    try {
      account = resolve(id, user)
    } catch {
      throw denied()
    }
    const config = account?.project
    const owner = config?.owner ?? 'owner'
    const names = new Map<string, string>([[owner, owner]])
    const emails = new Map<string, string>()
    if (config)
      for (const [name, device] of config.devices) {
        if (name !== hostName && active(device, now()))
          for (const author of device.authors) names.set(author, author)
      }
    for (const entry of directory.list()) {
      const email = entry.email.toLowerCase()
      const resolved = directory.resolve({ viaCloudflare: true, email })
      if (!resolved.ok || !canAccessProject(resolved.user, id)) continue
      let author = owner
      if (entry.role === 'collaborator') {
        if (config) {
          const member = memberFor(config, resolved.user, directory, now())
          if (!member) continue
          author = member.author
        } else {
          // A contact invited to review a timeline alone is not a teammate.
          if (!canViewChanges(resolved.user) || !canReviewChanges(resolved.user)) continue
          author = localId(id, email)
        }
      }
      names.set(author, nameFor(entry.name, author))
      emails.set(email, author)
    }
    const collaborator = user?.role === 'collaborator'
    if (
      collaborator &&
      (!user.multiUser ||
        user.mode !== 'cloudflare-access' ||
        !user.email ||
        (!config && (!canViewChanges(user) || !canReviewChanges(user))))
    )
      throw denied()
    const me = account?.author ?? (collaborator ? emails.get(user.email!.toLowerCase()) : owner)
    if (!me || !names.has(me) || (!config && names.size < 2)) throw denied()
    return {
      id,
      // Signed scopes start with a valid project ID. No local room can
      // overlap them, even for a project named "hub" or a numeric ID.
      scope: config?.scope ?? ':hub:' + id,
      config,
      me,
      canSend: account?.canEdit ?? true,
      owner,
      names,
      emails,
    }
  }

  const files = registerTeamFiles(router, {
    dataDir: deps.dataDir,
    maxBytes: deps.maxBytes,
    access,
    authorize(ctx) {
      const team = room(ctx.params.id, ctx.user)
      if (ctx.req.method === 'POST' && !team.canSend) throw denied()
      if (ctx.req.method === 'GET' && !store.teamHasFile(team.scope, ctx.params.fileId))
        throw denied()
      return team.scope + ':' + team.me
    },
  })

  function insert(team: Room, row: Omit<TeamMessage, 'data'>, data: Stored) {
    const saved = store.addTeamMessage(team.scope, { ...row, data: JSON.stringify(data) })
    if (!saved || row.author === team.owner || !data.notify.includes(team.owner)) return
    // A single quiet tray entry per explicitly addressed owner. Settings
    // still controls delivery. Never include message text or filenames.
    try {
      deps.notifier.receive(
        {
          v: 1,
          kind: 'info',
          severity: 'info',
          source: 'project-chat',
          push: 'tray',
          key: 'project-chat:' + row.id,
          title: 'You were mentioned in project chat',
          body: 'Open Aico to read the message.',
          ...(deps.publicHost
            ? {
                open: 'https://' + deps.publicHost + '/projects?id=' + encodeURIComponent(team.id),
                actions: ['open', 'mark-read'],
                primary: 'open',
              }
            : {}),
        },
        'local',
      )
    } catch {
      /* Per-member unread state already holds the notification. */
    }
  }

  function deliver(team: Room, changed = false) {
    if (!team.config || (!changed && loaded.has(team.scope))) return
    for (const row of store.newTeamMessages(team.scope)) {
      const change = decodeChange(row.document)
      const {
        files: ids,
        text,
        notify,
      } = change.data as { text: string; files: string[]; notify: string[] }
      let local: TeamFile[] = []
      if (team.config.devices.get(hostName)?.id === change.device && ids.length) {
        try {
          local = files.attachments(team.id, team.scope + ':' + change.author, ids)
        } catch {
          /* Text survives missing files. */
        }
      }
      insert(
        team,
        { author: change.author, id: row.version, version: row.version, at: change.at },
        { text, files: ids, notify, origin: change.device, local },
      )
    }
    loaded.add(team.scope)
  }

  records.onChat((id) => {
    try {
      deliver(room(id), true)
    } catch {
      /* Revoked rooms cannot receive messages. */
    }
  })

  function pulses(team: Room) {
    const views = live.get(team.scope) ?? new Map<string, Pulse>()
    live.set(team.scope, views)
    for (const [id, pulse] of views) {
      const signer = pulse.peer && team.config?.devices.get(pulse.peer)
      if (
        now() - pulse.at >= heartbeatMs * 6 ||
        !team.names.has(pulse.author) ||
        (pulse.peer &&
          (!signer || !active(signer, now()) || !signer.authors.includes(pulse.author)))
      )
        views.delete(id)
    }
    return views
  }

  function latest(team: Room, localOnly = false) {
    const found = new Map<string, Pulse>()
    for (const pulse of pulses(team).values()) {
      if (localOnly && pulse.peer) continue
      const prior = found.get(pulse.author)
      const active = pulse.active && now() - pulse.at < heartbeatMs * 3
      if (!prior || (active && !prior.active) || (active === prior.active && prior.at < pulse.at))
        found.set(pulse.author, { ...pulse, active })
    }
    return found
  }

  function refreshRoom(team: Room) {
    const cfg = team.config
    if (!cfg) return
    if (now() - (refresh.get(team.scope) ?? -Infinity) >= refreshMs) {
      refresh.set(team.scope, now())
      records.refreshChat(team.id)
    }
    for (const { name, pin, read } of deps.teamPeers(team.id, cfg.repoId)) {
      const device = cfg.devices.get(name)
      const key = team.scope + ':' + name
      if (!active(device, now()) || device.id !== pin || peerReads.has(key)) continue
      peerReads.add(key)
      void read()
        .then((raw) => {
          const packet = objectBody(raw)
          const current = room(team.id)
          const grant = current.config?.devices.get(name)
          if (
            current.scope !== team.scope ||
            !active(grant, now()) ||
            grant.id !== pin ||
            !Array.isArray(packet.members)
          )
            return
          const views = pulses(current)
          for (const [id, pulse] of views) if (pulse.peer === name) views.delete(id)
          for (const entry of packet.members) {
            const { author, focus, active } = objectBody(entry)
            if (
              typeof author !== 'string' ||
              !grant.authors.includes(author) ||
              typeof active !== 'boolean'
            )
              continue
            views.set('peer:' + name + ':' + author, {
              author,
              active,
              at: now(),
              peer: name,
              focus: typeof focus === 'string' ? focusText(focus) : null,
            })
          }
          if (
            typeof packet.tip === 'string' &&
            /^[a-f0-9]{40}$/.test(packet.tip) &&
            packet.tip !== announcedTips.get(key) &&
            packet.tip !== store.projectCheckpoint(team.scope)?.tip
          ) {
            announcedTips.set(key, packet.tip)
            records.refreshChat(team.id)
          }
        })
        .catch(() => {})
        .finally(() => peerReads.delete(key))
    }
  }

  function presence(name: string, pin: string, id: string, repo: number) {
    const team = room(id)
    const peer = team.config?.devices.get(name)
    if (!team.config || team.config.repoId !== repo || !active(peer, now()) || peer.id !== pin)
      throw denied()
    const allowed = team.config.devices.get(hostName)?.authors ?? []
    return {
      members: [...latest(team, true).values()]
        .filter((p) => allowed.includes(p.author))
        .map(({ author, active, focus }) => ({ author, active, focus })),
      tip: store.projectCheckpoint(team.scope)?.tip ?? null,
    }
  }

  function send(team: Room, user: RequestUser | undefined, body: Record<string, unknown>) {
    if (!team.canSend) throw denied()
    const id = requiredString(body, 'id', { pattern: recordId })
    const text = requiredString(body, 'text', { max: 4000 }).trim()
    plainText(text)
    const notify = stringList(body.notify ?? [])
    if (notify.some((target) => target === team.me || !team.names.has(target)))
      throw new HttpError(422, 'Choose someone on this project.')
    const ids = stringList(body.attachments ?? [])
    if (!text && !ids.length) throw new HttpError(422, 'Write a message or choose a file.')
    const local = files.attachments(team.id, team.scope + ':' + team.me, ids)
    const data = { text, files: ids, notify }
    if (team.config) {
      records.sendChat(team.id, user, id, data)
      deliver(team, true)
      return
    }
    const prior = store.teamMessage(team.scope, id)
    if (prior && (prior.author !== team.me || prior.data !== JSON.stringify({ ...data, local })))
      throw new HttpError(409, 'That message ID is already in use.')
    insert(team, { id, at: now(), author: team.me, version: null }, { ...data, local })
  }

  function message(team: Room, row: ReturnType<WebStore['teamMessages']>[number]) {
    const { text, notify, files, local, origin }: Stored = JSON.parse(row.data)
    const device = [...(team.config?.devices.values() ?? [])].find((d) => d.id === origin)
    const url = active(device, now()) ? device.hubUrl : undefined
    const remoteFiles =
      files.length && !local.length
        ? {
            count: files.length,
            urls: url
              ? files.map(
                  (id) =>
                    url + '/api/projects/' + encodeURIComponent(team.id) + '/team/files/' + id,
                )
              : [],
          }
        : undefined
    return {
      id: row.id,
      author: row.author,
      name: team.names.get(row.author) ?? (team.config ? row.author : 'Former member'),
      at: row.at,
      state: row.state,
      text,
      attachments: local,
      remoteFiles,
      unread: !!row.unread,
      mentions: notify,
      notified: notify.includes(team.me),
    }
  }

  async function snapshot(ctx: RequestContext) {
    const {
      user,
      params: { id },
    } = ctx
    const before = room(id, user)
    const sessions = await deps.tether.listSessions().catch(() => [])
    const team = room(id, user)
    if (team.scope !== before.scope) throw denied()
    deliver(team)
    const online = latest(team)
    const owners = store.sessionOwners()
    const members = [...team.names].map(([member, name]) => {
      const pulse = online.get(member)
      const visible = sessions.flatMap((session) => {
        if (
          session.projectId !== id ||
          session.status !== 'running' ||
          session.peer ||
          (session.state !== 'working' && session.state !== 'blocked') ||
          !canAccessHost(user, session.host, hostName)
        )
          return []
        const owner = owners.get(session.id)
        if (
          !owner ||
          team.emails.get(owner.email.toLowerCase()) !== member ||
          !canViewSession(user, id, owner.email)
        )
          return []
        return [
          { id: session.id, name: maskSecrets(session.name || session.tool), state: session.state },
        ]
      })
      return {
        id: member,
        name,
        state: !pulse ? 'offline' : pulse.active ? 'online' : 'away',
        focus: pulse?.focus ?? null,
        lastSeen: pulse?.at ?? null,
        sessions: visible,
      }
    })
    const messages = store.teamMessages(team.scope, team.me).map((row) => message(team, row))
    return {
      enabled: true,
      me: team.me,
      canSend: team.canSend,
      remote: !!team.config,
      members,
      messages,
      unread: messages.filter((m) => m.unread).length,
      heartbeatMs,
    }
  }

  const path = '/api/projects/:id/team'
  router.on('GET', path, snapshot, access)
  router.on(
    'POST',
    path,
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const team = room(ctx.params.id, ctx.user)
      const { action } = body
      if (action === 'heartbeat' || action === 'leave') {
        const views = pulses(team)
        const view =
          team.me + ':' + (optionalString(body, 'viewId', { pattern: recordId }) ?? 'default')
        if (action === 'leave') views.delete(view)
        else {
          if (typeof body.active !== 'boolean')
            throw new HttpError(422, 'Choose your availability.')
          const focus = optionalString(body, 'focus', { max: 160 })
          views.set(view, {
            at: now(),
            author: team.me,
            active: body.active,
            focus: focus === undefined ? (views.get(view)?.focus ?? null) : focusText(focus),
          })
          refreshRoom(team)
        }
      } else if (action === 'send') send(team, ctx.user, body)
      else if (action === 'read') store.readTeamMessages(team.scope, team.me, stringList(body.ids))
      else throw new HttpError(422, 'Unknown team action.')
      return snapshot(ctx)
    },
    access,
  )
  router.on(
    'GET',
    '/api/team/unread',
    ({ user }) => {
      let resolve: ReturnType<typeof records.directory>
      try {
        resolve = records.directory()
      } catch {
        return { projects: [] }
      }
      return {
        projects: registry.list().flatMap((project) => {
          if (project.archived || project.retired_at != null || !canAccessProject(user, project.id))
            return []
          let team: Room
          try {
            team = room(project.id, user, resolve)
          } catch {
            return []
          }
          deliver(team)
          const online = [...latest(team).values()].filter(
            (pulse) => pulse.active && pulse.author !== team.me,
          ).length
          return [
            {
              id: team.id,
              name: project.name,
              online,
              ...store.teamUnread(team.scope, team.me),
            },
          ]
        }),
      }
    },
    access,
  )
  return { presence }
}

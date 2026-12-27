import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fingerprint, type Identity } from '@aico/fleet/identity'
import { planItems } from '@aico/shared/project-plan'
import {
  type TeamDelivery,
  teamWorkNote,
  type WorkCommand,
  workCommand,
} from '@aico/shared/team-work'
import type { SessionDescriptor } from '@aico/tether-client'
import { DEFAULT_SYNC_INTERVAL_SECONDS, defaultSecretsProvider } from './collab-state-sync'
import { changeReviewVersion, type ProjectRecordRow, type WebStore } from './db'
import {
  objectBody,
  optionalString,
  type RequestContext,
  type Router,
  requiredString,
} from './http'
import {
  active,
  configContents,
  memberFor,
  parseRecordProjects,
  type RecordProject,
  recordConfigPath,
  recordIdentity,
  repoKey,
  signerFor,
} from './project-record-config'
import {
  type Change,
  checkParents,
  decodeChange,
  parentVersions,
  type RecordKind,
  recordData,
  recordKind,
  signedRecord,
  verifyRecord,
} from './project-record-format'
import { type RecordGitOptions, RecordsBlocked, syncProjectRecords } from './project-record-git'
import { pairingInfo, pairRecords } from './project-record-pairing'
import { agentWorkId, agentWorkUpdate, type WorkSession, workOverlaps } from './project-team-work'
import { selectedWorkflow } from './project-workflows'
import { isThreadRecord } from './team-threads'
import { HttpError } from './tether'
import {
  canAccessHost,
  canAccessProject,
  canReviewChanges,
  canViewChanges,
  type RequestUser,
  type UserDirectory,
} from './users'

interface Deps extends Omit<RecordGitOptions, 'secrets' | 'now'> {
  users(): UserDirectory
  registry: {
    get(id: string): { archived?: boolean; retired_at?: number | null } | null | undefined
  }
  hostName: string
  configPath?: string
  identity?: Pick<Identity, 'key' | 'publicKey'>
  now?: () => number
  secrets?: RecordGitOptions['secrets']
}

const denied = () => new HttpError(403, 'You don’t have access to these project records.')
const changed = () =>
  new HttpError(409, 'This record changed. Compare the current versions before saving.')
const unavailable = () =>
  new RecordsBlocked('Check the project records configuration and device access.')

type Head = Pick<Change, 'author' | 'at' | 'parents' | 'data'> &
  Pick<ProjectRecordRow, 'version' | 'state'>
interface Item {
  kind: RecordKind
  id: string
  heads: Head[]
  history: Head[]
}

function summarize(rows: ProjectRecordRow[]) {
  const items = new Map<string, Item>()
  const versions = new Map<string, Change>()
  const replaced = new Set<string>()
  for (const { document, version, state } of rows) {
    const change = decodeChange(document)
    versions.set(version, change)
    const { kind, id, parents, author, at, data } = change
    const key = kind + ':' + id
    let item = items.get(key)
    if (!item) {
      item = { kind, id, heads: [], history: [] }
      items.set(key, item)
    }
    item.history.push({ version, state, author, at, data, parents })
    for (const parent of parents) replaced.add(parent)
  }
  for (const record of items.values()) {
    record.heads = record.history
      .filter((h) => !replaced.has(h.version))
      .sort((a, b) => a.version.localeCompare(b.version))
    record.history = record.history.filter((h) => replaced.has(h.version))
  }
  return { versions, items }
}

function selectedCopy(
  store: WebStore,
  project: string,
  kind: RecordKind,
  id: string,
  version: string,
  user?: RequestUser,
) {
  if (kind === 'review') {
    const review = store.listChangeReviews().get(id)
    const revision = id.slice(project.length + 1)
    if (
      !review ||
      review.project_id !== project ||
      !id.startsWith(project + ':') ||
      !/^[a-f0-9]{40}$/.test(revision) ||
      review.updated_by_email !== (user?.email ?? null) ||
      !canReviewChanges(user)
    )
      throw denied()
    if (changeReviewVersion(review) !== version) throw changed()
    return {
      title: 'Review ' + revision.slice(0, 12),
      body: review.note,
      revision,
      status: review.status === 'none' ? 'withdrawn' : review.status,
    }
  }
  if (user && user.role !== 'owner') throw denied()
  if (kind === 'workflow') return selectedWorkflow(store, project, id, version)
  if (kind === 'milestone')
    throw new HttpError(409, 'Private milestones stay private. Open Plan to review shared items.')
  throw new HttpError(422, 'Choose a workflow or review.')
}

type ChatChange = 'saved' | 'published' | 'received' | 'unchanged' | 'failed'
interface Actor {
  project: RecordProject
  author: string
  canEdit: boolean
  user?: RequestUser
}

export function registerProjectRecords(router: Router, deps: Deps) {
  const { registry, hostName, users } = deps
  const store: WebStore = deps.store
  const now = deps.now ?? Date.now
  const git = { ...deps, now, secrets: deps.secrets ?? defaultSecretsProvider(process.env) }
  const path = deps.configPath ?? recordConfigPath()
  let identity = deps.identity
  let parsed: { raw: string | undefined; projects: Map<string, RecordProject> } | undefined
  function projects() {
    // Still check ownership, permissions and exact bytes on every read.
    // Only reuse the parsed public keys. Expiry and access are checked live.
    const raw = configContents(path)
    if (parsed && raw === parsed.raw) return parsed.projects
    const projects = parseRecordProjects(
      raw === undefined ? { projects: {} } : JSON.parse(raw),
      deps.allowLocalRepo,
    )
    parsed = { raw, projects }
    return projects
  }
  const faults = new Map<string, { state: 'off' | 'blocked'; detail: string }>()
  const running = new Map<string, Promise<void>>()
  const requested = new Set<string>()
  let onChat: ((project: string, change: ChatChange) => void) | undefined
  let deliveries: ((project: string) => TeamDelivery[]) | undefined
  let remoteDelivery:
    | ((project: string, user?: RequestUser) => Promise<object | undefined>)
    | undefined
  let started = false
  let batching = false
  let generation = 0
  let timer: ReturnType<typeof setInterval> | undefined

  function project(id: string, snapshot?: ReadonlyMap<string, RecordProject>) {
    const entry = registry.get(id)
    if (!entry || entry.archived || entry.retired_at != null)
      throw new HttpError(404, 'Project unavailable.')
    try {
      const cfg = (snapshot ?? projects()).get(id)
      if (!cfg) return
      const device = cfg.devices.get(hostName)
      identity ??= recordIdentity(deps.dataDir, hostName)
      if (
        !active(device, now()) ||
        device.key.export({ type: 'spki', format: 'der' }).toString('base64') !== identity.publicKey
      )
        throw unavailable()
      return cfg
    } catch {
      throw unavailable()
    }
  }

  function actor(
    id: string,
    user?: RequestUser,
    snapshot?: ReadonlyMap<string, RecordProject>,
  ): Actor | undefined {
    if (!canAccessProject(user, id)) throw denied()
    const cfg = project(id, snapshot)
    if (!cfg) return
    const member = memberFor(cfg, user, users(), now())
    if (!member) throw denied()
    const { author } = member
    return {
      project: cfg,
      author,
      canEdit:
        member.role === 'editor' &&
        !!identity &&
        !!signerFor(cfg, fingerprint(identity.publicKey), author, now()),
      user,
    }
  }

  function requestActor(id: string, user?: RequestUser) {
    try {
      const who = actor(id, user)
      if (!who) throw denied()
      return who
    } catch (error) {
      if (error instanceof RecordsBlocked) throw new HttpError(409, unavailable().message)
      throw error
    }
  }

  function status(id: string, user?: RequestUser, planOnly = false) {
    let current: Actor | undefined
    let blocked = false
    try {
      current = actor(id, user)
    } catch (error) {
      if (!(error instanceof RecordsBlocked)) throw error
      blocked = true
    }
    if (!current)
      return {
        enabled: false,
        canEdit: false,
        pending: 0,
        records: [],
        lastSyncAt: null,
        syncState: undefined,
        state: blocked ? 'blocked' : 'off',
        detail: blocked ? unavailable().message : 'Project sharing is off.',
      }
    const { scope } = current.project
    const all = store.projectRecords(scope, planOnly ? 'milestones' : 'records')
    // An older peer may edit/remove a comment. Keep its descendants out of Shared too.
    const internal = new Set(
      all.flatMap((row) => {
        const c = decodeChange(row.document)
        return isThreadRecord(c) ? [c.id] : []
      }),
    )
    const rows = all.filter((row) => {
      const change = decodeChange(row.document)
      if (change.kind === 'comment' && internal.has(change.id)) return false
      const { kind } = change
      return kind !== 'message' && (kind !== 'review' || canViewChanges(user))
    })
    const records = [...summarize(rows).items.values()]
    const activity = !planOnly && canViewChanges(user) ? deliveries?.(id) : undefined
    const pending = rows.filter((row) => row.state === 'saved').length
    const lastSyncAt = store.projectCheckpoint(scope)?.at ?? null
    const conflict = records.some((r) => r.heads.length > 1)
    const fault = faults.get(scope)
    const transport =
      fault ??
      (pending
        ? { state: 'saved', detail: 'Saved here. Waiting to publish.' }
        : lastSyncAt === null
          ? { state: 'off', detail: 'Waiting for the first sync.' }
          : rows.some((row) => row.state === 'applied')
            ? { state: 'applied', detail: 'Team changes applied.' }
            : { state: 'published', detail: rows.length ? 'Published.' : 'Up to date.' })
    // A milestone fork needs resolution in Shared. It does not invalidate
    // the last successful exchange or unrelated, unambiguous work notes.
    const state =
      conflict && !fault
        ? { state: 'conflict', detail: 'Compare the versions and choose what to keep.' }
        : transport
    return {
      enabled: true,
      canEdit: current.canEdit,
      author: current.author,
      canReview: canReviewChanges(user) && canViewChanges(user),
      ...(activity?.length && { deliveries: activity }),
      ...state,
      ...(conflict && !fault && { syncState: transport.state }),
      lastSyncAt,
      pending,
      records,
    }
  }

  function authorize(project: RecordProject, rows: ProjectRecordRow[], receiving: boolean) {
    const current = actor(project.id)
    if (
      !current ||
      current.project.scope !== project.scope ||
      current.project.repoUrl !== project.repoUrl ||
      current.project.patLoginName !== project.patLoginName ||
      !isDeepStrictEqual(current.project.githubCli, project.githubCli)
    )
      throw unavailable()
    for (const { document, version } of rows) {
      verifyRecord(current.project, document, version, now())
      if (receiving) continue
      const change = decodeChange(document)
      if (!identity || change.device !== fingerprint(identity.publicKey)) throw unavailable()
      if (change.author === current.author && current.canEdit) continue
      const directory = users()
      const entry = [...current.project.members].find(([, m]) => m.author === change.author)
      if (!entry) throw unavailable()
      const resolved = directory.resolve({ viaCloudflare: true, email: entry[0] })
      if (
        !resolved.ok ||
        !actor(project.id, resolved.user)?.canEdit ||
        (change.kind === 'review' &&
          (!canViewChanges(resolved.user) || !canReviewChanges(resolved.user)))
      )
        throw unavailable()
    }
  }

  async function exchange(id: string) {
    let cfg: RecordProject | undefined
    let change: ChatChange = 'failed'
    try {
      cfg = project(id)
      if (!cfg) return
      const snapshot = cfg
      const previous = store.projectCheckpoint(cfg.scope)?.tip
      const run = generation
      const published = await syncProjectRecords(cfg, git, (rows, receiving) => {
        if (run !== generation) throw unavailable()
        authorize(snapshot, rows, receiving)
      })
      faults.delete(cfg.scope)
      change = published
        ? 'published'
        : previous !== store.projectCheckpoint(cfg.scope)?.tip
          ? 'received'
          : 'unchanged'
    } catch (error) {
      if (!cfg) return
      const issue =
        error instanceof RecordsBlocked
          ? error.message
          : error instanceof HttpError || error instanceof SyntaxError
            ? 'An incoming record did not pass the project checks.'
            : null
      faults.set(
        cfg.scope,
        issue
          ? { state: 'blocked', detail: issue }
          : { state: 'off', detail: 'Offline. Saved changes stay here.' },
      )
    } finally {
      if (cfg) onChat?.(id, change)
    }
  }

  function sync(id: string, afterSave = false) {
    const pending = running.get(id)
    if (pending) {
      if (afterSave) requested.add(id)
      return pending
    }
    const task = exchange(id).finally(async () => {
      running.delete(id)
      if (requested.delete(id) && started) await sync(id)
    })
    running.set(id, task)
    return task
  }

  function save(who: Actor, body: Record<string, unknown>) {
    const { project: cfg, author, user } = who
    const { action } = body
    if (!who.canEdit || !identity) throw denied()
    const kind = recordKind(body.kind)
    if (kind === 'review' && (!canReviewChanges(user) || !canViewChanges(user))) throw denied()
    const selected = action === 'share'
    const original = optionalString(body, 'id', { max: 180 })
    if ((selected || action === 'remove') && !original) throw changed()
    const id = (selected && kind === 'review' ? undefined : original) ?? randomUUID()
    const parents = parentVersions(body.parents ?? [])
    if (selected && parents.length) throw changed()
    const data =
      action === 'remove'
        ? null
        : recordData(
            kind,
            selected
              ? selectedCopy(
                  store,
                  cfg.id,
                  kind,
                  requiredString(body, 'id'),
                  requiredString(body, 'version'),
                  user,
                )
              : body.data,
          )
    const key = identity.key
    const device = fingerprint(identity.publicKey)
    const prepare = (rows: ProjectRecordRow[]) => {
      const { items, versions } = summarize(rows)
      if (
        selected &&
        kind === 'review' &&
        [...versions.values()].some(
          (row) =>
            row.kind === 'review' &&
            row.author === author &&
            !row.parents.length &&
            isDeepStrictEqual(row.data, data),
        )
      )
        return null
      const heads = items.get(kind + ':' + id)?.heads ?? []
      if (kind === 'comment' && heads.some((h) => h.data?.source === 'team-thread')) throw denied()
      // An idempotent form retry can be acknowledged without making a second version.
      if (
        heads.some(
          (head) =>
            head.author === author &&
            isDeepStrictEqual(head.parents, parents) &&
            isDeepStrictEqual(head.data, data),
        )
      )
        return null
      if (!isDeepStrictEqual(heads.map((h) => h.version).sort(), parents)) throw changed()
      const change: Change = {
        schema: 'aico.project.v1',
        project: cfg.id,
        repo: cfg.repoId,
        kind,
        id,
        device,
        author,
        at: now(),
        parents,
        data,
      }
      checkParents(change, versions)
      return signedRecord(change, key)
    }
    // Messages are always parentless; avoid loading and decoding the full scope under the write lock.
    if (kind === 'message' && action === 'save' && !parents.length) {
      store.appendProjectMessage(cfg.scope, id, prepare)
    } else {
      store.appendProjectRecord(cfg.scope, prepare)
    }
    if (!batching) announce(cfg.id)
  }

  function announce(id: string) {
    onChat?.(id, 'saved')
    if (started) void sync(id, true)
  }

  const route = '/api/projects/:id/records'
  const access = { collaborator: true }
  const pairing = route + '/pairing'
  function context(id: string, user?: RequestUser) {
    if (user?.role !== 'owner') throw denied()
    try {
      const current = project(id)
      identity ??= recordIdentity(deps.dataDir, hostName)
      return {
        id,
        current,
        path,
        git,
        name: hostName,
        publicKey: identity.publicKey,
        users: users(),
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, 'Check the Aico device identity and project records settings.')
    }
  }
  router.on('GET', pairing, ({ params, user }) => pairingInfo(context(params.id, user)), {
    ownerOnly: true,
  })
  const pairingProjects = new Set<string>()
  router.on(
    'POST',
    pairing,
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const { id } = ctx.params
      const info = context(id, ctx.user)
      if (pairingProjects.has(id)) throw new HttpError(409, 'Pairing is already in progress.')
      pairingProjects.add(id)
      try {
        const invite = await pairRecords(info, body, () => !!project(id) === !!info.current)
        if (invite) return invite
        await sync(id)
        return status(id, ctx.user)
      } finally {
        pairingProjects.delete(id)
      }
    },
    { ownerOnly: true },
  )
  let sessionUser: ((ctx: RequestContext, project: string) => Promise<RequestUser>) | undefined
  let guestPlan:
    | ((ctx: RequestContext, change?: Record<string, unknown>) => Promise<unknown> | undefined)
    | undefined
  async function caller(ctx: RequestContext) {
    if (!ctx.query.has('session')) return ctx.user
    if (!sessionUser) throw denied()
    const user = await sessionUser(ctx, ctx.params.id)
    if (user.role === 'collaborator' && ctx.req.method === 'GET') requestActor(ctx.params.id, user)
    return user
  }
  async function response(ctx: RequestContext, user?: RequestUser) {
    const id = ctx.params.id
    const remote = await remoteDelivery?.(id, user)
    const snapshot = status(id, remote ? await caller(ctx) : user)
    return remote && snapshot.enabled ? { ...snapshot, ...remote } : snapshot
  }
  router.on(
    'GET',
    route,
    async (ctx) => guestPlan?.(ctx) ?? response(ctx, await caller(ctx)),
    access,
  )
  router.on(
    'POST',
    route,
    async (ctx) => {
      const { id } = ctx.params
      const body = objectBody(await ctx.body())
      const forwarded = guestPlan?.(ctx, body)
      if (forwarded) return forwarded
      const user = await caller(ctx)
      const who = requestActor(id, user)
      if (
        body.kind === 'message' ||
        (body.kind === 'comment' && objectBody(body.data ?? {}).source === 'team-thread')
      )
        throw denied()
      if (body.action === 'sync') await sync(id)
      else if (body.action === 'save' || body.action === 'remove' || body.action === 'share')
        save(who, body)
      else throw new HttpError(422, 'Unknown project record action.')
      return status(id, user)
    },
    access,
  )

  function dispatch() {
    try {
      // Receive incoming messages and team edits even on read-only hubs.
      for (const cfg of projects().values()) void sync(cfg.id)
    } catch {
      /* Invalid local configuration is reported in the project view. */
    }
  }
  return {
    actor,
    // With no user, only check whether ST should link to a team decision.
    // A decision itself always checks the authenticated member and current signer.
    canManageReaders(id: string, user?: RequestUser) {
      try {
        if (!user)
          return [...(project(id)?.members.values() ?? [])].some(
            (m) => m.backupReaders && m.role === 'editor' && active(m, now()),
          )
        if (!user.multiUser || user.mode !== 'cloudflare-access' || !user.email) return false
        const current = users().resolve({ viaCloudflare: true, email: user.email })
        if (!current.ok || current.user.role !== user.role) return false
        const account = actor(id, user)
        return (
          !!account?.canEdit &&
          (user.role === 'owner' ||
            account.project.members.get(user.email.toLowerCase())?.backupReaders === true)
        )
      } catch {
        return false
      }
    },
    projectHosts(id: string) {
      try {
        const cfg = project(id)
        if (!cfg) return []
        return [
          ...[...cfg.devices.keys()].filter((name) => name !== hostName),
          ...[...cfg.members.values()].flatMap((member) => member.guests ?? []),
          ...(cfg.ownerGuest ? [cfg.ownerGuest] : []),
        ]
      } catch {
        return []
      }
    },
    // Keep grants on the same local configuration and revocation path as Team.
    // A shared signer (such as the hub) is never a personal link.
    statusAccess(user: RequestUser) {
      const allowed = new Map<string, string[]>()
      if (user.role !== 'collaborator' || !user.email) return allowed
      try {
        const snapshot = projects()
        for (const [id, cfg] of snapshot) {
          const member = cfg.members.get(user.email.toLowerCase())
          if (!member?.status) continue
          try {
            if (!actor(id, user, snapshot)) continue
            const current = users().resolve({ viaCloudflare: true, email: user.email })
            if (!current.ok) continue
            const devices = [...cfg.devices.entries()]
              .filter(
                ([, device]) =>
                  active(device, now()) &&
                  device.authors.length === 1 &&
                  device.authors[0] === member.author,
              )
              .map(([name]) => name)
            allowed.set(
              id,
              [...devices, ...(member.guests ?? [])].filter(
                (name) =>
                  name !== hostName &&
                  canAccessHost(user, name) &&
                  canAccessHost(current.user, name),
              ),
            )
          } catch {
            // A retired or unavailable project cannot grant access.
          }
        }
      } catch {
        // A missing or invalid deployment file must not break sign-in.
      }
      return allowed
    },
    async syncWork(
      id: string,
      user?: RequestUser,
      claim?: { session: WorkSession; command: WorkCommand },
    ) {
      const who = actor(id, user)
      if (!who) throw denied()
      if (claim) {
        const { session, command } = claim
        const workId = agentWorkId(who.project.scope, who.author, session)
        const snapshot = status(id, user)
        const own = snapshot.records.find((r) => r.kind === 'work' && r.id === workId)?.heads
        const prior = own?.[0]?.data
        const files = prior?.files
        // Existing claims are refreshed by the ordinary records exchange.
        // A second save in the same editor needs no new Git transaction.
        if (
          own?.length === 1 &&
          own[0].author === who.author &&
          prior?.source === 'team-work' &&
          prior.status === 'active' &&
          prior.branch === command.branch &&
          Array.isArray(files) &&
          command.paths.every((path) => files.includes(path)) &&
          ['published', 'applied'].includes(snapshot.syncState ?? snapshot.state) &&
          !snapshot.pending
        )
          return
      }
      await sync(id)
    },
    endWork(id: string, user: RequestUser, workId: string) {
      const who = requestActor(id, user)
      const heads = status(id, user).records.find(
        (r) => r.kind === 'work' && r.id === workId,
      )?.heads
      if (heads?.length !== 1 || heads[0].author !== who.author) return
      const { data, version } = heads[0]
      if (data?.source !== 'team-work' || data.status !== 'active') return
      save(who, {
        action: 'save',
        kind: 'work',
        id: workId,
        parents: [version],
        data: { ...data, status: 'done', files: [] },
      })
    },
    onDelivery(read: (project: string) => TeamDelivery[], independent?: typeof remoteDelivery) {
      deliveries = read
      remoteDelivery = independent
    },
    agentWork(id: string, user: RequestUser, session: SessionDescriptor, command: WorkCommand) {
      const who = requestActor(id, user)
      if (!who.canEdit || !session.generation || session.projectId !== id) throw denied()
      const snapshot = status(id, user)
      const update = agentWorkUpdate(
        snapshot.records,
        who.project.scope,
        who.author,
        session,
        command,
      )
      if (update.branchChanged) return { id: update.id, confirmed: false, branchChanged: true }
      // Two editors can finish the same preflight before either note is
      // published. Include both in the exchange and confirm only afterwards.
      if (command.action === 'claim' && (update.overlap || snapshot.state === 'blocked'))
        return { id: update.id, confirmed: false }
      if (update.change) save(who, update.change)
      return { id: update.id, confirmed: true, needsSync: !!update.change || snapshot.pending > 0 }
    },
    // Manual reservations have a caller-generated ID and an explicit finish.
    // They use the same signed notes and overlap rules as session claims.
    saveNamedWork(
      id: string,
      user: RequestUser,
      workId: string,
      change: Record<string, unknown>,
      announce: (command: WorkCommand) => WorkCommand,
    ) {
      const who = requestActor(id, user)
      const data = objectBody(change.data)
      if (!who.canEdit || data.source !== 'team-work') throw denied()
      const snapshot = status(id, user)
      const heads = snapshot.records.find((r) => r.kind === 'work' && r.id === workId)?.heads ?? []
      const head = heads[0]
      if (data.status === 'done') {
        if (
          heads.length !== 1 ||
          head.author !== who.author ||
          head.data?.source !== 'team-work' ||
          head.data.status !== 'active' ||
          !isDeepStrictEqual(change.parents, [head.version]) ||
          !isDeepStrictEqual(data, { ...head.data, status: 'done' })
        )
          throw denied()
        save(who, { action: 'save', kind: 'work', id: workId, parents: [head.version], data })
        return
      }
      const input = workCommand({ action: 'claim', branch: data.branch, paths: data.files })
      if (
        !input ||
        typeof data.title !== 'string' ||
        typeof data.body !== 'string' ||
        !isDeepStrictEqual(data, teamWorkNote(data.title, data.body, input.branch!, input.paths))
      )
        throw denied()
      const { paths } = announce(input)
      if (
        heads.length ||
        change.parents !== undefined ||
        snapshot.state === 'blocked' ||
        workOverlaps(snapshot.records, workId, paths)
      )
        throw changed()
      save(who, { action: 'save', kind: 'work', id: workId, data: { ...data, files: paths } })
    },
    // The dedicated guest checks for overlaps. Keep full records, history,
    // optional metadata, signatures and every other kind on this hub.
    workSnapshot(id: string, user?: RequestUser, mode?: 'named') {
      const snapshot = status(id, user)
      const editor =
        mode === 'named' && snapshot.canEdit && 'author' in snapshot ? snapshot.author : undefined
      const { enabled, pending, lastSyncAt } = snapshot
      const records = snapshot.records.flatMap(({ kind, id, heads }) => {
        if (kind !== 'work') return []
        const active = heads.flatMap(({ author, at, state, data, version }) => {
          if (data?.source !== 'team-work') return []
          const { source, status, title, body, branch, files, commit } = data
          const own = editor === author
          // Finish checks just the signed author's resulting status after sync.
          const confirmation = status !== 'active' && !commit
          if (confirmation && !(own && status === 'done')) return []
          return [
            {
              author,
              at,
              state,
              ...(own && status === 'active' && { version }),
              data: {
                source,
                status,
                ...(!confirmation && { title, body, branch, files }),
                ...(typeof commit === 'string' && { commit }),
              },
            },
          ]
        })
        return active.length ? [{ kind, id, heads: active, conflict: heads.length > 1 }] : []
      })
      const activity = 'deliveries' in snapshot ? snapshot.deliveries : undefined
      return {
        enabled,
        state: snapshot.syncState ?? snapshot.state,
        pending,
        lastSyncAt,
        canEdit: !!editor,
        ...(editor && { author: editor }),
        records,
        ...(activity && { deliveries: activity }),
      }
    },
    onSessionUser(
      resolve: NonNullable<typeof sessionUser>,
      forward: NonNullable<typeof guestPlan>,
    ) {
      sessionUser = resolve
      guestPlan = forward
    },
    // Return only shared Plan heads. No record history, private milestones,
    // review decisions or unrelated project records cross the guest link.
    guestPlan(id: string, user: RequestUser, change?: Record<string, unknown>) {
      const who = requestActor(id, user)
      if (change) {
        if (change.kind !== 'milestone' || (change.action !== 'save' && change.action !== 'remove'))
          throw denied()
        save(who, change)
      }
      const { enabled, canEdit, state, pending, records } = status(id, user, true)
      return {
        enabled,
        canEdit,
        state,
        pending,
        records: records
          .filter((row) => row.kind === 'milestone')
          .map(({ kind, id, heads }) => ({
            kind,
            id,
            heads: heads.map(({ version, data }) => ({ version, data })),
          })),
      }
    },
    // Publish and notify only after the message and transition commit together.
    threadWrite<T>(id: string, write: () => T) {
      batching = true
      let result: T
      try {
        result = store.inTransaction(write)
      } finally {
        batching = false
      }
      announce(id)
      return result
    },
    threadEvent(id: string, user: RequestUser | undefined, operation: string, body: string) {
      const who = actor(id, user)
      if (!who) throw denied()
      save(who, {
        action: 'save',
        kind: 'comment',
        id: operation,
        data: { title: 'Team discussion', source: 'team-thread', body },
      })
    },
    planItems(id: string, user?: RequestUser) {
      const who = actor(id, user)
      if (!who) throw denied()
      return planItems([
        ...summarize(store.projectRecords(who.project.scope, 'milestones')).items.values(),
      ])
    },
    enrolled(id: string) {
      try {
        return projects().has(id)
      } catch {
        // Never switch to writing a second list during a configuration failure.
        return true
      }
    },
    planTop(id: string, user?: RequestUser) {
      try {
        const current = actor(id, user)
        if (!current) return null
        const rows = store.projectRecords(current.project.scope, 'milestones')
        const items = planItems([...summarize(rows).items.values()])
        return items.find((x) => !x.done && !x.conflict)?.title ?? null
      } catch (error) {
        if (error instanceof RecordsBlocked || error instanceof HttpError) return null
        throw error
      }
    },
    // Only for a single synchronous directory listing. Keep mutations and
    // asynchronous operations on the current project and user grants.
    directory() {
      const snapshot = projects()
      return (id: string, user?: RequestUser) => actor(id, user, snapshot)
    },
    refreshChat(id: string, dirty = false) {
      if (started) void sync(id, dirty)
    },
    onChat(callback: (id: string, change: ChatChange) => void) {
      onChat = callback
    },
    sendChat(id: string, user: RequestUser | undefined, message: string, data: unknown) {
      const current = actor(id, user)
      if (!current) throw denied()
      save(current, { action: 'save', kind: 'message', id: message, data })
    },
    reservedRepo(url: string) {
      try {
        return [...projects().values()].some((cfg) => repoKey(cfg.repoUrl) === repoKey(url))
      } catch {
        return true
      }
    },
    start() {
      if (started) return
      started = true
      dispatch()
      timer = setInterval(dispatch, DEFAULT_SYNC_INTERVAL_SECONDS * 1000)
      timer.unref()
    },
    stop() {
      started = false
      generation++
      clearInterval(timer)
    },
  }
}

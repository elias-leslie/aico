// The web UI's HTTP API, at the Python backend's paths with its response
// shapes. Tether owns every session; this server keeps only which tab (pane)
// shows each one, and each project's tab settings.

import { posix } from 'node:path'
import type { ChatSessions } from '@aico/agent'
import { compatibleVersion, type TetherClient } from '@aico/tether-client'
import { type Asks, registerAskRoutes } from './asks'
import { type CaptureDeps, registerCaptureRoutes } from './captures'
import { chatSession, registerChatRoutes } from './chat'
import { chatAccess, chatDescriptors } from './chat-sharing'
import { registerCheckInRoutes } from './check-ins'
import type { UploadConfig } from './config'
import type { WebStore } from './db'
import { registerFileLocationRoutes } from './file-locations'
import { registerHistoryRoutes } from './history'
import { registerHostRoutes } from './hosts'
import {
  objectBody,
  optionalInt,
  optionalString,
  RAW,
  Router,
  requiredString,
  sendJson,
} from './http'
import { createLifecycle, type PaneView, tetherCall } from './lifecycle'
import type { NeedsYouRouting } from './needs-you-routing'
import { registerNoteRoutes } from './notes'
import { registerOwnerBilling } from './owner-billing'
import { registerPaneFileRoutes } from './pane-files'
import { registerPayerRoutes } from './payer'
import { registerRecoveryRoutes } from './recovery'
import type { SessionControl } from './session-control'
import { registerSessionHostRoutes, sessionHosts } from './session-hosts'
import { byText, SHELL_MODE, type WebSession } from './sessions'
import { registerShowRoutes, type Shows } from './shows'
import { terminalViewInput } from './terminal'
import { findSession, HttpError, listTools, type SessionAuthScope } from './tether'
import { registerTimeRoutes, type TimeRoutesDeps } from './time'
import { registerUploadRoutes, uploadTargets } from './uploads'
import {
  canAccessHost,
  canAccessProject,
  canCollaboratorInteractOnHost,
  canViewSession,
  isOwnSession,
  type RequestUser,
  resolvePermissions,
  sessionVisibilityFor,
  type UserDirectory,
} from './users'

/** Derive Tether launch visibility & project/owner boundaries strictly from verified request auth. */
function sessionAuthScope(
  user: RequestUser | undefined,
  workProject?: string,
): SessionAuthScope | undefined {
  if (!user?.multiUser) return undefined
  if (user.role === 'owner') {
    return { visibility: 'owner', ownerEmail: user.email ?? null }
  }
  const perms = resolvePermissions(user.role, user.permissions)
  return {
    visibility: 'collaborator',
    ownerEmail: user.email ?? null,
    allowedProjects: workProject
      ? [workProject]
      : Array.isArray(perms.projects)
        ? perms.projects
        : null,
  }
}

export interface ApiDeps {
  needsYou?: NeedsYouRouting
  sessionViewers?: (user: RequestUser | undefined, sessions: WebSession[]) => Map<string, string[]>
  users?: () => UserDirectory | undefined
  sessionControl?: SessionControl
  statusProjects?: (user: RequestUser) => string[]
  tether: TetherClient
  store: WebStore
  chats?: ChatSessions
  uploads: UploadConfig
  /** Folders Files > Everywhere offers beside Home (`AICO_FILE_SHORTCUTS`). */
  fileShortcuts?: string[]
  shows: Shows
  asks: Asks
  /** The notes store and blob folder behind `/api/captures`; the routes are off without it. */
  captures?: CaptureDeps
  /** The size a new session starts at, before any viewer claims one. */
  defaultSize?: { cols: number; rows: number }
  /** Public hostname for links copied from a local session. */
  publicHost?: string | null
  /** This hub's own host name for collaborator host checks. */
  localHostName?: string
  /** Physical machine shown in Status. The routing name can be an alias. */
  machine?: string
  /**
   * Explicitly override whether local sessions on this hub allow interactive collaborator shells.
   * Personal workstation hosts (`davion-sidarli`, `davion-gem`, `aico`) can never be enabled.
   */
  allowLocalInteractiveCollab?: boolean
}

const SLUG = /^[a-z0-9_-]+$/
/** A hosts.json host name, as Tether names it. */
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_SESSION_NAME = 160
/** A Tether session id. */
const SESSION_ID = /^[0-9a-f]{8}$/
/** A tool's own conversation id (Claude Code and Codex use UUIDs). */
const RESUME_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/

// Use the same billing-enabled project lookup and merged invoice list across all three route groups.
export function registerTimeApi(router: Router, deps: TimeRoutesDeps) {
  const billing = registerTimeRoutes(router, deps)
  const setup = registerOwnerBilling(router, billing)
  registerPayerRoutes(router, setup)
}

export function buildApi(deps: ApiDeps): Router {
  const life = createLifecycle(deps)
  const { tether, store, localHostName, allowLocalInteractiveCollab } = deps
  const {
    listSessions,
    getSession,
    sessionsById,
    groupSessionsByPane,
    withSessions,
    paneById,
    requireTool,
    newSession,
    endSession,
    respawn,
  } = life
  const router = new Router()

  // -- Panes (tabs) -----------------------------------------------------------

  function paneResponse(pane: PaneView, order: number, user: RequestUser | undefined) {
    return {
      id: pane.id,
      pane_type: pane.project_id ? 'project' : 'adhoc',
      project_id: pane.project_id,
      pane_order: order,
      pane_name: pane.name,
      active_mode: pane.active_mode,
      is_detached: false,
      created_at: pane.created_at,
      sessions: pane.sessions.map((session) => sessionForViewer(user, session)),
      width_percent: 100,
      height_percent: 100,
      grid_row: 0,
      grid_col: 0,
    }
  }

  const seenEmail = (user?: { email: string | null; multiUser: boolean }) =>
    user?.multiUser && user.email ? user.email : null

  const isCollaborator = (user?: RequestUser) => Boolean(user?.multiUser && user.role !== 'owner')

  const requireInteractive = (user?: RequestUser) => {
    if (isCollaborator(user) && !user?.permissions.interactiveTerminals) {
      throw new HttpError(403, 'Interactive terminal access is not granted on this hub')
    }
  }

  const requireProjectAccess = (
    user: RequestUser | undefined,
    projectId: string | null | undefined,
  ) => {
    if (!canAccessProject(user, projectId)) {
      throw new HttpError(
        403,
        projectId
          ? `Access to project ${projectId} is not granted`
          : 'Access to ad-hoc sessions requires access to all projects',
      )
    }
  }

  const requireHostAccess = (user: RequestUser | undefined, host: string | null | undefined) => {
    if (!canAccessHost(user, host, localHostName)) {
      const target = host?.trim() || localHostName?.trim() || 'this host'
      throw new HttpError(403, `Access to host ${target} is not granted`)
    }
  }

  const interactiveBoundary = { localHostName, allowLocalInteractiveCollab }
  const requireInteractiveHost = (
    user: RequestUser | undefined,
    host: string | null | undefined,
  ) => {
    if (!canCollaboratorInteractOnHost(user, host, interactiveBoundary)) {
      const target = host?.trim() || localHostName?.trim() || 'this host'
      throw new HttpError(
        403,
        `Interactive collaborator access is not allowed on personal host ${target}`,
      )
    }
  }

  const canSeeSession = (
    user: RequestUser | undefined,
    session: WebSession,
    includeGrantedTerminal = false,
  ): boolean => {
    if (!canAccessProject(user, session.project_id)) return false
    const hostAccess = canAccessHost(user, session.host, localHostName)
    return (
      (hostAccess &&
        canViewSession(user, session.project_id, session.owner_email, session.machine_scoped)) ||
      ((hostAccess || includeGrantedTerminal) &&
        !session.peer &&
        deps.sessionControl?.allows(user, session) === true)
    )
  }

  // A temporary Join authorizes the terminal alone. Don't advertise lifecycle
  // actions or include the owner's pending decisions in the recipient's sidebar.
  const sessionForViewer = (user: RequestUser | undefined, session: WebSession): WebSession => {
    const temporary = deps.sessionControl?.allows(user, session) === true
    const inbox = deps.needsYou?.session(user, session)
    const input_access = terminalViewInput(
      user,
      session,
      canCollaboratorInteractOnHost(user, session.host, interactiveBoundary),
      temporary,
      inbox === 'unassigned' || (temporary && !canAccessHost(user, session.host, localHostName)),
    )
    const asks =
      inbox && inbox !== 'personal'
        ? []
        : session.asks.filter((ask) => !isCollaborator(user) || !ask.owner_only)
    const needs_you_inbox =
      (temporary && inbox !== 'personal') ||
      (inbox === 'personal' && session.asks.length > 0 && asks.length === 0)
        ? ('hidden' as const)
        : inbox
    const recipient =
      user?.role === 'owner' && session.owner_email
        ? deps
            .users?.()
            ?.list()
            .find((person) => person.email === session.owner_email)?.name
        : null
    return temporary
      ? {
          ...session,
          input_access,
          temporary_join: true,
          asks: needs_you_inbox === 'personal' ? asks : [],
          needs_you_inbox,
          check_ins: [],
          can_rename: false,
          can_respawn: false,
          can_end: false,
        }
      : {
          ...session,
          input_access,
          asks,
          needs_you_inbox,
          ...(recipient && { owner_name: recipient }),
        }
  }

  // The sidebar requests panes and sessions together. Share only the pending
  // Tether read for that viewer. Lifecycle and access checks keep their own reads.
  const displayReads = new Map<string | null, ReturnType<typeof tether.listSessions>>()
  async function displaySessions(user?: RequestUser, includeGrantedTerminal = false) {
    const viewer = user?.email ?? null
    const sessions = await listSessions(seenEmail(user), () => {
      const pending = displayReads.get(viewer)
      if (pending) return pending
      // Keep collaborator visibility decisions on fresh peer reads.
      const read = (
        isCollaborator(user) ? tether.listSessions() : tether.listSessions({ display: true })
      ).finally(() => displayReads.delete(viewer))
      displayReads.set(viewer, read)
      return read
    })
    const visible = sessions.filter((session) =>
      canSeeSession(user, session, includeGrantedTerminal),
    )
    const viewers = deps.sessionViewers?.(user, visible)
    if (!viewers?.size) return visible
    return visible.map((session) => {
      const names = viewers.get(session.host ? session.id + '@' + session.host : session.id)
      return names ? { ...session, viewers: names } : session
    })
  }

  const requireSessionView = (
    user: RequestUser | undefined,
    session: {
      project_id: string | null
      host: string | null
      owner_email?: string | null
      machine_scoped?: boolean
    },
  ) => {
    requireProjectAccess(user, session.project_id)
    requireHostAccess(user, session.host)
    if (!canViewSession(user, session.project_id, session.owner_email, session.machine_scoped)) {
      throw new HttpError(403, 'Owner sessions are hidden for this collaborator')
    }
  }

  const requireSessionInteract = (
    user: RequestUser | undefined,
    session: { project_id: string | null; host: string | null; owner_email?: string | null },
  ) => {
    requireInteractive(user)
    requireSessionView(user, session)
    requireInteractiveHost(user, session.host)
    if (
      isCollaborator(user) &&
      !isOwnSession(user, session.owner_email) &&
      sessionVisibilityFor(user, session.project_id) !== 'join'
    ) {
      throw new HttpError(403, 'Owner sessions are watch-only for this collaborator')
    }
  }

  const requirePaneHostAccess = (user: RequestUser | undefined, pane: PaneView) => {
    if (pane.sessions.length === 0) {
      requireHostAccess(user, null)
      return
    }
    for (const session of pane.sessions) {
      requireHostAccess(user, session.host)
    }
  }

  const requirePaneView = (user: RequestUser | undefined, pane: PaneView) => {
    requireProjectAccess(user, pane.project_id)
    requirePaneHostAccess(user, pane)
    for (const session of pane.sessions) {
      if (!canSeeSession(user, session)) {
        throw new HttpError(403, 'Owner sessions are hidden for this collaborator')
      }
    }
  }

  const requirePaneInteract = (user: RequestUser | undefined, pane: PaneView) => {
    requireInteractive(user)
    requirePaneView(user, pane)
    if (pane.sessions.length === 0) {
      requireInteractiveHost(user, null)
      return
    }
    for (const session of pane.sessions) {
      requireSessionInteract(user, session)
    }
  }

  router.on(
    'GET',
    '/api/panes',
    async (ctx) => {
      const sessions = await displaySessions(ctx.user)
      const known = new Map(sessions.map((session) => [session.id, session]))
      const byPane = groupSessionsByPane(known.values())
      const items = store
        .listPanes()
        .filter((pane) => canAccessProject(ctx.user, pane.project_id))
        .map((pane, order) => ({ pane: withSessions(pane, known, byPane), order }))
        .filter(({ pane }) => pane.sessions.length > 0)
        .map(({ pane, order }) => paneResponse(pane, order, ctx.user))
      const work = deps.sessionControl?.work(ctx.user)
      return {
        items,
        total: items.length,
        ...(isCollaborator(ctx.user) &&
          !ctx.user?.permissions.interactiveTerminals && {
            workAccess: {
              email: ctx.user?.email,
              projects: [...new Set(work?.map((g) => g.project))],
            },
          }),
      }
    },
    { collaborator: true },
  )

  // Tabs are never detached any more; the UI still asks.
  router.on('GET', '/api/panes/detached', () => ({ items: [], total: 0 }), { collaborator: true })

  router.on(
    'POST',
    '/api/panes',
    async (ctx) => {
      const scoped = isCollaborator(ctx.user) && !ctx.user?.permissions.interactiveTerminals
      if (scoped && !deps.sessionControl?.work(ctx.user).length) requireInteractive(ctx.user)
      const body = objectBody(await ctx.body())
      const paneType = requiredString(body, 'pane_type')
      if (paneType !== 'project' && paneType !== 'adhoc')
        throw new HttpError(422, "pane_type must be 'project' or 'adhoc'")
      const paneName = requiredString(body, 'pane_name', { max: 255 })
      const projectId = optionalString(body, 'project_id', { max: 128 }) || null
      const workingDir = optionalString(body, 'working_dir', { max: 4096 }) || null
      const toolRef = optionalString(body, 'agent_tool_slug', { max: 100, pattern: SLUG })
      const requestedHost = optionalString(body, 'host', { max: 64, pattern: HOST_NAME }) || null
      let authorizeLaunch: (() => Promise<void>) | undefined
      if (scoped) {
        if (
          !ctx.user ||
          !deps.sessionControl ||
          !requestedHost ||
          !projectId ||
          paneType !== 'project' ||
          body.continue_from ||
          body.resume_id
        )
          throw new HttpError(403, 'Choose a shared project and machine to start a new session.')
        authorizeLaunch = deps.sessionControl.authorizeLaunch(ctx.user, projectId, requestedHost)
      }
      let targetHost = requestedHost
      if (isCollaborator(ctx.user)) {
        const allowedHosts = ctx.user?.permissions.hosts
        if (Array.isArray(allowedHosts) && !targetHost) {
          if (allowedHosts.length === 1) {
            targetHost = allowedHosts[0] ?? null
          } else {
            throw new HttpError(
              403,
              allowedHosts.length === 0
                ? `Access to host ${localHostName?.trim() || 'this host'} is not granted`
                : 'Explicit host is required when host access is restricted',
            )
          }
        }
      }
      requireHostAccess(ctx.user, targetHost)
      requireInteractiveHost(ctx.user, targetHost)
      const host =
        targetHost && localHostName && targetHost.toLowerCase() === localHostName.toLowerCase()
          ? null
          : targetHost
      if (isCollaborator(ctx.user)) {
        // Check the real hostname too. A permitted alias can point at a personal
        // host or another collaborator's VM, or have disappeared since selection.
        const roster = await tetherCall(() => tether.hostRoster())
        const choices = sessionHosts(roster, ctx.user, interactiveBoundary)
        if (host ? !choices.peers.some((peer) => peer.name === host) : !choices.hostname) {
          throw new HttpError(403, 'This machine is unavailable for interactive sessions')
        }
      }
      const sessionName = optionalString(body, 'session_name', { max: MAX_SESSION_NAME }) || null
      const continueFrom =
        optionalString(body, 'continue_from', { max: 8, pattern: SESSION_ID }) || null
      if (continueFrom && (paneType !== 'project' || !toolRef || toolRef === SHELL_MODE || host))
        throw new HttpError(
          400,
          'continue_from needs a project tab, an agent tool and this computer',
        )
      // Reopen an ended session: its tool resumes that conversation (Tether checks the id).
      const resumeId = optionalString(body, 'resume_id', { max: 64, pattern: RESUME_ID }) || null
      if (resumeId && (paneType !== 'project' || !toolRef || toolRef === SHELL_MODE || host))
        throw new HttpError(400, 'resume_id needs a project tab, an agent tool and this computer')
      if (resumeId && continueFrom)
        throw new HttpError(400, 'resume_id and continue_from cannot be combined')
      // What the new agent is told first, by the launch prompt Tether gives a root.
      const firstMessage = optionalString(body, 'first_message')?.trim() || null
      if (
        firstMessage &&
        (paneType !== 'project' || toolRef === SHELL_MODE || resumeId || continueFrom)
      )
        throw new HttpError(400, 'first_message needs a project tab starting a new agent')
      if (paneType === 'project' && !projectId)
        throw new HttpError(400, 'project_id required for project panes')
      if (paneType === 'adhoc' && projectId)
        throw new HttpError(400, 'project_id must be empty for adhoc panes')
      requireProjectAccess(ctx.user, paneType === 'project' ? projectId : null)
      // `shell`: the tab holds a shell alone, with no agent beside it.
      // The destination resolves its own agent slugs, including after a wake.
      const agentMode =
        toolRef && toolRef !== SHELL_MODE && !host ? await requireTool(toolRef) : (toolRef ?? null)

      let effectiveWorkingDir = workingDir
      let authorizedProjectRoot: string | null = null
      if (isCollaborator(ctx.user)) {
        if (paneType === 'project' && projectId) {
          let projects: { id: string; root?: string | null }[] = []
          try {
            projects = await tetherCall(() => tether.projects(false, host ?? undefined))
          } catch (error) {
            if (workingDir) throw error
          }
          const registered = projects.find(
            (project) => project.id.toLowerCase() === projectId.toLowerCase(),
          )
          const registeredRoot = registered?.root
            ? posix.normalize(registered.root).replace(/\/+$/, '') || '/'
            : null
          if (scoped && !registeredRoot)
            throw new HttpError(403, 'This project is unavailable on the shared machine.')
          if (workingDir) {
            const normalizedClient = posix.normalize(workingDir).replace(/\/+$/, '') || '/'
            if (!registeredRoot || normalizedClient !== registeredRoot) {
              throw new HttpError(
                403,
                'Collaborators cannot override the project working directory',
              )
            }
          }
          authorizedProjectRoot = registeredRoot
          effectiveWorkingDir = registeredRoot
        } else if (workingDir) {
          throw new HttpError(403, 'Collaborators cannot specify a custom working directory')
        }

        if (continueFrom) {
          const liveSource = await tetherCall(() => findSession(tether, continueFrom))
          const sourceLink = store.getLink(continueFrom)
          const sourcePane = sourceLink ? store.getPane(sourceLink.pane_id) : null
          const sourceOwner = store.sessionOwner(continueFrom)
          let sourceProjectId = liveSource?.projectId ?? sourcePane?.project_id ?? null
          const sourceHost = liveSource?.host ?? null
          if (!sourceProjectId) {
            const historyPage = await tether
              .history({ session: continueFrom, limit: 1 })
              .catch(() => ({ items: [] }))
            sourceProjectId = historyPage.items[0]?.project ?? null
          }
          if (!sourceProjectId) {
            throw new HttpError(403, 'Cannot continue an inaccessible or unowned session')
          }
          requireSessionView(ctx.user, {
            project_id: sourceProjectId,
            host: sourceHost,
            owner_email: sourceOwner?.email ?? null,
          })
          if (!projectId || sourceProjectId.toLowerCase() !== projectId.toLowerCase()) {
            throw new HttpError(403, 'Cannot continue a session from a different project')
          }
        }

        if (resumeId) {
          let detail: Awaited<ReturnType<TetherClient['historySession']>> | null = null
          const candidates = agentMode ? [`${agentMode}:${resumeId}`, resumeId] : [resumeId]
          for (const candidate of candidates) {
            try {
              detail = await tether.historySession(candidate)
              if (detail) break
            } catch {
              // Try next identifier form; fail closed below if none resolve.
            }
          }
          if (!detail?.project) {
            throw new HttpError(403, 'Cannot resume an unverified or inaccessible conversation')
          }
          requireProjectAccess(ctx.user, detail.project)
          if (!projectId || detail.project.toLowerCase() !== projectId.toLowerCase()) {
            throw new HttpError(403, 'Cannot resume a conversation from a different project')
          }
          if (detail.cwd && authorizedProjectRoot) {
            const normalizedCwd = posix.normalize(detail.cwd).replace(/\/+$/, '') || '/'
            if (
              normalizedCwd !== authorizedProjectRoot &&
              !normalizedCwd.startsWith(`${authorizedProjectRoot}/`)
            ) {
              throw new HttpError(
                403,
                'Cannot resume a conversation outside the authorized project',
              )
            }
          }
          const matchesResume = (id: string | null | undefined): boolean =>
            Boolean(id && (id === resumeId || id === detail?.id || id.endsWith(`:${resumeId}`)))
          let ownsConversation = false
          for (const [sessionId, owner] of store.sessionOwners().entries()) {
            if (!isOwnSession(ctx.user, owner.email)) continue
            const page = await tether
              .history({ session: sessionId, limit: 20 })
              .catch(() => ({ items: [] }))
            if (page.items.some((item) => matchesResume(item.id))) {
              ownsConversation = true
              break
            }
          }
          if (!ownsConversation && sessionVisibilityFor(ctx.user, detail.project) !== 'join') {
            throw new HttpError(
              403,
              'Cannot resume a conversation that is hidden or not owned by this collaborator',
            )
          }
        }
      }

      const created = await life.createPane({
        paneType,
        paneName,
        projectId,
        workingDir: effectiveWorkingDir,
        agentMode,
        host,
        sessionName,
        continueFrom,
        resumeId,
        firstMessage,
        authScope: sessionAuthScope(ctx.user, scoped && projectId ? projectId : undefined),
        authorizeLaunch,
      })
      if (ctx.user?.multiUser && ctx.user.email) {
        for (const session of created.sessions)
          store.setSessionOwner(session.id, ctx.user.email, ctx.user.name, scoped)
      }
      const { pane: view, order } = await paneById(created.id, false, seenEmail(ctx.user))
      if (scoped) requirePaneView(ctx.user, view)
      return paneResponse(view, order, ctx.user)
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/panes/:paneId',
    async (ctx) => {
      const { pane, order } = await paneById(ctx.params.paneId, true, seenEmail(ctx.user))
      requirePaneView(ctx.user, pane)
      return paneResponse(pane, order, ctx.user)
    },
    { collaborator: true },
  )

  router.on(
    'PATCH',
    '/api/panes/:paneId',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.paneId
      const body = objectBody(await ctx.body())
      const name = optionalString(body, 'pane_name', { max: 255 })
      const activeMode = optionalString(body, 'active_mode', { max: 100, pattern: SLUG })
      let { pane } = await paneById(id)
      requirePaneInteract(ctx.user, pane)
      if (activeMode !== undefined) {
        if (!pane.project_id && activeMode !== SHELL_MODE)
          throw new HttpError(400, 'Ad-hoc panes only support shell mode')
        if (
          activeMode === SHELL_MODE &&
          pane.project_id &&
          !pane.sessions.some((session) => session.mode === SHELL_MODE)
        ) {
          const created = await newSession({
            paneId: id,
            mode: SHELL_MODE,
            projectId: pane.project_id,
            workingDir: pane.sessions[0]?.working_dir ?? null,
            host: pane.sessions[0]?.host ?? null,
            authScope: sessionAuthScope(ctx.user),
          })
          if (ctx.user?.multiUser && ctx.user.email) {
            store.setSessionOwner(created.id, ctx.user.email, ctx.user.name)
          }
          pane = (await paneById(id)).pane
        }
        if (pane.project_id && !pane.sessions.some((session) => session.mode === activeMode))
          throw new HttpError(400, `Mode '${activeMode}' not available on this pane`)
      }
      if (name !== undefined || activeMode !== undefined) store.updatePane(id, { name, activeMode })
      const { pane: view, order } = await paneById(id, false)
      return paneResponse(view, order, ctx.user)
    },
    { collaborator: true },
  )

  router.on(
    'DELETE',
    '/api/panes/:paneId',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.paneId
      const pane = store.getPane(id)
      if (!pane) throw new HttpError(404, `Pane ${id} not found`)
      requireProjectAccess(ctx.user, pane.project_id)
      if (isCollaborator(ctx.user)) {
        const { pane: view } = await paneById(id, false)
        requirePaneInteract(ctx.user, view)
      }
      for (const link of store.linksForPane(id)) await endSession(link.session_id)
      store.deletePane(id)
      return { deleted: true, id }
    },
    { collaborator: true },
  )

  router.on(
    'PUT',
    '/api/panes/:paneId/agent-tool',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.paneId
      const body = objectBody(await ctx.body())
      const ref = requiredString(body, 'agent_tool_slug', { max: 100, pattern: SLUG })
      const { pane } = await paneById(id, false)
      requirePaneInteract(ctx.user, pane)
      if (!pane.project_id) throw new HttpError(400, 'Only project panes support agent tools')
      const agents = pane.sessions.filter((session) => session.mode !== SHELL_MODE)
      const agent = agents[0]
      const shell = pane.sessions.find((session) => session.mode === SHELL_MODE)
      const slug = await requireTool(ref, (agent ?? shell)?.host)
      if (slug === SHELL_MODE) throw new HttpError(400, 'Choose an agent to start')
      // A first start (including from an older client) never authorizes a
      // replacement. Fence the exact launch the user saw, even behind Shell.
      if (agent || body.replace !== undefined) {
        const expected = objectBody(body.replace)
        if (
          agents.length !== 1 ||
          !agent?.can_respawn ||
          !agent.generation ||
          expected.id !== agent.id ||
          expected.generation !== agent.generation ||
          expected.mode !== agent.mode ||
          slug === agent.mode
        ) {
          throw new HttpError(
            409,
            'Can’t replace this agent. Reopen the session or start a new one.',
          )
        }
        const generation = agent.generation
        const descriptor = await tetherCall(
          () => tether.loadTui(agent.id, generation, slug),
          `Session ${agent.id} not found`,
        )
        store.updateLink(agent.id, { mode: descriptor.tool || slug })
      } else {
        if (!shell) throw new HttpError(409, 'This shell has ended.')
        // The row is named for the session on screen: the new agent takes that name, so the
        // switch doesn't rename the row (the shell's name would otherwise vanish from the list).
        const keep = shell.task ?? (shell.name !== shell.id ? shell.name : null)
        const created = await newSession({
          paneId: id,
          mode: slug,
          projectId: pane.project_id,
          workingDir: shell.working_dir,
          host: shell.host,
          name: keep,
          authScope: sessionAuthScope(ctx.user),
        })
        if (ctx.user?.multiUser && ctx.user.email) {
          store.setSessionOwner(created.id, ctx.user.email, ctx.user.name)
        }
      }
      store.updatePane(id, { activeMode: slug })
      const { pane: view, order } = await paneById(id, false)
      return paneResponse(view, order, ctx.user)
    },
    { collaborator: true },
  )

  // -- Sessions -----------------------------------------------------------------

  router.on(
    'GET',
    '/api/sessions',
    async (ctx) => {
      // Tabs are never detached any more, so include_detached changes nothing.
      const email = seenEmail(ctx.user)
      const seen = email ? store.userSeenAt(email) : store.seenAt()
      const items: unknown[] = (await displaySessions(ctx.user, true)).map((session) =>
        sessionForViewer(ctx.user, session),
      )
      if (deps.chats && isCollaborator(ctx.user)) {
        const allowed = await chatAccess(deps.sessionControl, tether, ctx.user)
        if (allowed)
          for (const chat of deps.chats.listOpen()) {
            const share = allowed(chat)
            if (share)
              items.push({
                ...chatSession(chat, [], seen.get(chat.id), share.project_id),
                needs_you_inbox: 'hidden',
              })
          }
      } else if (deps.chats) {
        // Only open chats are listed; each summary is built once, with the asks read once.
        const open = deps.chats.listOpen()
        if (open.length > 0) {
          const asks = await deps.asks.list({ user: ctx.user })
          for (const chat of open) items.push(chatSession(chat, asks, seen.get(chat.id) ?? 0))
        }
      }
      return { items, total: items.length }
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/api/sessions/:sessionId',
    async (ctx) => {
      const email = seenEmail(ctx.user)
      const seen = email ? store.userSeenAt(email) : store.seenAt()
      if (deps.chats?.has(ctx.params.sessionId)) {
        if (isCollaborator(ctx.user)) {
          const id = ctx.params.sessionId
          const allowed = await chatAccess(deps.sessionControl, tether, ctx.user, id)
          if (!allowed) throw new HttpError(403, 'This chat is not shared with you.')
          const chat = deps.chats.summary(id)
          const share = allowed(chat)
          if (!share) throw new HttpError(403, 'This chat is not shared with you.')
          return {
            ...chatSession(chat, [], seen.get(chat.id), share.project_id),
            needs_you_inbox: 'hidden',
          }
        }
        return chatSession(
          deps.chats.summary(ctx.params.sessionId),
          await deps.asks.list({ user: ctx.user }),
          seen.get(ctx.params.sessionId) ?? 0,
        )
      }
      const session = await getSession(ctx.params.sessionId, email)
      if (!canSeeSession(ctx.user, session, true)) requireSessionView(ctx.user, session)
      return sessionForViewer(ctx.user, session)
    },
    { collaborator: true },
  )

  // The viewer has these sessions open now: each user's list stops calling
  // their finished turns new.
  router.on(
    'POST',
    '/api/sessions/seen',
    async (ctx) => {
      const body = objectBody(await ctx.body())
      const ids = Array.isArray(body.ids) ? body.ids : null
      if (
        !ids ||
        ids.length > 50 ||
        !ids.every((id) => typeof id === 'string' && SESSION_ID.test(id))
      )
        throw new HttpError(400, 'ids must be up to 50 session ids')
      const at = Date.now()
      const email = seenEmail(ctx.user)
      let personal = ids as string[]
      if (deps.needsYou) {
        const wanted = new Set(personal)
        const sessions = await displaySessions(ctx.user)
        personal = sessions
          .filter(
            (session) =>
              wanted.has(session.id) && deps.needsYou?.session(ctx.user, session) === 'personal',
          )
          .map((session) => session.id)
        if (!isCollaborator(ctx.user))
          personal.push(...(ids as string[]).filter((id) => deps.chats?.has(id)))
      }
      if (email) store.markUserSeen(email, personal, at)
      if (!ctx.user?.multiUser || ctx.user.role === 'owner') {
        store.markSeen(personal, at)
        // Tether's waiting notice: an opened session no longer waits unseen. Best effort.
        void tether.markSeen(personal).catch((error) => {
          console.warn(`[aico-web] seen not passed to Tether: ${(error as Error).message}`)
        })
      }
      return { seen_at: at }
    },
    { collaborator: true },
  )

  router.on(
    'PATCH',
    '/api/sessions/:sessionId',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.sessionId
      const body = objectBody(await ctx.body())
      const name = optionalString(body, 'name', { max: MAX_SESSION_NAME })
      const displayOrder = optionalInt(body, 'display_order')
      if (deps.chats?.has(id)) {
        if (isCollaborator(ctx.user))
          throw new HttpError(403, 'Only the hub owner may access chats')
        if (name !== undefined) deps.chats.rename(id, name)
        return chatSession(
          deps.chats.summary(id),
          await deps.asks.list({ user: ctx.user }),
          store.seenAt().get(id) ?? 0,
        )
      }
      const session = await getSession(id)
      requireSessionInteract(ctx.user, session)
      if (displayOrder !== undefined && session.pane_id) store.updateLink(id, { displayOrder })
      if (name !== undefined)
        await tetherCall(
          () => tether.rename(id, String(session.generation), name.trim() || null),
          `Session ${id} not found`,
        )
      return sessionForViewer(ctx.user, await getSession(id))
    },
    { collaborator: true },
  )

  router.on(
    'DELETE',
    '/api/sessions/:sessionId',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.sessionId
      const result = (fields: Partial<Record<string, unknown>> = {}) => ({
        deleted: true,
        id,
        next_session_id: null,
        pane_id: null,
        pane_deleted: false,
        is_external: false,
        ...fields,
      })
      if (deps.chats?.has(id)) {
        if (isCollaborator(ctx.user))
          throw new HttpError(403, 'Only the hub owner may access chats')
        await deps.chats.stop(id, true)
        deps.sessionControl?.end(id)
        for (const ask of await deps.asks.list())
          if (ask.session === id && ask.state === 'open') await deps.asks.act(ask.id, 'withdraw')
        return result()
      }
      if (isCollaborator(ctx.user)) {
        const session = await getSession(id)
        requireSessionInteract(ctx.user, session)
      }
      const link = store.getLink(id)
      // "End, keep check-in": its check-ins outlive the session (Tether starts a new one then).
      const keepWakes = ctx.query.get('keepWakes') === 'true'
      await endSession(id, { keepWakes })
      if (!link) return result({ is_external: true })
      const pane = store.getPane(link.pane_id)
      if (!pane) return result()
      const remaining = store.linksForPane(pane.id)
      const onlyShells = remaining.every((other) => other.mode === SHELL_MODE)
      if (remaining.length === 0 || (link.mode !== SHELL_MODE && onlyShells)) {
        for (const companion of remaining) await endSession(companion.session_id)
        store.deletePane(pane.id)
        return result({ pane_id: pane.id, pane_deleted: true })
      }
      const next = remaining[0]
      if (pane.active_mode !== next.mode) store.updatePane(pane.id, { activeMode: next.mode })
      return result({ next_session_id: next.session_id, pane_id: pane.id })
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/sessions/:sessionId/reset',
    async (ctx) => {
      requireInteractive(ctx.user)
      const session = await getSession(ctx.params.sessionId)
      requireSessionInteract(ctx.user, session)
      return sessionForViewer(ctx.user, await respawn(session))
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/reset-all',
    async () => {
      const known = await sessionsById()
      let count = 0
      for (const link of store.listLinks()) {
        const session = known.get(link.session_id)
        if (!session) continue
        try {
          await respawn(session)
          count += 1
        } catch (error) {
          if (!(error instanceof HttpError)) throw error
          console.warn(`[aico-web] reset-all skipped session=${session.id}: ${error.detail}`)
        }
      }
      return { reset_count: count }
    },
    { ownerOnly: true },
  )

  router.on(
    'GET',
    '/api/sessions/:sessionId/agent-state',
    async (ctx) => {
      const session = await getSession(ctx.params.sessionId)
      if (!canSeeSession(ctx.user, session)) requireSessionView(ctx.user, session)
      return {
        session_id: session.id,
        agent_state: session.agent_state,
        claude_state: session.agent_state,
      }
    },
    { collaborator: true },
  )

  router.on(
    'POST',
    '/api/sessions/:sessionId/start-agent',
    async (ctx) => {
      requireInteractive(ctx.user)
      const session = await getSession(ctx.params.sessionId)
      requireSessionInteract(ctx.user, session)
      const result = await life.startAgent(session)
      return {
        session_id: session.id,
        started: result.started,
        message: result.message,
        agent_state: result.state,
        claude_state: result.state,
      }
    },
    { collaborator: true },
  )

  // -- Projects and tools ---------------------------------------------------------

  function projectResponse(
    id: string,
    project: { name?: string; root?: string } | undefined,
    settings: ReturnType<WebStore['allProjectSettings']>,
  ) {
    const own = settings.get(id)
    return {
      id,
      name: project?.name ?? id,
      root_path: project?.root ?? null,
      enabled: own?.enabled ?? false,
      mode: own?.active_mode ?? SHELL_MODE,
      display_order: own?.display_order ?? 0,
    }
  }

  // `?host=` lists the projects on that host, for a session started there.
  router.on(
    'GET',
    '/api/projects',
    async (ctx) => {
      const host = ctx.query.get('host') || undefined
      if (host !== undefined && (host.length > 64 || !HOST_NAME.test(host)))
        throw new HttpError(422, 'host must be a host name')
      if (host !== undefined) requireHostAccess(ctx.user, host)
      const projects = await tetherCall(() => tether.projects(false, host))
      const settings = store.allProjectSettings()
      return projects
        .filter((project) => project.id && canAccessProject(ctx.user, project.id))
        .map((project) => projectResponse(project.id, project, settings))
        .sort((a, b) => a.display_order - b.display_order || byText(a.name, b.name))
    },
    { collaborator: true },
  )

  router.on(
    'PUT',
    '/api/projects/:projectId/mode',
    async (ctx) => {
      requireInteractive(ctx.user)
      const id = ctx.params.projectId
      requireProjectAccess(ctx.user, id)
      const body = objectBody(await ctx.body())
      const mode = requiredString(body, 'mode', { max: 100, pattern: SLUG })
      store.upsertProjectSettings(id, { activeMode: mode })
      const projects = await tetherCall(() => tether.projects())
      return projectResponse(
        id,
        projects.find((project) => project.id === id),
        store.allProjectSettings(),
      )
    },
    { collaborator: true },
  )

  registerHostRoutes(router, tether, { localHostName })

  registerSessionHostRoutes(router, deps, requireInteractive)

  router.on(
    'GET',
    '/api/agent-tools',
    async (ctx) => {
      const enabledOnly = ctx.query.get('enabled_only') === 'true'
      const host = ctx.query.get('host')
      if (host !== null && (host.length > 64 || !HOST_NAME.test(host)))
        throw new HttpError(422, 'host must be a host name')
      if (host) requireHostAccess(ctx.user, host)
      const query = new URLSearchParams()
      if (host) query.set('host', host)
      if (ctx.query.get('availability') === '1') query.set('availability', '1')
      const { items } = await tetherCall(() => listTools(tether, query))
      const iso = (ms: unknown) =>
        typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : null
      return items
        .filter((tool) => typeof tool.slug === 'string')
        .map((tool) => ({
          id: tool.id ?? tool.slug,
          slug: tool.slug,
          name: tool.name ?? tool.slug,
          command: tool.command ?? null,
          argv: Array.isArray(tool.argv) ? tool.argv : [],
          process_name: tool.processName ?? null,
          description: tool.description ?? null,
          color: tool.color ?? null,
          display_order: typeof tool.displayOrder === 'number' ? tool.displayOrder : 0,
          is_default: tool.isDefault === true,
          enabled: tool.enabled !== false,
          ...(query.has('availability')
            ? { launchable: typeof tool.launchable === 'boolean' ? tool.launchable : null }
            : {}),
          aliases: Array.isArray(tool.aliases) ? tool.aliases : [],
          context_hook: tool.contextHook ?? null,
          accepts_first_message: tool.rootCapable === true,
          status_line: tool.statusLine === true,
          created_at: iso(tool.createdAt),
          updated_at: iso(tool.updatedAt),
        }))
        .filter((tool) => !enabledOnly || tool.enabled)
        .sort((a, b) => a.display_order - b.display_order || byText(String(a.name), String(b.name)))
    },
    { collaborator: true },
  )

  // -- Files and agent shares -------------------------------------------------------

  registerUploadRoutes(
    router,
    deps.uploads,
    uploadTargets(life, tether, localHostName, allowLocalInteractiveCollab, deps.sessionControl),
    localHostName,
    allowLocalInteractiveCollab,
    deps.users,
  )
  if (deps.captures) {
    registerCaptureRoutes(router, deps.captures)
    registerNoteRoutes(router, deps.captures)
  }
  registerPaneFileRoutes(router, life, tether, localHostName)
  registerFileLocationRoutes(router, { shortcuts: deps.fileShortcuts ?? [], localHostName })
  registerShowRoutes(router, deps.shows)
  registerAskRoutes(router, deps.asks, (ask) => {
    if (!ask.host && ask.session && deps.chats?.has(ask.session))
      deps.chats.answer(
        ask.session,
        ask.id,
        ask.question,
        [ask.answer, ask.note].filter(Boolean).join('\n'),
        ask.files.map((file) => file.id),
      )
  })
  registerCheckInRoutes(router, life, tether)
  registerRecoveryRoutes(router, life, tether)
  registerHistoryRoutes(router, tether, deps.chats)
  const chats = deps.chats
  if (chats) {
    deps.sessionControl?.registerChats(() => chatDescriptors(chats, tether))
    registerChatRoutes(
      router,
      chats,
      deps.asks,
      tether,
      deps.captures,
      undefined,
      deps.sessionControl,
    )
  }

  // -- Auth, health -------------------------------------------------------------

  // On single-owner hubs, host-steward's public-gate check (checks.toml) reads this path.
  // On multi-user (Collab) hubs, this returns the verified Cloudflare Access user and role.
  router.on(
    'GET',
    '/api/auth/session',
    (ctx) => {
      // A local session has no routing host. Give the sidebar its display name
      // once, and only to viewers who can see this machine.
      const localMachine = isCollaborator(ctx.user)
        ? canAccessHost(ctx.user, null, localHostName)
          ? localHostName
          : undefined
        : (deps.machine ?? localHostName)
      if (ctx.user?.multiUser) {
        return {
          enabled: true,
          localMachine,
          mode: ctx.user.mode,
          authenticated: true,
          identity: ctx.user.email ?? 'local',
          email: ctx.user.email,
          name: ctx.user.name,
          role: ctx.user.role,
          permissions: ctx.user.permissions,
          ...(ctx.user.role === 'collaborator' &&
            deps.statusProjects && {
              statusProjects: deps.statusProjects(ctx.user),
            }),
          ...(ctx.user.role === 'collaborator' &&
            !ctx.user.permissions.interactiveTerminals && {
              workProjects: [...new Set(deps.sessionControl?.work(ctx.user).map((g) => g.project))],
            }),
          ...(deps.publicHost ? { publicHost: deps.publicHost } : {}),
        }
      }
      return {
        enabled: false,
        localMachine,
        mode: 'none',
        authenticated: true,
        identity: 'local',
      }
    },
    { collaborator: true },
  )

  router.on(
    'GET',
    '/health',
    async (ctx) => {
      let version: Awaited<ReturnType<TetherClient['version']>> | null = null
      try {
        version = await tether.version()
      } catch {
        // Reported below as unhealthy.
      }
      if (!version || !compatibleVersion(version)) {
        sendJson(ctx.res, 503, { service: 'aico-web', status: 'unhealthy' })
        return RAW
      }
      return {
        service: 'aico-web',
        status: 'healthy',
        tether: { status: 'healthy', apiVersion: version.apiVersion, version: version.version },
      }
    },
    { collaborator: true },
  )

  return router
}

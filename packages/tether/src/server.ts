import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { HostAdmin } from '@aico/fleet/hub/host-admin'
import { type Hub, machineFingerprint } from '@aico/fleet/hub/hub'
import { installedRelease } from '@aico/fleet/hub/update'
import { isPeerRequest } from '@aico/fleet/peer-http'
import { getSessionScope, getWidget } from '@aico/session-engine/catalog'
import { launcherAvailable, lifecycleStatus } from '@aico/session-engine/engine'
import type { EventBus, TetherEvent } from '@aico/session-engine/events'
import {
  DEFAULT_MEMORY_POLICY,
  KILL_ORDERS,
  MEMORY_POLICY_BOUNDS,
  MemoryPolicyError,
} from '@aico/session-engine/memory-policy'
import type { TetherPaths } from '@aico/session-engine/paths'
import { createRootHandlerState, type RootHandlerState } from '@aico/session-engine/root-control'
import type { Store, ToolPatch } from '@aico/session-engine/store'
import {
  type AgentTool,
  parseCommand,
  type ToolSeed,
  ToolValidationError,
} from '@aico/session-engine/tools'
import { supportsBlankSlate } from '@aico/session-engine/tui/blank-slate'
import {
  drawsStatusLine,
  isDeliveryTool,
  isRootCreateTool,
  supportsInstructions,
  toolSpec,
} from '@aico/session-engine/tui/registry'
import {
  HttpError,
  onlyFields,
  Router,
  readJsonObject,
  sendError,
  sendJson,
} from '@aico/shared/http'
import type { AskSessionScope } from '@aico/tether-client/asks'
import { type AskDelivery, type NeedsYouFeed, registerAskRoutes } from './asks'
import { API_VERSION, resolveShowConfig, type ShowConfig } from './config'
import { CoordinationDocs, registerCoordinationRoutes } from './coordination/docs'
import { registerSessionMail, type SessionMail } from './coordination/mail'
import { registerFileRoutes } from './files/api'
import { registerHostAdminRoutes } from './hub/host-routes'
import { tetherHubPorts } from './hub/ports'
import { learnProjects, registerLifecycleRoutes } from './lifecycle-api'
import type { MemoryPolicyService } from './memory-guard'
import {
  type ProjectProvider,
  ProjectRegistrationError,
  registerLocalProject,
  withActiveProject,
} from './projects'
import { sessionCapacity } from './session-capacity'
import { registerHistoryRoutes } from './sessions/api'
import type { History } from './sessions/history'
import { registerShowRoute } from './show'
import { probeHostToolVersions } from './tool-versions'
import { VERSION } from './version'
import { registerSeenRoute, type WaitingNotices } from './waiting'

export interface ServerContext {
  paths: TetherPaths
  store: Store
  events: EventBus
  projects: ProjectProvider
  /** Project-root cache shared with the lifecycle engine. */
  projectRoots: Map<string, string>
  /** st's active-project pointer file, or null to ignore it. */
  activeProjectFile?: string | null
  startedAt: number
  heartbeatMs?: number
  now?: () => number
  /** Agent-pane memory policy (pane cap, runaway job kills). */
  memoryPolicy?: MemoryPolicyService
  show?: ShowConfig
  /** The coordination documents (leases, ledger); absent: this server makes its own over the store. */
  coordDocs?: CoordinationDocs
  sessionMail?: SessionMail
  /** How an owner's answer reaches the asking session; absent: asks are pull-only. */
  asks?: AskDelivery
  /** The owner's waiting notices; Aico web reports what the owner has seen. */
  waiting?: WaitingNotices
  /** The Aico tray's asks file; absent: none is written. */
  asksFeed?: {
    write(feed: NeedsYouFeed): void
    nameOf(sessionId: string): string | null
    origin?: string | null
    covers?: (scope: AskSessionScope | null) => boolean
  }
  hub?: Hub
  /** Shared by both routers' root handlers; made here when absent. */
  rootState?: RootHandlerState
  /** The session history (`/v1/history`); absent: the routes answer 404. */
  history?: History
}

/** Which machine answers on this socket: a hub compares it on every link-up,
 * so a cloned VM or a reused alias is not mistaken for the host it knew. */
let machine: { name: string; machineId: string | null } | null = null
function machineIdentity(): { name: string; machineId: string | null } {
  if (machine) return machine
  let machineId: string | null = null
  try {
    const raw = readFileSync('/etc/machine-id', 'utf8').trim()
    if (raw) machineId = createHash('sha256').update(raw).digest('hex').slice(0, 16)
  } catch {
    machineId = null
  }
  machine = { name: hostname(), machineId }
  return machine
}

/** Fail-closed local/Fleet pin check on `~/.config/aico/release-pin.json`.
 * Absent => false (omitted on /v1/health); pinned or unreadable/malformed => true. */
function isReleasePinned(configDir: string): boolean {
  const pinPath = join(dirname(configDir), 'aico', 'release-pin.json')
  try {
    const stat = lstatSync(pinPath)
    if (!stat.isFile()) return true
    const parsed: unknown = JSON.parse(readFileSync(pinPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
    const pinned = (parsed as Record<string, unknown>).pinned
    if (typeof pinned !== 'boolean') return true
    return pinned
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return true
  }
}

/** The request path without `host` in its query, for asking that host. */
function withoutHost(path: string, query: URLSearchParams): string {
  const rest = new URLSearchParams(query)
  rest.delete('host')
  return rest.size ? `${path}?${rest}` : path
}

/** `rootCapable`: the tool can be started as a root (`POST /v1/roots`).
 * `blankSlate`: it can start a Blank Slate session. `instructions`: it can
 * take chosen instructions (`instructions` on create). `statusLine`: it draws
 * its own status line under the session. `deliveries`: it accepts queued event lines. */
function toolJson(tool: AgentTool): Record<string, unknown> {
  return {
    ...tool,
    rootCapable: isRootCreateTool(tool.slug),
    blankSlate: supportsBlankSlate(tool.slug),
    instructions: supportsInstructions(tool.slug),
    statusLine: drawsStatusLine(tool.slug),
    deliveries: isDeliveryTool(tool.slug),
  }
}

function str(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_body', { field: key })
  return value
}

function nullableStr(body: Record<string, unknown>, key: string): string | null | undefined {
  const value = body[key]
  if (value === undefined || value === null) return value as null | undefined
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_body', { field: key })
  return value
}

function bool(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new HttpError(400, 'invalid_body', { field: key })
  return value
}

function int(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new HttpError(400, 'invalid_body', { field: key })
  return value
}

const TOOL_FIELDS = new Set([
  'slug',
  'name',
  'argv',
  'command',
  'processName',
  'description',
  'color',
  'displayOrder',
  'isDefault',
  'enabled',
  'aliases',
  'contextHook',
])

/** Shared create/patch parsing. `argv` or the web app's string `command`, not both. */
function toolFields(body: Record<string, unknown>): ToolPatch & { slug?: string } {
  onlyFields(body, TOOL_FIELDS)
  if (body.argv !== undefined && body.command !== undefined) {
    throw new HttpError(400, 'invalid_body', { detail: 'send argv or command, not both' })
  }
  const patch: ToolPatch & { slug?: string } = {}
  const slug = str(body, 'slug')
  if (slug !== undefined) patch.slug = slug
  const name = str(body, 'name')
  if (name !== undefined) patch.name = name
  const command = str(body, 'command')
  if (command !== undefined) patch.argv = parseCommand(command)
  if (body.argv !== undefined) patch.argv = body.argv as string[]
  const processName = str(body, 'processName')
  if (processName !== undefined) patch.processName = processName
  const description = nullableStr(body, 'description')
  if (description !== undefined) patch.description = description
  const color = nullableStr(body, 'color')
  if (color !== undefined) patch.color = color
  const displayOrder = int(body, 'displayOrder')
  if (displayOrder !== undefined) patch.displayOrder = displayOrder
  const isDefault = bool(body, 'isDefault')
  if (isDefault !== undefined) patch.isDefault = isDefault
  const enabled = bool(body, 'enabled')
  if (enabled !== undefined) patch.enabled = enabled
  if (body.aliases !== undefined) patch.aliases = body.aliases as string[]
  const contextHook = nullableStr(body, 'contextHook')
  if (contextHook !== undefined) patch.contextHook = contextHook as ToolPatch['contextHook']
  return patch
}

function streamEvents(
  context: ServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  query: URLSearchParams,
): void {
  const { events } = context
  const sinceRaw = query.get('since')
  const since = sinceRaw === null ? null : Number(sinceRaw)
  if (since !== null && (!Number.isSafeInteger(since) || since < 0)) {
    throw new HttpError(400, 'invalid_since')
  }
  const sameBoot = query.get('bootId') === null || query.get('bootId') === events.bootId
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  })
  const write = (event: TetherEvent) => {
    if (isPeerRequest(request) && event.data.host !== undefined && event.data.host !== null) return
    response.write(`${JSON.stringify(event)}\n`)
  }
  write(events.control('hello', { apiVersion: API_VERSION, instance: context.paths.instance }))
  if (since !== null) {
    const replay = sameBoot ? events.replay(since) : null
    if (replay === null) write(events.control('gap', { since }))
    else for (const event of replay) write(event)
  }
  const unsubscribe = events.subscribe(write)
  const heartbeat = setInterval(
    () => write(events.control('heartbeat')),
    context.heartbeatMs ?? 15_000,
  )
  const stop = () => {
    clearInterval(heartbeat)
    unsubscribe()
  }
  request.once('close', stop)
  response.once('close', stop)
}

function requireHub(context: ServerContext): Hub {
  if (!context.hub) throw new HttpError(400, 'unknown_host')
  return context.hub
}

function memoryPolicyJson(service: MemoryPolicyService): Record<string, unknown> {
  return {
    policy: service.get(),
    defaults: DEFAULT_MEMORY_POLICY,
    bounds: MEMORY_POLICY_BOUNDS,
    killOrders: KILL_ORDERS,
    guard: service.status(),
  }
}

function buildRouter(context: ServerContext): Router {
  const { store, events, projects, paths } = context
  const now = context.now ?? Date.now
  const router = new Router()

  router
    // Health never touches tmux; it proves the socket, the event loop and the
    // database are responsive.
    .add('GET', '/v1/health', (_req, res) => {
      const pinned = isReleasePinned(paths.configDir)
      sendJson(res, 200, {
        status: 'ok',
        name: 'tether',
        instance: paths.instance,
        version: VERSION,
        apiVersion: API_VERSION,
        /** The installed files this Tether runs from (null from a checkout); a hub
         * compares it to its own to bring a worker up to the same build. */
        release: installedRelease(),
        ...(pinned ? { pinned: true } : {}),
        schemaVersion: store.schemaVersion(),
        uptimeMs: Math.max(0, now() - context.startedAt),
        bootId: events.bootId,
        eventSeq: events.lastSeq,
        catalog: store.counts(),
        lifecycle: lifecycleStatus(),
        host: machineIdentity(),
      })
    })
    .add('GET', '/v1/version', (_req, res) => {
      sendJson(res, 200, {
        name: 'tether',
        version: VERSION,
        apiVersion: API_VERSION,
        minApiVersion: 1,
        node: process.version,
      })
    })
    .add('GET', '/v1/projects', async (_req, res, _params, query) => {
      const host = query.get('host')
      if (host) return requireHub(context).query(res, host, withoutHost('/v1/projects', query))
      const list = await projects.list({ refresh: query.get('refresh') === '1' })
      if (query.get('placement') === '1') {
        sendJson(res, 200, {
          projects: list.projects.map(({ id }) => ({ id })),
          capacity: await sessionCapacity(),
        })
        return
      }
      learnProjects(context, list.projects)
      sendJson(res, 200, withActiveProject(list, context.activeProjectFile ?? null))
    })
    .add('POST', '/v1/projects', async (req, res) => {
      const body = await readJsonObject(req)
      onlyFields(body, ['id', 'name', 'root'])
      const id = str(body, 'id')
      const root = str(body, 'root')
      const name = nullableStr(body, 'name')
      if (!id || !root) throw new HttpError(400, 'invalid_body', { detail: 'id and root required' })
      try {
        const project = await registerLocalProject(projects, paths.localProjectsFile, {
          id,
          root,
          name,
        })
        context.projectRoots.set(project.id, project.root)
        learnProjects(context, (await projects.list()).projects)
        events.publish('projects.changed', { id: project.id, change: 'registered' })
        sendJson(res, 201, project)
      } catch (error) {
        if (error instanceof ProjectRegistrationError) throw new HttpError(error.status, error.code)
        throw error
      }
    })
    .add('POST', '/v1/tools/import', async (req, res) => {
      const body = await readJsonObject(req)
      onlyFields(body, ['tools', 'dryRun', 'updateExisting'])
      if (!Array.isArray(body.tools) || body.tools.length > 200)
        throw new HttpError(400, 'invalid_body', { field: 'tools' })
      const seeds = body.tools.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
          throw new HttpError(400, 'invalid_body', { index })
        const fields = toolFields(item as Record<string, unknown>)
        if (!fields.slug || !fields.name || fields.argv === undefined)
          throw new HttpError(400, 'invalid_body', {
            index,
            detail: 'slug, name and argv|command required',
          })
        return { ...fields, slug: fields.slug, name: fields.name, argv: fields.argv }
      })
      const dryRun = bool(body, 'dryRun') ?? false
      const result = store.importTools(
        seeds,
        {
          dryRun,
          updateExisting: bool(body, 'updateExisting') ?? false,
        },
        now(),
      )
      if (!dryRun && (result.created.length || result.updated.length))
        events.publish('tools.changed', { change: 'imported' })
      sendJson(res, 200, { applied: !dryRun, ...result })
    })
    .add('GET', '/v1/tools', async (_req, res, _params, query) => {
      const host = query.get('host')
      if (host) return requireHub(context).query(res, host, withoutHost('/v1/tools', query))
      const enabledOnly = query.get('enabled') === '1' || query.get('enabled') === 'true'
      const tools = store.listTools({ enabledOnly })
      const probe = query.get('availability') === '1'
      const versions = probe && query.get('versions') === '1'
      const probedVersions = versions
        ? new Map(
            (
              await probeHostToolVersions(tools, {
                hostname: machineIdentity().name,
                includeModels: query.get('models') === '1',
                now,
              })
            ).items.map((item) => [item.slug, item]),
          )
        : null
      sendJson(res, 200, {
        items: probe
          ? await Promise.all(
              tools.map(async (tool) => {
                const versionInfo = probedVersions?.get(tool.slug)
                return {
                  ...toolJson(tool),
                  launchable:
                    versionInfo !== undefined
                      ? versionInfo.launchable
                      : tool.enabled
                        ? await launcherAvailable(toolSpec(tool))
                        : null,
                  ...(versionInfo
                    ? {
                        installedVersion: versionInfo.installedVersion,
                        rawVersion: versionInfo.rawVersion,
                        installPath: versionInfo.installPath,
                        resolvedPath: versionInfo.resolvedPath,
                        updateConfig: versionInfo.updateConfig,
                        ...(versionInfo.discoveredModels
                          ? { discoveredModels: versionInfo.discoveredModels }
                          : {}),
                      }
                    : {}),
                }
              }),
            )
          : tools.map(toolJson),
        defaultSlug: store.defaultTool()?.slug ?? null,
      })
    })
    .add('GET', '/v1/tool-versions', async (_req, res, _params, query) => {
      const host = query.get('host')
      if (host) return requireHub(context).query(res, host, withoutHost('/v1/tool-versions', query))
      const enabledOnly = query.get('enabled') === '1' || query.get('enabled') === 'true'
      const tools = store.listTools({ enabledOnly })
      const snapshot = await probeHostToolVersions(tools, {
        hostname: machineIdentity().name,
        includeModels: query.get('models') === '1',
        now,
      })
      sendJson(res, 200, snapshot)
    })
    .add('GET', '/v1/tools/:ref', (_req, res, params) => {
      const tool = store.resolveTool(params.ref ?? '')
      if (!tool) throw new HttpError(404, 'not_found')
      sendJson(res, 200, toolJson(tool))
    })
    .add('POST', '/v1/tools', async (req, res) => {
      const fields = toolFields(await readJsonObject(req))
      if (!fields.slug || !fields.name || fields.argv === undefined) {
        throw new HttpError(400, 'invalid_body', { detail: 'slug, name and argv|command required' })
      }
      const seed: ToolSeed = {
        slug: fields.slug,
        name: fields.name,
        argv: fields.argv,
        processName: fields.processName ?? fields.argv[0] ?? '',
        description: fields.description ?? null,
        color: fields.color ?? null,
        displayOrder: fields.displayOrder ?? 0,
        isDefault: fields.isDefault ?? false,
        enabled: fields.enabled ?? true,
        aliases: fields.aliases ?? [],
        contextHook: fields.contextHook ?? null,
      }
      const tool = store.createTool(seed, now())
      events.publish('tools.changed', { slug: tool.slug, change: 'created' })
      sendJson(res, 201, toolJson(tool))
    })
    .add('PATCH', '/v1/tools/:ref', async (req, res, params) => {
      const fields = toolFields(await readJsonObject(req))
      if (fields.slug !== undefined) throw new HttpError(400, 'slug_immutable')
      const tool = store.updateTool(params.ref ?? '', fields, now())
      if (!tool) throw new HttpError(404, 'not_found')
      events.publish('tools.changed', { slug: tool.slug, change: 'updated' })
      sendJson(res, 200, toolJson(tool))
    })
    .add('DELETE', '/v1/tools/:ref', (_req, res, params) => {
      const result = store.deleteTool(params.ref ?? '')
      if (result === 'absent') throw new HttpError(404, 'not_found')
      if (result !== 'deleted') throw new HttpError(409, result)
      events.publish('tools.changed', { ref: params.ref, change: 'deleted' })
      sendJson(res, 200, { deleted: true })
    })
    .add('GET', '/v1/memory-policy', (_req, res) => {
      const service = context.memoryPolicy
      if (!service) throw new HttpError(404, 'not_found')
      sendJson(res, 200, memoryPolicyJson(service))
    })
    .add('PUT', '/v1/memory-policy', async (req, res) => {
      const service = context.memoryPolicy
      if (!service) throw new HttpError(404, 'not_found')
      try {
        await service.update(await readJsonObject(req), now())
      } catch (error) {
        if (error instanceof MemoryPolicyError)
          throw new HttpError(400, 'invalid_body', { field: error.field, detail: error.message })
        throw error
      }
      events.publish('memory-policy.changed', {})
      sendJson(res, 200, memoryPolicyJson(service))
    })
    .add('GET', '/v1/events', (req, res, _params, query) => {
      streamEvents(context, req, res, query)
    })
    .add('GET', '/v1/hosts', (req, res, _params, query) => {
      const fingerprints = !isPeerRequest(req) && query.get('machineFingerprints') === '1'
      const local = machineIdentity()
      sendJson(res, 200, {
        hostname: local.name,
        ...(fingerprints && { machineFingerprint: machineFingerprint(local.machineId) }),
        items: context.hub?.hosts(fingerprints) ?? [],
      })
    })
    .add('POST', '/v1/hosts/:name/trust', (_req, res, params) => {
      requireHub(context).trust(params.name ?? '')
      sendJson(res, 200, { trusted: true })
    })

  let hostAdmin: HostAdmin | null = null
  registerHostAdminRoutes(router, () => {
    const hub = requireHub(context)
    hostAdmin ??= new HostAdmin({
      hub,
      env: process.env,
      tools: tetherHubPorts.tools,
    })
    return hostAdmin
  })
  if (context.history) registerHistoryRoutes(router, context.history)
  const show = context.show ?? resolveShowConfig({})
  registerShowRoute(router, events, context.store, show, context.hub)
  const onAskWait = registerAskRoutes(router, {
    db: context.store.db,
    events,
    show,
    delivery: context.asks,
    hub: context.hub,
    feed: context.asksFeed,
    scopeOf: (id) => {
      const session = getWidget(id)
      if (!session) return null
      const scope = getSessionScope(id)
      return {
        ownerEmail: scope?.ownerEmail ?? null,
        visibility: scope?.visibility ?? 'owner',
        projectId: session.projectId,
      }
    },
    now: context.now,
  })
  const coordDocs = context.coordDocs ?? new CoordinationDocs(context.store.db, context.now)
  registerLifecycleRoutes(router, context, onAskWait, () => coordDocs.get('_coord').version)
  registerCoordinationRoutes(router, coordDocs)
  if (context.sessionMail) registerSessionMail(router, context.sessionMail)
  if (context.waiting) registerSeenRoute(router, context.waiting, context.now)
  registerFileRoutes(router, (id) => {
    const row = getWidget(id)
    return row ? row.projectRoot : undefined
  })

  return router
}

/** Routes of the retired desktop GUI client. An old client that still calls
 * them gets one plain answer instead of a 404 it would retry on. */
const RETIRED_DESKTOP_ROUTES = /^\/v1\/gui(?:\/|$)/

export function createTetherServer(context: ServerContext): Server {
  // One root-handler state for both routers: a peer's create and the hub's
  // own for the same request serialize together.
  const shared = { ...context, rootState: context.rootState ?? createRootHandlerState() }
  const router = buildRouter(shared)
  // All peer lists and per-object requests stop here, including roots, runs and asks.
  const localRouter = context.hub ? buildRouter({ ...shared, hub: undefined }) : router
  return createServer((request, response) => {
    if (RETIRED_DESKTOP_ROUTES.test(request.url?.split('?')[0] ?? '')) {
      sendError(response, new HttpError(410, 'windows_retired'))
      return
    }
    // A session, root, wake or run a remote host owns goes there verbatim.
    const peer = isPeerRequest(request)
    if (!peer && context.hub?.forward(request, response)) return
    const destination = peer ? localRouter : router
    destination.dispatch(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      if (error instanceof HttpError) sendError(response, error)
      else if (error instanceof ToolValidationError)
        sendError(response, new HttpError(400, error.code))
      else {
        console.error('[tether] request failed:', error)
        sendError(response, new HttpError(500, 'internal_error'))
      }
    })
  })
}

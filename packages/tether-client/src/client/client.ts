// Aico's client for Tether, the per-user session daemon that owns every tmux
// session, tmux server and agent launch (docs/api-v1.md). The web server uses
// it. Everything here speaks HTTP/1.1 over Tether's private 0600 Unix socket;
// nothing is network-exposed.
//
// Tether being down is "control unavailable", never "session gone": tmux
// servers and panes keep running while the daemon restarts.

import { request } from 'node:http'
import { join } from 'node:path'
import {
  type AgentRunPush,
  type AttachAnswer,
  type ChildAgent,
  EXPECTED_TETHER_API_VERSION,
  type HistoryDetail,
  type HistoryEventPage,
  type HistorySearchPage,
  type HistorySession,
  type HostInfo,
  parseAttachAnswer,
  type ResizeClaimAnswer,
  type SessionDescriptor,
  type SizeHolder,
  splitNdjson,
  TetherError,
  type TetherEvent,
  type TetherProject,
  type TetherTool,
  TetherUnavailable,
  type TetherVersion,
  type ViewerLabel,
  type Wake,
  type WakeList,
} from './contracts'

const DEFAULT_TIMEOUT_MS = 5_000
/** Tether sends a heartbeat every 15 s; three missed ones mean a half-open stream. */
const STREAM_IDLE_MS = 45_000
const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 10_000

/** This user's own `$XDG_RUNTIME_DIR/tether/<TETHER_INSTANCE|default>/control.sock`. */
function ownTetherSocketPath(env: NodeJS.ProcessEnv, uid: number | undefined): string {
  const runtime = env.XDG_RUNTIME_DIR || (uid === undefined ? '/tmp' : `/run/user/${uid}`)
  const instance = env.TETHER_INSTANCE || 'default'
  return join(runtime, 'tether', instance, 'control.sock')
}

/** This user's `tether@default`, the one instance agent shares are accepted from. */
export function defaultTetherSocketPath(env: NodeJS.ProcessEnv, uid: number | undefined): string {
  return ownTetherSocketPath({ ...env, TETHER_INSTANCE: 'default' }, uid)
}

/** The active instance, the one new sessions go to: `TETHER_SOCKET`, else this user's own. */
export function tetherSocketPath(env: NodeJS.ProcessEnv, uid: number | undefined): string {
  return env.TETHER_SOCKET || ownTetherSocketPath(env, uid)
}

interface RequestOptions {
  timeoutMs?: number
  /** Accept these non-2xx statuses as answers instead of throwing. */
  accept?: number[]
  /** Abort the request (the connection closes, and Tether stops work for it). */
  signal?: AbortSignal
}

export class TetherClient {
  constructor(
    readonly socketPath: string,
    private readonly defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** One JSON exchange. Throws TetherError for a non-2xx answer and
   * TetherUnavailable when the socket or the exchange failed. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: T }> {
    try {
      return await this.exchange<T>(method, path, body, options)
    } catch (error) {
      if (error instanceof TetherError && error.status === 400 && error.code === 'invalid_body')
        throw await this.explainRejection(error)
      throw error
    }
  }

  /** A body Tether rejects may carry fields only a newer daemon knows: when the daemon is
   * older than this release, say so (and log it) instead of a bare invalid_body. */
  private async explainRejection(error: TetherError): Promise<TetherError> {
    let api: number
    try {
      api = (await this.exchange<TetherVersion>('GET', '/v1/version')).body.apiVersion
    } catch {
      return error
    }
    if (!(api < EXPECTED_TETHER_API_VERSION)) return error
    const reason = `Tether daemon is older than this release (API ${api} < ${EXPECTED_TETHER_API_VERSION})`
    console.error(`[tether-client] ${reason}; restart it: aico deploy aico --worker tether@default`)
    return new TetherError(error.status, error.code, { ...error.body, reason })
  }

  private exchange<T>(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: T }> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = request(
        {
          socketPath: this.socketPath,
          method,
          path,
          timeout: timeoutMs,
          signal: options.signal,
          headers: payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {},
        },
        (res) => {
          const parts: Buffer[] = []
          res.on('data', (chunk: Buffer) => parts.push(chunk))
          res.on('error', (error) => reject(new TetherUnavailable(error.message)))
          res.on('end', () => {
            const status = res.statusCode ?? 0
            let parsed: unknown = null
            try {
              const text = Buffer.concat(parts).toString('utf8')
              parsed = text ? JSON.parse(text) : null
            } catch {
              reject(new TetherUnavailable(`Tether answered ${status} with a non-JSON body`))
              return
            }
            if ((status >= 200 && status < 300) || options.accept?.includes(status)) {
              resolve({ status, body: parsed as T })
              return
            }
            const record =
              parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
            const code = typeof record.error === 'string' ? record.error : `http_${status}`
            reject(new TetherError(status, code, record))
          })
        },
      )
      req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)))
      req.on('error', (error) => reject(new TetherUnavailable(error.message)))
      if (payload) req.write(payload)
      req.end()
    })
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    return (await this.request<T>(method, path, body, options)).body
  }

  version(): Promise<TetherVersion> {
    return this.json('GET', '/v1/version')
  }

  async listSessions(
    options?: { localProject: string } | { display: true },
  ): Promise<SessionDescriptor[]> {
    const query = !options
      ? ''
      : 'localProject' in options
        ? '?local=1&project=' + encodeURIComponent(options.localProject)
        : '?display=1'
    return (await this.json<{ items: SessionDescriptor[] }>('GET', '/v1/sessions' + query)).items
  }

  async childAgents(): Promise<ChildAgent[]> {
    return (await this.json<{ items: ChildAgent[] }>('GET', '/v1/children')).items
  }

  /** Live-verified descriptor (`409 identity_changed` if it moved meanwhile). */
  getSession(id: string): Promise<SessionDescriptor> {
    return this.json('GET', `/v1/sessions/${encodeURIComponent(id)}`)
  }

  rename(id: string, generation: string, name: string | null): Promise<SessionDescriptor> {
    return this.json('PATCH', `/v1/sessions/${encodeURIComponent(id)}`, { generation, name })
  }

  /** End the session. Its wakes go with it unless `keepWakes`: then they
   * outlive it and relaunch its conversation at their time. */
  end(
    id: string,
    generation: string,
    options: { keepWakes?: boolean } = {},
  ): Promise<{ status: 'ended'; keptWakes?: number }> {
    return this.json(
      'POST',
      `/v1/sessions/${encodeURIComponent(id)}/end`,
      options.keepWakes ? { generation, keepWakes: true } : { generation },
      { timeoutMs: 30_000 },
    )
  }

  /** Recent sessions of Claude Code, Codex and Pi (docs/api-v1.md "Session history"). */
  async history(
    options: { limit?: number; tool?: string; project?: string; session?: string } = {},
  ): Promise<{ items: HistorySession[] }> {
    const query = new URLSearchParams()
    if (options.limit) query.set('limit', String(options.limit))
    if (options.tool) query.set('tool', options.tool)
    if (options.project) query.set('project', options.project)
    if (options.session) query.set('session', options.session)
    return this.json('GET', `/v1/history${query.size ? `?${query}` : ''}`)
  }

  /** Text search through past Claude Code, Codex and Pi sessions, newest first. */
  historySearch(
    text: string,
    options: {
      limit?: number
      tool?: string
      project?: string
      session?: string
      messages?: boolean
      cursor?: string
      skip?: number
      hits?: number
      signal?: AbortSignal
    } = {},
  ): Promise<HistorySearchPage> {
    const query = new URLSearchParams({ q: text })
    if (options.limit) query.set('limit', String(options.limit))
    if (options.tool) query.set('tool', options.tool)
    if (options.project) query.set('project', options.project)
    if (options.session !== undefined) query.set('session', options.session)
    if (options.cursor) query.set('cursor', options.cursor)
    if (options.skip) query.set('skip', String(options.skip))
    if (options.hits) query.set('hits', String(options.hits))
    // A separate path fails closed on an older daemon that would ignore a session filter.
    const path =
      options.messages || options.session !== undefined
        ? '/v1/history/search/messages'
        : '/v1/history/search'
    return this.json('GET', `${path}?${query}`, undefined, {
      timeoutMs: 60_000,
      signal: options.signal,
    })
  }

  /** The Aico agent's run, pushed at its start and end; `kept` is false in a skipped folder. */
  pushAgentRun(runId: string, run: AgentRunPush): Promise<{ kept: boolean }> {
    return this.json('PUT', `/v1/history/aico-agent/${encodeURIComponent(runId)}`, run, {
      timeoutMs: 3000,
    })
  }

  historySession(id: string): Promise<HistoryDetail> {
    return this.json('GET', `/v1/history/${encodeURIComponent(id)}`)
  }

  historyEvents(
    id: string,
    options: { limit?: number; before?: number; from?: number; full?: 1 } = {},
  ): Promise<HistoryEventPage> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) query.set(key, String(value))
    }
    return this.json(
      'GET',
      `/v1/history/${encodeURIComponent(id)}/events${query.size ? `?${query}` : ''}`,
    )
  }

  /** Every wake, kept ones included, with Tether's wake policy. */
  wakes(): Promise<WakeList> {
    return this.json('GET', '/v1/wakes')
  }

  /** One session's wakes, with the policy (the menus' quick choices). */
  sessionWakes(id: string): Promise<WakeList> {
    return this.json('GET', `/v1/sessions/${encodeURIComponent(id)}/wakes`)
  }

  addWake(
    id: string,
    input: { dueAt: number; note: string; createdBy?: 'agent' | 'owner' },
  ): Promise<Wake> {
    return this.json('POST', `/v1/sessions/${encodeURIComponent(id)}/wakes`, input)
  }

  cancelWake(wakeId: string): Promise<{ deleted: true }> {
    return this.json('DELETE', `/v1/wakes/${encodeURIComponent(wakeId)}`)
  }

  loadTui(id: string, generation: string, tool: string): Promise<SessionDescriptor> {
    return this.json(
      'POST',
      `/v1/sessions/${encodeURIComponent(id)}/load-tui`,
      { generation, tool },
      { timeoutMs: 60_000 },
    )
  }

  /** The coordination documents' names (project ids and the `_` registry), API 28. */
  /** Whether an ended session is expected back: a kept check-in relaunches it. */
  async sessionComesBack(id: string): Promise<boolean> {
    const answer = await this.json<{ comesBack: boolean }>(
      'GET',
      `/v1/sessions/${encodeURIComponent(id)}/comes-back`,
    )
    return answer.comesBack
  }

  async coordinationDocs(): Promise<string[]> {
    const answer = await this.json<{ items: Array<{ name: string }> }>(
      'GET',
      '/v1/coordination/docs',
    )
    return answer.items.map((item) => item.name)
  }

  /** One coordination document (leases of a project, or `_coord`); `{}` when unwritten. */
  async coordinationDoc(name: string): Promise<Record<string, unknown>> {
    const answer = await this.json<{ doc: Record<string, unknown> }>(
      'GET',
      `/v1/coordination/docs/${encodeURIComponent(name)}`,
    )
    return answer.doc ?? {}
  }

  /** The owner has these sessions open now: Tether's waiting notice treats them as seen. */
  async markSeen(ids: readonly string[]): Promise<void> {
    try {
      await this.json('POST', '/v1/sessions/seen', { ids })
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }

  attach(id: string): Promise<AttachAnswer> {
    return this.json('GET', `/v1/sessions/${encodeURIComponent(id)}/attach`, undefined, {
      timeoutMs: 30_000,
    }).then(parseAttachAnswer)
  }

  /** What a viewer sent to an agent session, or was typing when it lost the
   * session. Tether keeps it until the agent's record shows it arriving. */
  recordInput(
    id: string,
    input: { text: string; state: 'sent' | 'typed'; approx?: true },
  ): Promise<unknown> {
    return this.json('POST', `/v1/sessions/${encodeURIComponent(id)}/pending-input`, input)
  }

  /** Claim the shared window size for this attached tmux client. `viewer`
   * names the claimer for the other views ("Viewing on …"). */
  resizeClaim(
    id: string,
    generation: string,
    clientPid: number,
    cols: number,
    rows: number,
    viewer?: ViewerLabel,
  ): Promise<ResizeClaimAnswer> {
    return this.json('POST', `/v1/sessions/${encodeURIComponent(id)}/resize-claim`, {
      generation,
      clientPid,
      cols,
      rows,
      ...(viewer ? { viewer } : {}),
    })
  }

  /** Who holds the session's shared window size; null when unknown. */
  resizeHolder(id: string): Promise<{ generation: string; holder: SizeHolder | null }> {
    return this.json('GET', `/v1/sessions/${encodeURIComponent(id)}/resize-claim`)
  }

  /** The enabled tools, of this computer or of a remote `host`. */
  async tools(host?: string): Promise<{ items: TetherTool[]; defaultSlug: string | null }> {
    const query = new URLSearchParams({ enabled: '1', ...(host ? { host } : {}) })
    return this.json('GET', `/v1/tools?${query}`)
  }

  /** The projects of this computer or of a remote `host`. */
  async projects(refresh = false, host?: string): Promise<TetherProject[]> {
    const query = new URLSearchParams({
      ...(refresh ? { refresh: '1' } : {}),
      ...(host ? { host } : {}),
    })
    const body = await this.json<{ projects: TetherProject[] }>(
      'GET',
      query.size ? `/v1/projects?${query}` : '/v1/projects',
    )
    return body.projects
  }

  /** The remote hosts the hub federates; empty from a Tether without hosts. */
  async hosts(): Promise<HostInfo[]> {
    return (await this.hostRoster()).items
  }

  /** The local Tether's hostname and its remote session hosts. */
  async hostRoster(
    options: { machineFingerprints?: boolean } = {},
  ): Promise<{ hostname?: string; machineFingerprint?: string; items: HostInfo[] }> {
    try {
      return await this.json(
        'GET',
        options.machineFingerprints ? '/v1/hosts?machineFingerprints=1' : '/v1/hosts',
      )
    } catch (error) {
      if (error instanceof TetherError && error.status === 404) return { items: [] }
      throw error
    }
  }

  /** Open one long-lived NDJSON stream. Resolves when it ends; rejects with
   * TetherUnavailable or TetherError when it cannot be opened. */
  stream(
    path: string,
    headers: Record<string, string>,
    onLine: (line: unknown) => void,
    signal: AbortSignal,
    idleMs = STREAM_IDLE_MS,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let idle: NodeJS.Timeout | undefined
      const req = request({ socketPath: this.socketPath, method: 'GET', path, headers, signal })
      const arm = () => {
        clearTimeout(idle)
        idle = setTimeout(() => req.destroy(new Error('stream idle')), idleMs)
      }
      const finish = (error?: Error) => {
        clearTimeout(idle)
        if (error && !signal.aborted) reject(new TetherUnavailable(error.message))
        else resolve()
      }
      req.on('response', (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume()
          clearTimeout(idle)
          reject(new TetherError(res.statusCode ?? 0, `http_${res.statusCode}`, {}))
          return
        }
        arm()
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          arm()
          const { lines, rest } = splitNdjson(buffer + chunk)
          buffer = rest
          for (const line of lines) {
            let parsed: unknown
            try {
              parsed = JSON.parse(line)
            } catch {
              continue // a malformed frame is skipped, never fatal
            }
            onLine(parsed)
          }
        })
        res.on('end', () => finish())
        res.on('error', (error) => finish(error))
      })
      req.on('error', (error) => finish(error))
      req.end()
    })
  }
}

const isMissing = (error: unknown): error is TetherError =>
  error instanceof TetherError && error.status === 404

/** Capped exponential reconnect delay. */
export function reconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt))
}

export interface EventCursor {
  bootId: string | null
  seq: number
}

/**
 * Pure event-stream bookkeeping. `resync` means the caller must re-list
 * sessions: on first connect, on a `gap`, and after a daemon restart. Events
 * already applied (seq at or below the cursor) are dropped.
 */
export function applyStreamEvent(
  cursor: EventCursor,
  event: TetherEvent,
): { cursor: EventCursor; deliver: boolean; resync: boolean } {
  if (event.type === 'hello') {
    const restarted = cursor.bootId !== null && cursor.bootId !== event.bootId
    return {
      cursor:
        restarted || cursor.bootId === null ? { bootId: event.bootId, seq: event.seq } : cursor,
      deliver: false,
      resync: cursor.bootId === null || restarted,
    }
  }
  if (event.type === 'gap') {
    return { cursor: { bootId: event.bootId, seq: event.seq }, deliver: false, resync: true }
  }
  if (event.type === 'heartbeat') return { cursor, deliver: false, resync: false }
  if (event.bootId !== cursor.bootId) {
    return { cursor: { bootId: event.bootId, seq: event.seq }, deliver: true, resync: true }
  }
  if (event.seq <= cursor.seq) return { cursor, deliver: false, resync: false }
  return { cursor: { bootId: cursor.bootId, seq: event.seq }, deliver: true, resync: false }
}

export function eventStreamPath(cursor: EventCursor): string {
  if (cursor.bootId === null) return '/v1/events'
  const params = new URLSearchParams({ since: String(cursor.seq), bootId: cursor.bootId })
  return `/v1/events?${params}`
}

function isTetherEvent(value: unknown): value is TetherEvent {
  const event = value as TetherEvent | null
  return (
    !!event &&
    typeof event.type === 'string' &&
    typeof event.bootId === 'string' &&
    typeof event.seq === 'number'
  )
}

export interface EventSubscriber {
  /** The stream (re)connected. */
  onConnected?(): void
  /** The stream dropped; Tether control is unavailable until it returns. */
  onDisconnected?(error: unknown): void
  /** Re-list everything: first connect, gap, or daemon restart. */
  onResync(): void
  onEvent(event: TetherEvent): void
}

/** Follow `GET /v1/events` for the life of the app, reconnecting with backoff
 * and resuming from the last seq, re-listing on any gap. */
export function followEvents(client: TetherClient, subscriber: EventSubscriber): () => void {
  const controller = new AbortController()
  let cursor: EventCursor = { bootId: null, seq: 0 }
  void (async () => {
    let attempt = 0
    while (!controller.signal.aborted) {
      let connected = false
      try {
        await client.stream(
          eventStreamPath(cursor),
          {},
          (line) => {
            if (!isTetherEvent(line)) return
            if (!connected) {
              connected = true
              attempt = 0
              subscriber.onConnected?.()
            }
            const step = applyStreamEvent(cursor, line)
            cursor = step.cursor
            if (step.resync) subscriber.onResync()
            if (step.deliver) subscriber.onEvent(line)
          },
          controller.signal,
        )
        if (controller.signal.aborted) return // stopped on purpose (quit)
        if (connected) subscriber.onDisconnected?.(new Error('event stream ended'))
      } catch (error) {
        if (controller.signal.aborted) return
        subscriber.onDisconnected?.(error)
      }
      await new Promise((resolve) => setTimeout(resolve, reconnectDelay(attempt++)))
    }
  })()
  return () => controller.abort()
}

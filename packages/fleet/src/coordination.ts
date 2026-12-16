// Session messages travel on the existing peer sync channel. They never grant
// a worker a control channel or access to either host's coordination documents.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { HttpError, readJsonObject, sendJson } from '@aico/shared/http'
import { MAX_FRAME_BYTES } from './frames'
import { hostedWorkerProjects, isHostedWorker } from './logins-scope'
import { peerRequest } from './peer-http'
import type { FleetSettings } from './settings'
import type { FleetRole } from './trust'

export const COORDINATION_PATH = '/sync/coordination'
export const COORDINATION_ACCESS = '/sync/coordination-access'
export type CoordinationHandler = (peer: string, body: unknown) => Promise<unknown>

const widget = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}$/.test(id)

export async function checkProject(
  settings: FleetSettings,
  env: NodeJS.ProcessEnv,
  peer: string,
  role: FleetRole,
  body: unknown,
  incoming: boolean,
): Promise<void> {
  const { project, action, from, to } = (body ?? {}) as Record<string, unknown>
  if (typeof project !== 'string' || !project.trim() || project.trim() !== project)
    throw new HttpError(400, 'invalid_project')
  if (!widget(from) || !widget(to)) throw new HttpError(400, 'invalid_target')
  if (action !== 'send' && action !== 'ack' && action !== 'close')
    throw new HttpError(400, 'invalid_action')
  const hosted = isHostedWorker(peer, role)
  if (hosted) {
    const allowed = hostedWorkerProjects(peer, env)
    if (allowed !== 'all' && !allowed.includes(project))
      throw new HttpError(403, 'coordination_forbidden')
  }
  const checkTarget = incoming && action === 'send'
  if (role === 'collaborator' || (hosted && checkTarget)) {
    // Independent hubs use project sync grants. A new incoming request must
    // also respect the sender's visibility of the specific target session.
    const query = new URLSearchParams({ project })
    if (checkTarget) query.set('target', to)
    const access = await peerRequest(
      settings.syncSocket,
      'GET',
      COORDINATION_ACCESS + '?' + query,
      undefined,
      settings.deadMs,
      { fleetPeer: peer, maxResponseBytes: MAX_FRAME_BYTES },
    ).catch(() => null)
    if (access?.status !== 200 || (access.body as { allowed?: unknown } | null)?.allowed !== true)
      throw new HttpError(403, 'coordination_forbidden')
  }
}

/** Only the authenticated connection supplies the peer. No HTTP headers,
 * arbitrary paths, exception details or permission metadata cross this boundary. */
export async function receiveCoordination(
  req: IncomingMessage,
  res: ServerResponse,
  receive: (body: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
    const result = await receive(await readJsonObject(req))
    sendJson(res, 200, { result })
  } catch (err) {
    const failure = err instanceof HttpError ? err : new HttpError(503, 'coordination_unavailable')
    sendJson(res, failure.status, { failure: failure.code })
  }
}

export async function sendCoordination(settings: FleetSettings, peer: string, body: unknown) {
  const answer = await peerRequest(
    join(settings.peerRoot, peer, 'sync.sock'),
    'POST',
    COORDINATION_PATH,
    body,
    settings.deadMs,
    { maxResponseBytes: MAX_FRAME_BYTES },
  ).catch(() => null)
  const value = answer?.body as { result?: unknown; failure?: unknown } | null
  if (answer?.status === 200 && value?.result !== undefined) return value.result
  if (
    answer &&
    answer.status >= 400 &&
    answer.status < 600 &&
    typeof value?.failure === 'string' &&
    /^[a-z][a-z0-9_]*$/.test(value.failure)
  )
    throw new HttpError(answer.status, value.failure)
  if (answer?.status === 404) throw new HttpError(404, 'coordination_unsupported')
  throw new HttpError(503, 'coordination_unavailable')
}

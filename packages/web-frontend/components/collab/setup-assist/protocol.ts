import { apiFetch } from '@/lib/api-fetch'

export const setupSteps = {
  mac: 'Mac readiness',
  kit: 'Setup kit',
  lima: 'Lima',
  vm: 'Ubuntu VM',
  aico: 'Aico',
  tether: 'Tether',
  tools: 'Team tools',
  github: 'GitHub access',
  project: 'Project checkout',
  preview: 'Project preview',
  sync: 'Project sync',
  agent: 'Coding agent',
} as const

export const setupStates = {
  working: 'In progress',
  passed: 'Passed',
  blocked: 'Blocked',
  failed: 'Failed',
} as const

export const REPORT_DETAIL_LIMIT = 500
export const REPLY_DETAIL_LIMIT = 1500

export type Step = keyof typeof setupSteps
export type StepState = keyof typeof setupStates
export type Report = {
  id: string
  step: Step
  state: StepState
  detail?: string
}

export type SetupEvent =
  | (Report & { detail: string; at: number })
  | {
      id: string
      step: 'support'
      state: 'reply'
      detail: string
      at: number
      helperSavedAt?: number
      helperReturnedAt?: number
    }

export type SetupThread = {
  id: string
  project: string
  name: string
  mine: boolean
  closed: boolean
  updatedAt: number
  wake: 'idle' | 'pending' | 'sent' | 'failed'
  supportReceipt?: 'listener' | 'started' | 'queued'
  events: SetupEvent[]
  pageChecking?: boolean
  helper?: { connected: boolean; lastSeenAt?: number; receipts?: boolean }
}

export type SetupProject = {
  id: string
  name: string
  assisted: boolean
  kit?: { url: string; sha256: string }
  connect?: { url: string; sha256: string }
}

export type SetupOverview = {
  viewer: string
  owner: boolean
  projects: SetupProject[]
  threads: SetupThread[]
}

const endpoint = '/api/setup-assist'

export function setupAssistHref(project = '', invite = '') {
  const params = new URLSearchParams()
  if (project) params.set('project', project)
  if (invite) params.set('invite', invite)
  return params.size ? `/setup-assist?${params}` : '/setup-assist'
}

export function fetchSetupAssist(
  project: string,
  signal: AbortSignal,
  id?: string,
) {
  const params = new URLSearchParams()
  if (project) params.set('project', project)
  if (id) params.set('id', id)
  else if (project) params.set('page', '1')
  const url = params.size ? `${endpoint}?${params}` : endpoint
  return apiFetch<SetupOverview>(
    url,
    { signal, cache: 'no-store' },
    'Couldn’t load setup assistance.',
  )
}

function connectPath(project: string) {
  return `${endpoint}/kit?project=${encodeURIComponent(project)}&download=connect`
}

export function connectChecksum(
  overview: SetupOverview | undefined,
  viewer: string,
  project: string,
  threadId: string,
) {
  if (
    overview?.viewer !== viewer ||
    !overview.threads.some(
      (t) => t.id === threadId && t.project === project && t.mine && !t.closed,
    )
  )
    return
  const grant = overview.projects.find((p) => p.id === project)?.connect
  if (
    grant?.url === connectPath(project) &&
    typeof grant.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(grant.sha256)
  )
    return grant.sha256
}

// Never fetch a URL supplied by the popup. The invitation and its owner can
// change while downloading, so recheck both before releasing the bytes.
export async function fetchConnectPackage(
  viewer: string,
  project: string,
  threadId: string,
  sha256: string,
  signal: AbortSignal,
) {
  const response = await fetch(connectPath(project), {
    signal,
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
  })
  if (
    !response.ok ||
    response.redirected ||
    response.headers.get('Content-Type') !== 'application/zip'
  )
    return
  const bytes = await response.arrayBuffer()
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('')
  if (digest !== sha256) return
  const fresh = await fetchSetupAssist(project, signal)
  if (connectChecksum(fresh, viewer, project, threadId) === sha256) return bytes
}

export type SetupAction =
  | { action: 'start'; project: string }
  | {
      action: 'helper'
      project: string
      id: string
      savedReplyIds?: string[]
      returnedReplyIds?: string[]
    }
  | { action: 'report'; id: string; report: Report }
  | { action: 'reply'; id: string; detail: string }
  | { action: 'close' | 'retry'; id: string }

export async function changeSetupThread(
  action: SetupAction,
  viewer: string,
  signal?: AbortSignal,
) {
  const result = await apiFetch<{ thread: SetupThread }>(
    endpoint,
    {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...action, viewer }),
    },
    'Couldn’t save the setup update.',
  )
  return result.thread
}

export function loopbackOrigin(hash: string) {
  const port = Number(/^#port=(\d{1,5})$/.exec(hash)?.[1])
  return port > 0 && port <= 65535
    ? new URL(`http://127.0.0.1:${port}`).origin
    : null
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isStep(value: unknown): value is Step {
  return typeof value === 'string' && Object.hasOwn(setupSteps, value)
}

function isStepState(value: unknown): value is StepState {
  return typeof value === 'string' && Object.hasOwn(setupStates, value)
}

const reportId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/

export async function exchangeConnector(
  viewer: string,
  project: string,
  id: string,
  request: Record<string, unknown>,
  signal: AbortSignal,
) {
  return apiFetch<{ offer?: string; sealed?: string }>(
    endpoint + '/connector',
    {
      method: 'POST',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewer, project, id, request }),
    },
  )
}

/** A fresh helper sends a null thread ID until it has saved the first update. */
export function readHelperMessage(data: unknown, project: string) {
  if (!record(data) || data.project !== project) return
  if (data.type === 'aico-setup-unavailable') return 'unavailable'
  if (data.type !== 'aico-setup-report') return
  const threadId = data.threadId
  if (threadId === undefined) return 'outdated'
  if (
    threadId !== null &&
    (typeof threadId !== 'string' || !reportId.test(threadId))
  )
    return
  const { popupId, savedReplyIds, returnedReplyIds, connectRequest, report } =
    data
  if (
    popupId !== undefined &&
    (typeof popupId !== 'string' || !reportId.test(popupId))
  )
    return
  const validReplyIds = (ids: unknown): ids is string[] | undefined =>
    ids === undefined ||
    (Array.isArray(ids) &&
      ids.every((id) => typeof id === 'string' && reportId.test(id)))
  if (!validReplyIds(savedReplyIds) || !validReplyIds(returnedReplyIds)) return
  if (
    connectRequest !== undefined &&
    (typeof connectRequest !== 'string' || !reportId.test(connectRequest))
  )
    return
  const raw = data.connector
  const connector =
    record(raw) &&
    typeof raw.id === 'string' &&
    reportId.test(raw.id) &&
    record(raw.request) &&
    (raw.request.stage === 'inspect' || raw.request.stage === 'claim')
      ? { id: raw.id, request: raw.request }
      : undefined
  const pulse = {
    threadId,
    popupId,
    savedReplyIds,
    returnedReplyIds,
    connectRequest,
    connector,
  }
  if (report === null) return { ...pulse, report }
  if (threadId === null || !record(report)) return
  const { id, step, state, detail } = report
  if (
    typeof id !== 'string' ||
    !reportId.test(id) ||
    !isStep(step) ||
    !isStepState(state) ||
    (detail !== undefined &&
      (typeof detail !== 'string' || detail.length > REPORT_DETAIL_LIMIT))
  )
    return
  return { ...pulse, report: { id, step, state, detail } }
}

import { createHash, createPublicKey, type KeyObject, randomBytes, sign } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { FirstLaunchView, TeamThread } from '@aico/shared/team-threads'
import { candidate, decision, delivery, readPrivate, statement } from './first-launch-record'
import { objectBody, type RequestContext, type Router } from './http'
import { allowsProjectDecision } from './project-delegation'
import { recordIdentity } from './project-record-config'
import { HttpError } from './tether'

type Options = {
  dataDir: string
  publicHost: string | null
  hostName: string
  identity?: KeyObject
}
type Member = { me: string; roomId: string; canSend: boolean; thread?: TeamThread }
type Resolve = (email: string, threadId: string) => Member

const project = 'seeyousunday'
const path = '/api/projects/:id/team/threads/:thread/first-launch'
const cookie = '__Host-aico-first-launch'
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const hash = /^[a-f0-9]{64}$/

const denied = () => new HttpError(403, 'Open this request in your signed-in Aico browser.')
const stale = () => new HttpError(409, 'This launch decision is unavailable. Reopen the thread.')

// The opening post is signed. Replies, answers and the mutable Team request
// list change the discussion version, but never grant or withdraw launch rights.
export function matchesLaunchThread(
  thread: TeamThread | undefined,
  id: string,
  version: string,
): thread is TeamThread {
  if (
    !thread ||
    thread.id !== id ||
    thread.root.id !== id ||
    thread.settled ||
    thread.conflict ||
    thread.revisions?.length
  )
    return false
  const { root } = thread
  return (
    digest([
      'aico:first-launch:root:v1',
      root.id,
      root.author,
      root.agent ?? null,
      root.agentRole ?? null,
      root.at,
      root.text,
    ]) === version
  )
}

// A signed approval is not evidence of a successful switch. Expose only a
// coarse state from the private checkpoint for this exact decision and executor.
function deliveryStatus(
  folder: string,
  signed: NonNullable<ReturnType<typeof decision>>,
): FirstLaunchView['delivery'] {
  try {
    const relay = readPrivate(join(folder, 'relay.json'))
    const path = join(folder, 'relay-status.json')
    if (
      relay.candidateId !== signed.actual.candidateId ||
      typeof relay.deliveryRevision !== 'string' ||
      !/^[0-9a-f]{40}$/.test(relay.deliveryRevision) ||
      Object.keys(relay).length !== 2
    )
      return 'attention'
    if (!existsSync(path)) return 'pending'
    const { candidateId, decisionId, deliveryRevision, phase, runs } = readPrivate(path)
    if (
      candidateId !== signed.actual.candidateId ||
      decisionId !== signed.actual.decisionId ||
      deliveryRevision !== relay.deliveryRevision ||
      !runs ||
      typeof runs !== 'object' ||
      Array.isArray(runs) ||
      typeof phase !== 'string'
    )
      return 'attention'
    const steps = ['preflight', 'launch', 'rollback']
    const ids = Object.values(runs)
    if (
      ids.length > steps.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id, i) => !Number.isSafeInteger(id) || id <= 0 || !Object.hasOwn(runs, steps[i]))
    )
      return 'attention'
    if (phase === 'launched' && ids.length === 2) return 'verified'
    if ((phase === 'restored' && ids.length === 2) || (phase === 'rolled-back' && ids.length === 3))
      return 'restored'
    if (
      steps.some(
        (step, i) =>
          (phase === 'checking-' + step && ids.length === i + 1) ||
          (phase === 'submitting-' + step && ids.length === i),
      )
    )
      return 'running'
  } catch {
    // Fail closed without returning file names, identifiers or relay details.
  }
  return 'attention'
}

// Publish a complete, signed decision with one exclusive link. A wake on the
// receipt can only observe a finished file. Concurrent choices cannot replace it.
function record(
  folder: string,
  payload: { choice: string; by: string; at: string } & Record<string, unknown>,
  spec: ReturnType<typeof candidate>,
  key: KeyObject,
) {
  const signature = sign(null, statement(payload), key).toString('base64')
  const proof = (action: 'launch' | 'rollback') =>
    sign(null, delivery(action, payload.by, payload.at, spec, signature).bytes, key).toString(
      'base64',
    )
  const proofs =
    payload.choice === 'approve'
      ? { launch: proof('launch'), rollback: proof('rollback') }
      : undefined
  const pending = join(folder, '.' + randomBytes(16).toString('hex'))
  const fd = openSync(pending, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify({ payload, signature, proofs }) + '\n')
    fsyncSync(fd)
    linkSync(pending, join(folder, 'decision.json'))
  } finally {
    closeSync(fd)
    unlinkSync(pending)
  }
  const dir = openSync(folder, 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

export function registerFirstLaunch(
  router: Router,
  deps: Options,
  resolve: Resolve,
  notify: (ctx: RequestContext) => void,
) {
  const folder = join(deps.dataDir, 'first-launch', project)
  const file = join(folder, 'decision.json')
  async function decide(ctx: RequestContext): Promise<FirstLaunchView | null> {
    const post = ctx.req.method === 'POST'
    const { user, params, query } = ctx
    const headers = ctx.req.headers
    if (
      !deps.publicHost ||
      headers.host !== deps.publicHost ||
      headers['sec-fetch-site'] !== 'same-origin' ||
      !headers['cf-access-jwt-assertion'] ||
      !user?.multiUser ||
      user.mode !== 'cloudflare-access' ||
      !user.email ||
      params.id !== project ||
      !hash.test(params.thread) ||
      query.size !== 2 ||
      !query.has('roomId') ||
      !query.has('version') ||
      (post && headers.origin !== 'https://' + deps.publicHost)
    ) {
      if (post) throw denied()
      return null
    }
    const body = post ? objectBody(await ctx.body()) : undefined
    // No awaits between resolving the current signed-in member, re-reading
    // the candidate and making the exclusive write.
    try {
      if (!post && !existsSync(join(folder, 'candidate.json'))) return null
      const spec = candidate(folder)
      if (spec.threadId !== params.thread) {
        if (post) throw denied()
        return null
      }
      const { thread, me, roomId, canSend } = resolve(user.email, params.thread)
      if (
        !canSend ||
        !matchesLaunchThread(thread, spec.threadId, spec.threadVersion) ||
        query.get('version') !== thread.root.id ||
        roomId !== query.get('roomId')
      )
        throw stale()
      if (!Object.hasOwn(spec.approvers, me) || spec.approvers[me] !== user.email) throw denied()
      const result: FirstLaunchView = { candidate: spec.details }
      if (existsSync(file)) {
        if (post) throw stale()

        const publicKey = createPublicKey(
          deps.identity ?? readFileSync(join(deps.dataDir, 'fleet-cert.pem')),
        )
        const verified = decision(folder, spec, publicKey)
        if (!verified) throw stale()
        const { choice, by, at } = verified
        return {
          ...result,
          decision: { choice, by, at },
          delivery: choice === 'approve' ? deliveryStatus(folder, verified) : undefined,
        }
      }
      const at = new Date().toISOString()
      if (
        !allowsProjectDecision(spec.authority, {
          project: params.id,
          action: 'first-launch',
          targetDigest: spec.id,
          member: me,
          email: user.email,
          at,
        })
      )
        throw stale()
      const value = headers.cookie
        ?.split(/;\s*/)
        .find((part) => part.startsWith(cookie + '='))
        ?.slice(cookie.length + 1)
      const nonce = value && hash.test(value) ? value : randomBytes(32).toString('hex')
      const proof = digest([nonce, spec.id, roomId, me])
      if (!body) {
        if (nonce !== value)
          ctx.res.setHeader(
            'Set-Cookie',
            `${cookie}=${nonce}; Secure; HttpOnly; Path=/; SameSite=Strict`,
          )
        return { ...result, proof }
      }
      if (!value || value !== nonce || body.proof !== proof || Object.keys(body).length !== 2)
        throw denied()
      const { choice } = body
      if (choice !== 'approve' && choice !== 'hold') throw denied()
      const vote = { choice, by: me, at } as const
      record(
        folder,
        {
          ...vote,
          id: spec.id,
          email: user.email,
          threadId: thread.id,
          threadVersion: spec.threadVersion,
          candidate: spec.details,
        },
        spec,
        deps.identity ?? recordIdentity(deps.dataDir, deps.hostName).key,
      )
      notify(ctx)
      return { ...result, decision: vote }
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) throw error
      throw stale()
    }
  }
  router.on('GET', path, decide, { collaborator: true })
  router.on('POST', path, decide, { collaborator: true })
}

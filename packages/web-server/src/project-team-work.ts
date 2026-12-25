// Agent edits are ordinary signed work notes. Derive one ID per verified
// session so a lost response, a reconnect or a retry never opens another claim.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { deliveryPolicy, sharedReviewPath } from '@aico/checks/review'
import { overlaps, teamWorkNote, unshared, type WorkCommand } from '@aico/shared/team-work'
import type { SessionDescriptor } from '@aico/tether-client'
import type { Change } from './project-record-format'
import { teamAgentIdentity } from './team-agents'
import { HttpError } from './tether'

type RecordItem = {
  kind: string
  id: string
  heads: { version: string; author: string; data: Change['data'] }[]
  history: { data: Change['data'] }[]
}

export function workSource(project: string) {
  try {
    const { executor, reviewHub } = deliveryPolicy(project)
    return (
      reviewHub?.source ?? (executor && !executor.sourceGithubCli ? executor.source : undefined)
    )
  } catch {
    return
  }
}

export function workPaths(command: WorkCommand, source?: string) {
  if (command.action !== 'claim' || (!command.hook && command.branch !== 'preview/review'))
    return command
  const paths = [
    ...new Set(
      command.paths.map((path) => (source && sharedReviewPath(source, path) ? path : unshared)),
    ),
  ]
  return { ...command, paths }
}

export type WorkSession = Pick<
  SessionDescriptor,
  'id' | 'generation' | 'host' | 'continuityGeneration'
>

export function agentWorkId(scope: string, author: string, session: WorkSession) {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        'team-work',
        scope,
        author,
        session.host,
        session.id,
        session.continuityGeneration ?? session.generation,
      ]),
    )
    .digest('hex')
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`
}

export function workOverlaps(work: RecordItem[], id: string, paths: string[]) {
  return work.some(
    (item) =>
      item.kind === 'work' &&
      item.id !== id &&
      item.heads.some(
        ({ data }) =>
          data?.source === 'team-work' &&
          data.status === 'active' &&
          Array.isArray(data.files) &&
          data.files.some((file) => paths.some((path) => overlaps(file, path))),
      ),
  )
}

export function agentWorkUpdate(
  records: RecordItem[],
  scope: string,
  author: string,
  session: SessionDescriptor,
  command: WorkCommand,
) {
  const id = agentWorkId(scope, author, session)
  const record = records.find((item) => item.kind === 'work' && item.id === id)
  const heads = record?.heads ?? []
  const head = heads[0]
  const prior = head?.data
  if (head && (heads.length !== 1 || head.author !== author || prior?.source !== 'team-work'))
    throw new HttpError(409, 'Compare the current Team work versions before editing.')
  const active = prior?.status === 'active'
  const files = active && Array.isArray(prior?.files) ? (prior.files as string[]) : []
  const { action, paths } = command
  if (action === 'release' && !active) return { id }
  if (active && command.branch && command.branch !== prior?.branch)
    return { id, branchChanged: true }
  if (action === 'claim' && workOverlaps(records, id, paths)) return { id, overlap: true }
  const branch = command.branch ?? prior?.branch
  if (!branch || typeof branch !== 'string')
    throw new HttpError(409, 'Check the working branch and release prior claims before switching.')
  // A large commit arrives in batches with one revision. Remove each batch,
  // but don't release a path that was reclaimed after it was committed.
  const earlier =
    action === 'commit' && prior?.commit === command.revision
      ? (record?.history.filter((h) => h.data?.commit === command.revision) ?? [])
      : []
  const remaining =
    action === 'claim'
      ? [...new Set([...files, ...paths])]
      : files.filter(
          (file) =>
            paths.length &&
            ((file === unshared ? !command.clean : !paths.includes(file)) ||
              earlier.some(
                ({ data }) => !Array.isArray(data?.files) || !data.files.includes(file),
              )),
        )
  const { agent, agentRole } = teamAgentIdentity(session, scope)
  const commit = command.revision ?? (prior?.branch === branch ? prior.commit : undefined)
  const data = {
    ...teamWorkNote(agent, agentRole, branch, remaining),
    status: remaining.length ? 'active' : 'done',
    ...(typeof commit === 'string' && { commit }),
  }
  if (isDeepStrictEqual(data, prior)) return { id }
  return {
    id,
    change: { action: 'save', kind: 'work', id, parents: head ? [head.version] : [], data },
  }
}

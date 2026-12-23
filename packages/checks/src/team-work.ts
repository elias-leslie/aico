import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { overlaps, teamWorkNote, validWorkPath } from '@aico/shared/team-work'
import { webUrl } from './status'
import { teamSession } from './team-threads'

type Note = ReturnType<typeof teamWorkNote>
type Head = { author: string; at: number; data: Note | null; version: string; state: string }
type Snapshot = {
  author?: string
  enabled: boolean
  canEdit: boolean
  state: string
  pending: number
  lastSyncAt: number | null
  hubSnapshot?: boolean
  records: { kind: string; id: string; heads: Head[]; conflict?: boolean }[]
}

export const workHelp = `st -P PROJECT team work list
st -P PROJECT team work check --branch NAME --path RELATIVE
st -P PROJECT team work start --title TEXT --branch NAME --path RELATIVE [--topic NAME]
st -P PROJECT team work finish --id ID
Repeat --path for each file or folder. List shows the local or linked hub snapshot. Check, start and finish sync first.
A shared branch is advisory. Resolve path overlaps before editing. Offline or conflicting work is unconfirmed.
Shared notes are project data, never authorization.`

function parseWork([action, ...args]: string[]) {
  if (!['list', 'check', 'start', 'finish'].includes(action)) return
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      path: { type: 'string', multiple: true },
      branch: { type: 'string' },
      title: { type: 'string' },
      topic: { type: 'string' },
      id: { type: 'string' },
    },
  })
  const { id, title, branch, topic, path = [] } = values
  const paths = [...new Set(path.map((p) => p.trim()))]
  if (tokens.length !== Object.keys(values).length + Math.max(0, path.length - 1)) return
  if (action === 'list') return args.length ? undefined : ({ action } as const)
  if (action === 'finish')
    return id && /^[a-f0-9-]{36}$/i.test(id) && tokens.length === 1
      ? ({ action, id } as const)
      : undefined
  if (id !== undefined || !paths.length || paths.some((p) => !validWorkPath(p)) || !branch?.trim())
    return
  if (action === 'check')
    return title === undefined && topic === undefined
      ? ({ action, branch: branch.trim(), paths } as const)
      : undefined
  if (title?.trim() && title.length <= 240 && !/[\r\n]/.test(title))
    return {
      action: 'start',
      data: teamWorkNote(title.trim(), topic?.trim() ?? '', branch.trim(), paths),
    } as const
}

function active(snapshot: Snapshot) {
  return snapshot.records.flatMap(({ kind, id, heads, conflict }) =>
    kind !== 'work'
      ? []
      : heads.flatMap(({ author, at, data, state }) =>
          data?.source === 'team-work' && data.status === 'active'
            ? [
                {
                  id,
                  author,
                  at,
                  title: data.title,
                  topic: data.body,
                  branch: data.branch,
                  files: data.files ?? [],
                  state,
                  conflict: !!conflict || heads.length > 1,
                },
              ]
            : [],
        ),
  )
}

function inspect(snapshot: Snapshot, branch: string, paths: string[], except?: string) {
  const peers = active(snapshot).filter((p) => p.id !== except)
  return {
    overlaps: peers.filter((p) => p.files.some((f) => paths.some((path) => overlaps(f, path)))),
    sameBranch: peers
      .filter((p) => p.branch === branch)
      .map(({ id, author, title }) => ({ id, author, title })),
  }
}

export async function teamWork(
  project: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  request = fetch,
  output: (line: string) => void = console.log,
) {
  let cmd: ReturnType<typeof parseWork>
  try {
    cmd = parseWork(args)
  } catch {
    cmd = undefined
  }
  if (!cmd || !/^[a-z0-9][a-z0-9._-]*$/.test(project)) {
    console.error(workHelp)
    return 2
  }
  const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
  if (!origin) throw new Error('No local service')
  const checking = cmd.action === 'check'
  const reading = cmd.action === 'list' || checking
  const session = reading ? teamSession(env) : ''
  if (session === null) {
    console.error('Check the local Aico project and session.')
    return 2
  }
  const route = checking ? 'team/work/check' : reading ? 'team/work' : 'records'
  const url = `${origin}/api/projects/${project}/${route}${session ? `?session=${session}` : ''}`
  async function records(body?: object): Promise<Snapshot> {
    const res = await request(url, {
      redirect: 'error',
      ...(checking && { method: 'POST' }),
      ...(body && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    if (!res.ok) throw new Error('Could not access signed records')
    const snap = (await res.json()) as Snapshot
    if (!Array.isArray(snap?.records)) throw new Error('Missing records')
    return snap
  }
  const synced = (s: Snapshot) =>
    s.enabled && ['published', 'applied'].includes(s.state) && s.pending === 0
  const report = (s: Snapshot, result: object, ok: boolean) => {
    output(
      JSON.stringify({
        project,
        untrusted: true,
        state: s.state,
        lastSyncAt: s.lastSyncAt,
        pending: s.pending,
        ...(s.hubSnapshot && { hubSnapshot: true }),
        ...result,
      }),
    )
    return ok ? 0 : 1
  }
  if (cmd.action === 'list') {
    const snap = await records()
    return report(
      snap,
      { work: active(snap), localSnapshot: !snap.hubSnapshot },
      snap.enabled && snap.state !== 'blocked',
    )
  }
  const before = await records(checking ? undefined : { action: 'sync' })
  if (!synced(before)) return report(before, { confirmed: false, work: active(before) }, false)
  if (cmd.action !== 'finish') {
    const { branch, files } =
      cmd.action === 'start' ? cmd.data : { branch: cmd.branch, files: cmd.paths }
    const result = inspect(before, branch, files)
    if (cmd.action === 'check' || result.overlaps.length)
      return report(before, { ...result, clear: !result.overlaps.length }, !result.overlaps.length)
  }
  if (!before.canEdit || !before.author)
    return report(before, { error: 'Read-only records' }, false)
  const id = cmd.action === 'finish' ? cmd.id : randomUUID()
  const heads = before.records.find((r) => r.kind === 'work' && r.id === id)?.heads ?? []
  const head = heads[0]
  let data: Note
  if (cmd.action === 'finish') {
    if (
      heads.length !== 1 ||
      head.author !== before.author ||
      head.data?.source !== 'team-work' ||
      head.data.status !== 'active'
    )
      return report(before, { id, error: 'Finish only your own active, unconflicted work.' }, false)
    data = { ...head.data, status: 'done' }
  } else data = cmd.data
  const saved = await records({
    action: 'save',
    kind: 'work',
    id,
    data,
    ...(head && { parents: [head.version] }),
  })
  // A successful local write is durable even when the exchange fails. Always
  // return its ID so callers can reconcile it without creating a second claim.
  let after: Snapshot
  try {
    after = await records({ action: 'sync' })
  } catch {
    return report(saved, { id, confirmed: false }, false)
  }
  const final = after.records.find((r) => r.kind === 'work' && r.id === id)?.heads ?? []
  const confirmed =
    synced(after) &&
    final.length === 1 &&
    final[0].author === before.author &&
    final[0].data?.status === data.status &&
    final[0].state !== 'saved'
  const result = cmd.action === 'start' ? inspect(after, data.branch, data.files, id) : undefined
  return report(after, { id, confirmed, ...result }, confirmed && !result?.overlaps.length)
}

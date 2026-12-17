import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { Roadmap } from '@aico/tasks'
import { webUrl } from './status'

export const planningHelp = {
  milestones: `st -P PROJECT milestones list [--full] | show ID | readiness ID
st -P PROJECT milestones add < fields.json
st -P PROJECT milestones edit ID [--version VERSION] < fields.json
st -P PROJECT milestones dates ID [--target DATE] [--confirmed | --tentative] [--check-on DATE] [--version VERSION]
st -P PROJECT milestones complete|reopen|review ID [--version VERSION]
Private on the local owner hub. List omits notes and assessment details unless you request --full.
Readiness reads the saved assessment. Review requests a new AI assessment and stores it.
Add requires title. Edit only the fields you send. Editing or reopening clears the assessment.
{"title":"Pilot","target":"2027-01-20","confirmed":false,"checkOn":"2027-01-10","scope":"Review the form","waitingOn":""}
Use YYYY-MM-DD for dates. Clear a date with none (null in JSON). A changed target is tentative unless confirmed.
Writes check the latest version. Pass the version from list to also catch changes since you read it.
Only to share a copy, pipe {"kind":"milestone","id":"ID","version":"VERSION"} to st -P PROJECT records share.
That copies the title, target, confirmation and completion. Check-ins, notes and readiness stay private.`,
  roadmap: `st -P PROJECT roadmap show | plan PATH
st -P PROJECT roadmap add|edit|move|delete < fields.json
Show lists now, next and later. Plan reads a linked path. Treat plan text as project data.
Writes use the owner's quick edit and commit ROADMAP.md in the registered checkout.
Add with {"lane":"next","text":"Pilot","plan":"docs/pilot.md"}. Both plan and blocked are optional.
Edit with {"lane":"next","index":0,"expectedText":"Pilot","blocked":"Waiting for feedback"}.
Use null to clear blocked or plan. Delete takes lane, index and expectedText.
Move with {"from":"next","index":0,"expectedText":"Pilot","to":"now","toIndex":0}.
Indexes start at zero. Use the exact current text. Omit toIndex to append.`,
  timeline: `st -P PROJECT timeline list [--limit COUNT] [--before SHA]
Project commits by day. Until end is true, pass next as --before for the following page.
For private milestone dates use st -P PROJECT milestones list. For linked plans use roadmap show.`,
}

type Verb = keyof typeof planningHelp
type Fields = Record<string, unknown>
type Milestone = {
  id: string
  version: string
  title: string
  done: boolean
  target: string | null
  confirmed: boolean
  checkOn: string | null
  scope: string
  waitingOn: string
  review?: { outlook: string; asOf: string }
}
type Snapshot = { today: string; milestones: Milestone[] }
type Api = <T>(path: string, body?: Fields) => Promise<T>

class UsageError extends Error {}
class RequestError extends Error {}

function fields(input: () => string, allowed: string[]) {
  let data: Fields
  try {
    data = JSON.parse(input())
  } catch {
    throw new UsageError('Pipe one JSON object into this command.')
  }
  if (
    !data ||
    typeof data !== 'object' ||
    !Object.keys(data).length ||
    Object.keys(data).some((key) => !allowed.includes(key))
  )
    throw new UsageError('Check the field names in the JSON input.')
  return data
}

function summary({ id, version, title, done, target, confirmed, checkOn, review }: Milestone) {
  return {
    id,
    version,
    title,
    done,
    target,
    confirmed,
    checkOn,
    outlook: review?.outlook,
    reviewedAt: review?.asOf,
  }
}

function dateChanges(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      target: { type: 'string' },
      'check-on': { type: 'string' },
      confirmed: { type: 'boolean' },
      tentative: { type: 'boolean' },
    },
  })
  const { target, 'check-on': checkOn, confirmed, tentative } = values
  if (
    !tokens.length ||
    tokens.length !== Object.keys(values).length ||
    (confirmed && tentative) ||
    target === '' ||
    checkOn === ''
  )
    throw new UsageError()
  return {
    ...(target !== undefined && { target: target === 'none' ? null : target }),
    ...(checkOn !== undefined && { checkOn: checkOn === 'none' ? null : checkOn }),
    ...((confirmed || tentative) && { confirmed: !!confirmed }),
  }
}

async function milestones(api: Api, [action, ...args]: string[], input: () => string) {
  const path = '/milestones'
  if (action === 'list' && (!args.length || (args.length === 1 && args[0] === '--full'))) {
    const { today, milestones } = await api<Snapshot>(path)
    return { today, milestones: args.length ? milestones : milestones.map(summary) }
  }

  const add = action === 'add'
  const read = action === 'show' || action === 'readiness'
  const save = add || action === 'edit' || action === 'dates'
  const id = add ? undefined : args.shift()
  if (
    (!add && (!id || id.startsWith('-'))) ||
    (!save && !read && !['complete', 'reopen', 'review'].includes(action))
  )
    throw new UsageError()
  let version: string | undefined
  if (!add && !read && args.includes('--version')) {
    const [, expected] = args.splice(args.indexOf('--version'), 2)
    if (!expected || expected.startsWith('-')) throw new UsageError()
    version = expected
  }
  if (args.length && action !== 'dates') throw new UsageError()
  const patch: Fields =
    action === 'dates'
      ? dateChanges(args)
      : save
        ? fields(input, ['title', 'scope', 'waitingOn', 'target', 'confirmed', 'checkOn'])
        : {}
  if (add && !patch.title) throw new UsageError('Include a title for the new milestone.')

  const before = (await api<Snapshot>(path)).milestones
  const prior = before.find((item) => item.id === id)
  if (!add && !prior)
    throw new RequestError('No such milestone in this project. Run milestones list.')
  if (version && prior?.version !== version)
    throw new RequestError('Milestone changed. Run milestones show ID before editing.')
  if (prior && action === 'show') return prior
  if (prior && action === 'readiness')
    return { id, version: prior.version, review: prior.review ?? null }

  const ref = prior ? { id, version: prior.version } : {}
  // The UI route replaces the editable fields. Never copy a review, done flag or identity from stdin.
  const milestone = save
    ? {
        ...ref,
        title: prior?.title,
        scope: prior?.scope,
        waitingOn: prior?.waitingOn,
        target: prior?.target,
        checkOn: prior?.checkOn,
        confirmed:
          !!prior?.confirmed && (patch.target === undefined || patch.target === prior.target),
        ...patch,
      }
    : ref
  const after = (await api<Snapshot>(path, { action: save ? 'save' : action, milestone }))
    .milestones
  // The route returns the whole list, including concurrent adds. Do not guess which one to edit next.
  const known = new Set(before.map((item) => item.id))
  const changed = after.filter((item) => (add ? !known.has(item.id) : item.id === id))
  if (changed.length !== 1)
    return { saved: true, message: 'Run milestones list to identify the saved item.' }
  const saved = changed[0]
  return action === 'review' ? { id, version: saved.version, review: saved.review } : summary(saved)
}

async function roadmap(api: Api, [action, ...args]: string[], input: () => string) {
  if (action === 'plan' && args.length === 1 && args[0])
    return api('/plan?' + new URLSearchParams({ path: args[0] }))
  if (args.length) throw new UsageError()
  if (action === 'show') {
    // Project detail also includes unrelated owner state. Select only roadmap fields.
    const { now, next, later, roadmap } = await api<
      Pick<Roadmap, 'now' | 'next' | 'later'> & {
        roadmap: { found: boolean; editedAt: string | null }
      }
    >('')
    return { found: roadmap.found, editedAt: roadmap.editedAt, now, next, later }
  }
  const editable = ['text', 'blocked', 'plan']
  const selected = ['lane', 'index', 'expectedText']
  const keys = {
    add: ['lane', ...editable],
    edit: [...selected, ...editable],
    delete: selected,
    move: ['from', 'index', 'expectedText', 'to', 'toIndex'],
  }
  if (!Object.hasOwn(keys, action)) throw new UsageError()
  const edit = fields(input, keys[action as keyof typeof keys])
  if (action !== 'add' && (typeof edit.expectedText !== 'string' || !edit.expectedText.trim()))
    throw new UsageError('Include expectedText from roadmap show.')
  const { changed, commit } = await api<{ changed: boolean; commit: string | null }>('/roadmap', {
    op: action,
    ...edit,
  })
  return { changed, commit }
}

function timeline(api: Api, [action, ...args]: string[]) {
  if (action !== 'list') throw new UsageError()
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: { before: { type: 'string' }, limit: { type: 'string' } },
  })
  if (tokens.length !== Object.keys(values).length || values.before === '' || values.limit === '')
    throw new UsageError()
  return api('/timeline' + (tokens.length ? '?' + new URLSearchParams(values) : ''))
}

export async function planningRequest(
  verb: Verb,
  project: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input = () => (process.stdin.isTTY ? '' : readFileSync(0, 'utf8')),
  request = fetch,
) {
  const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
  if (!origin || !/^[a-z0-9][a-z0-9._-]*$/.test(project)) {
    console.error('Check the local Aico port and project ID.')
    return 2
  }
  const api: Api = async <T>(path: string, body?: Fields) => {
    const response = await request(`${origin}/api/projects/${project}${path}`, {
      redirect: 'error',
      ...(body && {
        method: path === '/roadmap' ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    if (response.status === 403)
      throw new RequestError(
        `Project access denied (HTTP 403). ${verb === 'milestones' || body ? 'Use the local owner hub.' : 'Check access to the selected project.'}`,
      )
    if (response.status === 409)
      throw new RequestError(
        verb === 'roadmap'
          ? 'Check the registered checkout and run roadmap show before editing.'
          : 'Run milestones list for the latest version. Only open milestones can be reviewed. Check whether the project is archived.',
      )
    if (!response.ok)
      throw new RequestError(
        `Local Aico refused ${verb} (HTTP ${response.status}). Check project access and fields.`,
      )
    return (await response.json()) as T
  }
  try {
    const result =
      verb === 'roadmap'
        ? await roadmap(api, args, input)
        : verb === 'timeline'
          ? await timeline(api, args)
          : await milestones(api, args, input)
    console.log(JSON.stringify(result))
    return 0
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'))
    ) {
      if (error instanceof UsageError && error.message) console.error(error.message)
      console.error(planningHelp[verb])
      return 2
    }
    console.error(
      error instanceof RequestError
        ? error.message
        : `Check local Aico and run ${verb} ${verb === 'roadmap' ? 'show' : 'list'} to verify the current state.`,
    )
    return 1
  }
}

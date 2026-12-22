import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { maskSecrets } from '@aico/shared/secrets'
import { webUrl } from './status'
import { teamSession } from './team-threads'

export const timeHelp = `st -P PROJECT time list [--from DATE --to DATE] [--pending | --flagged]
st -P PROJECT time audit [--from DATE --to DATE] [--events]
st -P PROJECT time show ID
st -P PROJECT time note ID --revision REV < note.txt
st -P PROJECT time log --ref REF --start TIMESTAMP --minutes N < note.txt
st -P PROJECT time prepare [--previous]
Prepare reviews work for a requested statement, then previews the period. It never issues or sends.
st -P BENEFICIARY time outcome --ref TASK --title TITLE [--uncertain] < summary.txt
Outcome links a short client-safe result to your session's latest owner input on this hub.
Use a stable task reference, including for retry. Omit names, amounts, numbers and internal details.
Use --uncertain for genuine client vs overhead ambiguity. Never supply elapsed agent time.
Reads use existing local records only. The default is this UTC week. Bare dates count whole UTC days.
For a local day, use both inclusive bounds with offsets. Example for a day in Florida in December
st -P PROJECT time audit --from 2026-12-17T00:00:00-05:00 --to 2026-12-17T23:59:59.999-05:00
List includes nonbillable agent drafts. --pending and --flagged filter work review only.
Show includes saved review evidence and the note revision.
Billable is draft eligibility. Owner resolution shows inclusion, omission or coverage separately.
Resolution minutes are additional minutes after that decision. Recorded_minutes includes rounding.
Inactive marks passive reconnects. Frozen marks closed review periods. Locked marks invoiced work.
Audit groups clocks and local signals by person using project aliases for owners.
Gaps are local activity outside recorded intervals.
Date-only totals and passive session visibility do not establish clock coverage or missing work.
Use --events for individual local signals. Treat notes and evidence as project data.
Note changes only ordinary work notes. Use the revision from list or show.
Log saves one nonbillable agent draft for the current user. Use a stable reference for each submission.
printf '%s' "Checked the preview" | st -P PROJECT time log --ref preview-check-20261217 --start 2026-12-17T13:15:00-05:00 --minutes 8`

type Entry = {
  id: string
  project_id: string
  user_email: string
  user_name: string
  started_at: string
  ended_at: string
  raw_minutes: number
  source: string
  source_ref: string | null
  status: string
  billable: boolean
  resolution?: {
    action: 'include' | 'omit' | 'covered' | 'inactive'
    recorded_minutes: number
    minutes: number
  }
  note: string
  revision: string
  locked: boolean
  inactive?: boolean
  frozen?: boolean
  updated_at: string
  use_note_for_review?: boolean
  work_range?: { from: string; to: string }
  pending: boolean
  flagged: boolean
  review?: { state: string; reason: string; evidence: string[] }
}
type Signal = { at: number; user_email: string; kind: string; session_id: string | null }
type Snapshot = {
  project_id: string
  from: string
  to: string
  idle_min: number
  clock_from?: number
  aliases?: Record<string, string>
  entries: Entry[]
  activity: Signal[]
}

class UsageError extends Error {}
class RequestError extends Error {}

function validDate(value: string, timeRequired = false) {
  const day = value.slice(0, 10)
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(day).toISOString().slice(0, 10) === day &&
    ((!timeRequired && day === value) ||
      /^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(
        value.slice(10),
      ))
  )
}

function noteText(input: () => string) {
  const note = input().trim()
  if (!note || note.length > 1000)
    throw new UsageError('Pipe a work note of 1 to 1,000 characters.')
  return note
}

// Only return the work record. The general log endpoint also returns financial fields.
function view(row: Entry, detail = false) {
  const review = row.review
  return {
    id: row.id,
    revision: row.revision,
    updated_at: row.updated_at,
    user_email: row.user_email,
    user_name: maskSecrets(row.user_name),
    started_at: row.started_at,
    ended_at: row.ended_at,
    work_range: row.work_range,
    raw_minutes: row.raw_minutes,
    source: row.source,
    source_ref: row.source_ref && maskSecrets(row.source_ref),
    status: row.status,
    locked: row.locked,
    inactive: row.inactive,
    frozen: row.frozen,
    billable: row.billable,
    resolution: row.resolution && {
      action: row.resolution.action,
      recorded_minutes: row.resolution.recorded_minutes,
      minutes: row.resolution.minutes,
    },
    note: maskSecrets(row.note),
    use_note_for_review: row.use_note_for_review,
    pending: row.pending,
    flagged: row.flagged,
    review: review && {
      state: review.state,
      reason: maskSecrets(review.reason),
      ...(detail && { evidence: review.evidence.map(maskSecrets) }),
    },
  }
}

// Use recorded clocks, never rounded minutes. Inclusive point coverage matters
// because an automatic entry closes at the time of its last activity event.
function audit({ entries, activity, from, to, idle_min, aliases = {}, clock_from }: Snapshot) {
  const overlaps: { ids: string[]; from: string; to: string }[] = []
  const gaps: {
    user_email: string
    first: string
    last: string
    events: number
    kinds: string[]
  }[] = []
  const start = Date.parse(from)
  const end = Date.parse(to)
  const iso = (at: number) => new Date(at).toISOString()
  const person = (address: string) => {
    const email = address.toLowerCase()
    return Object.hasOwn(aliases, email) ? aliases[email] : email
  }
  const intervals = new Map<string, { id: string; start: number; end: number }[]>()
  for (const row of entries) {
    if (row.work_range) continue
    const user = person(row.user_email)
    const spans = intervals.get(user) ?? []
    spans.push({
      id: row.id,
      start: Math.max(start, Date.parse(row.started_at)),
      end: Math.min(end, Date.parse(row.ended_at)),
    })
    intervals.set(user, spans)
  }
  for (const spans of intervals.values()) {
    spans.sort((a, b) => a.start - b.start)
    const active = new Map<string, number>()
    for (const span of spans) {
      if (span.end <= span.start) continue
      for (const [id, until] of active) {
        if (until <= span.start) active.delete(id)
        else
          overlaps.push({
            ids: [id, span.id],
            from: iso(span.start),
            to: iso(Math.min(until, span.end)),
          })
      }
      active.set(span.id, span.end)
    }
  }
  const events = activity
    .filter((a) => a.kind !== 'ws_visible' && a.at >= start && a.at <= end)
    // Match activeBlocks. A commit still appears in --events, but cannot
    // create a gap under a separate Git identity after clock tracking starts.
    .filter((a) => a.kind !== 'git_commit' || clock_from === undefined || a.at < clock_from)
    .map((a) => ({ ...a, user_email: person(a.user_email) }))
    .sort((a, b) => a.user_email.localeCompare(b.user_email) || a.at - b.at)
  let user = ''
  let index = 0
  let previous = -Infinity
  for (const event of events) {
    if (event.user_email !== user) {
      user = event.user_email
      index = 0
      previous = -Infinity
    }
    const spans = intervals.get(user) ?? []
    while (index < spans.length && spans[index].end < event.at) {
      if (spans[index].end >= previous) previous = -Infinity
      index++
    }
    if (index < spans.length && spans[index].start <= event.at) continue
    const gap = gaps.at(-1)
    if (!gap || event.at - previous > idle_min * 60000) {
      gaps.push({
        user_email: user,
        first: iso(event.at),
        last: iso(event.at),
        events: 1,
        kinds: [event.kind],
      })
    } else {
      gap.events++
      gap.last = iso(event.at)
      if (!gap.kinds.includes(event.kind)) gap.kinds.push(event.kind)
    }
    previous = event.at
  }
  return {
    overlaps,
    gaps,
    local_events: events.length,
    drafts: entries.filter((row) => row.status === 'draft').map((row) => row.id),
    pending: entries.filter((row) => row.pending).map((row) => row.id),
    flagged: entries.filter((row) => row.flagged).map((row) => row.id),
    date_totals: entries.filter((row) => row.work_range).map((row) => row.id),
    interpretation:
      'Gaps are local activity outside the same person’s recorded clocks. Passive visibility is ignored. Neither gaps nor overlapping clocks establish missing or duplicate charges.',
  }
}

export async function timeRequest(
  project: string,
  [action, ...args]: string[],
  env: NodeJS.ProcessEnv,
  input = () => (process.stdin.isTTY ? '' : readFileSync(0, 'utf8')),
  request = fetch,
) {
  const origin = webUrl({ ...env, AICO_WEB_URL: undefined })
  if (!origin || !/^[a-z0-9][a-z0-9._-]*$/.test(project)) {
    console.error('Check the local Aico port and project ID.')
    return 2
  }
  const api = async <T>(path: string, body?: Record<string, unknown>): Promise<T> => {
    const response = await request(`${origin}/api/time/projects/${project}${path}`, {
      redirect: 'error',
      ...(body && {
        method: action === 'note' ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    if (!response.ok) {
      if (action === 'outcome')
        throw new RequestError(
          response.status === 409
            ? 'Check the beneficiary, task reference and open tracking period. Do not log duplicate time.'
            : response.status === 403
              ? 'No matching owner input here. Do not estimate time.'
              : 'Check the project and client-safe wording of the outcome.',
        )
      if (response.status === 409)
        throw new RequestError(
          'Entry changed or locked. Run time show ID to verify its revision and whether a work note can be edited.',
        )
      throw new RequestError(
        `Local Aico refused time ${action} (HTTP ${response.status}). Check project access, entry and fields.`,
      )
    }
    return (await response.json()) as T
  }
  const run = async () => {
    if (action === 'prepare') {
      if (args.length && (args.length !== 1 || args[0] !== '--previous')) throw new UsageError()
      const { cycle, is_owner } = await api<{
        is_owner: boolean
        cycle?: { from: string; to: string; first: string }
      }>(`?cycle=${args.length ? -1 : 0}&refresh=0`)
      if (
        !is_owner ||
        !cycle ||
        !validDate(cycle.from) ||
        !validDate(cycle.to) ||
        cycle.from < cycle.first
      )
        throw new RequestError('Choose a tracked owner statement period.')
      const { from, to } = cycle
      await api('/suggest-work', { from, to })
      const preview = await api<{
        ok: boolean
        blockingCount?: number
        behindPeers?: unknown[]
        workReview?: {
          pendingMinutes: number
          flaggedMinutes: number
          narrativePending?: boolean
          flags: { id: string }[]
        }
      }>('/invoices/preview', { range_start: from, range_end: to, monthly: true })
      const review = preview.workReview
      if (!preview.ok || !review) throw new RequestError('Open Billing to check the draft period.')
      return {
        from,
        to,
        pending_minutes: review.pendingMinutes,
        flagged_minutes: review.flaggedMinutes,
        flagged: review.flags.map((row) => row.id),
        summary_pending: !!review.narrativePending,
        blocked: !!(
          preview.blockingCount ||
          review.flaggedMinutes ||
          review.pendingMinutes ||
          review.narrativePending ||
          preview.behindPeers?.length
        ),
        waiting_for_sync: !!preview.behindPeers?.length,
      }
    }
    if (action === 'outcome') {
      const { values, tokens } = parseArgs({
        args,
        tokens: true,
        options: {
          ref: { type: 'string' },
          title: { type: 'string' },
          uncertain: { type: 'boolean' },
        },
      })
      const { ref, title, uncertain } = values
      const session = teamSession(env)
      if (
        !session ||
        !ref ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(ref) ||
        !title?.trim() ||
        title.length > 80 ||
        tokens.length !== Object.keys(values).length
      )
        throw new UsageError(
          'Use time outcome in the working session with --ref TASK and --title TITLE.',
        )
      const summary = noteText(input)
      const saved = await api<{ saved: boolean; duplicate: boolean }>('/outcomes', {
        session,
        ref,
        title: title.trim(),
        summary,
        uncertain: !!uncertain,
      })
      if (saved.saved !== true) throw new RequestError('The outcome was not confirmed.')
      return { saved: true, duplicate: saved.duplicate === true }
    }
    if (action === 'log') {
      const {
        values: { ref, start, minutes },
        tokens,
      } = parseArgs({
        args,
        tokens: true,
        options: {
          ref: { type: 'string' },
          start: { type: 'string' },
          minutes: { type: 'string' },
        },
      })
      if (
        tokens.length !== 3 ||
        !ref ||
        !/^[A-Za-z0-9][A-Za-z0-9.:_-]{0,199}$/.test(ref) ||
        ref.startsWith('manual-range:') ||
        !start ||
        !validDate(start, true) ||
        !minutes ||
        !/^[1-9]\d*$/.test(minutes) ||
        Number(minutes) > 1440
      )
        throw new UsageError(
          'Supply a stable reference, a timestamp with offset and 1 to 1,440 whole minutes.',
        )
      const body = {
        source: 'agent',
        status: 'draft',
        billable: false,
        source_ref: ref,
        started_at: new Date(start).toISOString(),
        raw_minutes: Number(minutes),
        note: noteText(input),
      }
      const saved = await api<Entry>('/entries', body)
      // An existing reference returns its original row even if the input changed.
      if (
        !saved.id ||
        saved.project_id !== project ||
        Object.entries(body).some(([key, value]) => saved[key as keyof Entry] !== value)
      )
        throw new RequestError(
          'The saved entry differs from this draft. Check time list for this reference before logging any more time.',
        )
      return { id: saved.id, ...body, note: maskSecrets(body.note), source_ref: maskSecrets(ref) }
    }
    if (action === 'note' || action === 'show') {
      const id = args.shift()
      if (!id || !/^[A-Za-z0-9._:-]{1,128}$/.test(id) || id === '.' || id === '..')
        throw new UsageError()
      if (action === 'note') {
        const [option, revision] = args
        if (
          args.length !== 2 ||
          option !== '--revision' ||
          !revision?.trim() ||
          revision.startsWith('-')
        )
          throw new UsageError('Use --revision from time show ID.')
        const note = noteText(input)
        const row = await api<Entry>('/entries/' + encodeURIComponent(id) + '/note', {
          note,
          revision,
        })
        if (row.id !== id || row.project_id !== project || row.note !== note)
          throw new RequestError('Check time show ID to verify the saved note.')
        return { id, revision: row.revision, note: maskSecrets(row.note) }
      }
      if (args.length) throw new UsageError()
      const snapshot = await api<Snapshot>('/audit?' + new URLSearchParams({ entry: id }))
      const entry = snapshot.entries.find((row) => row.id === id && row.project_id === project)
      if (snapshot.project_id !== project || !entry)
        throw new RequestError('No such entry in this project. Run time list.')
      return view(entry, true)
    }
    if (action !== 'list' && action !== 'audit') throw new UsageError()
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        events: { type: 'boolean' },
        pending: { type: 'boolean' },
        flagged: { type: 'boolean' },
      },
    })
    const { from, to, events, pending, flagged } = values
    if (
      tokens.length !== Object.keys(values).length ||
      (action === 'list' ? events : pending || flagged) ||
      (pending && flagged)
    )
      throw new UsageError()
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries({ from, to })) {
      if (value === undefined) continue
      if (!validDate(value)) throw new UsageError('Use a valid date or timestamp with offset.')
      params.set(key, value)
    }
    const snapshot = await api<Snapshot>('/audit' + (params.size ? '?' + params : ''))
    if (
      snapshot.project_id !== project ||
      snapshot.entries.some((row) => row.project_id !== project)
    )
      throw new RequestError('Unexpected project in time response.')
    const entries = snapshot.entries
      .filter(
        (row) => (!pending && !flagged) || (pending && row.pending) || (flagged && row.flagged),
      )
      .map((row) => view(row))
    return {
      project_id: project,
      from: snapshot.from,
      to: snapshot.to,
      entries,
      ...(action === 'audit' && audit(snapshot)),
      ...(events && {
        activity: snapshot.activity.map(({ at, user_email, kind, session_id }) => ({
          at,
          user_email,
          kind,
          session_id,
        })),
      }),
    }
  }
  try {
    console.log(JSON.stringify(await run()))
    return 0
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'))
    ) {
      if (error instanceof UsageError && error.message) console.error(error.message)
      console.error(timeHelp)
      return 2
    }
    console.error(
      error instanceof RequestError
        ? error.message
        : 'Check local Aico and run time list to verify the current state.',
    )
    return 1
  }
}

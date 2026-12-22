// `aico status`: this machine's Status rows from aico-web (GET /api/status), problems
// first with what each means and what to do, healthy rows folded into a count.

import type { StatusAssets } from '@aico/shared/status-assets'
import { localClock, localTime, readingDay } from '@aico/shared/time'
import { concentration, counted, type ShownRow, type StatusView } from '@aico/status'

const cliName = () => process.env.AICO_CLI_NAME || 'aico'

const STATUS_USAGE = `Usage: ${cliName()} status [options]

Shows every check, job, backup, service, VM and machine that reports to Aico on this
machine: problems first (failed, late, unknown, warn), healthy rows folded into a count.

Inventory and connections:
  --assets [--project P] [--json]  discovered assets, links, checks and recovery evidence
  assets set ID [--label NAME] [--group NAME] [--project P] [--expected CADENCE]
                [--depends-on ID,ID]   add local metadata (manual:NAME for a new asset)
  assets clear ID                     clear local metadata only
  These edits never grant project access, change health or start or stop protection.

Options:
  --state S[,S]     failed, late, unknown, warn, ok, off
  --kind K[,K]      check, job, backup, service, vm, machine, link, grant, repo
  --machine M[,M]   only these machines
  --project P[,P]   only these projects
  --search TEXT     text in the name, meaning, id, machine or project
  --sort ORDER      problems (default), what, updated, next
  --all             list the healthy rows too
  --json            the rows and their counts as JSON, after any filter (unfiltered: with the
                    whole machine's summary too)
`

const FILTERS: Readonly<Record<string, string>> = {
  '--state': 'state',
  '--kind': 'kind',
  '--machine': 'machine',
  '--project': 'project',
  '--search': 'q',
  '--sort': 'sort',
}

export interface StatusCliIo {
  out(text: string): void
  err(text: string): void
  /** aico-web's base URL on loopback. */
  baseUrl: string
  fetch: typeof fetch
  now(): number
}

const LABELS: Record<ShownRow['shown'], string> = {
  failed: 'Failed',
  late: 'Late',
  unknown: 'Unknown',
  warn: 'Warning',
  ok: 'OK',
  off: 'Off',
}

const ACTION_LABELS: Record<string, string> = {
  run: 'Run now',
  log: 'Log',
  detail: 'Detail',
  look: 'Look into it',
}

/** A time in local words with its zone: "today 10:30 PM EST", "yesterday 10:10 PM EST", else "Nov 1, 2:00 PM EST". */
export function when(iso: string, now: number): string {
  const at = new Date(iso)
  const days = Math.round((readingDay(at) - readingDay(now)) / 86_400_000)
  if (days === 0) return `today ${localClock(at)}`
  if (days === -1) return `yesterday ${localClock(at)}`
  if (days === 1) return `tomorrow ${localClock(at)}`
  return localTime(at)
}

function rowLines(row: ShownRow, now: number): string[] {
  const where = [row.kind, row.machine, row.project].filter(Boolean).join(', ')
  let head = `${LABELS[row.shown].padEnd(8)} ${row.what} (${where})`
  if (row.shown === 'late' && row.shown_since) head += `, late since ${when(row.shown_since, now)}`
  if (row.shown === 'unknown')
    head += row.shown_since
      ? `, no word from ${row.machine} since ${when(row.shown_since, now)}`
      : `, no word from ${row.machine}`
  if (row.machine_off)
    head += row.shown_since
      ? `, ${row.machine} off since ${when(row.shown_since, now)}`
      : `, ${row.machine} is off`
  const indent = ' '.repeat(9)
  const lines = [head]
  const said =
    row.shown === row.state
      ? row.meaning
      : `Last report: ${LABELS[row.state].toLowerCase()}. ${row.meaning}`
  lines.push(`${indent}${said}`)
  const times = [
    row.last_run && `Last run ${when(row.last_run, now)}.`,
    row.next_run && `Next due ${when(row.next_run, now)}.`,
  ].filter(Boolean)
  if (times.length) lines.push(`${indent}${times.join(' ')}`)
  for (const action of row.actions ?? [])
    lines.push(`${indent}${ACTION_LABELS[action.kind] ?? action.kind}: ${action.ref}`)
  return lines
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** The text `st status` prints for an API answer. */
export function formatStatus(
  view: StatusView,
  all: boolean,
  now: number,
  filtered = false,
): string {
  const { rollup, rows } = view
  if (rows.length === 0)
    return filtered
      ? 'No status rows match.\n'
      : 'No status rows yet: they appear as checks, jobs and services report in.\n'
  const healthyParts = (['ok', 'off'] as const)
    .filter((state) => rollup.counts[state] > 0)
    .map((state) => `${rollup.counts[state]} ${state === 'ok' ? 'OK' : state}`)
    .join(', ')
  // Rows waiting for their first report since their machine came back are not problems either, as
  // on the badge (show.ts counted); folded into one line per machine unless --all. Rows of a
  // machine turned off on purpose are off: counted apart from OK, not as healthy.
  const quiet = rows.filter((row) => row.shown === 'unknown' && !counted(row))
  const away = rows.filter((row) => row.machine_off)
  const problems = rollup.problems - quiet.length
  const out: string[] = []
  // A crowd on one machine is named, so a count that leaps is explained where it is read.
  const crowd = concentration(rows)
  out.push(
    problems === 0
      ? `No problems: ${healthyParts}.`
      : `${plural(problems, 'problem')}${crowd ? ` (${crowd.count} on ${crowd.machine})` : ''}${healthyParts ? `, ${healthyParts}` : ''}.`,
  )
  const shown = all
    ? rows
    : rows.filter((row) => row.shown !== 'ok' && row.shown !== 'off' && !quiet.includes(row))
  for (const row of shown) out.push('', ...rowLines(row, now))
  const folded = (list: ShownRow[], line: (machine: string, n: number) => string) => {
    const machines = new Map<string, number>()
    for (const row of list) machines.set(row.machine, (machines.get(row.machine) ?? 0) + 1)
    for (const [machine, n] of machines) out.push(line(machine, n))
  }
  if (!all && (quiet.length > 0 || away.length > 0)) {
    out.push('')
    folded(away, (machine, n) => `${plural(n, 'row')} on ${machine}: it's turned off on purpose.`)
    folded(
      quiet,
      (machine, n) =>
        `${plural(n, 'row')} on ${machine} wait for their first report since it came back.`,
    )
  }
  if (!all && rollup.healthy > 0 && (problems > 0 || quiet.length > 0 || away.length > 0))
    out.push('', `${healthyParts} not listed; --all lists them.`)
  return `${out.join('\n')}\n`
}

async function assetCli(argv: string[], io: StatusCliIo): Promise<number> {
  const json = argv.includes('--json')
  const args = argv.filter((arg) => arg !== '--assets' && arg !== '--json')
  const edit = args[0] === 'assets'
  const invalid = () => {
    io.err(`See ${cliName()} status --help for inventory options.\n`)
    return 2
  }
  let path = '/api/status/assets'
  let body: string | undefined
  if (edit) {
    const [, op, id, ...options] = args
    if (!id || (op !== 'set' && op !== 'clear') || (op === 'clear' && options.length))
      return invalid()
    const fields: Record<string, string | string[]> = {}
    for (let i = 0; i < options.length; i += 2) {
      const key = options[i]
      const value = options[i + 1]
      if (!key || !value || value.startsWith('--')) return invalid()
      if (key === '--depends-on') fields.dependsOn = value.split(',')
      else if (['--label', '--group', '--expected', '--project'].includes(key))
        fields[key.slice(2)] = value
      else return invalid()
    }
    if (op === 'set' && !options.length) return invalid()
    body = JSON.stringify({ op, id, fields })
  } else if (args.length) {
    if (args.length !== 2 || args[0] !== '--project' || !args[1] || args[1].startsWith('--'))
      return invalid()
    path += '?project=' + encodeURIComponent(args[1])
  }
  let response: Response
  try {
    response = await io.fetch(io.baseUrl + path, {
      signal: AbortSignal.timeout(10_000),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
    })
  } catch {
    io.err('Aico could not be reached.\n')
    return 69
  }
  const answer = (await response.json().catch(() => null)) as
    | (Partial<StatusAssets> & { detail?: string })
    | null
  if (!response.ok || !answer || (!edit && !Array.isArray(answer.assets))) {
    io.err((answer?.detail ?? 'Inventory unavailable') + '\n')
    return response.status === 422 ? 2 : 1
  }
  if (json || edit) io.out(JSON.stringify(answer, null, 2) + '\n')
  else {
    const { assets } = answer as StatusAssets
    io.out(
      assets.length
        ? assets
            .map((asset) => {
              const ms = asset.network?.rttMs ?? asset.network?.responseMs
              const path = asset.recovery?.steps.map((step) => step.label).join(' → ')
              return (
                [
                  asset.state.padEnd(9),
                  asset.id,
                  asset.label,
                  ms == null ? '' : ms + ' ms',
                  path,
                  asset.detail,
                ]
                  .filter(Boolean)
                  .join('  ') + '\n'
              )
            })
            .join('')
        : 'No assets found.\n',
    )
  }
  return 0
}

export async function runStatusCli(argv: string[], io: StatusCliIo): Promise<number> {
  if (
    (argv.includes('--assets') || argv[0] === 'assets') &&
    !argv.some((a) => a === '--help' || a === '-h')
  )
    return assetCli(argv, io)
  const query = new URLSearchParams()
  let all = false
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string
    if (arg === '--help' || arg === '-h') {
      io.out(STATUS_USAGE)
      return 0
    }
    if (arg === '--all') all = true
    else if (arg === '--json') json = true
    else if (FILTERS[arg]) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        io.err(
          `${cliName()} status: ${arg} needs a value (${cliName()} status --help lists them)\n`,
        )
        return 2
      }
      query.set(FILTERS[arg] as string, value)
      index += 1
    } else {
      io.err(
        `${cliName()} status: unknown option '${arg}'; ${cliName()} status --help lists the options\n`,
      )
      return 2
    }
  }
  const url = `${io.baseUrl}/api/status${query.size ? `?${query}` : ''}`
  let response: Response
  try {
    response = await io.fetch(url, { signal: AbortSignal.timeout(10_000) })
  } catch {
    io.err(
      `Aico isn't answering at ${io.baseUrl}, so there are no rows to show.\nStart it: systemctl --user start aico-web.service\n`,
    )
    return 69
  }
  const body = (await response.json().catch(() => null)) as StatusView | { detail?: string } | null
  if (!response.ok || !body || !('rows' in body)) {
    const detail = body && 'detail' in body && body.detail ? body.detail : `HTTP ${response.status}`
    io.err(`${cliName()} status: ${detail}\n`)
    return response.status === 422 ? 2 : 1
  }
  // The API's summary covers every row for the badge; beside filtered rows it reads as their count.
  const filtered = [...query.keys()].some((key) => key !== 'sort')
  const answer = filtered ? { ...body, summary: undefined } : body
  io.out(
    json
      ? `${JSON.stringify(answer, null, 2)}\n`
      : formatStatus(body, all, io.now(), query.size > 0),
  )
  return 0
}

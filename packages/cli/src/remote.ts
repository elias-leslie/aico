import { parseArgs } from 'node:util'
import { linkHistory } from './remote-diagnostics'
import { fleetExec, fleetList, fleetReboot, fleetShell } from './remote-fleet'

const usage = `Usage: st aico remote list
       st aico remote status HOST
       st aico remote diagnose HOST [--since TIME]
       st aico remote shell HOST [--project PROJECT] [--attach SESSION]
       st aico remote exec HOST -- COMMAND [ARG ...]
       st aico remote agent HOST REQUEST_ID "PROMPT" --tool TOOL --work-role ROLE --project P --project-root PATH
       st aico remote reboot HOST

Copy files over Fleet with rsync installed on both machines
  rsync -srt --partial-dir=.rsync-partial -e 'st aico remote rsync' ./src/ HOST:/dest/
Swap the paths to pull. Use --dry-run to preview. Repeat to resume an interrupted copy.
If other commands lag, set --bwlimit=KiB_PER_SECOND below the measured transfer rate.

Diagnose reads the local journal only, even if the peer is offline. Times are UTC.
Use --since today (default) or --since "2 hours ago". Clock gaps refer to this machine.

Use a registered machine name. Commands stay on that machine. Shell sessions stay
available after Ctrl+]. Agent uses st aico create on the selected host. Use the
project folder on that machine. Reboot checks for an idle guest and a new boot ID.`

type RemoteOptions = {
  out: (text: string) => void
  project?: string
  create: (args: string[]) => Promise<number>
}
export async function remoteCommand(args: string[], options: RemoteOptions): Promise<number> {
  const [verb, host, ...rest] = args
  const beforeCommand = args.includes('--') ? args.slice(0, args.indexOf('--')) : args
  if (!verb || verb === 'help' || beforeCommand.some((arg) => arg === '--help' || arg === '-h')) {
    options.out(usage)
    return verb ? 0 : 2
  }
  if (verb === 'list' && args.length === 1) {
    options.out(JSON.stringify(await fleetList()))
    return 0
  }
  if (!host || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(host) || host === 'auto' || host === 'local')
    throw new Error('Select a registered machine with st aico remote list.')
  if (verb === 'diagnose') {
    const {
      values: { since },
    } = parseArgs({
      args: rest,
      options: { since: { type: 'string', default: 'today' } },
    })
    const roster = await fleetList().catch(() => null)
    const peer = roster?.find((row) => row.host === host)
    if (roster && !peer) throw new Error('Unknown machine. Use st aico remote list.')
    const events = await linkHistory(host, since)
    options.out(
      JSON.stringify({
        host,
        rosterState: peer?.state ?? 'unavailable',
        source: 'local_journal',
        since,
        events,
      }),
    )
    return 0
  }
  if (verb === 'status' && !rest.length) {
    const found = (await fleetList()).find((r) => r.host === host)
    if (!found) throw new Error('Unknown machine. Use st aico remote list.')
    options.out(JSON.stringify(found))
    return 0
  }
  if (verb === 'exec' && rest[0] === '--' && rest[1]) return fleetExec(host, rest.slice(1))
  // rsync -e appends HOST rsync --server ... without exec's separator.
  if (verb === 'rsync' && rest[0] === 'rsync' && rest[1] === '--server')
    return fleetExec(host, rest)
  if (verb === 'reboot' && !rest.length) return fleetReboot(host)
  if (verb === 'shell') {
    const { values } = parseArgs({
      args: rest,
      options: { project: { type: 'string' }, attach: { type: 'string' } },
      strict: true,
    })
    if (options.project && values.project && options.project !== values.project)
      throw new Error('Choose one project.')
    return fleetShell(host, values.project ?? options.project, values.attach)
  }
  if (verb === 'agent' && rest.length) {
    if (
      rest.some(
        (a) =>
          a === '--' ||
          a === '--host' ||
          a.startsWith('--host=') ||
          a === '--pool' ||
          a.startsWith('--pool='),
      )
    )
      throw new Error('Choose one host for the agent.')
    const target = (await fleetList()).find((item) => item.host === host)
    if (!target?.agent) throw new Error('No verified agent connection to that machine.')
    return options.create([...rest, '--host', host])
  }
  throw new Error(usage)
}

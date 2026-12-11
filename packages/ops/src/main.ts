// aico-ops: `aico deploy`, `aico logs`, `aico snapshots`, `aico vm`, `aico plug` and `aico away` (the launcher routes those here).

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { away, awayDeps } from './away'
import { backups } from './backups'
import { bootClean } from './boot-clean'
import { contextSync } from './context-sync'
import {
  canonical,
  defaultDeps,
  deploy,
  jobResult,
  loadProject,
  NOT_HANDLED,
  parseDeployArgs,
  Refusal,
} from './deploy'
import { defaultWatchDeps, deployWatchCommand } from './deploy-watch'
import { journalArgs, otherProjectLogs, parseLogsArgs, statusPointer } from './logs'
import { plug, plugDeps } from './plug'
import { power, powerDeps } from './power'
import { shift } from './session-copies'
import { run } from './sh'
import { snapDeps, snapshots } from './snapshots'
import { routeOp, vm } from './vm'
import { wip } from './wip-mirror'

const USAGE = `Usage:
  aico deploy [PROJECT] [--scope full|backend|frontend|worker|UNIT] [--worker UNIT]... [--include-all-workers]
              [--detach] [--sha REV] [--rollback] [--with-ack ID]
      put one commit live: HEAD when it starts (or --sha), accepted and built in its own release;
      only units whose package cone changed restart; Tether (tether@default, a manual worker) restarts too when
      its own code or the running daemon's API is behind the release; otherwise only when named
  aico deploy result|wait JOB [--timeout S]   a detached deploy's result (wait: until it ends)
  aico deploy watch PROJECT [--sha REV] [--detach]   bounded post-deploy health watch writing deploy:PROJECT
  aico deploy boot-clean [--dry-run]   clear what a reboot or power cut left behind (aico-jobs runs it at start)
  aico logs UNIT|PROJECT [-n N] [--since 2h] [-l ERROR|WARN|INFO|DEBUG] [-f]
      a unit's journal, or every unit of any registered project, on the machine it runs on; a job
      named in Status (its id or name) says where its log is
  aico snapshots take [NAME] | list | restore ID|NAME|-N  [--root DIR] [--project ID]
      read-only Btrfs points of the project (the catalogue st snap keeps); restore only for a project
      that is its own subvolume outside the production workspace
  aico vm list                                       the guests: id, name, state, memory, disk
  aico vm status ID | ip ID                          one guest's state and load; its address
  aico vm start ID [--hours H --reason R]            power on, and declare the lab use for H hours
  aico vm shutdown ID | stop ID                      shut down cleanly | stop at once
  aico vm snapshot ID [NAME]                         take a snapshot
  aico vm observe ID... --storage NAME               read-only inventory as one JSON document
  aico vm reset ID --name NAME --snapshot SNAPSHOT   roll a stopped guest back; it stays stopped
      Proxmox guests with Aico Logins' scoped API token (Proxmox enforces its pools)
  aico wip run | restore PROJECT --to DIR            copies of the active repos (uncommitted work too) on the other full machines
  aico context-sync run                              copy memories, prompts, roles and the launch policy to the other full machines (the standby's read-only copy)
  aico shift list | show ID | run                    what was running on the other machines when last heard from, with a copy of each session's conversation
  aico plug [status] [--json]                        every power plug: its sockets, machine, on or off, how long on
  aico plug on|off MACHINE|PLUG:SOCKET [--force]     switch one socket (PLUG:SOCKET, e.g. shed:1, also for an empty one)
  aico plug cycle MACHINE|PLUG:SOCKET [--wait S] [--force]  off, wait (default 10 s), on
  aico plug on|off MACHINE|PLUG:SOCKET --in SECONDS [--force]  the plug switches the socket itself after that long
  aico plug cancel MACHINE|PLUG:SOCKET               take the countdown away (status shows a pending one)
      the Kasa plugs on the lab network, no login; a computer will not switch off its own socket
      (that would cut its own power) unless --force
  aico away MACHINE... | --all [--dry-run]           shut hosts down cleanly and leave: marks the outage so Status does not page,
                                                     sets the plug countdown, powers off (remote host first, this one last)
      --dry-run prints the steps and changes nothing; start again from the Kasa app (socket on)
      refuses until \`away.enabled\` in data/ops.json is true (the owner confirms the plugs and BIOS power-on)`

/** One verb's part of USAGE (`aico logs --help` shows logs, not deploy). */
export function verbUsage(verb: string): string {
  const lines: string[] = []
  let mine = false
  for (const line of USAGE.split('\n').slice(1)) {
    if (/^ {2}aico \S/.test(line)) mine = line.startsWith(`  aico ${verb} `)
    if (mine) lines.push(line)
  }
  return lines.length ? `Usage:\n${lines.join('\n')}` : USAGE
}

const HELP = new Set(['--help', '-h', 'help'])

/** The repo this launcher belongs to: AICO_REPO_ROOT, else the nearest project.identity.json above cwd. */
export function repoRoot(env = process.env, cwd = process.cwd()): string {
  if (env.AICO_DEPLOY_ROOT) return env.AICO_DEPLOY_ROOT
  if (env.AICO_REPO_ROOT) return env.AICO_REPO_ROOT
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'project.identity.json'))) return dir
    if (dirname(dir) === dir)
      throw new Refusal('not inside a project (no project.identity.json); set AICO_REPO_ROOT')
  }
}

export async function main(argv: string[], env = process.env): Promise<number> {
  const [verb, ...rest] = argv
  const err = (line: string) => console.error(line)
  try {
    if (verb === 'backups') return await backups(rest, env)
    if (verb === 'wip') return await wip(rest, env)
    if (verb === 'context-sync') return await contextSync(rest, env)
    if (verb === 'shift') return await shift(rest, env)
    // Help before anything reads the project, git or a host: `aico deploy --help` works anywhere.
    if (
      ['deploy', 'logs', 'snapshots', 'vm', 'plug', 'away', 'power'].includes(verb as string) &&
      (HELP.has(rest[0] ?? '') || rest.includes('--help'))
    ) {
      console.log(verbUsage(verb as string))
      return 0
    }
    if (verb === 'deploy') {
      if (rest[0] === 'watch') return await deployWatchCommand(rest.slice(1), defaultWatchDeps(env))
      const deps = defaultDeps(env)
      if (rest[0] === 'boot-clean')
        return await bootClean(deps, { dryRun: rest.includes('--dry-run') })
      if (rest[0] === 'result' || rest[0] === 'status' || rest[0] === 'wait') {
        if (!rest[1]) throw new Refusal(`aico deploy ${rest[0]} needs a job id`, 2)
        const at = rest.indexOf('--timeout')
        const timeout = at > 0 ? Number(rest[at + 1]) : undefined
        if (timeout !== undefined && !(timeout >= 0))
          throw new Refusal('--timeout needs seconds', 2)
        return await jobResult(rest[1], rest[0] === 'wait', deps, timeout)
      }
      const req = parseDeployArgs(rest)
      if ('notHandled' in req) {
        if (env.AICO_OPS_CALLER !== 'st')
          err(`aico deploy: ${req.notHandled} is not an aico deploy option`)
        return NOT_HANDLED
      }
      return await deploy(req, repoRoot(env), deps)
    }
    if (verb === 'logs') {
      const req = parseLogsArgs(rest)
      if (typeof req === 'string') throw new Refusal(req, 2)
      const project = loadProject(repoRoot(env))
      const args = journalArgs(req, project, run)
      if (args) return run('journalctl', args, { inherit: true }).code
      const other = otherProjectLogs(req, run)
      if (typeof other === 'string') throw new Refusal(other, 2)
      if (other) return run(other.cmd, other.args, { inherit: true }).code
      if (env.AICO_OPS_CALLER === 'st') return NOT_HANDLED
      const pointer = statusPointer(req.target, run)
      if (pointer) throw new Refusal(pointer, 2)
      throw new Refusal(
        `no unit ${canonical(req.target)} (user or system). A routine's last run: aico routines log KIND. The scheduler: aico logs aico-jobs. Units: systemctl --user list-units 'aico-*'`,
        2,
      )
    }
    if (verb === 'snapshots')
      return snapshots(
        rest,
        snapDeps(run, (line) => console.log(line), env),
      )
    if (verb === 'vm' && rest.length === 0) {
      err(verbUsage('vm'))
      return 2
    }
    if (verb === 'vm') return await vm(rest, routeOp(env), run, (line) => console.log(line), err)
    if (verb === 'plug')
      return await plug(
        rest,
        plugDeps((line) => console.log(line)),
      )
    if (verb === 'away')
      return await away(
        rest,
        awayDeps((line) => console.log(line)),
      )
    if (verb === 'power')
      return await power(
        rest,
        powerDeps((line) => console.log(line), env),
      )
    if (verb === 'help' || verb === '--help' || verb === '-h' || !verb) {
      console.log(USAGE)
      return verb ? 0 : 2
    }
    err(USAGE)
    return 2
  } catch (error) {
    err(`aico ${verb}: ${(error as Error).message}`)
    return error instanceof Refusal ? error.code : 1
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`aico: ${(error as Error).message}`)
      process.exit(1)
    },
  )
}

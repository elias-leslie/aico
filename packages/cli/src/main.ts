import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, hostname, loadavg, uptime } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { aicoDataDir, localBackendPort } from '@aico/shared/data-dir'
import { nearest } from '@aico/shared/suggest'
import { readQuery } from '@aico/store'
import { registryProjects } from '@aico/tasks'
import { withOwnWidget } from '@aico/tether-client/own-session'
import config from '../data/cli.json' with { type: 'json' }
import usage from '../data/usage.json' with { type: 'json' }
import {
  agentFilters,
  agentTarget,
  directory,
  includePeers,
  listAgents,
  namedTarget,
} from './agents'
import { approvedPeers, coordinate } from './coordinate'
import {
  catalog,
  checkExtension,
  discoverable,
  executable,
  extensionEnvironment,
  passiveHelp,
} from './extensions'
import { HOST_STEWARD, notify } from './notify'
import { projectOverview } from './overview'
import { remoteCommand } from './remote'

export type Run = (argv: string[], env: NodeJS.ProcessEnv) => Promise<number>
export const run: Run = (argv, env) =>
  new Promise((done, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env, stdio: 'inherit', detached: true })
    const forward = (signal: NodeJS.Signals) => {
      if (child.pid)
        try {
          process.kill(-child.pid, signal)
        } catch {
          /* Already exited. */
        }
    }
    const interrupt = () => forward('SIGINT')
    const terminate = () => forward('SIGTERM')
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', terminate)
    const clean = () => {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', terminate)
    }
    child.on('error', (error) => {
      clean()
      reject(error)
    })
    child.on('exit', (code, signal) => {
      clean()
      done(code ?? (signal === 'SIGINT' ? 130 : 143))
    })
  })
const ALIASES: Record<string, string[]> = {
  backup: ['backups'],
  plan: ['roadmap'],
  snap: ['snapshots', 'take'],
  snaps: ['snapshots', 'list'],
  rollback: ['snapshots', 'restore'],
}
export const NATIVE = new Set([
  'projects',
  'pulse',
  'lease',
  'memory',
  'prompt',
  'models',
  'usage',
  'routines',
  'app',
  'phones',
  'machines',
  'caretaker',
  'logins',
  'check',
  'commit',
  'publish',
  'deploy',
  'delivery',
  'records',
  'milestones',
  'roadmap',
  'timeline',
  'time',
  'setup-assist',
  'team',
  'logs',
  'snapshots',
  'vm',
  'plug',
  'away',
  'power',
  'wip',
  'context-sync',
  'shift',
  'backups',
  'web',
  'video',
  'prompt-model',
  'nightly',
  'grants',
  'elevate',
])
const AICO_ONLY = new Set(['context', 'jobs', 'agent'])
/** Commands that answer `X sub --help` about that sub-command themselves. */
const OWN_SUBCOMMAND_HELP = new Set([
  'logins',
  'grants',
  'elevate',
  'backups',
  'backup',
  'plan',
  'delivery',
  'records',
  'milestones',
  'roadmap',
  'timeline',
  'time',
  'setup-assist',
  'team',
])
const CORE = new Set([
  ...NATIVE,
  ...Object.keys(ALIASES),
  'collab-release',
  'overview',
  'protection',
  'declare',
  'notify',
  'aico',
  'sessions',
  'recent',
  'tools',
  'db',
  'mockup',
  'monitor',
  'status',
  'tether',
  'mandates',
  'vcs',
  'service',
  'skills',
])
export interface Options {
  root?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  execute?: Run
  out?: (line: string) => void
  err?: (line: string) => void
  fetcher?: typeof fetch
  agents?: typeof directory
  ownEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
}
const json = (value: unknown) =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v))

export function apiBase(root: string, env: NodeJS.ProcessEnv): string {
  if (env.AICO_API_BASE) return env.AICO_API_BASE.replace(/\/$/, '')
  if (env.AICO_WEB_URL) return `${env.AICO_WEB_URL.replace(/\/$/, '')}/api`
  const port = localBackendPort(env, join(root, 'project.identity.json'))
  if (!port) throw new Error('Check the local Aico identity and backend port.')
  return `http://127.0.0.1:${port}/api`
}
/** Guests can run a signed release or an earlier install from collab-join.sh.
 * A personal hub can have collaborators in users.json without being a guest. */
function collabInstallation(root: string, env: NodeJS.ProcessEnv): boolean {
  const home = env.HOME || homedir()
  return (
    (env.AICO_HOST_NAME?.trim() || hostname()).toLowerCase().startsWith('collab-') ||
    existsSync(join(root, 'collab-release.json')) ||
    existsSync(join(home, '.config/aico/collab-release.json')) ||
    existsSync(join(home, '.local/share/aico/collab-toolkit/current')) ||
    existsSync(join(home, '.config/systemd/user/aico-web.service.d/10-collab.conf'))
  )
}

function listed(cli: Cli, command: string): boolean {
  return !cli.collab || !config.personalCommands.includes(command)
}

function rootHelp(cli: Cli): string {
  let tools: string[] = []
  try {
    tools = discoverable(catalog(cli.data, cli.state, CORE, cli.collab), cli)
      .map((e) => e.binding.namespace)
      .filter((n) => cli.name === 'st' || n !== 'jobs')
      .sort()
  } catch {}
  if (cli.name === 'st') {
    const commands =
      'aico|projects|overview|sessions|recent|pulse|lease|check|commit|publish|delivery|records|milestones|plan|roadmap|timeline|time|setup-assist|team|service|deploy|collab-release|protection|logs|routines|backup|vm|memory|prompt|models|web|logins|declare|notify|tools|db|mockup|monitor'
        .split('|')
        .filter((c) => listed(cli, c))
    return [
      `Usage: st <${commands.join('|')}> ...`,
      ...(tools.length ? [`Standalone tools: ${tools.join(', ')}.`] : []),
      'Use st aico --help for agent sessions and remote machines.',
      'Use st routines for scheduled work and aico jobs for the scheduler.' +
        (tools.includes('jobs') ? ' The st jobs extension handles job applications.' : ''),
      'Use st tools manifest --discover WORD for command details or aico --help for the grouped list.',
    ].join('\n')
  }
  const width = Math.max(...config.aicoHelp.flatMap((g) => g.commands.map(([c]) => c.length))) + 2
  const lines = ['Usage: aico <command> ...   aico <command> --help shows one command', '']
  for (const group of config.aicoHelp) {
    const commands = group.commands.filter(([c]) => listed(cli, c))
    if (!commands.length) continue
    lines.push(group.group)
    for (const [command, about] of commands) lines.push(`  ${command.padEnd(width)}${about}`)
    lines.push('')
  }
  if (tools.length) lines.push(`Standalone tools (aico NAME --help): ${tools.join(', ')}.`)
  return lines.join('\n').trimEnd()
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}
/** What every command handler shares: the resolved settings of one invocation. */
interface Cli {
  root: string
  env: NodeJS.ProcessEnv
  cwd: string
  execute: Run
  out: (line: string) => void
  err: (line: string) => void
  options: Options
  /** `aico` or `st`, as the caller typed it. */
  name: string
  /** Extension manifests and the service state root they are read against. */
  data: string
  state: string
  collab: boolean
  projects: () => ReturnType<typeof registryProjects>
  /** The environment children get: `env` plus the selected project. */
  selectedEnv: NodeJS.ProcessEnv
  projectId: string | null
  output: OutputMode
}

interface OutputMode {
  human: boolean
  compact: boolean
  progress_only: boolean
}

/** Run an `aico` subcommand through the web-server's command script. */
function delegateToAico(cli: Cli, args: string[]): Promise<number> {
  const { selectedEnv, cwd, root } = cli
  return cli.execute(
    [join(root, 'packages/web-server/scripts/aico'), ...args],
    args[0] === 'deploy'
      ? {
          ...selectedEnv,
          AICO_DEPLOY_ROOT:
            selectedEnv.AICO_DEPLOY_ROOT ||
            cli.projects().find((project) => project.id === 'aico')?.root ||
            cwd,
        }
      : selectedEnv,
  )
}

/** The extension contract's command context (contract v1). */
function commandContext(cli: Cli) {
  const project = cli.projects().find((p) => p.id === cli.projectId)
  const api = apiBase(cli.root, cli.env)
  return {
    contract_version: 1,
    project_id: project?.id ?? cli.projectId,
    project_root: project?.root ?? null,
    cwd: cli.cwd,
    api_base: api,
    // Contract v1 field: extensions' vendored st-sdk 0.2.1 still requires it.
    // Agent Hub is retired, so it names Aico's own base.
    agent_hub_url: api.replace(/\/api$/, ''),
    output: cli.output,
  }
}

/** Leading root options (-P, --human, --compact ...), removed from `args`. */
function parseRootOptions(args: string[]): {
  projectId: string | null
  explicitProject: boolean
  output: OutputMode
} {
  let projectId: string | null = null
  let explicitProject = false
  const output: OutputMode = { human: false, compact: true, progress_only: false }
  while (args[0]?.startsWith('-') && !['--help', '-h'].includes(args[0])) {
    const option = args.shift()
    if (option === '-P' || option === '--project') {
      projectId = args.shift() || null
      if (!projectId) throw new Error('Project option needs an id')
      explicitProject = true
    } else if (option === '--human') output.human = true
    else if (option === '--compact' || option === '-c') output.compact = true
    else if (option === '--no-compact') output.compact = false
    else if (option === '--progress-only') output.progress_only = true
    else throw new Error(`Unknown root option ${option}`)
  }
  output.human = output.human && !output.compact && !output.progress_only
  output.compact = output.compact || output.progress_only
  return { projectId, explicitProject, output }
}

/** `tools run|extensions|manifest`. */
async function toolsCommand(cli: Cli, rest: string[]): Promise<number> {
  const { root } = cli
  const { env } = cli
  const { out } = cli
  const { name } = cli
  const { data } = cli
  const { state } = cli
  const { execute } = cli
  if (rest[0] === 'run')
    return execute(['python3', join(root, 'native/st-sdk/tools_run.py'), ...rest.slice(1)], env)
  if (rest[0] === 'extensions' && (rest.includes('--help') || rest.includes('-h'))) {
    out(config.commandHelp.tools.replaceAll('{cli}', name))
    return 0
  }
  const extensions = catalog(data, state, CORE, cli.collab)
  if (rest[0] === 'extensions') {
    const check = rest.includes('--check')
    const context = check ? commandContext(cli) : undefined
    out(
      json({
        contract_version: 1,
        extensions: extensions.map((e) => ({
          id: e.binding.id,
          owner: e.binding.owner,
          namespace: e.binding.namespace,
          version: e.manifest.version,
          ...(check
            ? checkExtension(
                e,
                cli.projects().find((p) => p.id === e.binding.owner)?.root,
                cli,
                env,
                context,
              )
            : { status: e.status, diagnostic: 'Runtime not checked' }),
        })),
      }),
    )
    return 0
  }
  if (rest[0] !== 'manifest') {
    out(config.commandHelp.tools.replaceAll('{cli}', name))
    return rest.includes('--help') ? 0 : 2
  }
  const { values } = parseArgs({
    args: rest.slice(1),
    options: {
      surface: { type: 'string' },
      discover: { type: 'string' },
      density: { type: 'string' },
      format: { type: 'string' },
      task: { type: 'string' },
      agent: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    out(
      `${name} tools manifest --surface ID | --discover WORD | --density core|full [--profile agent_startup] [--project ID] [--format json|inject]`,
    )
    return 0
  }
  const rows = [
    ...new Map(
      [
        ...usage.filter((row) => listed(cli, row.surface.split('.')[1])),
        ...discoverable(extensions, cli).flatMap((e) =>
          e.status === 'unverified'
            ? e.manifest.usage.map((row) =>
                e.binding.projects ? { ...row, projects: e.binding.projects } : row,
              )
            : [],
        ),
      ].map((row) => [row.surface, row]),
    ).values(),
  ] as Record<string, unknown>[]
  // --project: the startup block leaves out the tools another project owns (jobs, neri,
  // portfolio); surface and discover lookups name no project and still find everything.
  const found = rows.filter((row) => {
    if (
      values.project !== undefined &&
      Array.isArray(row.projects) &&
      !row.projects.includes(values.project)
    )
      return false
    return values.surface
      ? row.surface === values.surface
      : values.discover
        ? JSON.stringify(row).toLowerCase().includes(values.discover.toLowerCase())
        : values.task
          ? (row.task_types as string[] | undefined)?.includes(values.task)
          : values.density === 'full' || row.tier === 'mandate' || row.tier === 'guardrail'
  })
  if (!found.length && (values.surface || values.discover))
    throw new Error(`No tool surface matches ${values.surface || values.discover}`)
  // Apply owner startup copy only after capability and project filtering. Guests
  // have their own instructions, including a narrower browser command set.
  const compact =
    !cli.collab &&
    values.profile === 'agent_startup' &&
    values.density !== 'full' &&
    !values.surface &&
    !values.discover &&
    !values.task
  if (values.format === 'json') out(json({ manifest_version: 1, tools: found }))
  else
    for (const row of found) {
      if (compact && Object.hasOwn(config.startupNotes, String(row.surface))) {
        out(`${row.cmd} — ${config.startupNotes[row.surface as keyof typeof config.startupNotes]}`)
        continue
      }
      out(`${row.surface}: ${row.cmd}${row.when ? ` — ${row.when}` : ''}`)
      const notes = (row.precautions as string[]) ?? []
      if (compact && notes.length) out(`  ${notes.join(' · ')}`)
      else for (const note of notes) out(`  ${note}`)
    }
  return 0
}

/** `db`: read-only queries over Aico's stores. */
async function dbCommand(cli: Cli, rest: string[]): Promise<number> {
  const { env } = cli
  const { out } = cli
  const { name } = cli
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      store: { type: 'string' },
      target: { type: 'string', short: 't' },
      limit: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help || !positionals.length) {
    out(
      config.commandHelp.db
        .replaceAll('{cli}', name)
        .replaceAll('{stores}', Object.keys(config.stores).join(', ')),
    )
    return 0
  }
  const store = values.store || 'tasks'
  const filename = config.stores[store as keyof typeof config.stores]
  if (!filename) throw new Error(`Unknown store ${store}`)
  const dir = aicoDataDir(env)
  const table = positionals[1]
  const identifier = () => {
    if (!table || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table))
      throw new Error('A table name is required')
    return `"${table}"`
  }
  const limit = Number(positionals[2] || values.limit || 5)
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error('Sample limit is 1 to 1000')
  let sql: string
  switch (positionals[0]) {
    case 'tables':
      sql = "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name"
      break
    case 'schema':
      sql = `SELECT sql FROM sqlite_schema WHERE name='${identifier().slice(1, -1)}'`
      break
    case 'count':
      sql = `SELECT count(*) AS count FROM ${identifier()}`
      break
    case 'sample':
      sql = `SELECT * FROM ${identifier()} LIMIT ${limit}`
      break
    case 'query':
      sql = values.target || positionals.slice(1).join(' ')
      break
    default:
      throw new Error(
        `db: unknown command ${positionals[0]} (read-only: tables, schema, count, sample, query)`,
      )
  }
  out(json(readQuery(join(dir, filename), sql)))
  return 0
}

/** `mockup add FILE` / `mockup remove ID`: put a design (HTML, SVG, image, PDF, Markdown, Mermaid) in
 * the Designs tab of Aico's Workbench, or take it off. The web server tells the kind from the name. */
async function mockupCommand(cli: Cli, rest: string[]): Promise<number> {
  const { root } = cli
  const { env } = cli
  const { cwd } = cli
  const { out } = cli
  const { name } = cli
  const { options } = cli
  const { values, positionals } = parseArgs({
    args: rest.slice(1),
    allowPositionals: true,
    options: {
      project: { type: 'string' },
      title: { type: 'string' },
      note: { type: 'string' },
      session: { type: 'string' },
      'no-ask': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if ((rest[0] !== 'add' && rest[0] !== 'remove') || values.help) {
    out(config.commandHelp.mockup.replaceAll('{cli}', name))
    return values.help ? 0 : 2
  }
  if (rest[0] === 'remove') {
    if (!positionals[0] || !values.project) throw new Error('mockup remove needs ID --project ID')
    const response = await (options.fetcher ?? fetch)(
      `${apiBase(root, env)}/mockups/${encodeURIComponent(positionals[0])}?project=${encodeURIComponent(values.project)}`,
      { method: 'DELETE' },
    )
    const body = (await response.json()) as { detail?: string }
    if (!response.ok)
      throw new Error(body.detail || `Design was not removed: HTTP ${response.status}`)
    out(json(body))
    return 0
  }
  if (!positionals[0] || !values.project || !values.title)
    throw new Error('mockup add needs FILE --project ID --title TITLE')
  const candidate = (
    values.session ||
    (options.ownEnv ?? withOwnWidget)(env).AICO_WIDGET_ID ||
    env.AICO_SESSION_ID ||
    ''
  ).replace(/^aico-widget-/, '')
  const response = await (options.fetcher ?? fetch)(`${apiBase(root, env)}/mockups`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: json({
      project: values.project,
      title: values.title,
      note: values.note || '',
      name: basename(positionals[0]),
      data: readFileSync(resolve(cwd, positionals[0])).toString('base64'),
      session: /^[0-9a-f]{8}$/.test(candidate) ? candidate : null,
      ...(values['no-ask'] ? { ask: false } : {}),
    }),
  })
  const body = (await response.json()) as { detail?: string; pageUrl?: string }
  if (!response.ok) throw new Error(body.detail || `Design was not saved: HTTP ${response.status}`)
  if (body.pageUrl) {
    const identity = JSON.parse(readFileSync(join(root, 'project.identity.json'), 'utf8'))
    const host = identity.hosts?.browser_frontend
    const browserBase = env.AICO_WEB_URL || (host ? `https://${host}` : apiBase(root, env))
    body.pageUrl = new URL(body.pageUrl, browserBase).href
  }
  out(json(body))
  return 0
}

/** `monitor`: a few read-only system views. */
/** The two lines an agent needs from /proc; `--json` keeps the raw readings. */
export function monitorSummary(reading: {
  load: number[]
  uptime: number
  memory: string
  pressure: string
}): string {
  const kb = (field: string) =>
    Number(new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(reading.memory)?.[1] ?? 0)
  const gb = (value: number) => (value / 1024 / 1024).toFixed(1)
  const hours = Math.floor(reading.uptime / 3600)
  const swapUsed = kb('SwapTotal') - kb('SwapFree')
  const stalled = /^some avg10=([\d.]+)/m.exec(reading.pressure)?.[1] ?? '?'
  return [
    `Load ${reading.load.join(' ')} (1, 5, 15 min), up ${Math.floor(hours / 24)}d ${hours % 24}h`,
    `Memory ${gb(kb('MemAvailable'))} of ${gb(kb('MemTotal'))} GB free, swap used ${gb(swapUsed)} GB, stalled on memory ${stalled}% of the last 10 s`,
  ].join('\n')
}

async function monitorCommand(cli: Cli, rest: string[]): Promise<number> {
  const { env } = cli
  const { out } = cli
  const { name } = cli
  const { execute } = cli
  if (!rest[0] || rest.includes('--help')) {
    out(config.commandHelp.monitor.replaceAll('{cli}', name))
    return 0
  }
  if (rest[0] === 'status' || rest[0] === 'system-info') {
    const reading = {
      load: loadavg(),
      uptime: uptime(),
      memory: readFileSync('/proc/meminfo', 'utf8'),
      pressure: readFileSync('/proc/pressure/memory', 'utf8'),
    }
    out(rest.includes('--json') ? json(reading) : monitorSummary(reading))
  } else if (rest[0] === 'connections')
    return execute(['ss', rest.includes('--all') ? '-tuna' : '-tuln'], env)
  else if (rest[0] === 'mounts') out(readFileSync('/proc/mounts', 'utf8'))
  else if (rest[0] === 'processes')
    return rest.includes('--all')
      ? execute(['ps', '-eo', 'pid,ppid,comm,rss', '--sort=-rss'], env)
      : execute(['sh', '-c', 'ps -eo pid,ppid,comm,rss --sort=-rss | head -n 21'], env)
  else
    throw new Error(
      `monitor ${rest[0]}: dropped; use status, connections, processes, mounts or ${name} logs UNIT`,
    )
  return 0
}

/** `service restart` as deploy options: a restart means the web server and workers restart even with nothing changed. A plain or full deploy restarts only what changed; --scope worker forces them, Tether still only when behind. */
function restartArgs(args: string[]): string[] {
  const named = args.findIndex((arg) => arg === '--scope' || arg.startsWith('--scope='))
  const inline = args[named]?.startsWith('--scope=')
  const scope = named < 0 ? 'full' : inline ? args[named].slice('--scope='.length) : args[named + 1]
  if (scope !== 'full') return args
  if (named < 0) return args.includes('--worker') ? args : [...args, '--scope', 'worker']
  const rest = [...args]
  rest.splice(named, inline ? 1 : 2, '--scope', 'worker')
  return rest
}

/** `service`: the service tools, falling back to the deploy script when they ask. */
async function serviceCommand(cli: Cli, rest: string[]): Promise<number> {
  const { env } = cli
  const { root } = cli
  const { selectedEnv } = cli
  const { execute } = cli
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`
  const serviceEnv = {
    ...selectedEnv,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus`,
  }
  const code = await execute([join(root, 'native/service-tools/st-service'), ...rest], serviceEnv)
  if (code === 3 && rest[0] === 'rebuild') return delegateToAico(cli, ['deploy', ...rest.slice(1)])
  if (code === 3 && rest[0] === 'restart')
    return delegateToAico(cli, ['deploy', ...restartArgs(rest.slice(1))])
  if (code === 3 && ['result', 'wait'].includes(rest[0]))
    return delegateToAico(cli, ['deploy', ...rest])
  return code
}

/** A catalogued extension: its own help, or run its executable as the caller. */
async function extensionCommand(
  cli: Cli,
  extension: ReturnType<typeof catalog>[number],
  verb: string,
  rest: string[],
): Promise<number> {
  const { env, out } = cli
  const help = extension.status === 'collision' ? null : passiveHelp(extension, rest)
  if (help !== null) {
    if (cli.collab) executable(extension, undefined, cli)
    out(help)
    return 0
  }
  if (extension.status !== 'unverified') throw new Error(`Extension ${verb}: ${extension.status}`)
  const projects = cli.projects()
  const childEnv = extensionEnvironment(extension.binding, env, commandContext(cli))
  const session =
    env.CODEX_THREAD_ID ||
    env.CODEX_SESSION_ID ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CLAUDE_SESSION_ID ||
    env.PI_SESSION_ID
  const provider =
    env.CODEX_THREAD_ID || env.CODEX_SESSION_ID
      ? 'codex_cli'
      : env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID
        ? 'claude_code'
        : env.PI_SESSION_ID
          ? 'pi'
          : 'hostname'
  const slug =
    provider === 'codex_cli' ? 'codex' : provider === 'claude_code' ? 'claude-code' : 'pi'
  childEnv.ST_CALLER_IDENTITY = JSON.stringify(
    session
      ? { member_id: `${provider}:${slug}:${session}`, provider, session_id: session }
      : { member_id: hostname(), provider },
  )
  return cli.execute(
    [
      executable(extension, projects.find((p) => p.id === extension.binding.owner)?.root, cli),
      ...(extension.binding.arguments ?? []),
      ...rest,
    ],
    childEnv,
  )
}

export async function main(argv: string[], options: Options = {}): Promise<number> {
  const root =
    options.root ??
    process.env.AICO_REPO_ROOT ??
    resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const env = options.env ?? process.env,
    cwd = options.cwd ?? process.cwd(),
    execute = options.execute ?? run
  const out = options.out ?? console.log,
    err = options.err ?? console.error
  const state =
    env.SUMMITFLOW_SERVICE_STATE_ROOT || join(env.HOME || homedir(), '.summitflow/services')
  const data = join(root, 'packages/cli/data')
  const name = env.AICO_CLI_NAME === 'aico' ? 'aico' : 'st'
  let projects: ReturnType<typeof registryProjects> | undefined
  const cli: Cli = {
    root,
    env,
    cwd,
    execute,
    out,
    err,
    options,
    name,
    data,
    state,
    collab: collabInstallation(root, env),
    projects: () => (projects ??= registryProjects(env)),
    selectedEnv: env,
    projectId: null,
    output: { human: false, compact: true, progress_only: false },
  }
  const delegate = (args: string[]) => delegateToAico(cli, args)
  try {
    const args = [...argv]
    const parsed = parseRootOptions(args)
    const { output, explicitProject } = parsed
    let { projectId } = parsed
    const [verb, ...rest] = args
    if (verb === 'help' && rest[0]) return main([rest[0], '--help'], options)
    if (!verb || ['help', '--help', '-h'].includes(verb)) {
      out(rootHelp(cli))
      return verb ? 0 : 2
    }
    if (verb === 'overview') {
      out(projectOverview(rest, projectId, cwd, env, cli.collab))
      return 0
    }
    if (verb === 'protection' && rest[0] === 'machines') {
      if (rest.length > 1) {
        if (rest.length !== 2 || !['--help', '-h'].includes(rest[1] ?? ''))
          throw new Error('Use st protection machines.')
        out(
          'st protection machines shows the last reported inventory. An offline machine may have changed.',
        )
        return 0
      }
      const response = await (options.fetcher ?? fetch)(
        `${apiBase(root, env)}/collab/releases/peers`,
        { redirect: 'error' },
      )
      if (!response.ok) throw new Error('Could not read the owner’s linked installs.')
      const result = (await response.json()) as { local: unknown; peers: unknown[] }
      out(json(result))
      return 0
    }
    if (verb === 'collab-release')
      return execute(['python3', join(root, 'scripts/collab-release.py'), ...rest], env)
    // -P wins; else the registered project holding cwd; else the id this session inherited.
    const metadata =
      verb === 'tools' && ['manifest', 'extensions'].includes(rest[0]) && !rest.includes('--check')
    if (!explicitProject && !metadata) {
      let known: ReturnType<typeof registryProjects> = []
      try {
        known = cli.projects()
      } catch {}
      const here = known
        .filter((p) => cwd === p.root || cwd.startsWith(`${p.root}/`))
        .sort((a, b) => b.root.length - a.root.length)[0]
      projectId = here?.id ?? (env.AICO_PROJECT_ID || env.ST_PROJECT_ID || null)
    }
    if (projectId)
      cli.selectedEnv = { ...env, AICO_PROJECT_ID: projectId, ST_PROJECT_ID: projectId }
    cli.projectId = projectId
    cli.output = output
    if (verb === 'protection' || (verb === 'backup' && rest[0] === 'project')) {
      const command = verb === 'backup' ? rest.slice(1) : rest
      if (command.some((value) => value === '--project' || value.startsWith('--project=')))
        throw new Error('Choose the project with st -P PROJECT protection.')
      return execute(
        [
          'python3',
          '-B',
          join(root, 'packages/ops/scripts/project_protection.py'),
          ...(projectId ? ['--project', projectId] : []),
          ...command,
        ],
        env,
      )
    }
    const aicoOnly = name === 'aico' && AICO_ONLY.has(verb)
    if (verb in config.removed && !aicoOnly) {
      err(`${name} ${verb}: ${config.removed[verb as keyof typeof config.removed]}.`)
      return 2
    }
    const localSession = () => {
      const local = (options.ownEnv ?? withOwnWidget)(env)
      return {
        port: localBackendPort(env, join(root, 'project.identity.json')),
        widget: local.AICO_WIDGET_ID || local.AICO_SESSION_ID,
        fetcher: options.fetcher ?? fetch,
      }
    }
    if (verb === 'sessions' && rest[0] === 'coordinate') {
      return coordinate(rest.slice(1), {
        ...localSession(),
        readStdin,
        out,
        err,
      })
    }
    // Commands whose help the dispatcher owns: their own code has none, or would act first.
    const own = config.commandHelp[verb as keyof typeof config.commandHelp]
    if (own && ['--help', '-h', 'help'].includes(rest[0] ?? '')) {
      out(
        own.replaceAll('{cli}', name).replaceAll('{stores}', Object.keys(config.stores).join(', ')),
      )
      return 0
    }
    // `X sub --help` asks about X: never let the sub-command take --help as a name or act on it.
    // What follows `routines add ... --command` is the routine's own command line (df -h).
    const stop = verb === 'routines' && rest[0] === 'add' ? rest.indexOf('--command') : -1
    const scanned = stop >= 0 ? rest.slice(0, stop) : rest
    const beforeDashes = scanned.includes('--') ? scanned.slice(0, scanned.indexOf('--')) : scanned
    if (beforeDashes.slice(1).some((word) => ['--help', '-h'].includes(word))) {
      // wait has help per kind and send explains TO; the rest are one line of the sessions help.
      if (verb === 'sessions' && rest[0] === 'send') {
        out('Use a name from st sessions agents, or NAME@HOST to distinguish machines.')
        return execute(['aico-hook', 'sessions', 'send', '--help'], env)
      }
      if (verb === 'sessions' && rest[0] !== 'wait') return main(['sessions', '--help'], options)
      if (!OWN_SUBCOMMAND_HELP.has(verb) && (NATIVE.has(verb) || ALIASES[verb] || aicoOnly))
        return delegate([ALIASES[verb]?.[0] ?? verb, '--help'])
    }
    if (verb === 'tools') return await toolsCommand(cli, rest)
    if (verb === 'db') return await dbCommand(cli, rest)
    if (verb === 'mockup') return await mockupCommand(cli, rest)
    if (verb === 'declare') return execute([HOST_STEWARD, 'declare', ...rest], env)
    if (verb === 'notify')
      return notify(rest, {
        // Notices are taken only from loopback, so the public AICO_WEB_URL is not used.
        api: apiBase(root, env.AICO_API_BASE ? env : { ...env, AICO_WEB_URL: undefined }),
        source: projectId,
        fetcher: options.fetcher ?? fetch,
        readStdin: () => readStdin(),
        out,
        err,
      })
    if (verb === 'monitor') return await monitorCommand(cli, rest)
    if (verb === 'aico' && rest[0] === 'remote')
      return await remoteCommand(rest.slice(1), {
        out,
        project: explicitProject ? (projectId ?? undefined) : undefined,
        create: (params) => main(['aico', 'create', ...params], options),
      })
    if (verb === 'aico')
      return execute(['python3', join(root, config.rootHelper), ...rest], {
        ...cli.selectedEnv,
        ST_EXTENSION_CONTEXT: json(commandContext(cli)),
      })
    if (verb === 'sessions') {
      if (rest[0] === 'agents') {
        const filters = agentFilters(rest.slice(1))
        const sessions = await (options.agents ?? directory)(env)
        if (cli.collab) {
          try {
            includePeers(sessions, await approvedPeers(localSession()))
          } catch {
            err('Showing local agents only. Check st sessions coordinate list for approved peers.')
          }
        }
        const rows = listAgents(
          sessions,
          filters.target,
          explicitProject ? projectId : undefined,
          filters,
        )
        out(rows.join('\n') || 'No open agents.')
        return 0
      }
      if (rest[0] === 'send' && rest[1] && namedTarget(rest[1])) {
        rest[1] = agentTarget(await (options.agents ?? directory)(env), rest[1])
      }
      if (['send', 'ack', 'confirm', 'inbox', 'may-disrupt'].includes(rest[0]))
        return execute(['aico-hook', 'sessions', ...rest], env)
      if (rest[0] === 'wait')
        return execute(['python3', join(root, config.rootHelper), 'wait', ...rest.slice(1)], env)
      // list|show|events: the old name of `recent`, kept for scripts that still call it.
      return execute(['tether', 'history', ...rest], env)
    }
    // Bare `recent` (or only flags, like --limit 5) lists.
    if (verb === 'recent')
      return execute(
        [
          'tether',
          'history',
          ...(!rest[0] || (rest[0].startsWith('-') && !['--help', '-h'].includes(rest[0]))
            ? ['list']
            : []),
          ...rest,
        ],
        env,
      )
    if (verb === 'tether')
      return execute([join(root, 'packages/tether/scripts/st-tether'), ...rest], env)
    if (verb === 'status')
      return execute([join(root, 'packages/web-server/scripts/st-status'), ...rest], env)
    if (
      (verb === 'delivery' && rest[0] === 'sync') ||
      // Plain Team reads are session-independent. Recover the calling session
      // for every action so new writes cannot silently lose their attribution.
      (verb === 'team' && (rest[0] !== 'read' || rest.includes('--agent'))) ||
      ['plan', 'roadmap', 'timeline'].includes(verb)
    ) {
      cli.selectedEnv = (options.ownEnv ?? withOwnWidget)(cli.selectedEnv)
    }
    if (verb === 'mandates')
      return delegate([
        'context',
        'deliver',
        '--tool',
        env.CODEX_THREAD_ID ? 'codex' : env.CLAUDE_CODE_SESSION_ID ? 'claude-code' : 'pi',
        ...rest,
      ])
    if (verb === 'vcs') {
      if (rest[0] === 'publish') return delegate(['publish', ...rest.slice(1)])
      if (rest[0] === 'deliver') return main(['github-delivery', ...rest.slice(1)], options)
      throw new Error(
        `${name} vcs: use ${name} publish for publication or git for local inspection`,
      )
    }
    if (verb === 'git') return execute(['git', ...rest], env)
    if (verb === 'service') return await serviceCommand(cli, rest)
    if (verb === 'skills')
      return execute([join(root, 'native/service-tools/st-skills'), ...rest], cli.selectedEnv)
    if (aicoOnly) return delegate([verb, ...rest])
    if (verb === 'projects')
      return delegate(
        ['projects', ...(rest.length ? rest : ['list'])].filter(
          (x) => !['--json', '-v', '--verbose'].includes(x),
        ),
      )
    if (verb === 'backup' && rest[0] === 'status')
      return delegate(['backups', 'list', ...rest.slice(1)])
    if (ALIASES[verb])
      return delegate([
        ...ALIASES[verb],
        ...rest,
        ...(projectId && ['snap', 'snaps', 'rollback'].includes(verb)
          ? ['--project', projectId]
          : []),
      ])
    if (verb === 'prompt' && !output.compact && !output.human)
      return delegate(['prompt', ...rest, '--json'])
    if (NATIVE.has(verb)) return delegate([verb, ...rest])
    const extensions = catalog(data, state, CORE, cli.collab)
    const extension = extensions.find((e) => e.binding.namespace === verb)
    if (extension) return await extensionCommand(cli, extension, verb, rest)
    const tools = discoverable(extensions, cli).map((e) => e.binding.namespace)
    const near = nearest(verb, [
      ...config.aicoHelp.flatMap((g) => g.commands.map(([c]) => c)).filter((c) => listed(cli, c)),
      ...tools,
    ])
    throw new Error(
      `Unknown command ${verb}${near ? ` (did you mean ${near}?)` : ''}; use ${name} --help`,
    )
  } catch (error) {
    err(`${env.AICO_CLI_NAME === 'aico' ? 'aico' : 'st'}: ${(error as Error).message}`)
    return 2
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error((error as Error).message)
      process.exitCode = 1
    },
  )

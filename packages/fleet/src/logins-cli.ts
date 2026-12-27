import { spawn, spawnSync } from 'node:child_process'
import { fstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localBackendPort } from '@aico/shared/data-dir'
import { DEFAULT_LOGIN_ROLE } from '@aico/shared/tool-login'
import { probeLoginPage } from './login-probe'
import {
  LOGIN_KINDS,
  type LoginCaller,
  LoginError,
  type LoginKind,
  type LoginStore,
  labChildProgram,
  labIdentity,
  labPayload,
  loginMachine,
  loginName,
  loginPage,
  loginPolicy,
  type ProjectReader,
} from './logins'
import { LoginClient, loginPeers } from './logins-client'
import { readUsersConfigSummary, type UsersConfigEntry } from './logins-scope'
import { privateFile } from './secret-files'

type LoginLine = {
  name: string
  kind?: string
  available?: boolean
  fix?: string
  state?: string
  usable?: boolean
}

/** The list an agent scans for a name; the rest is one `aico logins list NAME` away. */
function loginLines(logins: LoginLine[]): string {
  const lines = logins.map(
    ({ name, kind, available, fix, state, usable }) =>
      `${name}  ${kind ?? 'login'}  ${available === false ? (fix ?? 'not usable') : usable === false ? state : 'usable'}`,
  )
  return `${lines.join('\n')}\n`
}

/** `lab enroll` makes lab logins; set refuses them. The first kind is set's default. */
const SETTABLE_KINDS = LOGIN_KINDS.filter((kind) => kind !== 'lab login').join(', ')

export const LOGINS_USAGE = `Usage: aico logins <command> (also st logins)
Logins live in Aico's private secrets folder. Values enter through hidden input or stdin.
  list [TEXT] [--json]                every login, one line each: name, kind, then "usable" or the
                                      command that makes it usable. With TEXT (part of a name) or
                                      --json: the matching ones in full as JSON, no values, with
                                      state (Unused: no session has yet), usable and what is missing
  show NAME                           metadata and recent activity, no value (NAME or an account
                                      login's site name)
  allow NAME [--role ROLE | --session ID] [--machine NAME]
                                      site logins: give yourself (or ROLE; a coordinator: session ID) what
                                      is missing to use NAME: machine, role or session. Logged; no owner step
  edit NAME [--notes TEXT] [--kind KIND] [--login-url URL] [--site NAME] [--program PATH] [--no-program PATH]
                                      fix notes, the kind (owner, not a site login), the login page, the site name
                                      or the programs lab run may hand it to; the login page is
                                      checked for a password field. Logged; prints what show prints
  add NAME [--kind KIND]              save a new local login from a trusted issuer's stdout or hidden input.
                                      API key (default), password or tool login. No replacement, sharing
                                      or agent read access. Do not put values in commands or chat.
  recipient NAME --to /absolute/new-file
                                      save only the public age recipient of a local identity added
                                      to Logins. Local owner or personal agent session. No secret access.
  set NAME [--kind KIND] [--notes TEXT] owner, hidden prompt; a tool's own grant, piped stdin. KIND: ${SETTABLE_KINDS}
  set NAME --account --username USER --login-url URL [--notes TEXT]
                                      account login (username, password, login page); the
                                      password comes from hidden input; saved as lab target NAME
  rotate NAME                         replace through hidden input or stdin (not a key or tool login)
  get NAME                            only to an owner-only file; never a session log
  run --with NAME[=ENV] ... -- CMD      inject into one command's environment
  delivery-status RESEND_LOGIN --message UUID --from EMAIL [--request ID]
  request-read --project PROJECT [--reader both|metadata|d1|READER] [--off]
                                      Request Cloudflare backup access from an authorized person in Aico.
                                      Defaults to both standard readers. Use the configured reader name for
                                      a backup-only database. To stop one, add --off. No token input.
  project-read NAME --project PROJECT [--off]
                                      owner on this hub only. Enable or stop the configured Cloudflare reader.
                                      For a new D1 reader add --account ID --database UUID and enter the
                                      dedicated D1 Read token at the hidden prompt. No token for metadata.
  grant|revoke NAME --machine NAME | --role ROLE     logged on the login
  assign SESSION --target TARGET ...  coordinator or hunter coordinator: replaces a session's test
                                      logins; logged; no owner step
  unassign SESSION                    removes all target access
  hunters-ok NAME on|off              owner only: opens or closes a real account to hunters; logged
  assignments                        list assignments
  remove NAME                         owner only; type the name to confirm
  lab refs [--target TARGET] [--kind KIND]  assigned target references, no values
  lab enroll|refresh|patch --target TARGET --actor ACTOR [--kind synthetic|temporary|account]
      [--expires-at ISO] [--input FILE|-]   private fields JSON; stdin by default
  lab run --target TARGET --request FILE -- /absolute/child [ARGS]
      selected fields through AGENT_HUB_LAB_CREDENTIAL_FD; no child output. Only to the
      shared adapters and the login's own programs (edit --program); PYTHON -I SCRIPT
      counts as SCRIPT
Who does what:
  Owner: saves usernames and passwords, removes logins, owns API, backup and tool keys.
  Personal agents can add a new local login from an authorized issuer and fix saved site settings.
  Coordinators and hunter coordinators: also give hunters test logins (assign), no owner step.
  Hunters (restricted roles): use test logins for their sites; a missing one is asked of their
  coordinator, never the owner. The owner's real accounts stay closed to them unless the owner
  marked that login hunters OK on the Logins page.
Ask the owner for missing authorization or a sign-in step. Never ask for a value in chat.`

/** One command's lines of the usage above, so `aico logins edit --help` answers about edit. */
function commandUsage(command: string): string {
  const named = (line: string) => {
    const word = line.match(/^ {2}(\S+)/)?.[1]
    return word?.split('|').includes(command)
  }
  const lines = LOGINS_USAGE.split('\n')
  const picked = lines.filter((line, index) => {
    if (named(line)) return true
    // A continuation line belongs to the command above it.
    if (!/^ {3,}/.test(line)) return false
    for (let i = index - 1; i >= 0; i--) if (!/^ {3,}/.test(lines[i])) return named(lines[i])
    return false
  })
  return picked.length ? `${picked.join('\n')}\n` : `${LOGINS_USAGE}\n`
}

export interface TrustedSessionMetadata {
  projectId?: string
  ownerEmail?: string
  collaborator?: boolean
}

function isProjectAllowedForUser(user: UsersConfigEntry, project: string): boolean {
  if (user.role === 'owner') return true
  const granted = user.permissions?.projects
  if (granted === 'all') return true
  if (!Array.isArray(granted)) return false
  const needle = project.trim().toLowerCase()
  return granted.some((item) => typeof item === 'string' && item.trim().toLowerCase() === needle)
}

function parseBoolFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

function envPair(pairs: readonly string[], key: string): string | undefined {
  const prefix = `${key}=`
  const hit = pairs.find((pair) => pair.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : undefined
}

/**
 * Recover caller identity and scope metadata from trusted session/env sources.
 * Never log /proc data.
 */
export function loginCaller(
  env: NodeJS.ProcessEnv = process.env,
  lookupSession?: (session: string, env: NodeJS.ProcessEnv) => TrustedSessionMetadata | null,
): LoginCaller {
  let session = (env.AICO_WIDGET_ID || env.AICO_SESSION_ID)?.replace(/^aico-widget-/, '') || ''
  let role = env.ST_WORK_ROLE || ''
  let envProject = env.AICO_PROJECT_ID || env.AICO_PROJECT || env.ST_PROJECT_ID || ''
  let envEmail = env.AICO_USER_EMAIL || ''
  let envCollab = env.AICO_COLLABORATOR || ''
  const hadExplicitSession = Boolean(session)
  let pid = process.ppid
  const needWalk =
    !session || !role || (env === process.env && (!envProject || !envEmail || !envCollab))
  for (let depth = 0; needWalk && depth < 32 && pid > 1; depth++) {
    if (session && role && envProject && envEmail && envCollab) break
    if (!hadExplicitSession && env !== process.env && session && role) break
    try {
      const pairs = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
      const ancSession = (
        envPair(pairs, 'AICO_WIDGET_ID') || envPair(pairs, 'AICO_SESSION_ID')
      )?.replace(/^aico-widget-/, '')
      if (!session && ancSession) session = ancSession
      // Never inherit metadata from an unrelated ancestor session (or parent harness in isolated env tests).
      const sameSession = Boolean(session) && ancSession === session
      const inheritScope = env === process.env || (hadExplicitSession && sameSession)
      if (!hadExplicitSession || sameSession) {
        role ||= envPair(pairs, 'ST_WORK_ROLE') || ''
        if (inheritScope && (sameSession || !ancSession)) {
          envProject ||=
            envPair(pairs, 'AICO_PROJECT_ID') ||
            envPair(pairs, 'AICO_PROJECT') ||
            envPair(pairs, 'ST_PROJECT_ID') ||
            ''
          envEmail ||= envPair(pairs, 'AICO_USER_EMAIL') || ''
          envCollab ||= envPair(pairs, 'AICO_COLLABORATOR') || ''
        }
      }
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      pid = Number(
        stat
          .slice(stat.lastIndexOf(')') + 1)
          .trim()
          .split(/\s+/)[1],
      )
    } catch {
      break
    }
  }

  const machine = loginMachine()
  const hostLower = (env.AICO_HOST_NAME || machine).trim().toLowerCase()
  const usersState = readUsersConfigSummary(env)
  const explicitCollab = parseBoolFlag(envCollab)
  const multiUser = usersState !== null
  const hosts = new Set([hostLower, machine.trim().toLowerCase()])
  const sharedHost =
    usersState?.malformed ||
    [...hosts].some((host) => host.startsWith('collab-')) ||
    usersState?.users.some(
      (u) =>
        u.role === 'collaborator' &&
        (u.executionHosts === 'all' || u.executionHosts.some((host) => hosts.has(host))),
    )
  const agent = Boolean(session || role)
  const sessionMeta =
    session && (lookupSession || sharedHost || explicitCollab || multiUser)
      ? (lookupSession ?? tetherSessionMeta)(session, env)
      : null

  let userEmail = (sessionMeta?.ownerEmail?.trim() || envEmail.trim()).toLowerCase() || undefined
  let project = (sessionMeta?.projectId?.trim() || envProject.trim()).toLowerCase() || undefined

  const matchedUser =
    userEmail && usersState && !usersState.malformed
      ? usersState.users.find((u) => u.email === userEmail)
      : undefined
  const unresolvedOwner =
    matchedUser?.role !== 'owner' || (session && !sessionMeta?.ownerEmail?.trim())
  const collaborator =
    explicitCollab ||
    sessionMeta?.collaborator === true ||
    matchedUser?.role === 'collaborator' ||
    (multiUser && !!userEmail && !matchedUser) ||
    (sharedHost && agent && unresolvedOwner)

  if (collaborator) {
    if (
      (multiUser && (!matchedUser || usersState.malformed)) ||
      (sharedHost && !sessionMeta?.ownerEmail && matchedUser?.role !== 'collaborator')
    ) {
      // Unrecognized email on a multi-user hub must fail closed as unresolved collaborator identity.
      userEmail = undefined
    }
    if (
      matchedUser?.role === 'collaborator' &&
      project &&
      !isProjectAllowedForUser(matchedUser, project)
    ) {
      project = undefined
    }
  }

  return {
    machine,
    role: role || DEFAULT_LOGIN_ROLE,
    ...(session ? { session } : {}),
    ...(project ? { project } : {}),
    ...(userEmail ? { userEmail } : {}),
    ...(collaborator ? { collaborator: true } : {}),
    ...(agent && !sharedHost && !collaborator ? { personalOwnerAgent: true } : {}),
    owner: !session && !role && !collaborator && !!process.stdin.isTTY,
  }
}
async function secretInput(): Promise<string> {
  if (!process.stdin.isTTY) {
    const parts: Buffer[] = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > loginPolicy.maxValueBytes) throw new LoginError('Login value is too large')
      parts.push(Buffer.from(chunk))
    }
    return Buffer.concat(parts)
      .toString()
      .replace(/\r?\n$/, '')
  }
  process.stderr.write('Value (hidden): ')
  process.stdin.setRawMode(true)
  process.stdin.resume()
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      const onData = (chunk: Buffer) => {
        for (const char of chunk.toString()) {
          if (char === '\u0003') {
            cleanup()
            reject(new LoginError('Cancelled'))
            return
          }
          if (char === '\r' || char === '\n') {
            cleanup()
            resolve(value)
            return
          }
          if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
          else value += char
          if (Buffer.byteLength(value) > loginPolicy.maxValueBytes) {
            cleanup()
            reject(new LoginError('Login value is too large'))
            return
          }
        }
      }
      const cleanup = () => process.stdin.off('data', onData)
      process.stdin.on('data', onData)
    })
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stderr.write('\n')
  }
}
export interface LoginsIo {
  out(text: string): void
  err(text: string): void
  caller: LoginCaller
  input(): Promise<string>
  outputSafe(): boolean
  readerPipe?(): boolean
  jobUnit?(): string
  execute(command: string[], env: NodeJS.ProcessEnv, bundle?: string): Promise<number>
  /** Checks a login page for a password field (login-probe.ts). */
  probe(url: string): Promise<{ warning: string }>
  /** Whether Tether lists this session as a coordinator. */
  coordinates(session: string, env: NodeJS.ProcessEnv): boolean
  /** Optional lookup for the session's trusted project id from Tether when env lacked it. */
  sessionProject?(session: string, env: NodeJS.ProcessEnv): string | undefined
  localSession?(session: string, env: NodeJS.ProcessEnv): boolean
}
function tetherSessionRecord(
  session: string,
  env: NodeJS.ProcessEnv,
): {
  coordinator?: unknown
  projectId?: unknown
  ownerEmail?: unknown
  collaborator?: unknown
  userEmail?: unknown
  id?: unknown
  host?: unknown
  status?: unknown
  workRole?: unknown
  visibility?: unknown
} | null {
  const answer = spawnSync('tether', ['--json', 'sessions', 'get', session], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (answer.status !== 0) return null
  try {
    const parsed = JSON.parse(answer.stdout) as {
      coordinator?: unknown
      projectId?: unknown
      ownerEmail?: unknown
      collaborator?: unknown
      userEmail?: unknown
    }
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
function tetherSessionMeta(session: string, env: NodeJS.ProcessEnv): TrustedSessionMetadata | null {
  const rec = tetherSessionRecord(session, env)
  if (!rec) return null
  const projectId =
    typeof rec.projectId === 'string' && rec.projectId.trim()
      ? rec.projectId.trim().toLowerCase()
      : undefined
  const rawEmail = typeof rec.ownerEmail === 'string' ? rec.ownerEmail : rec.userEmail
  const ownerEmail =
    typeof rawEmail === 'string' && rawEmail.trim() ? rawEmail.trim().toLowerCase() : undefined
  return {
    projectId,
    ownerEmail,
    collaborator: rec.collaborator === true || rec.visibility === 'collaborator',
  }
}
/** A hunter coordinator is often the session that started the hunt, listed as a coordinator by Tether
 * with some other work role. Unreadable means no: the refusal says who can do it. */
function tetherCoordinates(session: string, env: NodeJS.ProcessEnv) {
  return tetherSessionRecord(session, env)?.coordinator === true
}
function tetherSessionProject(session: string, env: NodeJS.ProcessEnv): string | undefined {
  const projectId = tetherSessionRecord(session, env)?.projectId
  return typeof projectId === 'string' && projectId.trim()
    ? projectId.trim().toLowerCase()
    : undefined
}
/** Commands that do something only a coordinator may do. */
const coordinatorWork = (command: string, rest: string[]) =>
  ['assign', 'unassign', 'assignments'].includes(command) ||
  (['allow', 'grant', 'revoke'].includes(command) &&
    (rest.includes('--session') || rest.includes('--role')))
export async function commandEnvironment(
  store: { value(name: string, caller: LoginCaller): Buffer | Promise<Buffer> },
  bindings: string[],
  caller: LoginCaller,
  env: NodeJS.ProcessEnv,
) {
  const next = { ...env }
  for (const binding of bindings) {
    const [name, explicit, ...extra] = binding.split('=')
    const variable = explicit || name.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    if (extra.length || !/^[A-Z_][A-Z0-9_]*$/.test(variable))
      throw new LoginError('Invalid environment name')
    next[variable] = (await store.value(name, caller)).toString()
  }
  return next
}
/** An account login is the lab "account" shape: username, password and login page under target NAME. */
export async function saveAccount(
  store: Pick<LoginClient, 'set'>,
  target: string,
  fields: { username: string; login_url: string },
  password: string,
  caller: LoginCaller,
  notes?: string,
) {
  const identity = labIdentity(target, 'default')
  const bundle = labPayload(
    JSON.stringify({
      schema_version: 1,
      reference: identity.reference,
      kind: 'account',
      expires_at: null,
      values: { ...fields, password },
    }),
    target,
    'default',
  )
  return store.set(
    identity.name,
    JSON.stringify(bundle),
    {
      kind: 'lab login',
      ...(notes ? { notes } : {}),
      lab: {
        target,
        actor: 'default',
        kind: 'account',
        expires_at: null,
        fields: Object.keys(bundle.values),
      },
    },
    caller,
  )
}
function defaultIo(env: NodeJS.ProcessEnv): LoginsIo {
  return {
    out: (value) => process.stdout.write(value),
    err: (value) => process.stderr.write(value),
    caller: loginCaller(env),
    input: secretInput,
    probe: probeLoginPage,
    coordinates: tetherCoordinates,
    sessionProject: tetherSessionProject,
    localSession: (id, environment) => {
      const session = tetherSessionRecord(id, environment)
      return (
        session?.id === id &&
        session.host === null &&
        session.visibility === 'owner' &&
        session.status === 'running' &&
        session.collaborator !== true &&
        (session.workRole === null ||
          (typeof session.workRole === 'string' &&
            !loginPolicy.restrictedRoles.includes(session.workRole.trim().toLowerCase())))
      )
    },
    outputSafe: () => {
      if (process.stdout.isTTY) return false
      const stat = fstatSync(1)
      return stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)
    },
    readerPipe: () => {
      const stat = fstatSync(1)
      return stat.isFIFO() || (stat.isSocket() && env.JOURNAL_STREAM !== `${stat.dev}:${stat.ino}`)
    },
    jobUnit: () => readFileSync('/proc/self/cgroup', 'utf8').trim().split('/').at(-1) ?? '',
    execute: (command, childEnv, bundle) =>
      new Promise((resolve) => {
        const child = spawn(command[0], command.slice(1), {
          env: childEnv,
          stdio: bundle ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'inherit',
        })
        if (bundle) {
          const pipe = child.stdio[3]
          if (pipe && 'end' in pipe) {
            pipe.on('error', () => {})
            pipe.end(bundle)
          }
        }
        child.once('error', () => resolve(1))
        child.once('close', (code) => resolve(code ?? 1))
      }),
  }
}

function flags(input: string[], allowed: string[]) {
  const result: Record<string, string[]> = {}
  for (let i = 0; i < input.length; i += 2) {
    const flag = input[i],
      val = input[i + 1]
    if (!allowed.includes(flag) || val === undefined || val.startsWith('--'))
      throw new LoginError('Invalid login arguments; see aico logins --help')
    result[flag] ||= []
    result[flag].push(val)
  }
  return result
}

function one(f: Record<string, string[]>, key: string) {
  if ((f[key]?.length || 0) > 1) throw new LoginError('Duplicate login option')
  return f[key]?.[0]
}

/** One run of a login command: its name and arguments, and what every command writes through. */
type LoginRun = {
  command: string
  rest: string[]
  env: NodeJS.ProcessEnv
  io: LoginsIo
  // Caller checks and authority routing are shared with the owner page.
  store: LoginClient
  output: (value: unknown) => void
  probe: (url: string) => Promise<void>
}

async function listLogins({ rest, io, store, output }: LoginRun): Promise<number> {
  const words = rest.filter((word) => word !== '--json')
  if (words.length > 1 || words[0]?.startsWith('-'))
    throw new LoginError('list takes at most one text to look for, and --json')
  const logins = (await (io.caller.owner
    ? store.list(io.caller)
    : store.catalog(io.caller))) as LoginLine[]
  const text = words[0]?.toLowerCase()
  const found = text ? logins.filter((l) => l.name.toLowerCase().includes(text)) : logins
  // Stdout stays JSON for scripts; the plain words go beside it.
  if (text && !found.length)
    io.err(
      `No login has "${words[0]}" in its name. aico logins list shows every login you can use or be given.\n`,
    )
  if (text || rest.includes('--json')) output(found)
  else {
    io.out(loginLines(found))
    if (store.warning) io.err(`${store.warning}\n`)
  }
  return 0
}

async function allowLogin({ rest, io, store, output }: LoginRun): Promise<number> {
  const [name, ...options] = rest,
    f = flags(options, ['--role', '--session', '--machine'])
  const role = one(f, '--role'),
    session = one(f, '--session')
  if (!name) throw new LoginError('allow needs a login name; aico logins list shows them')
  if (role && session) throw new LoginError('Choose --role or --session, not both')
  const result = await store.allow(
    name,
    {
      ...(role ? { role } : {}),
      ...(session ? { session } : {}),
      ...(one(f, '--machine') ? { machine: one(f, '--machine') } : {}),
    },
    io.caller,
  )
  output(result)
  io.err(
    result.changed.length
      ? `Allowed ${result.changed.join(', ')} for ${result.name}; logged in its activity. Say so in your report.\n`
      : `${result.name} is already usable; nothing changed.\n`,
  )
  return 0
}

async function editLogin({ rest, io, store, output, probe }: LoginRun): Promise<number> {
  const [name, ...options] = rest,
    f = flags(options, ['--notes', '--kind', '--login-url', '--site', '--program', '--no-program'])
  const notes = one(f, '--notes'),
    kind = one(f, '--kind'),
    loginUrl = one(f, '--login-url'),
    site = one(f, '--site'),
    program = one(f, '--program'),
    dropProgram = one(f, '--no-program')
  if (!name || (notes === undefined && !kind && !loginUrl && !site && !program && !dropProgram))
    throw new LoginError(
      'edit needs a login and --notes, --kind, --login-url, --site, --program or --no-program',
    )
  const edited = await store.edit(
    name,
    {
      ...(notes !== undefined ? { notes } : {}),
      ...(kind ? { kind: kind as LoginKind } : {}),
      ...(loginUrl ? { login_url: loginUrl } : {}),
      ...(site ? { target: site } : {}),
      ...(program ? { program } : {}),
      ...(dropProgram ? { dropProgram } : {}),
    },
    io.caller,
  )
  // A login not yet open to this caller still took the fix; its state isn't theirs to read.
  let shown: unknown = edited
  try {
    shown = await store.details(edited.name, io.caller)
  } catch (error) {
    if (!(error instanceof LoginError)) throw error
  }
  output(shown)
  if (loginUrl) await probe(loginUrl)
  return 0
}

async function showLogin({ rest, io, store, output }: LoginRun): Promise<number> {
  if (rest.length !== 1) throw new LoginError('show needs a name')
  output(await store.details(rest[0], io.caller))
  return 0
}

// Neither deposits nor public recipients go through Fleet, even if another peer handles writes.
function localOwner(io: LoginsIo, env: NodeJS.ProcessEnv) {
  const authority = loginPeers(env)
  const { caller } = io
  if (
    !authority.full ||
    authority.hosted ||
    caller.collaborator ||
    (!caller.owner &&
      (!caller.personalOwnerAgent ||
        !caller.session ||
        loginPolicy.restrictedRoles.includes(caller.role) ||
        !io.localSession?.(caller.session, env)))
  )
    throw new LoginError('Use Logins on your personal Aico hub from a local owner session.')
  return caller
}

async function saveRecipient({ rest, env, io, store, output }: LoginRun): Promise<number> {
  const name = loginName(rest[0])
  const path = one(flags(rest.slice(1), ['--to']), '--to')
  if (!path || !isAbsolute(path)) throw new LoginError('Use --to with an absolute new file path')
  store.local.writeRecipient(name, path, localOwner(io, env))
  output({ name, saved: true })
  return 0
}

async function addLogin({ rest, env, io, store, output }: LoginRun): Promise<number> {
  const name = loginName(rest[0])
  const kind = one(flags(rest.slice(1), ['--kind']), '--kind') ?? 'API key'
  if (kind !== 'API key' && kind !== 'password' && kind !== 'tool login')
    throw new LoginError('Use API key, password or tool login for a new local login')
  const caller = localOwner(io, env)
  const value = Buffer.from(await io.input())
  try {
    store.local.deposit(name, value, kind, caller)
  } finally {
    value.fill(0)
  }
  output({ name, kind, localOnly: true, saved: true })
  return 0
}

async function saveLogin({ command, rest, io, store, output, probe }: LoginRun): Promise<number> {
  const [name, ...options] = rest
  const account = options.includes('--account')
  const f = flags(
    options.filter((o) => o !== '--account'),
    account ? ['--notes', '--username', '--login-url'] : ['--kind', '--notes'],
  )
  const secret = await io.input()
  if (account) {
    const username = one(f, '--username'),
      loginUrl = one(f, '--login-url')
    if (command !== 'set' || !username || !loginUrl)
      throw new LoginError(
        'An account login needs set NAME --account --username USER --login-url URL',
      )
    loginPage(loginUrl)
    output(
      await saveAccount(
        store,
        name,
        { username, login_url: loginUrl },
        secret,
        io.caller,
        one(f, '--notes'),
      ),
    )
    await probe(loginUrl)
  } else
    output(
      await store.set(
        name,
        secret,
        { kind: one(f, '--kind') as LoginKind | undefined, notes: one(f, '--notes') },
        io.caller,
        command === 'rotate',
      ),
    )
  // Length only, so a paste can be checked without echoing the value.
  const length = [...secret].length
  io.err(`Saved, ${length} ${length === 1 ? 'character' : 'characters'}\n`)
  return 0
}

async function getLogin({ rest, io, store }: LoginRun): Promise<number> {
  if (rest.length !== 1 || !io.outputSafe())
    throw new LoginError('get needs an owner-only file, never a session log')
  io.out((await store.value(rest[0], io.caller)).toString())
  return 0
}

async function runWithLogin({ rest, env, io, store }: LoginRun): Promise<number> {
  const split = rest.indexOf('--')
  if (split < 0 || !rest[split + 1]) throw new LoginError('run needs --with NAME -- COMMAND')
  const f = flags(rest.slice(0, split), ['--with'])
  if (!f['--with']?.length) throw new LoginError('run needs a login')
  return await io.execute(
    rest.slice(split + 1),
    await commandEnvironment(store, f['--with'], io.caller, env),
  )
}

// Resolve the trusted reader next to the running release, never via cwd, PATH or a caller option.
const cloudflareAdapter = () =>
  import(new URL('../../../native/cloudflare/cloudflare.mjs', import.meta.url).href)

function requireReaderHub({ env, io }: LoginRun) {
  const authority = loginPeers(env)
  if (!authority.full || authority.hosted || io.caller.collaborator)
    throw new LoginError('Use the project reader on its owner hub')
}

async function deliveryStatus({ rest, env, io }: LoginRun) {
  const [name, ...args] = rest
  const f = flags(args, ['--from', '--message', '--request'])
  const from = one(f, '--from'),
    message = one(f, '--message'),
    request = one(f, '--request')
  const session = io.caller.session
  const port = localBackendPort(
    env,
    fileURLToPath(new URL('../../../project.identity.json', import.meta.url)),
  )
  if (!session || !port || !name || !message || !from)
    throw new LoginError(
      'In an Aico session use st logins delivery-status RESEND_LOGIN --message UUID --from EMAIL.',
    )
  const response = await fetch('http://127.0.0.1:' + port + '/api/logins/actions/delivery-status', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session, name, from, message, request }),
  })
  if (!response.ok)
    throw new LoginError(
      'Aico could not verify this action. Check the session, login, sender and message ID.',
    )
  const result = (await response.json()) as { state: string; request?: string; status?: string }
  if (result.state === 'pending' && result.request && /^[a-f0-9]{32}$/.test(result.request)) {
    io.out(
      'Waiting for the owner in Needs You. After approval repeat this command with --request ' +
        result.request +
        '.\n',
    )
    return 0
  }
  if (result.state === 'checked' && result.status && /^[a-z_]+$/.test(result.status)) {
    io.out('Delivery status: ' + result.status + '\n')
    return 0
  }
  throw new LoginError('This action is closed. No status was returned.')
}

async function requestReader(run: LoginRun): Promise<number> {
  requireReaderHub(run)
  const { rest, env, io } = run
  const { caller } = io
  if (
    caller.machine !== loginMachine() ||
    loginPolicy.restrictedRoles.includes(caller.role.trim().toLowerCase()) ||
    (caller.owner
      ? caller.session
      : !caller.personalOwnerAgent || !caller.session || !io.localSession?.(caller.session, env))
  )
    throw new LoginError('Request backup access from a local session on your personal Aico hub.')
  const off = rest.at(-1) === '--off'
  const f = flags(off ? rest.slice(0, -1) : rest, ['--project', '--reader'])
  const project = one(f, '--project')
  const reader = one(f, '--reader') ?? 'both'
  const profiles: ProjectReader[] = (await cloudflareAdapter()).readerProfiles()
  const configured = (d1: boolean) =>
    profiles.some((r) => r.project === project && r.d1 === d1 && !r.backupOnly)
  const backup = profiles.some(
    (r) => r.project === project && r.backupOnly && (r.selector ?? r.job) === reader,
  )
  if (
    !project ||
    (!backup && !['both', 'metadata', 'd1'].includes(reader)) ||
    (off && reader === 'both') ||
    (!backup && reader !== 'd1' && !configured(false)) ||
    (!backup && reader !== 'metadata' && !configured(true))
  )
    throw new LoginError(
      'Use a configured project and reader. To stop one, specify metadata, d1 or a backup reader.',
    )

  // The public host only verifies the approval link. Never send the request there.
  const identity = fileURLToPath(new URL('../../../project.identity.json', import.meta.url))
  const port = localBackendPort(env, identity)
  const host = JSON.parse(readFileSync(env.AICO_IDENTITY_FILE || identity, 'utf8')).hosts
    ?.browser_frontend
  if (!port || typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host))
    throw new LoginError('Check the local Aico hub configuration.')
  const response = await fetch(`http://127.0.0.1:${port}/api/logins/cloudflare/readers/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify({ project, reader, enabled: !off }),
  })
  if (!response.ok) throw new LoginError('Aico could not request backup access. Check Logins.')
  const result = (await response.json()) as { url?: unknown; ok?: unknown } | null
  if (result?.ok === true && result.url === undefined) {
    io.out('Backup access is already configured as requested.\n')
    return 0
  }
  const prefix = `https://${host.toLowerCase()}/grants?request=`
  const url = result?.url
  const recovery = `https://${host.toLowerCase()}/recovery-keys`
  if (url === recovery + '/reader/' + reader || url === recovery + '#reader-' + reader) {
    io.out(
      `A signed-in project approver can ${off ? 'stop' : 'allow'} ${reader} in Aico.\n${url}\n`,
    )
    return 0
  }
  if (
    typeof url !== 'string' ||
    !url.startsWith(prefix) ||
    !/^[a-f0-9]{32}$/.test(url.slice(prefix.length))
  )
    throw new LoginError('Aico did not return a valid owner approval link.')
  io.out(`The owner can review this backup request in Aico.\n${url}\n`)
  return 0
}

async function configureReader(run: LoginRun): Promise<number> {
  requireReaderHub(run)
  const { rest, io, store, output } = run
  if (!io.caller.owner || io.caller.session)
    throw new LoginError('Only the owner can enable project reads')
  const [name, ...options] = rest
  const off = options.at(-1) === '--off'
  const f = flags(off ? options.slice(0, -1) : options, ['--project', '--account', '--database'])
  const project = one(f, '--project')
  const account = one(f, '--account')
  const database = one(f, '--database')
  const adapter = await cloudflareAdapter()
  let reader: ProjectReader
  try {
    reader = adapter.projectLogin(project, name)
  } catch {
    throw new LoginError('Use a configured project reader name and its matching --project')
  }
  if (reader.selector && !off)
    throw new LoginError('Request approval for this specific backup database with request-read.')
  if (account !== undefined || database !== undefined) {
    if (off || !reader.d1 || !adapter.d1Binding(account, database))
      throw new LoginError('A new D1 reader needs --account ID and --database UUID')
    const token = await io.input()
    if (!token || /\s/.test(token)) throw new LoginError('Enter only the D1 Read token')
    const value = Buffer.from(
      JSON.stringify({
        profile: project,
        account_id: account,
        database_id: database,
        api_token: token,
      }),
    )
    try {
      store.local.deposit(reader.name, value, 'API key', io.caller, '', reader)
    } finally {
      value.fill(0)
    }
  } else store.local.projectRead(reader, io.caller, !off)
  output({ name, project, job: reader.job, enabled: !off })
  return 0
}

async function runCloudflareReader(run: LoginRun): Promise<number> {
  const { rest, io, store, env } = run
  const caller = io.caller
  const d1 = rest[0] === 'd1-read'
  try {
    requireReaderHub(run)
    // A job's stdout can be its own private log. Only hand rows to a capturing process.
    if (!io.readerPipe?.()) throw new LoginError('Capture the project read in a private pipe')
  } catch (error) {
    if (d1)
      throw new LoginError('D1 read failed [d1-context]. Use a private pipe on the owner hub.')
    throw error
  }
  const adapter = await cloudflareAdapter()
  const load = (reader: ProjectReader, database?: string) => {
    const session = caller.session
    if (
      !caller.project ||
      caller.project !== reader.project ||
      caller.owner ||
      loginPolicy.restrictedRoles.includes(caller.role)
    )
      throw new LoginError('Wrong reader context')
    if (session) {
      if (
        !reader.d1 ||
        reader.backupOnly ||
        !io.localSession?.(session, env) ||
        io.sessionProject?.(session, env) !== reader.project
      )
        throw new LoginError('Use a local owner session for the selected project')
    } else if (
      env.AICO_JOB_KIND !== reader.job ||
      io.jobUnit?.() !== `aico-job-${reader.job}.service`
    )
      throw new LoginError('Use the configured Aico project backup job')
    const value = store.local.projectValue(reader, caller, database)
    try {
      return value.toString()
    } finally {
      value.fill(0)
    }
  }
  try {
    await adapter.main(rest, false, io.input, {
      job: env.AICO_JOB_KIND,
      selectD1: (project: string, database: string) => {
        if (caller.session) return
        const job = env.AICO_JOB_KIND
        if (!job || io.jobUnit?.() !== `aico-job-${job}.service`)
          throw new LoginError('Use the configured Aico project backup job')
        return store.local.selectD1(project, job, database, caller)
      },
      load,
      output: io.out,
      refresh: (reader: ProjectReader, value: string) =>
        store.local.refreshProjectOAuth(reader, caller, value),
    })
  } catch (error) {
    if (d1) {
      if (error instanceof LoginError)
        throw new LoginError(
          'D1 read failed [d1-access]. Check the project, job and approved reader.',
        )
      throw new LoginError(
        adapter.d1FailureMessage(error) ??
          'D1 read failed [d1-reader]. Check the local reader configuration.',
      )
    }
    if (error instanceof LoginError) throw error
    throw new LoginError(
      'Cloudflare project read failed. Check the query, binding and read permissions.',
    )
  }
  return 0
}

async function grantLogin({ command, rest, io, store, output }: LoginRun): Promise<number> {
  const [name, ...options] = rest,
    f = flags(options, ['--machine', '--role'])
  const machine = one(f, '--machine'),
    role = one(f, '--role')
  if (!!machine === !!role) throw new LoginError('Choose one machine or role')
  output(
    await store.grant(
      name,
      machine ? 'machine' : 'role',
      machine || role || '',
      command === 'grant',
      io.caller,
    ),
  )
  return 0
}

async function markHuntersOk({ rest, io, store, output }: LoginRun): Promise<number> {
  const [name, state, ...extra] = rest
  if (!name || (state !== 'on' && state !== 'off') || extra.length)
    throw new LoginError('hunters-ok needs a login name, then on or off')
  output(await store.huntersOk(name, state === 'on', io.caller))
  return 0
}

async function listAssignments({ io, store, output }: LoginRun): Promise<number> {
  output(await store.assignments(io.caller))
  return 0
}

async function assignTargets({ command, rest, io, store, output }: LoginRun): Promise<number> {
  const [session, ...options] = rest,
    f = flags(options, ['--target'])
  if (!session || (command === 'assign' && !f['--target']?.length))
    throw new LoginError('assign needs a session and at least one target')
  await store.assign(session, command === 'unassign' ? [] : f['--target'], io.caller)
  output({ session, targets: command === 'unassign' ? [] : f['--target'] })
  return 0
}

async function removeLogin({ rest, io, store, output }: LoginRun): Promise<number> {
  if (rest.length !== 1 || !io.caller.owner)
    throw new LoginError('Only the owner can remove logins')
  io.err('Type the login name to remove it.\n')
  await store.remove(rest[0], io.caller, (await io.input()) === rest[0])
  output({ removed: rest[0] })
  return 0
}

/** A lab action's JSON input, from its --input file or stdin. */
async function labInput(f: Record<string, string[]>, io: LoginsIo) {
  const input = one(f, '--input')
  return input && input !== '-' ? privateFile(input).toString() : await io.input()
}

async function labRun(
  { io, store }: LoginRun,
  target: string,
  command: string[],
  f: Record<string, string[]>,
): Promise<number> {
  const request = one(f, '--request')
  if (!command[0] || !isAbsolute(command[0]) || !request)
    throw new LoginError('Lab run needs a request file and absolute child')
  const program = labChildProgram(command)
  let selection: unknown
  try {
    selection = JSON.parse(readFileSync(request, 'utf8'))
  } catch {
    throw new LoginError('Invalid lab request file')
  }
  const bundle = JSON.stringify(await store.resolveLab(target, selection, io.caller, program))
  if (Buffer.byteLength(bundle) > loginPolicy.maxValueBytes)
    throw new LoginError('Lab handoff is too large')
  return await io.execute(
    command,
    { PATH: '/usr/bin:/bin', AGENT_HUB_LAB_CREDENTIAL_FD: '3' },
    bundle,
  )
}

async function labPatch(
  { io, store, output }: LoginRun,
  target: string,
  actor: string,
  f: Record<string, string[]>,
): Promise<number> {
  const raw = await labInput(f, io)
  let patch: unknown
  try {
    patch = JSON.parse(raw)
  } catch {
    throw new LoginError('Invalid lab patch JSON')
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw new LoginError('Invalid lab patch JSON')
  await store.patchLab(target, actor, patch as Parameters<LoginStore['patchLab']>[2], io.caller)
  output({ reference: labIdentity(target, actor).reference })
  return 0
}

async function labSave(
  { io, store, output }: LoginRun,
  action: 'enroll' | 'refresh',
  target: string,
  actor: string,
  f: Record<string, string[]>,
): Promise<number> {
  const identity = labIdentity(target, actor)
  const raw = await labInput(f, io)
  let values: unknown
  try {
    values = JSON.parse(raw)
  } catch {
    throw new LoginError('Invalid lab fields JSON')
  }
  const old = action === 'refresh' ? await store.show(identity.name, io.caller) : undefined
  const bundle = labPayload(
    JSON.stringify({
      schema_version: 1,
      reference: identity.reference,
      kind: old?.lab?.kind || one(f, '--kind') || 'synthetic',
      expires_at: one(f, '--expires-at') || null,
      values,
    }),
    target,
    actor,
  )
  if (old?.lab?.kind === 'temporary')
    throw new LoginError('Temporary lab logins cannot be refreshed')
  await store.set(
    identity.name,
    JSON.stringify(bundle),
    {
      kind: 'lab login',
      lab: {
        target,
        actor,
        kind: bundle.kind,
        expires_at: bundle.expires_at,
        fields: Object.keys(bundle.values),
      },
    },
    io.caller,
    action === 'refresh',
  )
  output({ reference: identity.reference })
  return 0
}

async function runLab(run: LoginRun): Promise<number> {
  const { rest, io, store, output } = run
  const [action, ...options] = rest,
    split = options.indexOf('--')
  const f = flags(split < 0 ? options : options.slice(0, split), [
    '--target',
    '--actor',
    '--kind',
    '--expires-at',
    '--input',
    '--request',
  ])
  const target = one(f, '--target'),
    actor = one(f, '--actor') || 'default'
  if (action === 'refs') {
    const kind = one(f, '--kind')
    output({
      ...(kind && { kind }),
      references: (await store.list(io.caller))
        .filter(
          (e) => e.lab && (!target || e.lab.target === target) && (!kind || e.lab.kind === kind),
        )
        .flatMap((e) => (e.lab ? [labIdentity(e.lab.target, e.lab.actor).reference] : [])),
    })
    return 0
  }
  if (!target) throw new LoginError('A lab target is required')
  if (action === 'run') return labRun(run, target, split < 0 ? [] : options.slice(split + 1), f)
  if (action === 'patch') return labPatch(run, target, actor, f)
  if (action === 'enroll' || action === 'refresh') return labSave(run, action, target, actor, f)
  throw new LoginError(UNKNOWN_COMMAND)
}

const UNKNOWN_COMMAND = 'Unknown login command; see aico logins --help'

const COMMANDS = new Map<string, (run: LoginRun) => Promise<number>>([
  ['list', listLogins],
  ['allow', allowLogin],
  ['edit', editLogin],
  ['show', showLogin],
  ['add', addLogin],
  ['recipient', saveRecipient],
  ['set', saveLogin],
  ['rotate', saveLogin],
  ['get', getLogin],
  ['run', runWithLogin],
  ['delivery-status', deliveryStatus],
  ['request-read', requestReader],
  ['project-read', configureReader],
  ['cloudflare-read', runCloudflareReader],
  ['grant', grantLogin],
  ['revoke', grantLogin],
  ['assignments', listAssignments],
  ['assign', assignTargets],
  ['unassign', assignTargets],
  ['hunters-ok', markHuntersOk],
  ['remove', removeLogin],
  ['lab', runLab],
])

export async function runLogins(
  args: string[],
  env = process.env,
  supplied?: Partial<LoginsIo>,
): Promise<number> {
  const io: LoginsIo = { ...defaultIo(env), ...supplied }
  try {
    const [command, ...rest] = args
    if (!command || command === '--help' || command === '-h') {
      io.out(`${LOGINS_USAGE}\n`)
      return 0
    }
    // Only ours: what follows `run ... --` belongs to the command being run.
    const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
    if (own.includes('--help') || own.includes('-h')) {
      io.out(commandUsage(command))
      return 0
    }
    if (io.caller.session && !io.caller.owner && !io.caller.project && io.sessionProject) {
      const resolvedProject = io.sessionProject(io.caller.session, env)?.trim().toLowerCase()
      if (resolvedProject) {
        const usersState = readUsersConfigSummary(env)
        const matched =
          io.caller.userEmail && usersState && !usersState.malformed
            ? usersState.users.find((u) => u.email === io.caller.userEmail?.toLowerCase())
            : undefined
        if (!matched || isProjectAllowedForUser(matched, resolvedProject)) {
          io.caller = { ...io.caller, project: resolvedProject }
        }
      }
    }
    // Work role coordinator already qualifies; a restricted role never does.
    if (
      io.caller.session &&
      !io.caller.owner &&
      ![...loginPolicy.coordinatorRoles, ...loginPolicy.restrictedRoles].includes(io.caller.role) &&
      coordinatorWork(command, rest)
    )
      io.caller = { ...io.caller, coordinator: io.coordinates(io.caller.session, env) }
    const store = new LoginClient(env)
    const handler = COMMANDS.get(command)
    if (!handler) throw new LoginError(UNKNOWN_COMMAND)
    return await handler({
      command,
      rest,
      env,
      io,
      store,
      output: (value) => {
        io.out(`${JSON.stringify(value, null, 2)}\n`)
        if (store.warning) io.err(`${store.warning}\n`)
      },
      probe: async (url) => {
        const checked = await io.probe(url)
        if (checked.warning) io.err(`${checked.warning}\n`)
      },
    })
  } catch (error) {
    io.err(
      `${error instanceof LoginError ? error.message : 'Logins could not complete the operation'}\n`,
    )
    return 1
  }
}

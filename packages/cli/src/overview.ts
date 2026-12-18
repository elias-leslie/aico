import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { maskKnownSecrets, maskSecrets } from '@aico/shared/secrets'
import { openPrivateDb } from '@aico/store'
import { type Project, Registry, tasksDbPathFromEnv } from '@aico/tasks'

const PRIMER = 'docs/PROJECT-PRIMER.md'
const MAX_BYTES = 64 * 1024
const SUMMARY_LENGTH = 1200
const END = '<!-- overview-end -->'
const usage = `Usage: st -P PROJECT overview [--full]
Read the local introduction in ${PRIMER} for an active registered project.
If absent, a guest can use its shared project copy in ~/.config/aico/team-primers/PROJECT.md.
Only the primary can use its private owner copy in ~/.config/aico/project-primers/PROJECT.md.
The short view ends at ${END} or ${SUMMARY_LENGTH} characters. Use --full for the whole document (up to ${MAX_BYTES / 1024} KiB).
Without -P, the current registered checkout takes precedence over the session project.
If the primer is missing, see where to look next. No network or agent calls.`

function selection(id: string | null, cwd: string, env: NodeJS.ProcessEnv) {
  // Do not create or migrate a registry for a read-only introduction.
  try {
    const path = tasksDbPathFromEnv(env)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
    const db = openPrivateDb(path, { readOnly: true })
    try {
      const registry = new Registry(db)
      const selected = id ?? registry.forCwd(cwd)?.id ?? (env.AICO_PROJECT_ID || env.ST_PROJECT_ID)
      if (!selected || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(selected)) return
      const project = registry.get(selected)
      if (project?.retired_at === null) return project
    } finally {
      db.close()
    }
  } catch {
    throw new Error('Could not read the local project registry.')
  }
}

function readPrimer(path: string, accountCopy = false) {
  // No path arguments, includes, Git commands, or Markdown rendering. In
  // particular a symlink committed by a contributor must not expand scope.
  const parent = dirname(path)
  const dir = lstatSync(parent, { throwIfNoEntry: false })
  if (!dir) return
  if (
    !dir.isDirectory() ||
    realpathSync(parent) !== parent ||
    (accountCopy && (dir.uid !== process.getuid?.() || dir.mode & 0o077))
  )
    throw new Error()
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.nlink !== 1 || file.size > MAX_BYTES) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (
      !opened.isFile() ||
      opened.dev !== file.dev ||
      opened.ino !== file.ino ||
      opened.size !== file.size ||
      opened.nlink !== 1 ||
      realpathSync(path) !== path ||
      (accountCopy && (opened.uid !== process.getuid?.() || opened.mode & 0o077))
    )
      throw new Error()
    const buffer = Buffer.alloc(file.size + 1)
    if (readSync(fd, buffer) !== file.size) throw new Error()
    const text = new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, file.size))
    if (/[^\P{Cc}\t\r\n]/u.test(text)) throw new Error()
    return maskSecrets(maskKnownSecrets(text.replaceAll(/\r\n?/g, '\n'))).trim()
  } finally {
    closeSync(fd)
  }
}

// A guest copy is a local file supplied by its team. Do not follow a
// redirected config directory, including a same-device Linux bind mount.
function sharedPrimer(home: string, path: string) {
  if (process.platform === 'linux') {
    for (const line of readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const mount = line
        .split(' ', 5)[4]
        ?.replace(/\\([0-7]{3})/g, (_, digits: string) =>
          String.fromCharCode(Number.parseInt(digits, 8)),
        )
      if (mount?.startsWith(home + sep) && (path === mount || path.startsWith(mount + sep)))
        throw new Error()
    }
  }
  const config = join(home, '.config')
  for (const parent of [home, config, join(config, 'aico')]) {
    const dir = lstatSync(parent, { throwIfNoEntry: false })
    if (!dir) return
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o002) throw new Error()
  }
  return readPrimer(path, true)
}

function fallback(project: Project, root?: string) {
  // Only test known filenames. No reading README text, directory listings,
  // dependency scripts, endpoints or other projects' settings.
  const has = (path: string) =>
    !!root && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()
  const docs = [
    'README.md',
    'CONTRIBUTING.md',
    'AGENTS.md',
    'ROADMAP.md',
    'docs/README.md',
    'docs/setup.md',
    'docs/development.md',
  ].filter(has)
  const checks = [
    '.st-check.toml',
    'package.json',
    'pyproject.toml',
    'Cargo.toml',
    'go.mod',
    'Makefile',
  ].filter(has)
  const command = 'st -P ' + project.id
  return [
    `${project.id} · Getting started`,
    docs.length
      ? `Start with ${docs.join(', ')}.`
      : 'Look for the README and project docs in the checkout or on GitHub.',
    checks.length
      ? `Check setup requirements in ${checks.join(', ')}. Use st check --quick in the checkout.`
      : Object.keys(project.test_config ?? {}).length && 'Use st check --quick in the checkout.',
    (project.runtime.length ||
      project.health_endpoint ||
      project.backend_port ||
      project.frontend_port) &&
      `st service status ${project.id}   Managed services`,
    `${command} pulse --brief   Current work and issues`,
    `${command} plan show   Project priorities`,
    `${command} team work list   Work shared with collaborators`,
    `st memory search QUERY -s project --scope-id ${project.id}   Earlier project decisions`,
  ]
    .filter(Boolean)
    .join('\n')
}

export function projectOverview(
  args: string[],
  id: string | null,
  cwd: string,
  env: NodeJS.ProcessEnv,
  collab: boolean,
) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]))
    return env.AICO_CLI_NAME === 'aico' ? usage.replace('st -P', 'aico -P') : usage
  if (args.length > 1 || (args.length && args[0] !== '--full')) throw new Error(usage)
  const project = selection(id, cwd, env)
  if (!project)
    throw new Error(
      'Choose an active registered project with st -P PROJECT overview. See st projects list.',
    )
  let source = PRIMER
  let content: string | undefined
  try {
    const root = project.root_path
    const checkout = root && lstatSync(root, { throwIfNoEntry: false }) ? root : undefined
    if (checkout) {
      if (
        !isAbsolute(checkout) ||
        resolve(checkout) === sep ||
        realpathSync(checkout) !== resolve(checkout)
      )
        throw new Error()
      content = readPrimer(join(checkout, PRIMER))
    }
    if (!content && (collab || !env.AICO_PRIMARY_HOST?.trim())) {
      const home = userInfo().homedir
      const folder = collab ? 'team-primers' : 'project-primers'
      const path = join(home, '.config/aico', folder, project.id + '.md')
      if (env.HOME === home && (!root || !path.startsWith(resolve(root) + sep))) {
        source = collab ? 'Shared team primer' : 'Private local primer'
        content = collab ? sharedPrimer(home, path) : readPrimer(path, true)
      }
    }
    if (!content) return fallback(project, checkout)
  } catch {
    throw new Error(
      `Cannot read the project primer. Use a regular UTF-8 file up to ${MAX_BYTES / 1024} KiB without links or terminal controls. Keep local copies under your account, without mounts or access by other users.`,
    )
  }
  const full = content.replace(END, '').trim()
  const short = Array.from(content.split(END, 1)[0].trim())
    .slice(0, SUMMARY_LENGTH)
    .join('')
    .trimEnd()
  const body =
    args[0] === '--full' || short === full
      ? full
      : short + '\n\nRead more with st -P ' + project.id + ' overview --full'
  return `${project.id} · ${source} · Project reference\n\n${body}`
}

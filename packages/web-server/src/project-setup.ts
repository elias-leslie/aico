import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { MAX_PROJECT_NAME, projectIdForName } from '@aico/shared/project-name'
import { type Registry, readRoadmap } from '@aico/tasks'
import type { TetherClient } from '@aico/tether-client'
import { objectBody, type Router, requiredString } from './http'
import { HttpError } from './tether'

const exec = promisify(execFile)
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

type ProjectRegistry = Pick<Registry, 'get' | 'list' | 'register'>

async function projectParent(registry: ProjectRegistry, configured: string | null) {
  const aico = registry.get('aico')?.root_path
  const candidate = configured ?? (aico && dirname(aico))
  if (!candidate || !isAbsolute(candidate)) return null
  try {
    const root = await realpath(candidate)
    return (await stat(root)).isDirectory() ? root : null
  } catch {
    return null
  }
}

function alreadyRegistered(registry: ProjectRegistry, id: string, root: string): boolean {
  return registry
    .list({ all: true })
    .some(
      (project) =>
        project.id === id || (project.root_path && normalize(project.root_path) === root),
    )
}

async function setUpProject(registry: ProjectRegistry, parent: string, name: string) {
  const id = projectIdForName(name)
  if (!id) throw new HttpError(422, 'Include a letter A–Z or a digit in the project name.')
  const root = join(parent, id)
  if (alreadyRegistered(registry, id, root))
    throw new HttpError(409, `“${id}” is already registered. Choose a different name.`)

  const identity = JSON.stringify({ project: { id }, runtime: {}, services: {} }, null, 2)
  const readme = `# ${name}\n`
  const pending = await mkdtemp(join(parent, '.new-project-'))
  try {
    await exec('git', ['init', '--quiet', '--initial-branch=main', '--template='], {
      cwd: pending,
      env: gitEnv,
    })
    await writeFile(join(pending, 'README.md'), readme, { flag: 'wx' })
    await writeFile(join(pending, 'ROADMAP.md'), `${readme}\n## Now\n\n## Next\n\n## Later\n`, {
      flag: 'wx',
    })
    await writeFile(join(pending, 'project.identity.json'), `${identity}\n`, { flag: 'wx' })

    const gitRoot = await exec('git', ['rev-parse', '--show-toplevel'], {
      cwd: pending,
      env: gitEnv,
    })
    if (
      gitRoot.stdout.trimEnd() !== pending ||
      (await readFile(join(pending, 'README.md'), 'utf8')) !== readme ||
      readRoadmap(pending)?.name !== name ||
      (await readFile(join(pending, 'project.identity.json'), 'utf8')).trimEnd() !== identity
    )
      throw new HttpError(500, 'Aico couldn’t verify the starter files and Git repo.')

    // Reserve the destination before moving the complete repo into it. An existing
    // directory (including an empty one), file or symlink always wins.
    try {
      await mkdir(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new HttpError(409, `The folder “${id}” already exists. Choose a different name.`)
      throw error
    }
    try {
      await rename(pending, root)
    } catch (error) {
      await rmdir(root).catch(() => undefined)
      throw error
    }

    try {
      const saved = registry.register({ id, root, name })
      if (saved.root_path !== root || saved.retired_at !== null || saved.name !== name)
        throw new Error('Project registration does not match the new repo')
    } catch (error) {
      throw new HttpError(
        409,
        `The folder was created at ${root}, but Aico couldn’t register it.`,
        error,
      )
    }
    return { id, name, root_path: root }
  } finally {
    await rm(pending, { recursive: true, force: true })
  }
}

export function registerProjectSetupRoutes(
  router: Router,
  registry: ProjectRegistry,
  tether: Pick<TetherClient, 'projects'>,
  configured: string | null,
): void {
  router.on('GET', '/api/project-setup', async () => ({
    root: await projectParent(registry, configured),
  }))
  router.on('POST', '/api/project-setup', async (ctx) => {
    const name = requiredString(objectBody(await ctx.body()), 'name', {
      max: MAX_PROJECT_NAME,
    }).trim()
    if (!name || /[\p{Cc}\u2028\u2029]/u.test(name))
      throw new HttpError(422, 'Enter a project name on one line.')
    const parent = await projectParent(registry, configured)
    if (!parent) throw new HttpError(409, 'The projects folder is unavailable on this machine.')
    const project = await setUpProject(registry, parent, name)
    await tether.projects(true).catch(() => undefined)
    return project
  })
}

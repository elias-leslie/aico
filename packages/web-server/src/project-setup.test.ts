import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTasksDb, Registry, readRoadmap } from '@aico/tasks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerProjectSetupRoutes } from './project-setup'
import { serveRoutes } from './testing'

describe('project setup', () => {
  let root: string
  let registry: Registry
  let server: Awaited<ReturnType<typeof serveRoutes>>
  const projects = vi.fn(async () => [])
  const create = (name: string) =>
    fetch(`${server.base}/api/project-setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), 'aico-project-setup-'))
    registry = new Registry(openTasksDb(':memory:'))
    registry.register({ id: 'aico', root: join(root, 'aico') })
    projects.mockClear()
    server = await serveRoutes((router) =>
      registerProjectSetupRoutes(router, registry, { projects }, null),
    )
  })
  afterEach(async () => {
    await server.close()
    registry.db.close()
    await rm(root, { recursive: true, force: true })
  })

  it('creates and verifies a repo in the same parent as the registered Aico checkout', async () => {
    expect(await (await fetch(`${server.base}/api/project-setup`)).json()).toEqual({ root })
    const res = await create('Café Project')
    expect(res.status).toBe(200)
    const dir = join(root, 'cafe-project')
    expect(await res.json()).toEqual({ id: 'cafe-project', name: 'Café Project', root_path: dir })
    expect(registry.get('cafe-project')).toMatchObject({
      root_path: dir,
      retired_at: null,
      runtime: [],
    })
    expect(registry.events('cafe-project').map((event) => event.action)).toEqual(['registered'])
    expect(
      execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(),
    ).toBe(dir)
    expect(execFileSync('git', ['-C', dir, 'remote'], { encoding: 'utf8' })).toBe('')
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('# Café Project\n')
    expect(readRoadmap(dir)).toMatchObject({
      name: 'Café Project',
      now: [],
      next: [],
      later: [],
      problems: [],
    })
    expect(JSON.parse(await readFile(join(dir, 'project.identity.json'), 'utf8'))).toEqual({
      project: { id: 'cafe-project' },
      runtime: {},
      services: {},
    })
    expect(projects).toHaveBeenCalledWith(true)
  })

  it('preserves an existing empty folder and an existing symlink', async () => {
    await mkdir(join(root, 'empty'))
    await symlink(join(root, 'empty'), join(root, 'link'))
    expect((await create('Empty')).status).toBe(409)
    expect((await create('Link')).status).toBe(409)
    expect(await readdir(join(root, 'empty'))).toEqual([])
    expect((await readdir(root)).sort()).toEqual(['empty', 'link'])
    expect(registry.list().map((project) => project.id)).toEqual(['aico'])
  })

  it('validates names and lets only one concurrent request create the same project', async () => {
    expect((await create('Two\nlines')).status).toBe(422)
    const both = await Promise.all([create('One'), create('One')])
    expect(both.map((response) => response.status).sort()).toEqual([200, 409])
    expect(await readdir(root)).toEqual(['one'])
    expect(registry.events('one')).toHaveLength(1)
    expect(projects).toHaveBeenCalledOnce()
  })
})

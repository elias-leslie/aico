import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openTasksDb, Registry } from '@aico/tasks'
import { expect, it, onTestFinished, vi } from 'vitest'
import { main } from './main'

const account = vi.hoisted(() => ({ home: '', mount: '' }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
      account.mount && args[0] === '/proc/self/mountinfo'
        ? '34 1 8:1 / ' + account.mount.replaceAll(' ', '\\040') + ' rw - ext4 /dev/example rw'
        : fs.readFileSync(...args),
  }
})
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  userInfo: () => ({ homedir: account.home }),
}))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'st-overview-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'app')
  const home = join(dir, 'account')
  account.home = home
  const docs = join(root, 'docs')
  const primer = join(docs, 'PROJECT-PRIMER.md')
  const curated = join(home, '.config/aico/project-primers')
  mkdirSync(root)
  mkdirSync(curated, { mode: 0o700, recursive: true })
  const database = join(dir, 'tasks.db')
  const db = openTasksDb(database)
  try {
    const reg = new Registry(db)
    reg.register({ id: 'app', root })
    reg.register({ id: 'other', root: join(dir, 'offline') })
    reg.register({ id: 'retired', root: join(dir, 'old') })
    reg.retire('retired', 'test')
    db.prepare('UPDATE projects SET backend_port=1234 WHERE id=?').run('app')
  } finally {
    db.close()
  }
  const env: NodeJS.ProcessEnv = { HOME: home, AICO_TASKS_DB: database, AICO_PROJECT_ID: 'other' }
  async function run(args: string[], cwd = root) {
    const output: string[] = [],
      errors: string[] = []
    const execute = vi.fn(async () => 0)
    const fetcher = vi.fn(async () => Response.error())
    const code = await main(args, {
      root: resolve('.'),
      env,
      cwd,
      execute,
      fetcher,
      out: (x) => output.push(x),
      err: (x) => errors.push(x),
    })
    expect(execute).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    return { code, text: output.join('\n'), errors: errors.join('\n') }
  }
  return { dir, root, home, docs, primer, curated, database, env, run }
}

it('shows a bounded introduction, respects explicit project choice, and only shows the rest on demand', async () => {
  const { docs, primer, run, database, dir } = setup()
  mkdirSync(docs)
  writeFileSync(
    primer,
    '# Welcome\nShort view.\n<!-- overview-end -->\nLonger details.\npassword: sample-value',
  )
  const before = readFileSync(database)
  const first = await run(['overview'])
  expect(first.code).toBe(0)
  expect(first.text).toContain('Short view.')
  expect(first.text).toContain('st -P app overview --full')
  expect(first.text).not.toMatch(/Longer|sample-value|overview-end/)
  const full = await run(['-P', 'app', 'overview', '--full'], dir)
  expect(full.text).toContain('Longer details.')
  expect(full.text).not.toMatch(/sample-value|overview-end/)
  expect((await run(['-P', 'other', 'overview'])).text).toContain('other · Getting started')
  expect((await run(['overview'], dir)).text).toContain('other · Getting started')
  writeFileSync(primer, 'Plain text. '.repeat(150) + 'END')
  expect((await run(['overview'])).text).not.toContain('END')
  expect((await run(['overview', '--full'])).text).toContain('END')
  expect(readFileSync(database)).toEqual(before)
})

it('uses the exact active project and fixed paths, refusing links, non-files and unbounded or unsafe content', async () => {
  const { dir, docs, primer, run } = setup()
  const other = join(dir, 'unrelated')
  mkdirSync(other)
  const hidden = join(other, 'PROJECT-PRIMER.md')
  writeFileSync(hidden, 'never shown')
  const denied = async (args = ['overview']) => {
    const result = await run(args)
    expect(result.code).toBe(2)
    expect(result.text).toBe('')
    expect(result.errors).not.toContain('never shown')
  }
  for (const id of ['retired', 'missing', '../app']) await denied(['-P', id, 'overview'])
  await denied(['overview', '--file', hidden])
  symlinkSync(other, docs)
  await denied()
  rmSync(docs)
  mkdirSync(docs)
  symlinkSync(hidden, primer)
  await denied()
  rmSync(primer)
  linkSync(hidden, primer)
  await denied()
  rmSync(primer)
  mkdirSync(primer)
  await denied()
  rmSync(primer, { recursive: true })
  for (const value of ['x'.repeat(65537), 'never shown\x1b[2J', Buffer.from([255])]) {
    writeFileSync(primer, value)
    await denied(['overview', '--full'])
  }
})

it('provides setup and project-scoped references without reading arbitrary content or running tools', async () => {
  const { root, run, env } = setup()
  env.AICO_HOST_NAME = 'collab-guest'
  for (const filename of ['README.md', '.st-check.toml', 'package.json'])
    writeFileSync(join(root, filename), 'never shown')
  const { text, code } = await run(['overview'])
  expect(code).toBe(0)
  for (const item of [
    'README.md',
    '.st-check.toml',
    'st check --quick',
    'st service status app',
    'st -P app pulse --brief',
    'st -P app plan show',
    'st -P app team work list',
    '--scope-id app',
  ])
    expect(text).toContain(item)
  expect(text).not.toMatch(/never shown|1234/)
  expect((await run(['-P', 'other', 'overview'])).text).toContain('GitHub')
})

it('prefers the repo, then the current owner’s private primer, never a redirected home, standby, or guest copy', async () => {
  const { home, curated, docs, primer, run, env } = setup()
  const file = join(curated, 'app.md')
  writeFileSync(file, 'Local introduction', { mode: 0o600 })
  expect((await run(['overview'])).text).toContain('Local introduction')
  account.home = join(home, 'different-account')
  expect((await run(['overview'])).text).not.toContain('Local introduction')
  account.home = home
  env.AICO_PRIMARY_HOST = 'office'
  expect((await run(['overview'])).text).not.toContain('Local introduction')
  delete env.AICO_PRIMARY_HOST
  env.AICO_HOST_NAME = 'collab-guest'
  expect((await run(['overview'])).text).not.toContain('Local introduction')
  delete env.AICO_HOST_NAME
  chmodSync(file, 0o644)
  expect((await run(['overview'])).code).toBe(2)
  mkdirSync(docs)
  writeFileSync(primer, 'Repository introduction')
  expect((await run(['overview'])).text).toContain('Repository introduction')
})

it('offers passive help and manifest discovery without creating a project registry', async () => {
  const { dir, env, run } = setup()
  const missing = join(dir, 'missing.db')
  env.AICO_TASKS_DB = missing
  expect((await run(['overview', '--help'])).text).toContain('--full')
  expect((await run(['--help'])).text).toContain('overview')
  expect((await run(['tools', 'manifest', '--surface', 'st.overview'])).text).toContain(
    'st -P PROJECT overview',
  )
  expect((await run(['overview'])).code).toBe(2)
  expect(existsSync(missing)).toBe(false)
})

it('uses only the matching shared guest primer when the checkout lacks one, including on hosted workers', async () => {
  const { home, curated, docs, primer, run, env } = setup()
  const folder = join(home, '.config/aico/team-primers')
  chmodSync(join(home, '.config'), 0o775)
  chmodSync(join(home, '.config/aico'), 0o775)
  mkdirSync(folder, { mode: 0o700 })
  writeFileSync(
    join(folder, 'app.md'),
    'Shared project intro\n<!-- overview-end -->\nMore docs\npassword: fixture-only',
    { mode: 0o600 },
  )
  expect((await run(['overview'])).text).not.toContain('Shared project intro')
  writeFileSync(join(curated, 'app.md'), 'Private local copy', { mode: 0o600 })
  env.AICO_HOST_NAME = 'collab-guest'
  env.AICO_PRIMARY_HOST = 'hub'
  const short = await run(['-P', 'app', 'overview'])
  expect(short.code).toBe(0)
  expect(short.text).toContain('Shared team primer')
  expect(short.text).toContain('Shared project intro')
  expect(short.text).not.toMatch(/Private local copy|More docs/)
  const full = await run(['overview', '--full'])
  expect(full.text).toContain('More docs')
  expect(full.text).not.toContain('fixture-only')
  expect((await run(['-P', 'other', 'overview'])).text).not.toContain('Shared project intro')
  env.HOME = join(home, 'other')
  expect((await run(['overview'])).text).not.toContain('Shared project intro')
  env.HOME = home
  mkdirSync(docs)
  writeFileSync(primer, 'Repo first')
  expect((await run(['overview'])).text).toContain('Repo first')
})

it('prefers only a matching managed Team copy over a guest checkout and leaves both untouched', async () => {
  const { home, docs, primer, run, env } = setup()
  const folder = join(home, '.config/aico/team-primers')
  const path = join(folder, 'app.md')
  const marker = join(folder, '.app.sha256')
  const body =
    'Current Team guide\r\n<!-- overview-end -->\r\nMore details\r\npassword: fixture-only\r\n'
  const digest = createHash('sha256').update(body).digest('hex')
  mkdirSync(folder, { mode: 0o700 })
  mkdirSync(docs)
  writeFileSync(primer, 'Local checkout')
  writeFileSync(path, body, { mode: 0o600 })
  writeFileSync(marker, digest, { mode: 0o600 })

  expect((await run(['overview'])).text).toContain('Local checkout')
  env.AICO_HOST_NAME = 'collab-guest'
  const short = await run(['overview'])
  expect(short.text).toContain('Managed team primer')
  expect(short.text).toContain('Current Team guide')
  expect(short.text).not.toMatch(/More details|Local checkout|fixture-only/)
  const full = await run(['overview', '--full'])
  expect(full.text).toContain('More details')
  expect(full.text).not.toContain('fixture-only')
  expect(readFileSync(primer, 'utf8')).toBe('Local checkout')
  expect(readFileSync(path, 'utf8')).toBe(body)
  writeFileSync(path, 'Edited shared guide')
  expect((await run(['overview'])).text).toContain('Local checkout')
  expect(readFileSync(path, 'utf8')).toBe('Edited shared guide')
  expect(readFileSync(marker, 'utf8')).toBe(digest)
})

it('keeps a readable checkout if the guest guide or its marker is unsafe', async () => {
  const { home, docs, primer, dir, run, env } = setup()
  env.AICO_HOST_NAME = 'collab-guest'
  const folder = join(home, '.config/aico/team-primers')
  const path = join(folder, 'app.md')
  const marker = join(folder, '.app.sha256')
  const hidden = join(dir, 'untrusted')
  const body = 'Never display'
  const digest = createHash('sha256').update(body).digest('hex')
  mkdirSync(docs)
  mkdirSync(folder, { mode: 0o700 })
  writeFileSync(primer, 'Local checkout')
  writeFileSync(path, body, { mode: 0o600 })
  writeFileSync(hidden, digest, { mode: 0o600 })
  const checkout = async () => {
    const result = await run(['overview'])
    expect(result.code).toBe(0)
    expect(result.text).toContain('Local checkout')
    expect(result.text).not.toMatch(/Never display|Managed team primer/)
  }
  symlinkSync(hidden, marker)
  await checkout()
  rmSync(marker)
  linkSync(hidden, marker)
  await checkout()
  rmSync(marker)
  writeFileSync(marker, digest, { mode: 0o600 })
  chmodSync(marker, 0o644)
  await checkout()
  chmodSync(marker, 0o600)
  if (process.platform === 'linux') {
    account.mount = marker
    try {
      await checkout()
    } finally {
      account.mount = ''
    }
  }
  chmodSync(path, 0o644)
  await checkout()
})

it('rejects guest redirects, inappropriate permissions and hard links to private copies', async () => {
  const { home, curated, run, env } = setup()
  const folder = join(home, '.config/aico/team-primers')
  const path = join(folder, 'app.md')
  const privatePath = join(curated, 'app.md')
  env.AICO_HOST_NAME = 'collab-guest'
  writeFileSync(privatePath, 'Never display', { mode: 0o600 })
  const denied = async () => {
    const res = await run(['overview'])
    expect(res.code).toBe(2)
    expect(res.text).toBe('')
    expect(res.errors).not.toContain('Never display')
  }
  symlinkSync(curated, folder)
  await denied()
  rmSync(folder)
  mkdirSync(folder, { mode: 0o700 })
  linkSync(privatePath, path)
  await denied()
  rmSync(path)
  symlinkSync(privatePath, path)
  await denied()
  rmSync(path)
  writeFileSync(path, 'Never display', { mode: 0o600 })
  chmodSync(path, 0o644)
  await denied()
  chmodSync(path, 0o600)
  chmodSync(folder, 0o755)
  await denied()
})

it.runIf(process.platform === 'linux')(
  'refuses nested mounts even when the device and ownership would match',
  async () => {
    const { home, run, env } = setup()
    env.AICO_HOST_NAME = 'collab-guest'
    const folder = join(home, '.config/aico/team-primers')
    mkdirSync(folder, { mode: 0o700 })
    const file = join(folder, 'app.md')
    writeFileSync(file, 'Shared reference', { mode: 0o600 })
    onTestFinished(() => {
      account.mount = ''
    })
    for (const mount of [join(home, '.config'), folder, file]) {
      account.mount = mount
      expect((await run(['overview'])).code).toBe(2)
    }
    account.mount = join(home, '.config/aico/team-primers-sibling')
    expect((await run(['overview'])).text).toContain('Shared reference')
  },
)

it('names only the selected guest worktrees even when an older clone has the same branch', async () => {
  const { home, docs, primer, run, env } = setup()
  mkdirSync(docs)
  writeFileSync(primer, 'Start here')
  const review = join(home, 'workspaces/review')
  const production = join(home, 'workspaces/live')
  mkdirSync(join(production, '.git'), { recursive: true })
  mkdirSync(review)
  writeFileSync(join(review, '.git'), 'gitdir: linked')
  const config = join(home, '.config/aico')
  chmodSync(config, 0o700)
  const file = join(config, 'delivery.json')
  const projects = {
    app: {
      reviewHub: { checkout: review },
      productionCheckout: production,
      executor: { login: 'private-login' },
    },
    other: { reviewHub: { checkout: join(home, 'another-project') } },
  }
  writeFileSync(file, JSON.stringify({ projects }), { mode: 0o600 })
  expect((await run(['overview'])).text).not.toContain('workspaces')
  env.AICO_HOST_NAME = 'collab-guest'
  for (const args of [['overview'], ['overview', '--full']]) {
    const { text } = await run(args)
    expect(text).toContain('Shared Review · ~/workspaces/review')
    expect(text).toContain('Production · ~/workspaces/live')
    expect(text).not.toMatch(/another-project|private-login|delivery.json/)
  }
  chmodSync(file, 0o644)
  expect((await run(['overview'])).text).not.toContain('workspaces')
})

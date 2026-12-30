import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { runContextCli } from './cli'
import { type Database, getSetting, openContext, putSetting } from './db'
import { DELIVERY, deliver, deliveryTools, setDeliveryTool } from './deliver'
import { contextCatalog, editRole } from './editor'
import { loadPolicy } from './launch'
import { addMemory, deleteMemory, getMemories, searchMemories } from './memory'
import { Catalog } from './models'
import { getPrompt, promptRevisions, putPrompt } from './prompts'
import { replicaHash } from './replica'
import { route } from './route'
import { syncTeam, teamBaseline } from './team'

const project = 'seeyousunday'
const at = '2026-12-16T00:00:00.000Z'
const later = '2026-12-17T00:00:00.000Z'
const baseline = teamBaseline(project)
const databases: Database[] = []
const dirs: string[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fresh(path = ':memory:') {
  const db = openContext(path)
  databases.push(db)
  return db
}

function guest() {
  const dir = mkdtempSync(join(tmpdir(), 'aico-team-'))
  dirs.push(dir)
  const dbPath = join(dir, 'context.db')
  const file = join(dir, 'team.json')
  async function cli(command: string, ...args: string[]) {
    let out = ''
    let err = ''
    const code = await runContextCli(command, args, {
      dbPath,
      now: () => new Date(at),
      out: (s) => {
        out += s
      },
      err: (s) => {
        err += s
      },
    })
    return { code, out, err }
  }
  const team = (action: string, ...args: string[]) =>
    cli('prompt', 'team', action, '--project', project, ...args)
  return { cli, team, dbPath, file }
}

it('exports and checks an approved file offline, installs through the CLI and audits the active DB', async () => {
  const { cli, team, dbPath, file } = guest()
  const result = await team('export', '--json')
  expect(result.code).toBe(0)
  expect(result.out).not.toMatch(
    /https?:|@|\/home\/|\/srv\/|davion|neri|billing|owner_email|auth_token/i,
  )
  expect(JSON.parse(result.out)).toEqual(baseline)
  writeFileSync(file, result.out)
  const checked = await team('check', '--file', file)
  expect(checked.err).toBe('')
  expect(JSON.parse(checked.out)).toMatchObject({ ok: true, project, version: baseline.version })
  expect(existsSync(dbPath)).toBe(false)
  const applied = await team('apply', '--file', file)
  expect(applied.code).toBe(0)
  expect(JSON.parse(applied.out)).toMatchObject({
    changed: true,
    preserved: [],
    delivery: baseline.delivery,
  })
  const db = fresh(dbPath)
  const before = replicaHash(db)
  expect(JSON.parse((await team('apply')).out)).toMatchObject({ changed: false, applied: [] })
  expect(JSON.parse((await team('status')).out)).toMatchObject({ pending: [], preserved: [] })
  expect(replicaHash(db)).toBe(before)
  const measured = JSON.parse((await cli('prompt', 'measure', '--audit', '--json')).out)
  expect(measured.audit).toMatchObject({
    promptsChecked: baseline.prompts.length,
    memoriesChecked: baseline.memories.length,
    findings: [],
  })
  expect(measured.prompts.map((p: { slug: string }) => p.slug)).toContain('team-work')
  const search = searchMemories(db, 'pipeline', { scope: 'project', scopeId: project })
  expect(search[0]).toMatchObject({ scope: 'project', scopeId: project, tier: 'reference' })
  expect(searchMemories(db, 'pipeline')).toEqual([])
  expect(promptRevisions(db, 'team-work', 10)?.[0].reason).toContain(baseline.source)
  expect(JSON.stringify(getSetting(db, 'team.baseline'))).not.toContain('Team practice')
  // The guest's normal editor changes the next delivery. Private edits never enter the export.
  writeFileSync(file, 'Local instruction only')
  expect((await cli('prompt', 'update', 'team-work', '--content-file', file)).code).toBe(0)
  addMemory(db, { content: 'Unrelated local memory' }, at)
  putSetting(db, 'unrelated', { account: 'private' })
  expect((await team('export')).out).toBe(result.out)
  const reapplied = await team('apply')
  expect(reapplied.code).toBe(0)
  expect(JSON.parse(reapplied.out)).toMatchObject({
    changed: false,
    preserved: ['prompt:team-work'],
  })
  const text = deliver(db, { tool: 'codex', project }).text
  expect(text).toContain('Local instruction only')
  expect(text).not.toContain(baseline.prompts[0].content)
  expect(JSON.parse((await team('rollback')).out)).toMatchObject({
    changed: true,
    installedVersion: null,
    preserved: ['prompt:team-work'],
  })
  expect(JSON.parse((await team('rollback')).out)).toMatchObject({ changed: false })
  expect(getPrompt(db, 'team-work')?.content).toBe('Local instruction only')
  expect(getPrompt(db, 'team-review')).toBeNull()
  expect(loadPolicy(db)).toBeNull()
  expect(searchMemories(db, 'Unrelated')).toHaveLength(1)
  expect(getSetting(db, 'unrelated')).toEqual({ account: 'private' })
})

it('checks installed Team content before switching without taking ownership of the prior undo receipt', async () => {
  const { team, dbPath } = guest()
  expect((await team('check', '--installed')).code).toBe(0)
  expect(existsSync(dbPath)).toBe(false)
  const db = fresh(dbPath)
  const prior = structuredClone(baseline)
  prior.memories[0].content += ' Earlier approved policy.'
  const previous = syncTeam(db, prior, 'apply', at)
  const before = replicaHash(db)
  const undo = getSetting(db, 'team.rollback')
  expect((await team('check')).code).toBe(0)
  expect((await team('check', '--installed')).err).toContain('newer release version')
  const status = JSON.parse((await team('status')).out)
  expect(status.installedSha256).toBe(previous.sha256)
  expect(status.sha256).not.toBe(previous.sha256)
  expect((await team('apply')).err).toContain('newer release version')
  expect(getSetting(db, 'team.rollback')).toEqual(undo)
  expect(replicaHash(db)).toBe(before)
})

it('preflights both the previous Team baseline and a repeat of this release', async () => {
  const { team, dbPath } = guest()
  const db = fresh(dbPath)
  const previous = structuredClone(baseline)
  previous.version = 7
  previous.memories[0].content += ' Old project scope.'
  syncTeam(db, previous, 'apply', at)
  expect((await team('check', '--installed')).code).toBe(0)
  expect((await team('apply')).code).toBe(0)
  expect((await team('check', '--installed')).code).toBe(0)
  const status = JSON.parse((await team('status')).out)
  expect(status.installedSha256).toBe(status.sha256)
})

it('rejects unreviewed input and mismatched scopes before opening a guest database', async () => {
  const { team, file, dbPath } = guest()
  for (const raw of [
    '{broken JSON',
    JSON.stringify(teamBaseline('another-project')),
    JSON.stringify({ ...baseline, settings: { launch: 'private value' } }),
    JSON.stringify({ ...baseline, version: baseline.version + 1, approved: true }),
    JSON.stringify(baseline).replace(baseline.prompts[0].content, 'private value'),
    JSON.stringify(baseline).replace('gpt-6.2-sol', 'arbitrary-model'),
  ]) {
    writeFileSync(file, raw)
    for (const action of ['check', 'apply']) {
      const response = await team(action, '--file', file)
      expect(response.code).toBe(1)
      expect(response.err).not.toContain('private value')
    }
  }
  expect(() => teamBaseline('../bad')).toThrow('project id')
  expect((await team('rollback', '--file', file)).code).toBe(2)
  expect(existsSync(dbPath)).toBe(false)
})

it('routes local defaults, delivers all launch and hook surfaces and scopes project and role material', () => {
  const db = fresh()
  syncTeam(db, baseline, 'apply', at)
  expect(deliveryTools(db)).toEqual(Object.keys(DELIVERY.tools).sort())
  const policy = loadPolicy(db)
  if (!policy) throw new Error('Missing team policy')
  const catalog = new Catalog(undefined, { overlayPath: null })
  expect(policy.providers.claude.tools).toContain('claude-code')
  expect(policy.tools.map((tool) => tool.name)).toContain('aico-agent')
  expect(policy.workRoles).toEqual(
    expect.arrayContaining(['implementation', 'verification', 'review', 'coordinator']),
  )
  for (const role of policy.workRoles) {
    for (const tool of baseline.delivery) {
      const row = route(policy, catalog, { role, tool, project }).rows[0]
      expect(row).toMatchObject({ context: 'full', allowed: true, launchable: true, use: true })
      expect(catalog.get(row.model ?? '')).toBeDefined()
      for (const alt of row.alternates) expect(catalog.get(String(alt.model))).toBeDefined()
    }
  }
  expect(route(policy, catalog, { role: 'operations', tool: 'codex' }).rows[0].model).toBe(
    catalog.resolve('codex-astra').split('/')[1],
  )
  const local = new Catalog(undefined, { listed: { pi: [catalog.resolve('go-glm')] } })
  expect(route(policy, local, { role: 'implementation', tool: 'pi' }).rows[0].model).toBe(
    catalog.resolve('go-glm'),
  )
  for (const tool of baseline.delivery) {
    for (const hook of [true, false]) {
      const result = deliver(db, { tool, hook, project, role: 'implementation' })
      expect(result).toMatchObject({ project, missing: [], over: false, cut: [] })
      expect(result.text).toContain('Team practice')
      expect(result.text).toContain('SeeYouSunday')
      expect(result.text).toContain('st delivery production --revision SHA')
      expect(result.text).toContain('st -P seeyousunday records save|remove|share < JSON')
      expect(result.text).toContain('st -P seeyousunday overview')
      expect(result.text).toContain(
        'st -P seeyousunday delivery backup --target production --status',
      )
      expect(result.text).toContain('last automatic B2 run')
      expect(result.text).toContain('st -P seeyousunday team thread list --search TEXT')
      expect(result.text).toContain('st -P seeyousunday team thread show ID')
      expect(result.text).toContain('st -P seeyousunday team read --at MESSAGE_ID --agent')
      expect(result.text).toContain('st prompt team status --project seeyousunday')
      expect(result.text).toContain('Leave provider sign-ins to the user')
      expect(result.text).not.toContain('Review and verification')
      expect(result.text).not.toContain('pipeline migrations')
      const limited = deliver(db, { tool, hook, role: 'verification', project: 'unknown' })
      expect(limited.text).toContain('Review and verification')
      expect(limited.text).not.toMatch(/seeyousunday/i)
    }
  }
})

it('supports independent project scopes on one guest without copying other project data', () => {
  const db = fresh()
  const other = teamBaseline('sibling')
  expect(JSON.stringify(other)).not.toMatch(/seeyousunday/i)
  syncTeam(db, baseline, 'apply', at)
  const extra = syncTeam(db, other, 'apply', later)
  expect(extra.applied).toHaveLength(2)
  expect(extra.preserved).toEqual([])
  expect(deliver(db, { tool: 'pi', project: 'sibling' }).text).toContain('st -P sibling records')
  expect(deliver(db, { tool: 'pi', project: 'sibling' }).text).not.toMatch(/seeyousunday/i)
  expect(deliver(db, { tool: 'pi', project }).text).not.toContain('sibling')
  expect(() => syncTeam(db, baseline, 'rollback', later)).toThrow('last applied project')
  syncTeam(db, other, 'rollback', later)
  expect(syncTeam(db, baseline, 'status', later)).toMatchObject({ pending: [], preserved: [] })
  expect(deliver(db, { tool: 'pi', project: 'sibling' }).project).toBeNull()
})

it.each([2, 3, 5])('upgrades v%i to Team discovery on the same project row', (version) => {
  const db = fresh()
  const previous = structuredClone(baseline)
  previous.version = version
  const memory = previous.memories[previous.memories.length - 1]
  memory.content =
    version === 2
      ? `Use st -P ${project} records list`
      : `Before editing on an enrolled project, run st -P ${project} team work list`
  syncTeam(db, previous, 'apply', at)

  expect(syncTeam(db, baseline, 'apply', later)).toMatchObject({
    installedVersion: baseline.version,
    applied: [`memory:${memory.id}`],
    preserved: [],
  })
  const text = deliver(db, { tool: 'codex', project }).text
  for (const command of [
    'work list',
    'work claim --branch NAME --path RELATIVE',
    'work release',
    'thread list --search TEXT',
    'thread show ID',
    'read --at MESSAGE_ID',
    'read --topic NAME',
  ]) {
    expect(text).toContain(`st -P ${project} team ${command}`)
  }
  expect(text).toContain(`st -P ${project} records list`)
  expect(text).toContain(`st -P ${project} records sync`)
  expect(text).toContain(`st -P ${project} delivery prepare --target review`)
  expect(() => teamBaseline(project, JSON.stringify(previous))).toThrow(
    'approved project and release',
  )
  expect(() => syncTeam(db, previous, 'apply', later)).toThrow('newer release')
})

it('upgrades v4 with Review backup guidance for future Codex and Claude sessions', () => {
  const db = fresh()
  const previous = structuredClone(baseline)
  previous.version = 4
  const memory = previous.memories.find((row) => row.content.includes('delivery backup'))
  if (!memory) throw new Error('Missing Review guidance.')
  memory.content = 'Back up existing data before migrations.'
  syncTeam(db, previous, 'apply', at)
  expect(syncTeam(db, baseline, 'apply', later)).toMatchObject({
    installedVersion: baseline.version,
    applied: [`memory:${memory.id}`],
    preserved: [],
  })
  for (const tool of ['codex', 'claude-code'] as const) {
    const text = deliver(db, { tool, project }).text
    expect(text).toContain('delivery backup --target review --status')
    expect(text).toContain('delivery backup --target production --status')
    expect(text).toContain('Queued and running are not proof')
  }
})

it('adds scoped private-site guidance to v6 guests across launch and hook deliveries', () => {
  const db = fresh()
  const previous = structuredClone(baseline)
  previous.version = 6
  const development = previous.memories.find((row) => row.content.includes('--target mine'))
  if (!development) throw new Error('Missing personal preview guidance.')
  previous.memories = previous.memories.filter((row) => row.id !== development.id)
  syncTeam(db, previous, 'apply', at)
  expect(syncTeam(db, baseline, 'apply', later)).toMatchObject({
    applied: [`memory:${development.id}`],
    preserved: [],
  })
  for (const tool of baseline.delivery) {
    for (const hook of [true, false]) {
      const result = deliver(db, { tool, hook, project, visibility: 'collaborator' })
      expect(result).toMatchObject({ missing: [], over: false, cut: [] })
      for (const owner of ['elias', 'hunt', 'nate'])
        expect(result.text).toContain(`${owner}.seeyousunday.com`)
      expect(result.text).toContain('where you edit and where you test')
      expect(result.text).toContain('Recommend local testing')
      expect(result.text).toContain('task branch from the managed preview/review checkout')
      expect(result.text).toContain('Each preview uses current Review plus that task')
      expect(result.text).toContain('Continue the branch or bring intended commits forward')
      expect(result.text).toContain('No direct push needed')
      expect(result.text).toContain('st check --acceptance')
      expect(result.text).toContain(`st -P ${project} delivery preview --target mine --dry-run`)
      expect(result.text).toContain(`st -P ${project} delivery status --target mine`)
      expect(result.text).toContain('stay local and report the gap')
      expect(result.text).toContain(
        'Shared Review and production each require separate authorization',
      )
      expect(result.text).toContain('Never replace live data or registrations')
    }
  }
  expect(syncTeam(db, baseline, 'rollback', later).installedVersion).toBe(6)
  expect(deliver(db, { tool: 'codex', project }).text).not.toContain('hunt.seeyousunday.com')
})

it('upgrades unchanged rows only, retains usage and rolls back using native revisions', () => {
  const db = fresh()
  syncTeam(db, baseline, 'apply', at)
  const next = structuredClone(baseline)
  next.version++
  next.prompts[0].content = 'Updated team practice.'
  next.memories[0].content = 'New approved handoff guidance.'
  next.roles[0].label = 'New coordinator'
  next.tools[0].label = 'Updated tool'
  const memory = next.memories[0].id
  db.prepare('UPDATE memories SET loaded_count = 3, helpful_count = 2 WHERE id = ?').run(memory)
  expect(syncTeam(db, next, 'status', later).pending).toHaveLength(4)
  expect(syncTeam(db, next, 'apply', later).applied).toHaveLength(4)
  expect(getPrompt(db, 'team-work')).toMatchObject({ version: 2, content: next.prompts[0].content })
  const read = () => getMemories(db, [memory]).found[0]
  expect(read()).toMatchObject({
    version: 2,
    loadedCount: 3,
    helpfulCount: 2,
    content: next.memories[0].content,
  })
  expect(JSON.stringify(getSetting(db, 'team.rollback'))).not.toContain(
    baseline.memories[0].content,
  )
  expect(() => syncTeam(db, baseline, 'apply', later)).toThrow('newer release')
  expect(() => syncTeam(db, { ...baseline, version: next.version }, 'apply', later)).toThrow(
    'newer release',
  )
  expect(syncTeam(db, next, 'apply', later).changed).toBe(false)
  expect(syncTeam(db, next, 'rollback', later).applied).toHaveLength(4)
  expect(read()).toMatchObject({
    version: 3,
    content: baseline.memories[0].content,
    loadedCount: 3,
  })
  expect(getPrompt(db, 'team-work')).toMatchObject({
    version: 3,
    content: baseline.prompts[0].content,
  })
  expect(loadPolicy(db)?.jobs[0].label).toBe(baseline.roles[0].label)
  expect(loadPolicy(db)?.tools[0].label).toBe(baseline.tools[0].label)
  expect(syncTeam(db, baseline, 'apply', later)).toMatchObject({ changed: false, preserved: [] })
})

it('preserves collisions, disabled tools, role links, deleted memories and changes after an update', () => {
  const db = fresh()
  putPrompt(
    db,
    {
      id: 9,
      slug: 'team-review',
      name: 'Independent',
      content: 'Guest text',
      kind: 'standard',
      description: '',
      contextPolicy: null,
      bootEligible: false,
      isGlobal: false,
      updatedAt: at,
    },
    'guest',
  )
  expect(syncTeam(db, baseline, 'apply', at).preserved).toEqual(['prompt:team-review'])
  const role = contextCatalog(db).roles[0]
  editRole(
    db,
    role.name,
    { ...role, label: 'Guest role', context: 'blank-slate', prompts: [9] },
    later,
  )
  setDeliveryTool(db, 'pi', false)
  const removed = baseline.memories[0].id
  deleteMemory(db, removed)
  const next = structuredClone(baseline)
  next.version++
  next.prompts[0].content = 'Approved revision'
  next.roles[0].label = 'Updated coordinator'
  const result = syncTeam(db, next, 'apply', later)
  expect(result.preserved).toEqual(
    expect.arrayContaining([
      'roles:coordinator',
      'prompt:team-review',
      'setting:delivery.tools',
      `memory:${removed}`,
    ]),
  )
  expect(result.applied).toEqual(['prompt:team-work'])
  const prompt = getPrompt(db, 'team-work')
  if (!prompt) throw new Error('Missing team prompt')
  putPrompt(db, { ...prompt, content: 'My own edit' }, 'guest')
  expect(syncTeam(db, next, 'rollback', later).preserved).toEqual(['prompt:team-work'])
  expect(getPrompt(db, 'team-work')?.content).toBe('My own edit')
  expect(getPrompt(db, 'team-review')?.content).toBe('Guest text')
  expect(deliveryTools(db)).not.toContain('pi')
  expect(contextCatalog(db).roles[0]).toMatchObject({
    label: 'Guest role',
    context: 'blank-slate',
    prompts: [9],
  })
  expect(getMemories(db, [removed]).found).toEqual([])
})

it('commits the entire baseline and its receipt together or leaves the guest unchanged', () => {
  const db = fresh()
  const previous = replicaHash(db)
  db.exec(
    "CREATE TRIGGER reject_team BEFORE INSERT ON memories BEGIN SELECT raise(ABORT, 'rejected'); END",
  )
  expect(() => syncTeam(db, baseline, 'apply', at)).toThrow('rejected')
  expect(replicaHash(db)).toBe(previous)
})

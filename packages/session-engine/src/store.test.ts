import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TOOLS_TABLE_SQL, LEGACY_CHAT_TABLES_SQL, SCHEMA_VERSION } from './schema'
import { clearPreparedCache, prepareCached, Store } from './store'
import { ToolValidationError } from './tools'

const stores: Store[] = []
function open(path = ':memory:'): Store {
  const store = new Store(path, () => 1_000)
  stores.push(store)
  return store
}
afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
})

const seedTool = {
  slug: 'aider',
  name: 'Aider',
  argv: ['aider'],
  processName: 'aider',
  description: null,
  color: null,
  displayOrder: 5,
  isDefault: false,
  enabled: true,
  aliases: [],
  contextHook: null,
}

describe('Store schema', () => {
  it('keeps the state dir 0700 and the database 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-store-'))
    const path = join(dir, 'state', 'tether.db')
    new Store(path).close()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700)
  })

  it('creates schema v1 with WAL and its tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-store-'))
    const store = open(join(dir, 'state', 'tether.db'))
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(statSync(join(dir, 'state', 'tether.db')).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700)
    const mode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    expect(mode.journal_mode).toBe('wal')
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as {
        name: string
      }[]
    ).map((row) => row.name)
    expect(tables).toEqual([
      'agent_tools',
      'asks',
      'deliveries',
      'lane_outbox',
      'lane_reports',
      'lane_watches',
      'relaunched_sessions',
      'retired_session_ids',
      'root_requests',
      'schema_version',
      'session_end_requests',
      'session_entries',
      'session_launch_options',
      'session_scopes',
      'session_sends',
      'sessions',
      'settings',
      'shares',
      'tmux_servers',
      'transcript_files',
      'transcript_owners',
      'transcripts',
      'waits',
      'wakes',
    ])
  })

  it('migrates retained v5 roots without inventing a work role or changing their digest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-role-migration-'))
    const path = join(dir, 'tether.db')
    const previous = open(path)
    previous.db.exec(`ALTER TABLE root_requests DROP COLUMN work_role;
      ALTER TABLE root_requests DROP COLUMN work_role_display_name;
      DELETE FROM schema_version WHERE version >= 6;
      INSERT INTO root_requests (request_id, digest, widget_id, logical_session_id, role, created_at)
      VALUES ('legacy', 'retained-digest', '12345678', 'legacy-session', 'portfolio-root', 1);`)
    previous.close()
    const migrated = open(path)
    expect(
      migrated.db
        .prepare('SELECT digest, work_role, work_role_display_name FROM root_requests')
        .get(),
    ).toMatchObject({
      digest: 'retained-digest',
      work_role: null,
      work_role_display_name: null,
    })
  })

  it('migrates v6 tools without changing operator edits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-tools-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    old.updateTool('pi', { name: 'My Pi', enabled: false })
    old.db.exec('DELETE FROM schema_version WHERE version >= 7')
    const retained = old.getTool('pi')
    old.close()
    const migrated = open(path)
    expect(migrated.getTool('pi')).toEqual(retained)
    expect(migrated.getTool('opencode')).toBeUndefined()
    expect(migrated.defaultTool()?.slug).toBe('codex')
  })

  it('v38 adds pane_seen_at to transcript_owners, keeping its rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-pane-seen-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    old.db.exec('ALTER TABLE transcript_owners DROP COLUMN pane_seen_at')
    old.db.exec(
      "INSERT INTO transcript_owners (transcript_id, session_id) VALUES ('claude-code:a', 'abcd1234')",
    )
    old.db.exec('DELETE FROM schema_version WHERE version >= 38')
    old.close()
    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(
      migrated.db.prepare('SELECT session_id, pane_seen_at FROM transcript_owners').all(),
    ).toEqual([{ session_id: 'abcd1234', pane_seen_at: null }])
  })

  it('v39 adds relaunch links and clears pane marks Pi should not have had', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-relaunch-links-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    old.db.exec('DROP TABLE relaunched_sessions')
    old.db.exec(
      "INSERT INTO transcript_owners (transcript_id, session_id, pane_seen_at) VALUES ('pi:a', 'abcd1234', 5), ('claude-code:b', 'abcd1234', 6)",
    )
    old.db.exec('DELETE FROM schema_version WHERE version >= 39')
    old.close()
    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(migrated.db.prepare('SELECT count(*) AS n FROM relaunched_sessions').get()).toEqual({
      n: 0,
    })
    expect(
      migrated.db
        .prepare('SELECT transcript_id, pane_seen_at FROM transcript_owners ORDER BY transcript_id')
        .all(),
    ).toEqual([
      { transcript_id: 'claude-code:b', pane_seen_at: 6 },
      { transcript_id: 'pi:a', pane_seen_at: null },
    ])
  })

  it('v28 adds the wakes ride column, keeping queued rows as wake class', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-ride-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    old.db.exec('ALTER TABLE wakes DROP COLUMN ride')
    old.db.exec('DELETE FROM schema_version WHERE version >= 28')
    old.close()
    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    const columns = migrated.db.prepare('PRAGMA table_info(wakes)').all() as { name: string }[]
    expect(columns.map((c) => c.name)).toContain('ride')
  })

  it('v29 adds the reach columns, marking queued wake-class lines as from outside', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-reach-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    for (const [table, column] of [
      ['wakes', 'reached'],
      ['wakes', 'reply_from'],
      ['lane_reports', 'reached_after'],
      ['lane_reports', 'streak_before_reach'],
    ])
      old.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    const insert = old.db.prepare(
      `INSERT INTO wakes (id, session_id, due_at, note, created_at, created_by, kind, source, ride)
       VALUES (?, 'aaaa0001', 1, 'line', 1, 'agent', 'event', ?, ?)`,
    )
    insert.run('000000000001', 'coord:a', 0)
    insert.run('000000000002', 'coord:b', 1)
    insert.run('000000000003', 'wait:0123456789ab', 0)
    old.db.exec('DELETE FROM schema_version WHERE version >= 29')
    old.close()
    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(migrated.db.prepare('SELECT id, reached FROM wakes ORDER BY id').all()).toEqual([
      { id: '000000000001', reached: 1 },
      { id: '000000000002', reached: 0 },
      { id: '000000000003', reached: 0 },
    ])
    const lanes = migrated.db.prepare('PRAGMA table_info(lane_reports)').all() as { name: string }[]
    expect(lanes.map((c) => c.name)).toContain('reached_after')
  })

  it('v30 adds the ask files columns, keeping open asks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-ask-files-migration-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    for (const column of ['files_min', 'files_max', 'files_hint', 'files'])
      old.db.exec(`ALTER TABLE asks DROP COLUMN ${column}`)
    old.db
      .prepare(
        `INSERT INTO asks (id, requester, question_hash, question, options, blocking, state,
           created_at, updated_at)
         VALUES ('abcdefabcdef', 'cron', 'h', 'Still here?', '["Yes"]', 1, 'open', 1, 1)`,
      )
      .run()
    old.db.exec('DELETE FROM schema_version WHERE version >= 30')
    old.close()
    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    const columns = migrated.db.prepare('PRAGMA table_info(asks)').all() as { name: string }[]
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['files_min', 'files_max', 'files_hint', 'files']),
    )
    expect(
      migrated.db
        .prepare('SELECT question, state, files_min, files FROM asks WHERE id = ?')
        .get('abcdefabcdef'),
    ).toEqual({ question: 'Still here?', state: 'open', files_min: null, files: null })
  })

  it('v9 retires the OpenCode rows, moves their default and names Pi `pi`', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-opencode-retire-'))
    const path = join(dir, 'tether.db')
    const old = open(path)
    // A v8 database: the wider context-hook CHECK and OpenCode's rows.
    old.db.exec(
      AGENT_TOOLS_TABLE_SQL.replace(
        'CREATE TABLE agent_tools',
        'CREATE TABLE agent_tools_v8',
      ).replace(
        "'canonical-retrieval:antigravity'",
        "'canonical-retrieval:antigravity', 'opencode-plugin'",
      ),
    )
    old.db.exec(`INSERT INTO agent_tools_v8 SELECT * FROM agent_tools;
      DROP INDEX agent_tools_one_default;
      DROP TABLE agent_tools;
      ALTER TABLE agent_tools_v8 RENAME TO agent_tools;
      CREATE UNIQUE INDEX agent_tools_one_default ON agent_tools(is_default) WHERE is_default = 1;
      UPDATE agent_tools SET is_default = 0;
      UPDATE agent_tools SET process_name = 'pi-coding-agent' WHERE slug = 'pi';`)
    for (const [slug, isDefault] of [
      ['opencode', 1],
      ['opencode-deepseek-free', 0],
      ['opencode-glm-free', 0],
    ] as const) {
      old.db
        .prepare(
          `INSERT INTO agent_tools (id, slug, name, argv, process_name, is_default, enabled,
             context_hook, created_at, updated_at)
           VALUES (?, ?, ?, '["agent-hub-opencode","mini"]', 'opencode', ?, 1, 'opencode-plugin', 1, 1)`,
        )
        .run(`id-${slug}`, slug, slug, isDefault)
    }
    old.db.exec('DELETE FROM schema_version WHERE version >= 9')
    old.close()

    const migrated = open(path)
    expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(migrated.listTools().map((tool) => tool.slug)).toEqual([
      'claude-code',
      'codex',
      'agy',
      'pi',
      'aico-agent',
      'shell',
    ])
    expect(migrated.defaultTool()?.slug).toBe('codex')
    expect(migrated.getTool('pi')?.processName).toBe('pi')
    expect(() =>
      migrated.db.exec("UPDATE agent_tools SET context_hook = 'opencode-plugin' WHERE slug = 'pi'"),
    ).toThrow(/CHECK constraint/)
  })

  it('reopens without reseeding and refuses a newer schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tether-store-'))
    const path = join(dir, 'tether.db')
    const first = open(path)
    first.deleteTool('agy')
    first.close()
    const second = open(path)
    expect(second.getTool('agy')).toBeUndefined()
    second.db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (99, 0)').run()
    second.close()
    expect(() => open(path)).toThrow(/newer than this Tether build/)
  })

  it("keeps Aico's tmux_servers and root_requests columns for a byte-for-byte import", () => {
    const store = open()
    const columns = (table: string) =>
      (store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (c) => c.name,
      )
    expect(columns('tmux_servers')).toEqual([
      'id',
      'kind',
      'phase',
      'socket_path',
      'scope_unit',
      'control_group',
      'invocation_id',
      'server_pid',
      'proc_starttime',
      'created_at',
      'dead_at',
    ])
    expect(columns('root_requests')).toEqual([
      'request_id',
      'digest',
      'widget_id',
      'logical_session_id',
      'role',
      'lead_root_reference',
      'facet_capsule_ref',
      'created_at',
      // Tether v3: appended after Aico's columns, so the import stays positional.
      'origin',
      'work_role',
      'work_role_display_name',
    ])
    expect(columns('sessions').slice(0, 19)).toEqual([
      'id',
      'seq',
      'created_at',
      'tool',
      'name',
      'project_id',
      'project_root',
      'tmux_server_id',
      'tmux_allocation_state',
      'tmux_session_id',
      'pane_id',
      'session_id',
      'scope_unit',
      'scope_invocation_id',
      'pending_scope_unit',
      'pending_scope_invocation_id',
      'launch_state',
      'launch_nonce',
      'lifecycle_version',
    ])
  })

  it('accepts Aico and instance unit names and rejects foreign ones', () => {
    const store = open()
    const insert = store.db.prepare(
      `INSERT INTO tmux_servers (id, kind, phase, socket_path, scope_unit, created_at, dead_at)
       VALUES (?, 'managed', 'dead', ?, ?, 1, 2)`,
    )
    const id = (n: number) => `${n}`.padStart(32, 'a')
    insert.run(id(1), '/s/1', `aico-tmux-server-${id(1)}.scope`)
    insert.run(id(2), '/s/2', `aico-tmux-server-${id(2)}.service`)
    insert.run(id(3), '/s/3', `tether-dev-tmux-server-${id(3)}.service`)
    expect(() => insert.run(id(4), '/s/4', `tether-dev-tmux-server-${id(5)}.service`)).toThrow()
    expect(() => insert.run(id(6), '/s/6', `other-tmux-server-${id(6)}.service`)).toThrow()
    expect(() => insert.run(id(7), '/s/7', `tether-dev-tmux-server-${id(7)}.scope`)).toThrow()
  })
})

describe('agent tools', () => {
  it('seeds the merged registry with codex as default', () => {
    const store = open()
    const tools = store.listTools()
    expect(tools.map((tool) => tool.slug)).toEqual([
      'claude-code',
      'codex',
      'agy',
      'pi',
      'aico-agent',
      'shell',
    ])
    expect(store.defaultTool()?.slug).toBe('codex')
    expect(store.getTool('codex')?.command).toBe('codex --yolo')
    expect(store.getTool('shell')?.argv).toEqual([])
    expect(store.getTool('pi')?.processName).toBe('pi')
  })

  it("resolves the web app's claude slug as an alias", () => {
    expect(open().resolveTool('claude')?.slug).toBe('claude-code')
  })

  it('moves the default atomically and keeps slug/alias names unique', () => {
    const store = open()
    store.updateTool('pi', { isDefault: true })
    expect(
      store
        .listTools()
        .filter((tool) => tool.isDefault)
        .map((tool) => tool.slug),
    ).toEqual(['pi'])
    expect(() => store.createTool({ ...seedTool, slug: 'claude' })).toThrow(ToolValidationError)
    expect(() => store.createTool({ ...seedTool, aliases: ['codex'] })).toThrow(ToolValidationError)
    const created = store.createTool({ ...seedTool, isDefault: true })
    expect(store.defaultTool()?.id).toBe(created.id)
  })

  it('validates fields', () => {
    const store = open()
    expect(() => store.createTool({ ...seedTool, slug: 'Bad Slug' })).toThrow(ToolValidationError)
    expect(() => store.updateTool('codex', { argv: ['a\nb'] })).toThrow(ToolValidationError)
    expect(() => store.updateTool('codex', { name: ' ' })).toThrow(ToolValidationError)
  })

  it('refuses to delete the default tool or one a session runs', () => {
    const store = open()
    expect(store.deleteTool('codex')).toBe('default_tool')
    store.db
      .prepare(
        "INSERT INTO sessions (id, seq, created_at, tool, session_id) VALUES ('0a1b2c3d', 1, 1, 'claude', 'aico-widget-0a1b2c3d')",
      )
      .run()
    expect(store.deleteTool('claude-code')).toBe('tool_in_use')
    expect(store.deleteTool('agy')).toBe('deleted')
    expect(store.deleteTool('agy')).toBe('absent')
    expect(store.listSessions()[0]?.ownershipId).toBe('aico-widget-0a1b2c3d')
  })
})

describe('settings and prepared statement cache', () => {
  it('stores one JSON value per key, replaces it, and tracks per-key versions', () => {
    const store = open(':memory:')
    expect(store.getSetting('memory_policy')).toBeNull()
    expect(store.settingVersion('memory_policy')).toBe(0)
    expect(store.settingVersion('wake_policy')).toBe(0)
    store.putSetting('memory_policy', '{"killMinGib":2}', 1)
    expect(store.settingVersion('memory_policy')).toBe(1)
    expect(store.settingVersion('wake_policy')).toBe(0)
    store.putSetting('memory_policy', '{"killMinGib":3}', 2)
    expect(store.settingVersion('memory_policy')).toBe(2)
    expect(store.getSetting('memory_policy')).toBe('{"killMinGib":3}')
    expect(() => store.putSetting('bad', 'not json', 3)).toThrow()
    expect(store.settingVersion('bad')).toBe(0)
    store.close()
  })

  it('caches prepared statements per connection and isolates distinct connections', () => {
    const first = open(':memory:')
    const second = open(':memory:')
    const spyFirst = vi.spyOn(first.db, 'prepare')
    const spySecond = vi.spyOn(second.db, 'prepare')
    const sql = 'SELECT value FROM settings WHERE key = ?'
    first.putSetting('k', '{"a":1}', 1)
    second.putSetting('k', '{"a":2}', 1)
    spyFirst.mockClear()
    spySecond.mockClear()
    for (let i = 0; i < 25; i += 1) {
      expect(prepareCached(first.db, sql).get('k')).toEqual({ value: '{"a":1}' })
      expect(prepareCached(second.db, sql).get('k')).toEqual({ value: '{"a":2}' })
    }
    expect(spyFirst).toHaveBeenCalledTimes(1)
    expect(spySecond).toHaveBeenCalledTimes(1)
    clearPreparedCache(first.db)
    expect(prepareCached(first.db, sql).get('k')).toEqual({ value: '{"a":1}' })
    expect(spyFirst).toHaveBeenCalledTimes(2)
    expect(spySecond).toHaveBeenCalledTimes(1)
  })
})

it('v36 drops the Agent Hub chat sessions, tables and tool row, keeping tmux sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-agent-hub-retire-'))
  const path = join(dir, 'tether.db')
  const old = open(path)
  old.db.exec(LEGACY_CHAT_TABLES_SQL)
  const session = old.db.prepare(
    `INSERT INTO sessions (id, seq, created_at, tool, backend) VALUES (?, ?, 1, ?, ?)`,
  )
  session.run('aaaa0001', 1, 'claude-code', 'tmux')
  session.run('aaaa0002', 2, 'agent-hub', 'agent-hub')
  old.db
    .prepare(
      `INSERT INTO agent_hub_sessions (session_id, hub_session_id, agent_slug) VALUES (?, ?, ?)`,
    )
    .run('aaaa0002', 'hub-session-1', 'assistant')
  old.db
    .prepare(`INSERT INTO agent_tools
    (id, slug, name, argv, process_name, display_order, is_default, enabled, aliases, created_at, updated_at)
    VALUES ('old-chat', 'agent-hub', 'Agent Hub', '[]', '', 4, 0, 1, '[]', 1, 1)`)
    .run()
  old.db.exec('DELETE FROM schema_version WHERE version >= 36')
  old.close()
  const migrated = open(path)
  expect(migrated.schemaVersion()).toBe(SCHEMA_VERSION)
  expect(migrated.db.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([
    { id: 'aaaa0001' },
  ])
  const tables = migrated.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE name LIKE 'agent_hub%' OR name LIKE '%_agent_hub'",
    )
    .all()
  expect(tables).toEqual([])
  expect(migrated.getTool('old-chat')).toBeUndefined()
  expect(migrated.resolveTool('agent-hub')).toBeUndefined()
})

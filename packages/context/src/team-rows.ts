// Only the specific release keys below are candidates for installation. Preserve
// local row ids, counters, independent role overrides and foreign-key links.
import { type Database, getSetting, putSetting } from './db'
import { setDeliveryTool } from './deliver'
import type { ToolEntry } from './launch'
import { deleteMemory, getMemories, type Memory, putMemory } from './memory'
import { getPrompt, type Prompt, putPrompt } from './prompts'
import type seed from './team-baseline.json'

export type TeamBaseline = Omit<typeof seed, 'projectMemory'> & {
  project: string
  delivery: string[]
}

export interface TeamRow {
  key: string
  source?: string
  value: unknown
  read(): unknown
  write(reason: string): void
  backup?(): unknown
  restore(old: unknown, reason: string): void
  remove(): void
}

type Columns = Record<string, string | number | null>

/** Identifiers come solely from the literal column maps below. Never take
 * columns from an imported file or the rollback record. */
function namedRow(
  db: Database,
  table: 'roles' | 'launch_tools' | 'launch_providers',
  name: string,
  value: Columns,
  at: string,
): TeamRow {
  const role = table === 'roles'
  const columns = Object.keys(value)
  if (role) columns.push('updated_at')
  const save = (data: Columns) => {
    db.prepare(
      `INSERT INTO ${table} (name, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})
       ON CONFLICT(name) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(', ')}`,
    ).run(name, ...columns.map((c) => (c === 'updated_at' ? at : data[c])))
  }
  return {
    key: `${table}:${name}`,
    value,
    read: () =>
      db
        .prepare(`SELECT ${columns.join(', ')}${
          role
            ? `,
       (SELECT mode FROM role_context_overrides WHERE role = roles.name) AS override,
       (SELECT count(*) FROM role_prompts WHERE role = roles.name) AS links`
            : ''
        }
       FROM ${table} WHERE name = ?`)
        .get(name),
    write: () => save(value),
    restore: (old) => save(old as Columns),
    remove: () => db.prepare(`DELETE FROM ${table} WHERE name = ?`).run(name),
  }
}

function promptRow(db: Database, prompt: TeamBaseline['prompts'][number], at: string): TeamRow {
  const { slug } = prompt
  const before = getPrompt(db, slug)
  return {
    key: `prompt:${slug}`,
    value: prompt,
    read: () => {
      const row = getPrompt(db, slug)
      if (!row) return null
      const links = db
        .prepare('SELECT role, position FROM role_prompts WHERE prompt_id = ? ORDER BY role')
        .all(row.id)
      return { ...row, links }
    },
    write: (reason) => {
      // Previously removed prompts retain their native revision histories.
      const id =
        before?.id ??
        Number(
          db
            .prepare(
              'SELECT coalesce(max(id), 0) + 1 AS id FROM (SELECT max(id) AS id FROM prompts UNION ALL SELECT max(prompt_id) FROM prompt_revisions)',
            )
            .get()?.id,
        )
      putPrompt(
        db,
        {
          ...prompt,
          id,
          description: '',
          isGlobal: prompt.contextPolicy.scope === 'global',
          bootEligible: true,
          updatedAt: at,
        },
        reason,
      )
    },
    backup: () => {
      const { content: _body, ...metadata } = before as Prompt
      return metadata
    },
    restore: (old, reason) => {
      const saved = old as Omit<Prompt, 'content'>
      const revision = db
        .prepare('SELECT content FROM prompt_revisions WHERE prompt_id = ? AND version = ?')
        .get(saved.id, saved.version)
      if (!revision || saved.id !== before?.id) throw new Error('Missing team prompt revision.')
      putPrompt(db, { ...saved, content: String(revision.content), updatedAt: at }, reason)
    },
    remove: () => db.prepare('DELETE FROM prompts WHERE slug = ?').run(slug),
  }
}

type MemoryContent = Omit<
  Memory,
  'loadedCount' | 'helpfulCount' | 'harmfulCount' | 'version' | 'createdAt' | 'updatedAt'
>

function memoryRow(
  db: Database,
  entry: TeamBaseline['memories'][number],
  project: string,
  at: string,
): TeamRow {
  const { id, source } = entry
  const read = () => getMemories(db, [id]).found.find((m) => m.id === id)
  const before = read()
  const save = (data: MemoryContent, reason: string) => {
    const version = Number(
      db
        .prepare(
          'SELECT coalesce(max(version), 0) + 1 AS v FROM memory_revisions WHERE memory_id = ?',
        )
        .get(id)?.v,
    )
    putMemory(
      db,
      {
        ...data,
        version,
        updatedAt: at,
        createdAt: before?.createdAt ?? at,
        loadedCount: before?.loadedCount ?? 0,
        helpfulCount: before?.helpfulCount ?? 0,
        harmfulCount: before?.harmfulCount ?? 0,
      },
      reason,
      at,
    )
  }
  return {
    key: `memory:${id}`,
    value: entry,
    source,
    read: () => {
      const current = read()
      if (!current) return null
      const {
        loadedCount: _loaded,
        helpfulCount: _helpful,
        harmfulCount: _harmful,
        ...fields
      } = current
      return fields
    },
    write: (reason) =>
      save(
        {
          id,
          summary: entry.summary,
          content: entry.content,
          scope: entry.scope as Memory['scope'],
          scopeId: entry.scope === 'project' ? project : '',
          tier: entry.tier as Memory['tier'],
          tags: ['team'],
          triggers: [],
          applicability: {},
          pinned: false,
          renderMode: null,
        },
        reason,
      ),
    backup: () => before?.version,
    restore: (old, reason) => {
      const revision = db
        .prepare('SELECT doc FROM memory_revisions WHERE memory_id = ? AND version = ?')
        .get(id, Number(old))
      if (!revision) throw new Error('Missing team memory revision.')
      save(JSON.parse(String(revision.doc)), reason)
    },
    remove: () => deleteMemory(db, id),
  }
}

export function teamRows(db: Database, baseline: TeamBaseline, at: string): TeamRow[] {
  const { project, roles, delivery } = baseline
  const launch = { ...baseline.launch, work_roles: roles.flatMap((role) => role.workRoles) }
  const overrides: Record<string, Record<string, ToolEntry>> = baseline.overrides
  const rows: TeamRow[] = [
    {
      key: `project:${project}`,
      value: project,
      read: () => {
        const rows = db
          .prepare('SELECT * FROM project_permissions WHERE project_id = ? ORDER BY id')
          .all(project)
        return rows.length ? rows : null
      },
      write: () =>
        db
          .prepare(
            'INSERT INTO project_permissions (project_id, created_at, updated_at) VALUES (?, ?, ?)',
          )
          .run(project, at, at),
      restore: () => {
        throw new Error('Project registration is insert-only.')
      },
      remove: () => db.prepare('DELETE FROM project_permissions WHERE project_id = ?').run(project),
    },
    {
      key: 'setting:launch',
      value: launch,
      read: () => getSetting(db, 'launch'),
      write: () => putSetting(db, 'launch', launch),
      restore: (old) => putSetting(db, 'launch', old),
      remove: () => db.prepare("DELETE FROM settings WHERE key = 'launch'").run(),
    },
    {
      key: 'setting:delivery.tools',
      value: delivery,
      read: () => getSetting(db, 'delivery.tools'),
      write: () => {
        for (const tool of delivery) setDeliveryTool(db, tool, true)
      },
      restore: (old) => putSetting(db, 'delivery.tools', old),
      remove: () => db.prepare("DELETE FROM settings WHERE key = 'delivery.tools'").run(),
    },
  ]
  for (const [position, role] of roles.entries())
    rows.push(
      namedRow(
        db,
        'roles',
        role.name,
        {
          label: role.label,
          description: '',
          work_roles: JSON.stringify(role.workRoles),
          context: 'full',
          subagent: null,
          tools: JSON.stringify(overrides[role.name] ?? {}),
          position,
        },
        at,
      ),
    )
  for (const [position, tool] of baseline.tools.entries())
    rows.push(
      namedRow(
        db,
        'launch_tools',
        tool.name,
        {
          label: tool.label,
          usage_provider: tool.usageProvider,
          note: null,
          default_row: JSON.stringify(tool.defaultRow),
          position,
        },
        at,
      ),
    )
  for (const provider of baseline.providers)
    rows.push(
      namedRow(
        db,
        'launch_providers',
        provider.name,
        {
          label: provider.label,
          tools: JSON.stringify(provider.tools),
          catalog_providers: JSON.stringify(provider.catalogProviders),
          name_tokens: JSON.stringify(provider.nameTokens),
          why: provider.why,
        },
        at,
      ),
    )
  for (const prompt of baseline.prompts) rows.push(promptRow(db, prompt, at))
  for (const memory of baseline.memories) rows.push(memoryRow(db, memory, project, at))
  return rows
}

// The projects registry: one row per project, the id every other Aico per-project table keys
// on (context's project_permissions, the web server's project_settings, Tether's roots).

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, normalize, sep } from 'node:path'
import {
  environmentAddress,
  type ProjectEnvironment,
  PURPOSES,
} from '@aico/shared/project-environment'
import { INTENTS, type Intent } from '@aico/status'
import { transaction } from '@aico/store'
import { type Database, openTasksDb, tasksDbPathFromEnv } from './db'

export const MERGE_MODES = ['changes', 'pr'] as const
export type MergeMode = (typeof MERGE_MODES)[number]

export interface Project {
  id: string
  name: string
  root_path: string | null
  category: string | null
  base_url: string | null
  public_url: string | null
  health_endpoint: string | null
  frontend_port: number | null
  backend_port: number | null
  sidebar_rank: number | null
  backend_dir: string | null
  browser_scripts_dir: string | null
  data_dir: string | null
  agent_configs: Record<string, unknown>
  /** Keep a support repository registered without offering it as an everyday workspace. */
  supportRepo?: boolean
  /** Where the project runs; empty when nothing is deployed. Kept in agent_configs.runtime. */
  runtime: Place[]
  environments?: ProjectEnvironment[]
  /** Preferred review method. Saving it never merges or publishes changes. */
  merge_mode: MergeMode
  /** Optional preview hostname template, e.g. `{{slug}}.example.dev`. */
  preview_hostname_template: string | null
  test_config: Record<string, unknown>
  created_at: number
  retired_at: number | null
  retired_reason: string | null
}

export interface ProjectEvent {
  id: number
  project_id: string
  action: 'registered' | 'retired' | 'reactivated'
  owner_email: string | null
  reason: string | null
  recorded_at: number
}

export interface PublicationPolicy {
  mode: 'nightly' | 'manual'
  hold: { through: string | null; reason: string; set_at: string } | null
}

/**
 * One place a project runs: this computer (`host`), a Proxmox VM (`vm`) or container (`ct`).
 * `machine` is the host name its Status rows carry (what owner-stopped silences); `power` says
 * whether the Projects page may start, shut down and restart it.
 */
export interface Place {
  /** Stable within a project, independent of the label, order and Proxmox id. */
  key?: string
  kind: 'host' | 'vm' | 'ct'
  /** The Proxmox VM or container id; absent for a host. */
  id?: number
  node?: string
  label: string
  power: boolean
  /**
   * Where it is meant to be: `always` on (down is a problem), `on-demand` (off is normal; the page
   * starts it for a task and it is shut down after), or `off` (parked).
   */
  intent: Intent
  machine?: string
  /** How to reach it from here (a name in ~/.ssh/config), where `aico logs PROJECT` reads its journal. */
  ssh?: string
}

export class ProjectError extends Error {}

const PLACE_KINDS = ['host', 'vm', 'ct']

/** The runtime list as given (JSON), checked; a ProjectError names the first bad place. */
export function parseRuntime(value: unknown): Place[] {
  if (!Array.isArray(value)) throw new ProjectError('runtime must be a list of places')
  const keys = new Set<string>()
  return value.map((raw, index): Place => {
    const at = `place ${index}`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new ProjectError(`${at} must be an object`)
    const p = raw as Record<string, unknown>
    const extra = Object.keys(p).filter(
      (key) =>
        !['key', 'kind', 'id', 'node', 'label', 'power', 'intent', 'machine', 'ssh'].includes(key),
    )
    if (extra.length) throw new ProjectError(`${at} has unknown field ${extra[0]}`)
    if (p.key !== undefined) {
      if (typeof p.key !== 'string' || !PROJECT_ID_RE.test(p.key) || keys.has(p.key))
        throw new ProjectError(`${at} needs a unique machine key`)
      keys.add(p.key)
    }
    if (typeof p.kind !== 'string' || !PLACE_KINDS.includes(p.kind))
      throw new ProjectError(`${at} kind must be host, vm or ct`)
    if (typeof p.label !== 'string' || !p.label.trim() || p.label.length > 80)
      throw new ProjectError(`${at} needs a label of up to 80 characters`)
    if (typeof p.intent !== 'string' || !(INTENTS as readonly string[]).includes(p.intent))
      throw new ProjectError(`${at} intent must be ${INTENTS.join(', ')}`)
    if (typeof p.power !== 'boolean') throw new ProjectError(`${at} power must be true or false`)
    if (p.kind === 'host' ? p.id !== undefined : !Number.isInteger(p.id) || (p.id as number) < 100)
      throw new ProjectError(
        `${at} ${p.kind === 'host' ? 'is a host and takes no id' : 'needs a Proxmox id'}`,
      )
    for (const key of ['node', 'machine', 'ssh'] as const)
      if (
        p[key] !== undefined &&
        (typeof p[key] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p[key] as string))
      )
        throw new ProjectError(`${at} ${key} must be a host name`)
    if (p.kind === 'host' && p.power)
      throw new ProjectError(`${at} is a host; the page does not power hosts`)
    return {
      ...(p.key !== undefined ? { key: p.key } : {}),
      kind: p.kind as Place['kind'],
      ...(p.id !== undefined ? { id: p.id as number } : {}),
      ...(p.node !== undefined ? { node: p.node as string } : {}),
      label: p.label.trim(),
      power: p.power,
      intent: p.intent as Intent,
      ...(p.machine !== undefined ? { machine: p.machine as string } : {}),
      ...(p.ssh !== undefined ? { ssh: p.ssh as string } : {}),
    }
  })
}

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029]/u
const MAX_PROJECT_NAME_LEN = 120
const MAX_PREVIEW_TEMPLATE_LEN = 160
const ALLOWED_PREVIEW_TOKENS = /\{\{(?:project|slug|domain)\}\}/g

/** Validates an optional preview hostname template; null or blank clears the override. */
export function parsePreviewHostnameTemplate(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > MAX_PREVIEW_TEMPLATE_LEN)
    throw new ProjectError(
      `preview hostname template must be at most ${MAX_PREVIEW_TEMPLATE_LEN} characters`,
    )
  if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('://'))
    throw new ProjectError('preview hostname template must be a hostname pattern without spaces')
  const stripped = trimmed.replace(ALLOWED_PREVIEW_TOKENS, 'x')
  if (
    stripped.includes('{') ||
    stripped.includes('}') ||
    stripped.includes('..') ||
    stripped.startsWith('.') ||
    stripped.endsWith('.') ||
    stripped.startsWith('-') ||
    stripped.endsWith('-') ||
    !/^[A-Za-z0-9._-]+$/.test(stripped)
  ) {
    throw new ProjectError(
      'preview hostname template may only use hostname characters and {{project}}, {{slug}}, {{domain}}',
    )
  }
  return trimmed
}

function parseEnvironments(value: unknown, runtime: Place[]): ProjectEnvironment[] {
  if (!Array.isArray(value)) throw new ProjectError('Environments must be a list')
  const ids = new Set<string>()
  return value.map((raw): ProjectEnvironment => {
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((k) => !['id', 'name', 'tier', 'url', 'machineKey'].includes(k))
    )
      throw new ProjectError('Invalid environment fields')
    const { id, name, tier, url, machineKey } = raw
    if (typeof id !== 'string' || !PROJECT_ID_RE.test(id) || ids.has(id))
      throw new ProjectError('Each environment needs a unique ID')
    ids.add(id)
    if (typeof name !== 'string' || !name.trim() || CONTROL_CHARS_RE.test(name))
      throw new ProjectError('Enter an environment name on one line')
    if (tier !== undefined && (typeof tier !== 'string' || !Object.hasOwn(PURPOSES, tier)))
      throw new ProjectError('Choose a valid environment purpose')
    if (url !== undefined && (typeof url !== 'string' || !environmentAddress(url)))
      throw new ProjectError(
        'Enter an absolute HTTP or HTTPS environment address without credentials',
      )
    if (machineKey !== undefined && !runtime.some((p) => p.key === machineKey))
      throw new ProjectError('Choose a machine linked to this project for the environment')
    if (!url && !machineKey)
      throw new ProjectError('Each environment needs a web address or machine')
    return { ...raw, name: name.trim() }
  })
}

type Row = Record<string, unknown>

function toProject(row: Row): Project {
  const agent_configs = JSON.parse(String(row.agent_configs)) as Record<string, unknown>
  let runtime: Place[] = []
  try {
    runtime = parseRuntime(agent_configs.runtime ?? [])
  } catch {
    // A bad stored list reads as nothing deployed; `aico projects runtime` rewrites it.
  }
  let environments: ProjectEnvironment[] = []
  try {
    environments = parseEnvironments(agent_configs.environments ?? [], runtime)
  } catch {
    // Never expose unvalidated links from a damaged registry.
  }
  const merge_mode: MergeMode = agent_configs.merge_mode === 'pr' ? 'pr' : 'changes'
  const rawTemplate =
    typeof agent_configs.preview_hostname_template === 'string'
      ? agent_configs.preview_hostname_template.trim()
      : ''
  return {
    ...(row as unknown as Project),
    agent_configs,
    ...(agent_configs.support_repo === true ? { supportRepo: true } : {}),
    runtime,
    environments,
    merge_mode,
    preview_hostname_template: rawTemplate || null,
    test_config: JSON.parse(String(row.test_config)),
  }
}

/** The deepest project root that holds `cwd`, or null. Retired projects do not match. */
export function projectForCwd(projects: readonly Project[], cwd: string): Project | null {
  const here = normalize(cwd)
  let best: Project | null = null
  for (const project of projects) {
    const root = project.root_path ? normalize(project.root_path) : null
    if (!root || project.retired_at !== null) continue
    if (here !== root && !here.startsWith(root.endsWith(sep) ? root : root + sep)) continue
    if (!best || root.length > (best.root_path as string).length) best = project
  }
  return best
}

export class Registry {
  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** Status needs only the retired IDs, without loading every project's settings. */
  retiredIds(): Set<string> {
    return new Set(
      this.db
        .prepare('SELECT id FROM projects WHERE retired_at IS NOT NULL')
        .all()
        .map((row) => String(row.id)),
    )
  }

  /** Open projects by default; `all` includes retired ones. Ordered by id. */
  list(options: { all?: boolean } = {}): Project[] {
    const where = options.all ? '' : 'WHERE retired_at IS NULL'
    return (this.db.prepare(`SELECT * FROM projects ${where} ORDER BY id`).all() as Row[]).map(
      toProject,
    )
  }

  get(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined
    return row ? toProject(row) : null
  }

  /** Publication policy lives with the registered repo, alongside its imported settings. */
  publication(id: string, update?: Partial<PublicationPolicy>): PublicationPolicy {
    const project = this.get(id)
    if (!project || project.retired_at !== null) throw new ProjectError(`no open project ${id}`)
    if (update) {
      if (update.mode !== undefined && !['nightly', 'manual'].includes(update.mode))
        throw new ProjectError('publication mode must be nightly or manual')
      const patch = {
        ...(update.mode !== undefined ? { publication_mode: update.mode } : {}),
        ...(update.hold !== undefined ? { publication_hold: update.hold } : {}),
      }
      this.db
        .prepare('UPDATE projects SET agent_configs = json_patch(agent_configs, ?) WHERE id = ?')
        .run(JSON.stringify(patch), id)
    }
    const config = (this.get(id) as Project).agent_configs
    return {
      mode: config.publication_mode === 'manual' ? 'manual' : 'nightly',
      hold:
        typeof config.publication_hold === 'object' && config.publication_hold !== null
          ? (config.publication_hold as PublicationPolicy['hold'])
          : null,
    }
  }

  /** Sets the name the owner sees for a project; the id stays. */
  rename(id: string, name: string): Project {
    if (!this.get(id)) throw new ProjectError(`no project ${id}`)
    const trimmed = name.trim()
    if (!trimmed) throw new ProjectError('a project needs a name')
    if (trimmed.length > MAX_PROJECT_NAME_LEN)
      throw new ProjectError(`project name must be at most ${MAX_PROJECT_NAME_LEN} characters`)
    if (CONTROL_CHARS_RE.test(trimmed)) throw new ProjectError('project name must be on one line')
    this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmed, id)
    return this.get(id) as Project
  }

  setVisibility(id: string, visibility: string): void {
    if (visibility !== 'normal' && visibility !== 'support')
      throw new ProjectError('visibility must be normal or support')
    const patch = JSON.stringify({ support_repo: visibility === 'support' ? true : null })
    const result = this.db
      .prepare('UPDATE projects SET agent_configs = json_patch(agent_configs, ?) WHERE id = ?')
      .run(patch, id)
    if (!result.changes) throw new ProjectError(`no project ${id}`)
  }

  /** Change both lists together. Legacy callers may still replace just runtime. */
  setRuntime(id: string, places: unknown, environments?: unknown): Project {
    return transaction(this.db, () => {
      const project = this.get(id)
      if (!project) throw new ProjectError(`no project ${id}`)
      const runtime = parseRuntime(places === undefined ? project.runtime : places).map((place) => {
        const previous = project.runtime.find((p) => p.key && p.key === place.key)
        if (previous && (previous.kind !== place.kind || previous.id !== place.id))
          throw new ProjectError('Link a different machine with a new key')
        // Old CLI clients may omit keys. Only reconcile unambiguous, identifiable machines.
        if (place.key) return place
        const matches = project.runtime.filter(
          (p) =>
            p.kind === place.kind &&
            (place.kind === 'host'
              ? place.machine && place.machine === p.machine
              : p.id === place.id),
        )
        return { ...place, key: (matches.length === 1 && matches[0].key) || randomUUID() }
      })
      const checked = parseRuntime(runtime)
      const next =
        environments === undefined
          ? parseEnvironments(project.agent_configs.environments ?? [], project.runtime).map(
              (env) => {
                if (!env.machineKey || checked.some((p) => p.key === env.machineKey)) return env
                if (!env.url)
                  throw new ProjectError(
                    `Give ${env.name} a web address, reassign it or remove it before unlinking its machine`,
                  )
                delete env.machineKey
                return env
              },
            )
          : parseEnvironments(environments, checked)
      this.db
        .prepare(
          "UPDATE projects SET agent_configs = json_set(agent_configs, '$.runtime', json(?), '$.environments', json(?)) WHERE id = ?",
        )
        .run(JSON.stringify(checked), JSON.stringify(next), id)
      return this.get(id) as Project
    })
  }

  /** Sets the preferred review method for this project. */
  setMergeMode(id: string, mode: MergeMode): Project {
    if (!this.get(id)) throw new ProjectError(`no project ${id}`)
    if (!(MERGE_MODES as readonly string[]).includes(mode))
      throw new ProjectError(`merge mode must be ${MERGE_MODES.join(' or ')}`)
    this.db
      .prepare(
        "UPDATE projects SET agent_configs = json_set(agent_configs, '$.merge_mode', ?) WHERE id = ?",
      )
      .run(mode, id)
    return this.get(id) as Project
  }

  /** Sets or clears a project's preview hostname template override. */
  setPreviewHostnameTemplate(id: string, template: string | null): Project {
    if (!this.get(id)) throw new ProjectError(`no project ${id}`)
    const normalized = parsePreviewHostnameTemplate(template)
    if (normalized === null) {
      this.db
        .prepare(
          "UPDATE projects SET agent_configs = json_remove(agent_configs, '$.preview_hostname_template') WHERE id = ?",
        )
        .run(id)
    } else {
      this.db
        .prepare(
          "UPDATE projects SET agent_configs = json_set(agent_configs, '$.preview_hostname_template', ?) WHERE id = ?",
        )
        .run(normalized, id)
    }
    return this.get(id) as Project
  }

  /** Project whose root holds `cwd`. */
  forCwd(cwd: string): Project | null {
    return projectForCwd(this.list(), cwd)
  }

  events(id: string): ProjectEvent[] {
    return this.db
      .prepare('SELECT * FROM project_events WHERE project_id = ? ORDER BY id')
      .all(id) as unknown as ProjectEvent[]
  }

  register(input: { id: string; name?: string; root: string; category?: string }): Project {
    if (!PROJECT_ID_RE.test(input.id)) throw new ProjectError(`'${input.id}' is not a project id`)
    if (!isAbsolute(input.root)) throw new ProjectError('the project root must be an absolute path')
    const existing = this.get(input.id)
    if (existing)
      throw new ProjectError(
        existing.retired_at === null
          ? `project ${input.id} is already registered`
          : `project ${input.id} was retired; it keeps its history`,
      )
    return transaction(this.db, () => {
      const now = this.now()
      this.db
        .prepare(
          'INSERT INTO projects (id, name, root_path, category, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          input.id,
          input.name?.trim() || input.id,
          normalize(input.root),
          input.category ?? null,
          now,
        )
      this.db
        .prepare(
          "INSERT INTO project_events (project_id, action, recorded_at) VALUES (?, 'registered', ?)",
        )
        .run(input.id, now)
      return this.get(input.id) as Project
    })
  }

  /** Retire a project: it leaves lists and cwd matching; its tasks and history stay. */
  retire(id: string, reason: string, owner: string | null = null): Project {
    const project = this.get(id)
    if (!project) throw new ProjectError(`no project ${id}`)
    if (project.retired_at !== null) throw new ProjectError(`project ${id} is already retired`)
    if (!reason.trim()) throw new ProjectError('retiring a project needs a --reason')
    return transaction(this.db, () => {
      const now = this.now()
      this.db
        .prepare('UPDATE projects SET retired_at = ?, retired_reason = ? WHERE id = ?')
        .run(now, reason.trim(), id)
      this.db
        .prepare(
          "INSERT INTO project_events (project_id, action, owner_email, reason, recorded_at) VALUES (?, 'retired', ?, ?, ?)",
        )
        .run(id, owner, reason.trim(), now)
      return this.get(id) as Project
    })
  }

  /** Bring a retired project back into active lists and cwd matching. */
  reactivate(id: string, owner: string | null = null, reason: string | null = null): Project {
    const project = this.get(id)
    if (!project) throw new ProjectError(`no project ${id}`)
    if (project.retired_at === null) throw new ProjectError(`project ${id} is not retired`)
    return transaction(this.db, () => {
      const now = this.now()
      this.db
        .prepare('UPDATE projects SET retired_at = NULL, retired_reason = NULL WHERE id = ?')
        .run(id)
      this.db
        .prepare(
          "INSERT INTO project_events (project_id, action, owner_email, reason, recorded_at) VALUES (?, 'reactivated', ?, ?, ?)",
        )
        .run(id, owner, reason?.trim() || null, now)
      return this.get(id) as Project
    })
  }
}

/**
 * Registry projects (open by default) in the shape Tether's project list wants. Empty
 * when the file does not exist yet; this read never creates it.
 */
export function registryProjects(
  env: NodeJS.ProcessEnv = process.env,
  options: { all?: boolean } = {},
): { id: string; name: string; root: string }[] {
  const path = tasksDbPathFromEnv(env)
  if (!existsSync(path)) return []
  const db = openTasksDb(path)
  try {
    const projects = new Registry(db).list(options)
    // A retired root can have a new owner. Match the active registration first.
    if (options.all)
      projects.sort((a, b) => Number(a.retired_at !== null) - Number(b.retired_at !== null))
    return projects
      .filter((project) => project.root_path)
      .map((project) => ({ id: project.id, name: project.name, root: project.root_path as string }))
  } finally {
    db.close()
  }
}

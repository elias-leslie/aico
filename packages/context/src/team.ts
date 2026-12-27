// Release input only. Never enumerate a machine's prompts, memories, launch rows,
// accounts or discovered models to make a portable file.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { openPrivateDb, transaction } from '@aico/store'
import { type Database, getSetting, openContext, putSetting } from './db'
import { DELIVERY, deliver, deliveryTools } from './deliver'
import { loadPolicy } from './launch'
import { Catalog } from './models'
import { route } from './route'
import seed from './team-baseline.json' with { type: 'json' }
import { type TeamBaseline, teamRows } from './team-rows'

/** Only content approved in the installed release can become instructions.
 * Compare the entire parsed document, including project and unknown fields.
 * A digested or self-declared "approved" payload alone confers no trust. */
export function teamBaseline(project: string, file?: string): TeamBaseline {
  // Same project id grammar as the project registry. New projects receive the
  // common material and their own scoped records reminder, never another project's facts.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(project))
    throw new Error('Invalid team project id.')
  const { projectMemory, memories, ...common } = seed
  const baseline: TeamBaseline = {
    ...common,
    project,
    delivery: Object.keys(DELIVERY.tools).sort(),
    memories: [
      ...memories.filter((entry) => entry.scope === 'global' || entry.project === project),
      {
        ...projectMemory,
        id: hash(['team-records', project]).slice(0, 32),
        content: projectMemory.content.replaceAll('{project}', project),
      },
    ],
  }
  if (file !== undefined) {
    let incoming: unknown
    try {
      incoming = JSON.parse(file)
    } catch {
      throw new Error('Invalid team JSON.')
    }
    if (!isDeepStrictEqual(incoming, baseline))
      throw new Error('Team file does not match the approved project and release.')
  }
  return baseline
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const receiptKey = 'team.baseline'
const undoKey = 'team.rollback'

interface Receipt {
  projects: Record<string, ReturnType<typeof describe>>
  items: Record<string, { version: number; source: string; input: string; stored: string }>
}

// One local undo point. Prompt and memory bodies stay in their native revision tables.
interface Undo {
  sha256: string
  previous: Receipt | null
  rows: Record<string, unknown>
}

function describe(baseline: TeamBaseline) {
  const { project, source, version } = baseline
  return { project, source, version, sha256: hash(baseline) }
}

function requireUpgrade(before: Receipt | null, info: ReturnType<typeof describe>) {
  const previous = before?.projects[`project:${info.project}`]
  if (
    (previous && previous.sha256 !== info.sha256 && previous.version >= info.version) ||
    Object.values(before?.projects ?? {}).some((row) => row.version > info.version)
  )
    throw new Error('Team updates require a newer release version.')
}

/** Operates only on a trusted release, after teamBaseline has checked the file. */
export function syncTeam(
  db: Database,
  baseline: TeamBaseline,
  operation: 'apply' | 'status' | 'rollback',
  at: string,
) {
  return transaction(db, () => {
    const info = describe(baseline)
    const before = getSetting<Receipt>(db, receiptKey) ?? null
    const undo = getSetting<Undo>(db, undoKey)
    const projectKey = `project:${info.project}`
    const previous = before?.projects[projectKey]
    if (operation === 'apply') requireUpgrade(before, info)
    const rollback = operation === 'rollback'
    if (rollback && undo && undo.sha256 !== info.sha256)
      throw new Error('Roll back the last applied project with the matching release.')

    const next: Receipt = {
      projects: { ...before?.projects, [projectKey]: info },
      items: { ...before?.items },
    }
    const backup: Undo = { sha256: info.sha256, previous: before, rows: {} }
    const applied: string[] = []
    const preserved: string[] = []
    const pending: string[] = []
    const rows = teamRows(db, baseline, at)
    for (const row of rows) {
      const { key } = row
      if (rollback && (!undo || !Object.hasOwn(undo.rows, key))) continue
      const last = before?.items[key]
      const current = row.read()
      // An unowned collision or a local edit (including deletion) stays local.
      if (last ? current == null || hash(current) !== last.stored : current != null) {
        preserved.push(key)
        continue
      }
      const source = row.source ?? info.source
      const input = hash(row.value)
      if (!rollback && last?.input === input && last.source === source) continue
      if (operation === 'status') {
        pending.push(key)
        continue
      }
      const reason = `Team ${operation} v${info.version} · ${source}`
      if (rollback && undo) {
        const old = undo.rows[key]
        if (old === null) row.remove()
        else {
          row.restore(old, reason)
          // A restoration appends a native revision, so its fingerprint changes.
          const prior = undo.previous?.items[key]
          if (prior) prior.stored = hash(row.read())
        }
      } else {
        backup.rows[key] = current == null ? null : row.backup ? row.backup() : current
        row.write(reason)
        next.items[key] = { version: info.version, source, input, stored: hash(row.read()) }
      }
      applied.push(key)
    }

    let installed = before
    if (rollback && undo) {
      installed = undo.previous
      db.prepare('DELETE FROM settings WHERE key = ?').run(undoKey)
      if (installed) putSetting(db, receiptKey, installed)
      else db.prepare('DELETE FROM settings WHERE key = ?').run(receiptKey)
    } else if (operation === 'apply' && (applied.length || previous?.sha256 !== info.sha256)) {
      installed = next
      putSetting(db, receiptKey, next)
      putSetting(db, undoKey, backup)
    }
    return {
      ...info,
      installedVersion: installed?.projects[projectKey]?.version ?? null,
      installedSha256: installed?.projects[projectKey]?.sha256 ?? null,
      changed: installed !== before,
      applied,
      preserved,
      pending,
      delivery: deliveryTools(db),
    }
  })
}

/** Packaging preflight exercises the real guest schema, routes and delivery offline. */
export function checkTeam(baseline: TeamBaseline, at: string, installedPath?: string) {
  // On a guest, check the same receipt as apply before moving any links.
  // A fresh guest has no database yet. Offline packaging never opens one.
  if (installedPath && existsSync(installedPath)) {
    const installed = openPrivateDb(installedPath, { readOnly: true })
    try {
      requireUpgrade(getSetting<Receipt>(installed, receiptKey) ?? null, describe(baseline))
    } finally {
      installed.close()
    }
  }
  const db = openContext(':memory:')
  try {
    syncTeam(db, baseline, 'apply', at)
    const policy = loadPolicy(db)
    if (!policy) throw new Error('Missing team launch policy.')
    const catalog = new Catalog(undefined, { overlayPath: null })
    const delivery = deliveryTools(db)
    for (const tool of baseline.delivery) {
      const request = { tool, role: 'implementation', project: baseline.project }
      const row = route(policy, catalog, request).rows[0]
      const result = deliver(db, { ...request, hook: true })
      if (!row?.model || !catalog.get(row.model) || !row.use || !row.launchable)
        throw new Error(`Missing team launch default for ${tool}.`)
      if (!delivery.includes(tool) || result.over || result.missing.length || !result.text)
        throw new Error(`Missing team context for ${tool}.`)
    }
    return { ...describe(baseline), delivery, ok: true }
  } finally {
    db.close()
  }
}

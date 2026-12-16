import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { DELIVERY, type Delivery, deliver, openContext } from '@aico/context'
import { HARNESS, projectFor } from './rules'

export interface PreludePart {
  id: string
  title: string
  type: 'rule' | 'file'
  text: string
}

// The agent runs Pi's loop itself. Give it Pi's delivery budget but a distinct
// surface, so Pi-only instructions don't match. Tether has no delivery adapter
// for this tool and therefore never adds a second copy.
const tool = HARNESS.launch_tool
const settings = { ...DELIVERY, tools: { ...DELIVERY.tools, [tool]: DELIVERY.tools.pi } }

// Web chat and resumes have a working directory, sometimes no selected project.
// Portable installs deliberately omit host paths. Ask the local registry via
// its CLI and match the deepest root, never a basename or the server's session.
async function registeredProject(path: string, cwd: string) {
  try {
    const { stdout } = await promisify(execFile)('st', ['projects', 'list'], {
      cwd,
      env: { ...process.env, AICO_DATA_DIR: dirname(path) },
    })
    const projects = JSON.parse(stdout) as { id: string; root_path: string | null }[]
    return projectFor(
      projects.flatMap(({ id, root_path }) => (root_path ? [{ id, root: root_path }] : [])),
      cwd,
    )
  } catch {
    return undefined
  }
}

/** Applying a team baseline opts this guest in. Other installations keep the
 * native prelude, even if Tether delivers to Pi or other terminal tools. */
export async function teamContext(
  path: string | undefined,
  run: { id: string; role: string; cwd: string; project?: string },
  parts: PreludePart[],
  log: (line: string) => void,
): Promise<Delivery | undefined> {
  if (!path || !existsSync(path)) return
  try {
    const db = openContext(path)
    try {
      const installed = db
        .prepare(
          `SELECT json_extract(p.value, '$.project') AS project
         FROM settings s, json_each(s.value, '$.projects') p WHERE s.key = 'team.baseline'`,
        )
        .all()
      if (!installed.length) return
      const allowedProjects = installed.map((row) => String(row.project))
      const selected = run.project ?? (await registeredProject(path, run.cwd))
      const request = {
        tool,
        project: selected && allowedProjects.includes(selected) ? selected : undefined,
        visibility: 'shared' as const,
        session: run.id,
        role: run.role,
        sources: parts.map((part) => ({ ...part, required: true })),
      }
      return deliver(db, request, settings)
    } finally {
      db.close()
    }
  } catch (error) {
    log(`Team context was unavailable: ${(error as Error).message}`)
  }
}

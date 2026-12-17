import { homedir } from 'node:os'
import { join } from 'node:path'
import { maskKnownSecrets } from '@aico/shared/secrets'
import { objectBody, type RequestContext, type Router } from './http'
import { configContents } from './project-record-config'

// Only a pointer to an existing project folder. Opening it, browsing files
// and uploading all use the member's own Google session and Drive permissions.
export function readTeamDriveFolder(project: string, file?: string): string | null {
  try {
    const local = configContents(file ?? join(homedir(), '.config/aico/team-drive.json'))
    const raw =
      local ??
      (!file
        ? configContents(join(homedir(), '.local/lib/aico/ops/team/team-drive.json'))
        : undefined)
    if (!raw) return null
    const root = objectBody(JSON.parse(raw))
    if (Object.keys(root).length !== 1 || !Object.hasOwn(root, 'projects')) return null
    const projects = objectBody(root.projects)
    if (local === undefined && Object.keys(projects).length !== 1) return null
    if (!Object.hasOwn(projects, project)) return null
    const row = objectBody(projects[project])
    const id = row.folderId
    if (
      Object.keys(row).length !== 1 ||
      typeof id !== 'string' ||
      !/^[\w-]+$/.test(id) ||
      id === 'root' ||
      maskKnownSecrets(id) !== id
    )
      return null
    return id
  } catch {
    return null
  }
}

export function registerTeamDrive(router: Router, authorize: (ctx: RequestContext) => void) {
  router.on(
    'GET',
    '/api/projects/:id/team/drive',
    (ctx) => {
      authorize(ctx)
      return { folderId: readTeamDriveFolder(ctx.params.id) }
    },
    { collaborator: true },
  )
}

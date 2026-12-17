import { homedir } from 'node:os'
import { join } from 'node:path'
import { objectBody } from './http'
import { configContents } from './project-record-config'

// A hosted VM can receive project settings independently of code changes.
// An absent key in a delivered snapshot is an intentional removal. Each
// reader first checks its local override and validates the selected value.
export function guestPreset(
  name: 'team-relay' | 'team-drive' | 'review-sites',
  root = join(homedir(), '.local/lib/aico/ops'),
) {
  const delivered = configContents(join(root, '.hosted-team.json'))
  if (delivered === undefined) return configContents(join(root, 'team', name + '.json'))
  const { project, presets } = objectBody(JSON.parse(delivered))
  const data = objectBody(presets)
  if (!Object.hasOwn(data, name)) return
  const context = configContents(join(root, 'team/context.json'))
  if (typeof project !== 'string' || !context || JSON.parse(context).project !== project) return
  const settings = objectBody(data[name])
  const projects = objectBody(settings.projects)
  if (Object.keys(projects).length !== 1 || !Object.hasOwn(projects, project)) return
  return JSON.stringify(settings)
}

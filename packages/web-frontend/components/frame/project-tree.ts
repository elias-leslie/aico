// The side's Projects section as data: live sessions under their project, the
// projects with nothing running folded into one closing line. Pure; the
// section hands in what it has read and says plainly what it has not. Nothing
// here orders by state: projects run by name and sessions stay oldest first, so
// a state change never moves a row.

import type { ProjectSummary } from '@/lib/projects'
import { getSlotSessionId } from '@/lib/utils/slot'
import type { TeamEntry, TeamRow } from './session-entries'

/** Shown under a project with no name to give it. */
const NO_PROJECT_ID = ''
export const NO_PROJECT_NAME = 'No project'

export interface ProjectGroup {
  id: string
  name: string
  /** Its listed sessions, each in its place (a coordinator carries its team). */
  teams: TeamRow<TeamEntry>[]
}

export interface QuietProject {
  id: string
  name: string
  /** Its last activity, in ms; 0 when it has none. */
  at: number
}

export interface ProjectTree {
  groups: ProjectGroup[]
  /** null: the project list has not been read, so who is quiet is not known. */
  quiet: QuietProject[] | null
}

const time = (value: string | null | undefined): number => {
  const ms = value ? Date.parse(value) : Number.NaN
  return Number.isNaN(ms) ? 0 : ms
}

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name)

/** The project a top-level session belongs to: the one it runs in, else none. */
function projectIdOf(row: TeamRow<TeamEntry>): string {
  const { slot } = row.item.entry
  return (
    slot.projectKey ??
    (slot.type === 'project' ? slot.projectId : null) ??
    NO_PROJECT_ID
  )
}

/** Stable pin key for a session entry: prefers Tether session id, falls back to panel id. */
export function pinKeyOf(entry: TeamEntry): string {
  return getSlotSessionId(entry.entry.slot) ?? entry.id
}

function isPinnedRow(
  row: TeamRow<TeamEntry>,
  pinned: ReadonlySet<string>,
): boolean {
  if (pinned.size === 0) return false
  return pinned.has(pinKeyOf(row.item)) || pinned.has(row.item.id)
}

function sortPinnedRows(
  rows: readonly TeamRow<TeamEntry>[],
  pinned: ReadonlySet<string>,
): TeamRow<TeamEntry>[] {
  const mapped = rows.map((row) =>
    row.children.length > 0
      ? { ...row, children: sortPinnedRows(row.children, pinned) }
      : row,
  )
  if (pinned.size === 0) return mapped
  return mapped.sort(
    (a, b) => Number(isPinnedRow(b, pinned)) - Number(isPinnedRow(a, pinned)),
  )
}

function filterExcludedRows(
  rows: readonly TeamRow<TeamEntry>[],
  excludeIds: ReadonlySet<string>,
): TeamRow<TeamEntry>[] {
  if (excludeIds.size === 0) return [...rows]
  const kept: TeamRow<TeamEntry>[] = []
  for (const row of rows) {
    const children =
      row.children.length > 0
        ? filterExcludedRows(row.children, excludeIds)
        : []
    const excluded = excludeIds.has(row.item.id)
    if (excluded && children.length === 0) continue
    kept.push(children === row.children ? row : { ...row, children })
  }
  return kept
}

/** Teams under the project of their coordinator (or of the session on its own); a lane is not
 * listed again under its own project. Projects by name; pinned sessions float to the top of
 * their group while unpinned sessions keep oldest-first order. */
export function buildProjectTree({
  teams,
  projects,
  pinned,
  excludeIds,
}: {
  teams: readonly TeamRow<TeamEntry>[]
  projects: ProjectSummary[] | null
  pinned?: ReadonlySet<string>
  /** Panel ids already displayed in Needs you so blocked rows are not duplicated. */
  excludeIds?: ReadonlySet<string>
}): ProjectTree {
  const known = new Map(
    (projects ?? []).map((project) => [project.id, project]),
  )
  const visibleTeams = excludeIds
    ? filterExcludedRows(teams, excludeIds)
    : teams
  const byId = new Map<string, ProjectGroup>()
  // Track projects that have any running session (even if currently surfaced in Needs you)
  // so a project with an active session isn't misfiled as "quiet".
  const activeProjectIds = new Set<string>()
  for (const row of teams) activeProjectIds.add(projectIdOf(row))
  for (const row of visibleTeams) {
    const id = projectIdOf(row)
    const group = byId.get(id) ?? {
      id,
      name:
        known.get(id)?.name ??
        row.item.entry.slot.projectLabel ??
        (id === NO_PROJECT_ID ? NO_PROJECT_NAME : id),
      teams: [],
    }
    group.teams.push(row)
    byId.set(id, group)
  }
  const groups = [...byId.values()]
    .map((group) =>
      pinned && pinned.size > 0
        ? { ...group, teams: sortPinnedRows(group.teams, pinned) }
        : group,
    )
    .sort(byName)
  const quiet = projects
    ? projects
        .filter(
          (project) =>
            !project.archived &&
            !project.supportRepo &&
            !activeProjectIds.has(project.id),
        )
        .map((project) => ({
          id: project.id,
          name: project.name,
          at: time(project.lastActivity),
        }))
        .sort(byName)
    : null
  return { groups, quiet }
}

// The Workbench's tabs and links: plain data, so a server page can read the title too.

/**
 * The single tab registry for the Workbench (docked and standalone).
 * Session-scoped tabs follow the active session; global tabs stay workspace-wide.
 * A new tab is a row here and a view in components/workbench/tab-views.tsx
 * (the type keeps the two in step).
 */
export const WORKBENCH_TABS = [
  { id: 'files', label: 'Files', scope: 'session', collaborator: false },
  { id: 'changes', label: 'Changes', scope: 'session', collaborator: true },
  { id: 'preview', label: 'Preview', scope: 'session', collaborator: true },
  {
    id: 'shell',
    label: 'Shell',
    scope: 'session',
    collaborator: false,
    hideOnPhone: true,
  },
  { id: 'designs', label: 'Designs', scope: 'global', collaborator: true },
  { id: 'notes', label: 'Notes', scope: 'global', collaborator: false },
] as const

export type WorkbenchTabEntry = (typeof WORKBENCH_TABS)[number]
export type WorkbenchTab = WorkbenchTabEntry['id']

export interface WorkbenchTabFilterOptions {
  isCollaborator?: boolean
  viewChanges?: boolean
  isPhone?: boolean
}

export const WORKBENCH_TITLE = 'Aico Workbench'

/** Tabs visible for this user role and form factor. Collaborators see Changes, Preview,
 * and Designs; phones hide Shell because ModeToggle already covers it there. */
export function visibleWorkbenchTabs(
  options: WorkbenchTabFilterOptions = {},
): WorkbenchTabEntry[] {
  const { isCollaborator = false, isPhone = false } = options
  return WORKBENCH_TABS.filter((tab) => {
    if (tab.id === 'changes' && isCollaborator && !options.viewChanges)
      return false
    if (isCollaborator && !tab.collaborator) return false
    if (isPhone && 'hideOnPhone' in tab && tab.hideOnPhone) return false
    return true
  })
}

/** Visible tabs partitioned into session-scoped vs global groups (for the visual divider). */
export function groupedWorkbenchTabs(options: WorkbenchTabFilterOptions = {}): {
  session: WorkbenchTabEntry[]
  global: WorkbenchTabEntry[]
} {
  const visible = visibleWorkbenchTabs(options)
  return {
    session: visible.filter((tab) => tab.scope === 'session'),
    global: visible.filter((tab) => tab.scope === 'global'),
  }
}

/** First allowed tab for this role/viewport. */
export function defaultWorkbenchTab(
  options: WorkbenchTabFilterOptions = {},
): WorkbenchTab {
  return visibleWorkbenchTabs(options)[0]?.id ?? 'changes'
}

/** Resolve a requested tab against role/viewport rules; disallowed tabs fall back cleanly. */
export function resolveWorkbenchTab(
  wanted: WorkbenchTab | null | undefined,
  options: WorkbenchTabFilterOptions = {},
): WorkbenchTab {
  const visible = visibleWorkbenchTabs(options)
  if (wanted && visible.some((tab) => tab.id === wanted)) return wanted
  return visible[0]?.id ?? 'changes'
}

/** What the Workbench holds, for the tooltip of every button that opens it. */
export const workbenchTip = (options?: WorkbenchTabFilterOptions) =>
  `Workbench: ${(options ? visibleWorkbenchTabs(options) : WORKBENCH_TABS).map((tab) => tab.label).join(', ')}`

export const tabLabel = (tab: WorkbenchTab) =>
  WORKBENCH_TABS.find((entry) => entry.id === tab)?.label ?? tab

export function readTab(value: string | null): WorkbenchTab | null {
  return WORKBENCH_TABS.find((tab) => tab.id === value)?.id ?? null
}

export type Params = URLSearchParams | Record<string, string | null | undefined>

/** Keep the way back to this session and its checkout when a tab changes its own URL. */
export function workbenchSession(params: Pick<URLSearchParams, 'get'>) {
  return {
    session: params.get('session'),
    host: params.get('host'),
    branch: params.get('branch'),
    shell: params.get('shell'),
  }
}

/** A tab's link: the tab, and whatever state it keeps in the address (its project, folder, note). */
export function workbenchHref(tab: WorkbenchTab, params: Params = {}): string {
  const query = new URLSearchParams({ tab })
  const pairs =
    params instanceof URLSearchParams
      ? params.entries()
      : Object.entries(params)
  for (const [key, value] of pairs)
    if (value && key !== 'tab') query.set(key, value)
  return `/workbench?${query}`
}

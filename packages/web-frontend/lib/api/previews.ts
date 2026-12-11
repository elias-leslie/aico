// Client and pure helpers for live dev previews served by `/api/previews`.

import { apiFetch } from '../api-fetch'

export interface PreviewItem {
  id: string
  project_id: string
  slug: string
  host: string
  port: number
  url: string
  branch: string | null
  owner_email: string | null
  owner_name: string | null
  title: string | null
  created_at: string
  updated_at: string
}

export interface PreviewsResponse {
  items: PreviewItem[]
  total: number
  /** Personal-hub agent browser watch-view URL (owner only, never embedded in an iframe). */
  agentBrowserUrl?: string | null
}

export interface PreviewsQuery {
  project?: string | null
  host?: string | null
  owner?: string | null
}

export type PreviewViewportPreset = 'phone' | 'tablet' | 'fill'

export interface ViewportPresetDef {
  id: PreviewViewportPreset
  label: string
  shortLabel: string
  width: number | null
  height: number | null
}

/** Viewport presets shown on desktop Workbench Preview (hidden on phone). */
export const PREVIEW_VIEWPORT_PRESETS: readonly ViewportPresetDef[] = [
  {
    id: 'phone',
    label: 'Phone 390',
    shortLabel: '390',
    width: 390,
    height: 844,
  },
  {
    id: 'tablet',
    label: 'Tablet 820',
    shortLabel: '820',
    width: 820,
    height: 1180,
  },
  {
    id: 'fill',
    label: 'Desktop fill',
    shortLabel: 'Fill',
    width: null,
    height: null,
  },
] as const

export interface ResolvedViewportDimensions {
  width: number | null
  height: number | null
  rotatable: boolean
}

/** Compute frame pixel dimensions for a preset and orientation. On phone, always fill. */
export function resolveViewportDimensions(
  preset: PreviewViewportPreset,
  rotated: boolean,
  isPhone = false,
): ResolvedViewportDimensions {
  if (isPhone || preset === 'fill') {
    return { width: null, height: null, rotatable: false }
  }
  const def = PREVIEW_VIEWPORT_PRESETS.find((entry) => entry.id === preset)
  if (!def || def.width === null || def.height === null) {
    return { width: null, height: null, rotatable: false }
  }
  return rotated
    ? { width: def.height, height: def.width, rotatable: true }
    : { width: def.width, height: def.height, rotatable: true }
}

/** Accept only http(s) URLs for live preview iframes and external links. */
export function isSafePreviewUrl(
  raw: string | null | undefined,
): raw is string {
  if (!raw || typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Compact display URL for the slim Preview bar (strips scheme and trailing slash). */
export function formatPreviewUrl(raw: string): string {
  return raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

/** Owner badge text for a preview row: "you" for the signed-in user or single-owner local row. */
export function previewOwnerLabel(
  preview: Pick<PreviewItem, 'owner_email' | 'owner_name'>,
  currentUserEmail: string | null | undefined,
  isCollaborator: boolean,
): string {
  const mine =
    currentUserEmail &&
    preview.owner_email &&
    currentUserEmail.trim().toLowerCase() ===
      preview.owner_email.trim().toLowerCase()
  if (mine) return 'you'
  if (!isCollaborator && !preview.owner_email && !preview.owner_name) {
    return 'you'
  }
  return preview.owner_name?.trim() || preview.owner_email?.trim() || 'owner'
}

/** Sort previews: preferred project first, then matching host, then most recently updated. */
export function sortPreviews(
  items: readonly PreviewItem[],
  options: {
    preferredProject?: string | null
    preferredHost?: string | null
  } = {},
): PreviewItem[] {
  const prefProject = options.preferredProject?.trim().toLowerCase() || null
  const prefHost = options.preferredHost?.trim().toLowerCase() || null
  return [...items].sort((a, b) => {
    if (prefProject) {
      const aMatch = a.project_id.toLowerCase() === prefProject ? 1 : 0
      const bMatch = b.project_id.toLowerCase() === prefProject ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
    }
    if (prefHost) {
      const aMatch = a.host.toLowerCase() === prefHost ? 1 : 0
      const bMatch = b.host.toLowerCase() === prefHost ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
    }
    const timeDiff = Date.parse(b.updated_at) - Date.parse(a.updated_at)
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

/** Pick the active preview given a user choice or URL query preference. */
export function pickSelectedPreview(
  items: readonly PreviewItem[],
  preferredId?: string | null,
  preferredUrl?: string | null,
): PreviewItem | null {
  if (items.length === 0) return null
  if (preferredId) {
    const byId = items.find((item) => item.id === preferredId)
    if (byId) return byId
  }
  if (preferredUrl) {
    const byUrl = items.find((item) => item.url === preferredUrl)
    if (byUrl) return byUrl
  }
  return items[0] ?? null
}

/** Fetch live previews from `/api/previews`, dropping any unsafe non-http(s) URLs. */
export async function fetchPreviews(
  query: PreviewsQuery = {},
  signal?: AbortSignal,
): Promise<PreviewsResponse> {
  const params = new URLSearchParams()
  if (query.project) params.set('project', query.project)
  if (query.host) params.set('host', query.host)
  if (query.owner) params.set('owner', query.owner)
  const qs = params.toString()
  const raw = await apiFetch<PreviewsResponse>(
    `/api/previews${qs ? `?${qs}` : ''}`,
    { cache: 'no-store', signal },
    'Previews could not load',
  )
  const items = Array.isArray(raw?.items)
    ? raw.items.filter((item) => item && isSafePreviewUrl(item.url))
    : []
  const agentBrowserUrl = isSafePreviewUrl(raw?.agentBrowserUrl)
    ? raw.agentBrowserUrl
    : null
  return {
    items,
    total: items.length,
    ...(agentBrowserUrl ? { agentBrowserUrl } : {}),
  }
}

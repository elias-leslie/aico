// Client API calls for project time entries, work reviews, and today summary.

import { apiFetch } from '@/lib/api-fetch'
import type {
  CreateTimeEntryInput,
  InvoicePreferences,
  PendingWork,
  ProjectTimeResponse,
  TimeEntryView,
  TodayTimeResponse,
  UpdateTimeEntryPatch,
  WorkReview,
} from './time-types'

export function fetchProjectTime(
  projectId: string,
  options: {
    from?: string
    to?: string
    person?: string
    refresh?: boolean
    cycle?: number
  } = {},
): Promise<ProjectTimeResponse> {
  const params = new URLSearchParams()
  if (options.from) params.set('from', options.from)
  if (options.to) params.set('to', options.to)
  if (options.person) params.set('person', options.person)
  if (options.cycle !== undefined) params.set('cycle', String(options.cycle))
  if (options.refresh === false) params.set('refresh', '0')
  const qs = params.toString()
  return apiFetch<ProjectTimeResponse>(
    `/api/time/projects/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ''}`,
    undefined,
    'Couldn’t load time entries',
  )
}

function updateReview(projectId: string, path: string, input: unknown) {
  return apiFetch<{ updated: number }>(
    `/api/time/projects/${encodeURIComponent(projectId)}/${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t update the invoice review',
  )
}

export function saveInvoicePreferences(
  projectId: string,
  prefs: InvoicePreferences,
) {
  return updateReview(projectId, 'invoice-preferences', prefs)
}

export function suggestWork(
  projectId: string,
  range: { from: string; to: string; automatic?: boolean },
) {
  return updateReview(projectId, 'suggest-work', range)
}

export function saveGroupDescription(
  projectId: string,
  range: { from: string; to: string },
  rows: PendingWork['entries'],
  title: string,
  description: string,
) {
  return updateReview(projectId, 'review-group', {
    ...range,
    action: 'describe',
    title,
    description,
    entries: rows.map((row) => ({
      id: row.id,
      revision: row.revision,
    })),
  })
}

export function saveWorkReview(
  projectId: string,
  entryId: string,
  input: Pick<WorkReview, 'title' | 'description' | 'revision'> & {
    state: 'ready' | 'review' | 'excluded'
  },
) {
  return updateReview(projectId, `work/${encodeURIComponent(entryId)}`, input)
}

export function createTimeEntry(
  projectId: string,
  input: CreateTimeEntryInput,
): Promise<TimeEntryView> {
  return apiFetch<TimeEntryView>(
    `/api/time/projects/${encodeURIComponent(projectId)}/entries`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t add time entry',
  )
}

export function updateTimeEntry(
  entryId: string,
  patch: UpdateTimeEntryPatch,
): Promise<TimeEntryView> {
  return apiFetch<TimeEntryView>(
    `/api/time/entries/${encodeURIComponent(entryId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Couldn’t update time entry',
  )
}

export function deleteTimeEntry(
  entryId: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch<{ deleted: boolean; id: string }>(
    `/api/time/entries/${encodeURIComponent(entryId)}`,
    { method: 'DELETE' },
    'Couldn’t delete time entry',
  )
}

const EMPTY_TODAY: TodayTimeResponse = {
  day_start: 0,
  day_end: 0,
  total_minutes: 0,
  items: [],
}

/** Lightweight read for HistoryToday; silently returns empty when no billing projects exist. */
export async function fetchTodayTime(): Promise<TodayTimeResponse> {
  try {
    const res = await fetch('/api/time/today')
    if (!res?.ok) return EMPTY_TODAY
    const data = (await res.json()) as Partial<TodayTimeResponse>
    if (!data || !Array.isArray(data.items)) return EMPTY_TODAY
    return {
      day_start: Number(data.day_start ?? 0),
      day_end: Number(data.day_end ?? 0),
      total_minutes: Number(data.total_minutes ?? 0),
      items: data.items,
    }
  } catch {
    return EMPTY_TODAY
  }
}

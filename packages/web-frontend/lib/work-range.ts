import {
  formatDayShort,
  formatTimeSpan,
  type TimeEntryView,
  type WorkRange,
} from './api/time'

const dates = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

/** A work total spans calendar dates, regardless of the viewer's time zone. */
export function formatWorkRange({ from, to }: WorkRange): string {
  const start = Date.parse(from)
  const end = Date.parse(to)
  if (
    !(start <= end) ||
    new Date(start).toISOString().slice(0, 10) !== from ||
    new Date(end).toISOString().slice(0, 10) !== to
  )
    return '—'
  return dates.formatRange(start, end).replace(/\s*–\s*/, '–')
}

export function formatWorkWhen(
  {
    work_range,
    started_at,
    ended_at,
  }: Pick<TimeEntryView, 'work_range' | 'started_at' | 'ended_at'>,
  collapseInstant = false,
) {
  if (work_range) return formatWorkRange(work_range)
  const span = formatTimeSpan(started_at, ended_at)
  const clock =
    collapseInstant && started_at === ended_at ? span.split('–')[0] : span
  return `${formatDayShort(started_at)} · ${clock}`
}

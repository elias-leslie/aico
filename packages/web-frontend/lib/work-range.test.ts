import { expect, it } from 'vitest'
import { formatWorkRange, formatWorkWhen } from './work-range'

it.each([
  ['2026-12-07', '2026-12-14', 'Dec 7–14, 2026'],
  ['2026-12-07', '2026-12-07', 'Dec 7, 2026'],
  ['2026-10-31', '2026-11-02', 'Oct 31–Nov 2, 2026'],
  ['2026-12-31', '2027-01-02', 'Dec 31, 2026–Jan 2, 2027'],
  ['2026-12-14', '2026-12-07', '—'],
  ['2026-02-29', '2026-03-04', '—'],
  ['private note', '2026-12-07', '—'],
])('labels calendar totals from %s through %s', (from, to, label) => {
  expect(formatWorkRange({ from, to })).toBe(label)
})

it('still labels timed work with its clock and collapses instants only when requested', () => {
  const instant = '2026-12-07T11:15:00Z'
  const entry = { started_at: instant, ended_at: instant }
  expect(formatWorkWhen(entry)).toMatch(/\d\d:\d\d–\d\d:\d\d$/)
  expect(formatWorkWhen(entry, true)).toMatch(/^Mon, Dec 7 · \d\d:\d\d$/)
})

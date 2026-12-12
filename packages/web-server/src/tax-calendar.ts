import calendar from '../data/tax-calendar.json' with { type: 'json' }

export const taxLinks = calendar.links

// IRS Publication 509 uses DC holidays. A relief date can land outside the usual
// four months. Check adjacent weekend holidays too, including New Year's Day.
function closed(date: Date): boolean {
  const weekday = date.getUTCDay()
  if (weekday === 0 || weekday === 6) return true
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const week = Math.ceil(day / 7)
  if (weekday === 1) {
    if ((month === 1 || month === 2) && week === 3) return true // MLK, Washington
    if (month === 5 && day >= 25) return true // Memorial Day
    if (month === 9 && week === 1) return true // Labor Day
    if (month === 10 && week === 2) return true // Columbus Day
  }
  if (weekday === 4 && month === 11 && week === 4) return true // Thanksgiving
  if (month === 1 && day === 20 && date.getUTCFullYear() % 4 === 1) return true // Inauguration
  const fixed = (at: Date) => calendar.fixedHolidays.includes(at.toISOString().slice(5, 10))
  if (fixed(date)) return true
  if (weekday !== 1 && weekday !== 5) return false
  const adjacent = new Date(date)
  adjacent.setUTCDate(day + (weekday === 1 ? -1 : 1))
  return fixed(adjacent)
}

// IRS Publication 505, "When To Pay Estimated Tax". Relief is keyed by tax year and installment,
// e.g. { "2027-Q4": "2028-02-15" } for a postponement of the January payment.
export function taxPeriods(year: number) {
  const relief: Record<string, string> = calendar.relief
  return calendar.periods.map(({ start, end, due }, index) => {
    const quarter = index + 1
    const nominal = `${due < end ? year + 1 : year}-${due}`
    const key = `${year}-Q${quarter}`
    const target = relief[key] ?? nominal
    const date = new Date(target)
    if (
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== target ||
      target < nominal
    )
      throw new RangeError(`Invalid tax calendar date for ${key}`)
    while (closed(date)) date.setUTCDate(date.getUTCDate() + 1)
    return {
      quarter,
      start: `${year}-${start}`,
      end: `${year}-${end}`,
      due: date.toISOString().slice(0, 10),
    }
  })
}

/** Match the owner's day exactly, including prior-year installments postponed by relief. */
export function taxReviewsOn(today: string) {
  const year = Number(today.slice(0, 4))
  const years = new Set([year - 1, year])
  for (const key of Object.keys(calendar.relief)) years.add(Number(key.slice(0, 4)))
  return [...years].flatMap((taxYear) =>
    taxPeriods(taxYear)
      .filter((period) => period.due === today)
      .map(({ quarter }) => ({ taxYear, quarter })),
  )
}

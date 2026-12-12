import { describe, expect, it, vi } from 'vitest'
import { taxLinks, taxPeriods, taxReviewsOn } from './tax-calendar'

// Synthetic postponements only. Keep the calendar and links from the packaged policy.
vi.mock(import('../data/tax-calendar.json'), async (original) => {
  const { default: policy } = await original()
  return {
    default: {
      ...policy,
      relief: { '2025-Q4': '2026-02-14', '2025-Q3': '2026-04-15' },
    },
  }
})

describe('IRS calendar-year estimates', () => {
  it('keeps all four income periods in the tax year and the last payment in January', () => {
    expect(taxPeriods(2026)).toEqual([
      { quarter: 1, start: '2026-01-01', end: '2026-03-31', due: '2026-04-15' },
      { quarter: 2, start: '2026-04-01', end: '2026-05-31', due: '2026-06-15' },
      { quarter: 3, start: '2026-06-01', end: '2026-08-31', due: '2026-09-15' },
      { quarter: 4, start: '2026-09-01', end: '2026-12-31', due: '2027-01-15' },
    ])
  })

  it('skips weekends, both observed DC Emancipation shifts and the third Monday in January', () => {
    expect(taxPeriods(2018)[0].due).toBe('2018-04-17')
    expect(taxPeriods(2022)[0].due).toBe('2022-04-18')
    expect(taxPeriods(2023)[0].due).toBe('2023-04-18')
    expect(taxPeriods(2024)[1].due).toBe('2024-06-17')
    expect(taxPeriods(2024)[2].due).toBe('2024-09-16')
    expect(taxPeriods(2023)[3].due).toBe('2024-01-16')
    expect(taxPeriods(2027)[3].due).toBe('2028-01-18')
  })

  it('uses the same adjusted relief dates for the API and reminders, even across years', () => {
    expect(taxReviewsOn('2026-01-15')).toEqual([])
    expect(taxPeriods(2025)[3].due).toBe('2026-02-17')
    expect(taxReviewsOn('2026-02-17')).toEqual([{ taxYear: 2025, quarter: 4 }])
    expect(taxReviewsOn('2026-04-15')).toEqual([
      { taxYear: 2025, quarter: 3 },
      { taxYear: 2026, quarter: 1 },
    ])
  })

  it('provides the three IRS pages used by Billing', () => {
    expect(taxLinks).toEqual({
      w9: 'https://www.irs.gov/forms-pubs/about-form-w-9',
      direct_pay: 'https://www.irs.gov/payments/direct-pay-with-bank-account',
      guidance: 'https://www.irs.gov/faqs/estimated-tax/individuals/individuals-2',
    })
  })
})

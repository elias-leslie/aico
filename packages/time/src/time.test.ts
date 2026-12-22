import { describe, expect, it } from 'vitest'
import {
  type ActivityEvent,
  type AgentTranscript,
  type BillingDiscount,
  type BuildInvoiceInput,
  buildInvoiceSnapshot,
  checkPeriodWatermarks,
  computeEffectiveHourlyRate,
  computePrepaidRetainer,
  computeRetainerPeriod,
  effectiveMinutes,
  formatInvoiceNumber,
  type InvoicePresentation,
  type ProjectExpense,
  type RecurringExpenseTemplate,
  roundUpMinutes,
  sessionizeActivity,
  summarizeAgentHours,
  type TimeEntryRecord,
} from './index'

const MIN = 60_000

describe('roundUpMinutes & effectiveMinutes', () => {
  it('rounds positive durations UP to the configured increment and preserves 0', () => {
    expect(roundUpMinutes(0, 15)).toBe(0)
    expect(roundUpMinutes(-5, 15)).toBe(0)
    expect(roundUpMinutes(1, 15)).toBe(15)
    expect(roundUpMinutes(14, 15)).toBe(15)
    expect(roundUpMinutes(15, 15)).toBe(15)
    expect(roundUpMinutes(16, 15)).toBe(30)
    expect(roundUpMinutes(61, 15)).toBe(75)

    // Custom project-configured rounding increments (never hardcoded to 15)
    expect(roundUpMinutes(1, 6)).toBe(6)
    expect(roundUpMinutes(7, 6)).toBe(12)
    expect(roundUpMinutes(11, 10)).toBe(20)
    expect(roundUpMinutes(31, 30)).toBe(60)
  })

  it('rejects non-positive rounding increments', () => {
    expect(() => roundUpMinutes(10, 0)).toThrow(RangeError)
    expect(() => roundUpMinutes(10, -15)).toThrow(RangeError)
  })

  it('computes effective minutes with adjustment clamped at zero', () => {
    expect(effectiveMinutes({ billable_minutes: 30, adjustment_min: 15 })).toBe(45)
    expect(effectiveMinutes({ billable_minutes: 30, adjustment_min: -15 })).toBe(15)
    expect(effectiveMinutes({ billable_minutes: 15, adjustment_min: -30 })).toBe(0)
  })
})

describe('sessionizeActivity', () => {
  const base = Date.parse('2026-12-08T10:00:00.000Z')

  it('never starts, lengthens, or bridges work on a restored connection or visibility probe', () => {
    const at = (minutes: number, kind: ActivityEvent['kind']): ActivityEvent => ({
      project_id: 'p',
      user_email: 'owner',
      at: base + minutes * MIN,
      kind,
    })
    const probes = [
      at(0, 'ws_visible'),
      at(5, 'ws_visible'),
      at(11, 'ws_visible'),
      at(15, 'ws_visible'),
    ]
    expect(sessionizeActivity(probes)).toEqual([])
    const work = [at(7, 'ws_input'), at(16, 'chat_send')]
    expect(sessionizeActivity([...work, ...probes])).toEqual(sessionizeActivity(work))
  })

  it('merges contiguous mixed human events per (project, user) and closes blocks past idleMin', () => {
    const events: ActivityEvent[] = [
      // Out of chronological order on purpose
      {
        project_id: 'seeyousunday',
        user_email: 'Kasadis@Example.com',
        kind: 'git_commit',
        at: base + 9 * MIN,
        ref: 'abc1234',
      },
      { project_id: 'seeyousunday', user_email: 'kasadis@example.com', kind: 'ws_input', at: base },
      {
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        kind: 'chat_send',
        at: base + 4 * MIN,
      },
      // Exact idleMin boundary (5 min gap) stays in the same block -> 14m total, rounds up to 15m
      {
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        kind: 'ask_answered',
        at: base + 14 * MIN,
      },
      // Gap of 6 min (> 5m idleMin) opens a new block -> single event -> 1m raw, 15m billable
      {
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        kind: 'change_review',
        at: base + 20 * MIN,
        ref: 'seeyousunday:abc1234',
      },
      // Different collaborator on same project stays separate
      {
        project_id: 'seeyousunday',
        user_email: 'nate@example.com',
        kind: 'ws_visible',
        at: base + 2 * MIN,
      },
      {
        project_id: 'seeyousunday',
        user_email: 'nate@example.com',
        kind: 'ws_input',
        at: base + 18 * MIN,
      }, // only the deliberate input starts a block
    ]

    const blocks = sessionizeActivity(events, { idleMin: 5, roundMin: 15 })
    expect(blocks).toHaveLength(3)

    const k1 = blocks[0]
    expect(k1).toMatchObject({
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      started_at: new Date(base).toISOString(),
      ended_at: new Date(base + 14 * MIN).toISOString(),
      raw_minutes: 14,
      billable_minutes: 15,
      event_count: 4,
      status: 'draft',
      source: 'auto',
    })
    expect(k1.sources).toEqual(['ws_input', 'chat_send', 'git_commit', 'ask_answered'])
    expect(k1.refs).toEqual(['abc1234'])

    const k2 = blocks.find(
      (b) =>
        b.user_email === 'kasadis@example.com' &&
        b.started_at === new Date(base + 20 * MIN).toISOString(),
    )
    expect(k2).toMatchObject({
      raw_minutes: 1,
      billable_minutes: 15,
      event_count: 1,
      sources: ['change_review'],
      refs: ['seeyousunday:abc1234'],
    })

    const nateBlocks = blocks.filter((b) => b.user_email === 'nate@example.com')
    expect(nateBlocks).toHaveLength(1)
  })

  it('respects custom idleMin and roundMin settings without hardcoded constants', () => {
    const events: ActivityEvent[] = [
      { project_id: 'client-a', user_email: 'dev@example.com', kind: 'ws_input', at: base },
      // 8-minute gap: merges when idleMin=10, splits when idleMin=5
      {
        project_id: 'client-a',
        user_email: 'dev@example.com',
        kind: 'ws_input',
        at: base + 8 * MIN,
      },
      {
        project_id: 'client-a',
        user_email: 'dev@example.com',
        kind: 'ws_input',
        at: base + 13 * MIN,
      },
    ]

    const merged = sessionizeActivity(events, { idleMin: 10, roundMin: 6 })
    expect(merged).toHaveLength(1)
    expect(merged[0].raw_minutes).toBe(13)
    expect(merged[0].billable_minutes).toBe(18) // 13m rounded up to 6m increments = 18m

    const split = sessionizeActivity(events, { idleMin: 5, roundMin: 10 })
    expect(split).toHaveLength(2)
    expect(split[0].billable_minutes).toBe(10)
    expect(split[1].billable_minutes).toBe(10)
  })

  it('rounds 15m01s raw span up to the next 15-minute increment (30m)', () => {
    const blocks = sessionizeActivity(
      [
        { project_id: 'p', user_email: 'a@b.com', kind: 'ws_input', at: base },
        { project_id: 'p', user_email: 'a@b.com', kind: 'ws_input', at: base + 15 * MIN + 1_000 },
      ],
      { idleMin: 20, roundMin: 15 },
    )
    expect(blocks[0].raw_minutes).toBe(16)
    expect(blocks[0].billable_minutes).toBe(30)
  })
})

describe('summarizeAgentHours', () => {
  it('merges overlapping agent runs, excludes test runs, splits across UTC midnight, and subtracts human overlap', () => {
    const transcripts: AgentTranscript[] = [
      // Two overlapping runs on Dec 8: 08:00-09:00 and 08:30-09:30 -> 90m merged
      {
        id: 't1',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        started_at: '2026-12-08T08:00:00.000Z',
        ended_at: '2026-12-08T09:00:00.000Z',
      },
      {
        id: 't2',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        started_at: '2026-12-08T08:30:00.000Z',
        ended_at: '2026-12-08T09:30:00.000Z',
      },
      // Smoke test run -> ignored
      {
        id: 't-smoke',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        started_at: '2026-12-08T12:00:00.000Z',
        ended_at: '2026-12-08T13:00:00.000Z',
        test: true,
      },
      // Overnight run crossing UTC midnight: Dec 8 23:00 -> Dec 9 01:10 (60m Dec 8, 70m Dec 9)
      {
        id: 't3',
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        started_at: '2026-12-08T23:00:00.000Z',
        ended_at: '2026-12-09T01:10:00.000Z',
      },
    ]

    const summaries = summarizeAgentHours(transcripts, {
      roundMin: 15,
      // Human was active 08:00-08:30 on Dec 8 -> subtract 30m from Dec 8's 150m -> 120m unattended
      humanBlocks: [
        {
          project_id: 'seeyousunday',
          user_email: 'kasadis@example.com',
          started_at: '2026-12-08T08:00:00.000Z',
          ended_at: '2026-12-08T08:30:00.000Z',
        },
      ],
    })

    expect(summaries).toHaveLength(2)
    expect(summaries[0]).toMatchObject({
      day: '2026-12-08',
      raw_minutes: 150,
      unattended_minutes: 120,
      rounded_minutes: 120,
      session_count: 3,
      session_ids: ['t1', 't2', 't3'],
    })
    expect(summaries[1]).toMatchObject({
      day: '2026-12-09',
      raw_minutes: 70,
      unattended_minutes: 70,
      rounded_minutes: 75,
      session_count: 1,
      session_ids: ['t3'],
    })
  })
})

describe('buildInvoiceSnapshot & period-close watermark guard', () => {
  const sampleEntries = (): TimeEntryRecord[] => [
    {
      id: 'e1',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      started_at: '2026-12-08T10:00:00.000Z',
      ended_at: '2026-12-08T11:10:00.000Z',
      raw_minutes: 70,
      billable_minutes: 75,
      adjustment_min: 15, // effective = 90m = 1.5h * $150 = $225.00
      billable: true,
      status: 'approved',
      source: 'auto',
      source_ref: 'seeyousunday:kasadis@example.com:2026-12-08T10:00:00.000Z',
      note: 'Checkout sheet wiring',
      invoice_id: null,
    },
    {
      id: 'e2',
      project_id: 'seeyousunday',
      user_email: 'nate@example.com',
      user_name: 'Nate Freeman',
      started_at: '2026-12-09T14:00:00.000Z',
      ended_at: '2026-12-09T15:00:00.000Z',
      raw_minutes: 60,
      billable_minutes: 60,
      adjustment_min: 0, // effective = 60m = 1.0h * $120 = $120.00
      billable: true,
      status: 'approved',
      source: 'auto',
      source_ref: 'seeyousunday:nate@example.com:2026-12-09T14:00:00.000Z',
      note: 'Mobile RSVP styling',
      invoice_id: null,
    },
    {
      id: 'e3-nonbillable',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      started_at: '2026-12-09T16:00:00.000Z',
      ended_at: '2026-12-09T16:30:00.000Z',
      raw_minutes: 30,
      billable_minutes: 30,
      adjustment_min: 0,
      billable: false,
      status: 'approved',
      source: 'manual',
      source_ref: null,
      note: 'Internal setup',
      invoice_id: null,
    },
  ]

  const sampleInvoice = (): BuildInvoiceInput => ({
    hubId: 'KG',
    seq: 7,
    project: { id: 'seeyousunday', name: 'See You Sunday' },
    client: 'Mara Events',
    range: { start: '2026-12-01', end: '2026-12-31' },
    entries: sampleEntries(),
    rates: { default: 150, 'nate@example.com': 120 },
    issuerEmail: 'kasadis@example.com',
    watermarks: { 'nate@example.com': '2027-01-01T00:00:00.000Z' },
    now: '2027-01-01T01:00:00.000Z',
  })

  const sampleExpense: ProjectExpense = {
    id: 'expense',
    projectId: 'seeyousunday',
    userEmail: 'nate@example.com',
    incurredOn: '2026-12-10',
    description: 'Registration',
    amountCents: 1_500,
    billable: true,
    status: 'approved',
    note: 'Private expense note',
    invoiceId: null,
  }

  it('applies a refresh inside a work session without moving earlier overages onto the new block', () => {
    const hourly = {
      ...sampleEntries()[0],
      started_at: '2026-12-08T17:00:00Z',
      ended_at: '2026-12-08T18:00:00Z',
      raw_minutes: 60,
      billable_minutes: 60,
      adjustment_min: 0,
    }
    for (const [minute, extra] of [
      [15, 0],
      [30, 15],
    ] as const) {
      const result = buildInvoiceSnapshot({
        ...sampleInvoice(),
        entries: [hourly],
        prepaid: {
          prior: {
            purchased_minutes: 1440,
            consumed_minutes: 1425,
            paid_cents: 300000,
            received_cents: 300000,
          },
          overageRateCents: 12500,
          receipts: [
            { paidAt: Date.parse(hourly.started_at) + minute * MIN, minutes: 1440, cents: 300000 },
          ],
        },
      })
      expect(result).toMatchObject({
        ok: true,
        invoice: {
          total_minutes: 60,
          total_cents: extra ? 3125 : 0,
          retainer_summary: {
            used_minutes: 60,
            overage_minutes: extra,
            remaining_minutes: 1440 - (60 - minute),
          },
        },
      })
    }
  })

  it('splits rounded work across payments without letting overlapping entries borrow future credit', () => {
    const at = (minute: number) => Date.parse('2026-12-08T17:00:00Z') + minute * MIN
    const work = (from: number, to: number, minutes: number) => ({
      started_at: new Date(at(from)).toISOString(),
      ended_at: new Date(at(to)).toISOString(),
      minutes,
    })
    const prepaid = {
      receipts: [
        { paidAt: at(30), minutes: 1440, cents: 300000 },
        { paidAt: at(15), minutes: 15, cents: 3125 },
      ],
      overageRateCents: 12500,
    }
    // Before 17:15 both entries use 20 + 15 minutes. The next 20 minutes
    // exhaust the 15-minute deposit. Only the last 20 draw on the refresh.
    expect(computePrepaidRetainer(prepaid, [work(10, 15, 15), work(0, 45, 60)])).toMatchObject({
      used_minutes: 75,
      overage_minutes: 40,
      remaining_minutes: 1420,
    })
    // With no clock range, a manual total uses just its booked duration.
    const work_range = { from: '2026-12-06', to: '2026-12-08' }
    expect(computePrepaidRetainer(prepaid, [{ ...work(0, 0, 60), work_range }])).toMatchObject({
      used_minutes: 60,
      overage_minutes: 15,
      remaining_minutes: 1410,
    })
    expect(computePrepaidRetainer(prepaid, [work(10, 10, 15)])).toMatchObject({
      used_minutes: 15,
      overage_minutes: 15,
      remaining_minutes: 1455,
    })
  })

  it('gifts the earliest work once, including a shortfall before a mid-session payment', () => {
    const work = (day: string, minutes: number, elapsed = minutes) => {
      const start = Date.parse(day + 'T15:00:00Z')
      return {
        ...sampleEntries()[0],
        id: day,
        started_at: new Date(start).toISOString(),
        ended_at: new Date(start + elapsed * MIN).toISOString(),
        raw_minutes: elapsed,
        billable_minutes: minutes,
        adjustment_min: 0,
      }
    }
    const prepaid = {
      receipts: [
        { paidAt: Date.parse('2026-12-07T00:00:00Z'), minutes: 1440, cents: 300000 },
        { paidAt: Date.parse('2026-12-15T16:21:00Z'), minutes: 1440, cents: 300000 },
      ],
      overageRateCents: 12500,
    }
    const input = {
      ...sampleInvoice(),
      entries: [work('2026-12-16', 1365), work('2026-12-15', 90, 190), work('2026-12-11', 1500)],
      expenses: [sampleExpense],
      expenseCreditCents: 1500,
    }
    const original = buildInvoiceSnapshot({ ...input, prepaid })
    const gift = { minutes: 120, label: 'Christmas gift' }
    const result = buildInvoiceSnapshot({ ...input, prepaid: { ...prepaid, gift } })
    if (!original.ok || !result.ok) throw new Error('Expected prepaid statements')
    expect(original.invoice.retainer_summary).toMatchObject({
      overage_minutes: 98,
      remaining_minutes: 23,
    })
    expect(result.invoice).toMatchObject({
      total_minutes: 2955,
      line_items: original.invoice.line_items,
      total_cents: 0,
      labor_cents: 0,
      discount_cents: 0,
      expense_credit_cents: 1500,
      retainer_summary: {
        gift: { ...gift, value_cents: 25000 },
        prepaid: {
          purchased_minutes: 2880,
          consumed_minutes: 2835,
          paid_cents: 600000,
          received_cents: 600000,
        },
        used_minutes: 2955,
        remaining_minutes: 45,
        overage_minutes: 0,
      },
    })
    const saved = JSON.parse(result.meta_json).retainer_summary
    expect(saved.gift).toEqual({ ...gift, value_cents: 25000, before_overage_minutes: 98 })
    const next = computePrepaidRetainer(
      { prior: saved.prepaid, receipts: [], overageRateCents: 12500 },
      [{ started_at: '2027-01-15T15:00:00Z', minutes: 60 }],
    )
    expect(next).toMatchObject({ carryover_minutes: 45, remaining_minutes: 0, overage_minutes: 15 })
    expect(next.gift).toBeUndefined()
  })

  it('limits a gift to actual work and ignores invalid durations', () => {
    const work = [{ started_at: '2026-12-08T10:00:00Z', minutes: 15 }]
    const prepaid = { receipts: [], overageRateCents: 12500 }
    const calculate = (minutes: number) =>
      computePrepaidRetainer({ ...prepaid, gift: { minutes, label: ' ' } }, work)
    expect(calculate(120)).toMatchObject({
      gift: { minutes: 15, label: 'Complimentary time', value_cents: 3125 },
      prepaid: { consumed_minutes: 0, purchased_minutes: 0 },
      remaining_minutes: 0,
      overage_minutes: 0,
    })
    for (const minutes of [-30, 0, 2.5, Infinity, NaN]) {
      expect(calculate(minutes)).toEqual(computePrepaidRetainer(prepaid, work))
    }
  })

  it('draws prepaid hours chronologically, charging only earlier extra work and recorded expenses', () => {
    const prior = {
      purchased_minutes: 1440,
      consumed_minutes: 1365,
      paid_cents: 300000,
      received_cents: 300000,
    }
    const result = buildInvoiceSnapshot({
      ...sampleInvoice(),
      entries: sampleEntries().reverse(),
      prepaid: {
        prior,
        overageRateCents: 12500,
        receipts: [{ paidAt: Date.parse('2026-12-09T14:00:00Z'), minutes: 1440, cents: 300000 }],
      },
      retainer: { amountCents: 300000, retainerHours: 24 },
      recurringExpenses: [{ id: 'tools', amountCents: 40000, active: true, description: 'Tools' }],
      expenses: [sampleExpense],
    })
    if (!result.ok) throw new Error(result.error)
    // 90m before the payment use 75m of carry and 15m extra. The 60m
    // starting at the exact receipt time come from the new block.
    expect(result.invoice).toMatchObject({
      total_minutes: 150,
      total_cents: 4625,
      labor_cents: 3125,
      retainer_line: null,
      retainer_cents: 0,
      expenses_cents: 1500,
      retainer_summary: {
        prepaid: {
          purchased_minutes: 2880,
          consumed_minutes: 1500,
          paid_cents: 600000,
          received_cents: 300000,
        },
        carryover_minutes: 75,
        included_minutes: 1440,
        available_minutes: 1515,
        remaining_minutes: 1380,
        overage_minutes: 15,
        expired_minutes: 0,
      },
    })
    const empty = buildInvoiceSnapshot({
      ...sampleInvoice(),
      entries: [],
      prepaid: {
        prior: result.invoice.retainer_summary?.prepaid,
        receipts: [],
        overageRateCents: 12500,
      },
    })
    expect(empty).toMatchObject({
      ok: true,
      invoice: {
        total_minutes: 0,
        total_cents: 0,
        retainer_summary: {
          remaining_minutes: 1380,
          overage_minutes: 0,
          included_minutes: 0,
          prepaid: { received_cents: 0, paid_cents: 600000 },
        },
      },
    })
  })

  it('previews the real retainer and expenses while reporting only the peers still behind', () => {
    const entries = sampleEntries()
    entries[1].ended_at = '2026-12-09T22:00:00.000Z'
    entries[1].raw_minutes = 480
    entries[1].billable_minutes = 480
    const synced = '2027-01-01T00:00:00.000Z'
    const input: BuildInvoiceInput = {
      ...sampleInvoice(),
      entries,
      retainer: { amountCents: 300_000, retainerHours: 24 },
      expenses: [
        { kind: 'recurring', id: 'tools', description: 'Subscriptions', amountCents: 40_000 },
      ],
      presentation: {
        summary: 'Checkout and RSVP updates',
        appendix: false,
        work: {
          e1: { title: 'Checkout', description: 'Payment form' },
          e2: { title: 'RSVP', description: 'Mobile layout' },
        },
      },
      watermarks: { current: synced, late: '2026-12-30T18:00:00.000Z' },
    }
    const blocked = buildInvoiceSnapshot(input)
    if (blocked.ok || blocked.error !== 'peer_watermark_behind') throw new Error('Expected guard')
    expect(buildInvoiceSnapshot({ ...input, preview: false })).toEqual(blocked)
    const preview = buildInvoiceSnapshot({ ...input, preview: true })
    if (!preview.ok) throw new Error('Expected preview')
    expect(preview.behindPeers).toEqual(blocked.peers)
    expect(preview.behindPeers).toMatchObject([
      { id: 'late', synced_at: '2026-12-30T18:00:00.000Z' },
      { email: 'nate@example.com', synced_at: null },
    ])
    expect(preview.invoice).toMatchObject({
      schema_version: 1,
      total_minutes: 570,
      retainer_summary: { included_minutes: 1440, used_minutes: 570, remaining_minutes: 870 },
      retainer_cents: 300_000,
      labor_cents: 0,
      expenses_cents: 40_000,
      total_cents: 340_000,
      presentation: {
        summary: 'Checkout and RSVP updates',
        appendix: false,
        deliverables: [
          { minutes: 90, amount_cents: 0 },
          { minutes: 480, amount_cents: 0 },
        ],
      },
    })
    expect(preview.invoice.watermarks_checked).toEqual({ current: synced })
    expect(JSON.parse(preview.meta_json).watermarks_checked).toEqual({ current: synced })
    expect(preview.invoice).not.toHaveProperty('behindPeers')
    expect(JSON.parse(preview.meta_json)).not.toHaveProperty('behindPeers')

    const watermarks = { current: synced, late: synced, 'nate@example.com': synced }
    const issued = buildInvoiceSnapshot({ ...input, watermarks })
    if (!issued.ok) throw new Error('Expected issue after sync')
    expect(issued.invoice).toEqual({ ...preview.invoice, watermarks_checked: watermarks })
    expect(issued).not.toHaveProperty('behindPeers')
    expect(buildInvoiceSnapshot({ ...input, watermarks, preview: true })).toEqual(issued)
  })

  it('still rejects duplicates, empty invoices and invalid ranges in previews with missing sync', () => {
    const input = { ...sampleInvoice(), preview: true, watermarks: { missing: null } }
    const entries = sampleEntries()
    entries[0].invoice_id = 'prior'
    expect(buildInvoiceSnapshot({ ...input, entries })).toEqual({
      ok: false,
      error: 'entries_already_invoiced',
      entry_ids: ['e1'],
    })
    const expense = { ...sampleExpense, invoiceId: 'prior' }
    expect(buildInvoiceSnapshot({ ...input, expenses: [expense] })).toEqual({
      ok: false,
      error: 'expenses_already_invoiced',
      expense_ids: ['expense'],
    })
    expect(buildInvoiceSnapshot({ ...input, entries: [] })).toEqual({
      ok: false,
      error: 'no_billable_entries',
    })
    expect(buildInvoiceSnapshot({ ...input, range: { start: 'bad', end: 'bad' } })).toMatchObject({
      ok: false,
      error: 'invalid_range',
    })
  })

  it('groups reviewed work by title from the original rounded lines and freezes the details', () => {
    const [first, second, excluded] = sampleEntries()
    const short = {
      ...first,
      ended_at: '2026-12-08T10:20:00.000Z',
      raw_minutes: 20,
      billable_minutes: 20,
      adjustment_min: 2,
    }
    const later = {
      ...short,
      id: 'later',
      started_at: '2026-12-10T10:00:00.000Z',
      ended_at: '2026-12-10T10:20:00.000Z',
    }
    const work = {
      e1: { title: 'Checkout', description: 'Payment form' },
      e2: { title: 'RSVP', description: 'Mobile layout' },
      later: { title: 'Checkout', description: 'Receipt layout' },
      [excluded.id]: { title: 'Excluded', description: 'Internal only' },
    }
    const built = buildInvoiceSnapshot({
      ...sampleInvoice(),
      entries: [later, second, excluded, short],
      rates: { default: 100.05, 'nate@example.com': 120 },
      presentation: { summary: '  ', appendix: true, work },
    })
    if (!built.ok || !built.invoice.presentation) throw new Error('Expected reviewed presentation')
    const charges = built.invoice.line_items.map((l) => [l.entry_id, l.rate_cents, l.amount_cents])
    expect(charges).toEqual([
      ['e1', 10_005, 3_669],
      ['e2', 12_000, 12_000],
      ['later', 10_005, 3_669],
    ])
    const presentation: InvoicePresentation = built.invoice.presentation
    work.e1.description = 'Edited later'
    expect(presentation).toEqual({
      summary: 'Checkout, RSVP',
      appendix: true,
      deliverables: [
        {
          title: 'Checkout',
          description: 'Payment form',
          minutes: 44,
          amount_cents: 7_338, // 2 × 3,669, not 7,337 from re-pricing 44 minutes
          details: [
            { date: '2026-12-08', description: 'Payment form', minutes: 22 },
            { date: '2026-12-10', description: 'Receipt layout', minutes: 22 },
          ],
        },
        {
          title: 'RSVP',
          description: 'Mobile layout',
          minutes: 60,
          amount_cents: 12_000,
          details: [{ date: '2026-12-09', description: 'Mobile layout', minutes: 60 }],
        },
      ],
    })
    expect(JSON.parse(built.meta_json).presentation).toEqual(presentation)
    expect(Object.isFrozen(presentation)).toBe(true)
    expect(Object.isFrozen(presentation.deliverables)).toBe(true)
    expect(Object.isFrozen(presentation.deliverables[0])).toBe(true)
    expect(Object.isFrozen(presentation.deliverables[0].details)).toBe(true)
    expect(Object.isFrozen(presentation.deliverables[0].details[0])).toBe(true)
  })

  it('freezes update and statement work without private payment or outcome IDs', () => {
    const task = { title: 'Forms', description: 'Tested forms.', minutes: 60, id: 'private-id' }
    const opening = {
      date: '2026-12-01',
      minutes: 1440,
      cents: 300000,
      opening: true,
      id: 'private-id',
    }
    const receipt = { date: '2026-12-15', cents: 1500, id: 'private-id' }
    const result = buildInvoiceSnapshot({
      ...sampleInvoice(),
      presentation: {
        summary: '',
        appendix: false,
        work: {},
        outcomes: [{ ...task, minutes: 150 }],
        update: { since: '2026-12-08', minutes: 60, work: [task] },
        cycle: {
          from: '2026-12-01',
          to: '2026-12-31',
          next: '2027-01-01',
          nextEnd: '2027-01-31',
          due: '2027-01-15',
          payments: [opening],
          expensePayments: [receipt],
          expenseCreditBefore: 400,
        },
      },
    })
    if (!result.ok) throw new Error(result.error)
    expect(result.meta_json).not.toContain('private-id')
    expect(JSON.parse(result.meta_json).presentation).toMatchObject({
      outcomes: [{ title: 'Forms', description: 'Tested forms.', minutes: 150 }],
      update: { since: '2026-12-08', minutes: 60, work: [{ title: 'Forms', minutes: 60 }] },
      cycle: {
        payments: [{ date: '2026-12-01', cents: 300000, minutes: 1440, opening: true }],
        expensePayments: [{ date: '2026-12-15', cents: 1500 }],
        expenseCreditBefore: 400,
      },
    })
    expect(Object.isFrozen(result.invoice.presentation?.update?.work[0])).toBe(true)
    expect(Object.isFrozen(task)).toBe(false)
  })

  it('freezes the public payee and display series without changing identity or the priced lines', () => {
    const base = sampleInvoice()
    const original = buildInvoiceSnapshot(base)
    const profile = {
      payee: 'Jamie Smith',
      business: 'Harbor Design',
      contact: 'hello@example.test',
      terms: 'Net 30',
      instructions: 'Pay by check.',
      prefix: 'HD',
    }
    const result = buildInvoiceSnapshot({
      ...base,
      billingProfile: profile,
      publicSeries: 'AB12',
      clientNameConfirmed: true,
      presentation: {
        summary: '',
        appendix: false,
        work: { e1: { title: 'Calendar', description: 'Guests can choose a date.' } },
      },
    })
    if (!result.ok || !original.ok) throw new Error('Expected invoice')
    expect(result.invoice.id).toEqual(original.invoice.id)
    expect(result.invoice.number).toEqual(original.invoice.number)
    expect(result.invoice.display_number).toMatch(/^HD-AB12-2026-\d+$/)
    expect(result.invoice.line_items).toEqual(original.invoice.line_items)
    expect(result.invoice.presentation?.summary).toBe('Guests can choose a date.')
    profile.payee = 'New name'
    expect(result.invoice.billing_profile?.payee).toBe('Jamie Smith')
    expect(JSON.parse(result.meta_json).billing_profile).toEqual(result.invoice.billing_profile)
    expect(Object.isFrozen(result.invoice.billing_profile)).toBe(true)
    expect(original.invoice).not.toHaveProperty('billing_profile')
  })

  it('keeps a long list of titles out of the fallback summary without dropping work', () => {
    const [entry] = sampleEntries()
    const titles = ['Checkout', 'RSVP', 'Reminders', 'Guest list']
    const entries = titles.map((_, i) => ({ ...entry, id: `entry-${i}` }))
    const work = Object.fromEntries(
      entries.map(({ id }, i) => [id, { title: titles[i], description: '' }]),
    )
    const built = buildInvoiceSnapshot({
      ...sampleInvoice(),
      entries,
      presentation: { summary: '', appendix: false, work },
    })
    if (!built.ok) throw new Error('Expected invoice')
    expect(built.invoice.presentation?.summary).toBe('Checkout, RSVP and 2 more')
    expect(built.invoice.presentation?.deliverables.map((group) => group.title)).toEqual(titles)
  })

  it.each([false, true])('omits private notes from every output (presentation %s)', (reviewed) => {
    const input = sampleInvoice()
    const built = buildInvoiceSnapshot({
      ...input,
      client: { name: 'Client', address: 'Billing address', notes: 'Private client note' },
      entries: [{ ...input.entries[0], id: 'constructor', note: 'Private time note' }],
      expenses: [
        sampleExpense,
        {
          kind: 'recurring',
          id: 'tools',
          description: 'Subscriptions',
          amountCents: 40_000,
          note: 'Private recurring note',
        },
      ],
      presentation: reviewed ? { summary: '', appendix: true, work: {} } : undefined,
    })
    if (!built.ok) throw new Error('Expected invoice')
    expect(JSON.stringify(built)).not.toContain('Private')
    expect(JSON.parse(built.client_json)).toEqual({ name: 'Client', address: 'Billing address' })
    expect(JSON.parse(built.line_items_json)[0]).not.toHaveProperty('note')
    expect(JSON.parse(built.expenses_json)).toEqual(built.invoice.expense_lines)
    for (const line of built.invoice.expense_lines) expect(line).not.toHaveProperty('note')
    if (reviewed) {
      expect(built.invoice.presentation).toMatchObject({
        summary: 'Project work',
        deliverables: [{ description: '', minutes: 90, details: [{ description: '' }] }],
      })
    }
  })

  it('refuses period close when any contributing collaborator watermark is behind range.end or missing', () => {
    const behind = buildInvoiceSnapshot({
      hubId: 'kasadis-gem',
      seq: 1,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-07', end: '2026-12-13' },
      entries: sampleEntries(),
      rates: { default: 150, 'nate@example.com': 120 },
      issuerEmail: 'kasadis@example.com',
      watermarks: [
        {
          id: 'nate',
          email: 'nate@example.com',
          name: 'Nate Freeman',
          synced_at: '2026-12-12T18:00:00.000Z',
        },
      ],
    })
    expect(behind.ok).toBe(false)
    if (!behind.ok && behind.error === 'peer_watermark_behind') {
      expect(behind.peers).toHaveLength(1)
      expect(behind.peers[0]).toMatchObject({
        id: 'nate',
        email: 'nate@example.com',
        synced_at: '2026-12-12T18:00:00.000Z',
      })
    } else {
      throw new Error('Expected peer_watermark_behind')
    }

    // Also blocks when a collaborator present in entries has NO watermark at all
    const missing = buildInvoiceSnapshot({
      hubId: 'kasadis-gem',
      seq: 1,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-07', end: '2026-12-13' },
      entries: sampleEntries(),
      rates: { default: 150 },
      issuerEmail: 'kasadis@example.com',
      watermarks: {},
    })
    expect(missing).toMatchObject({
      ok: false,
      error: 'peer_watermark_behind',
      peers: [{ email: 'nate@example.com', synced_at: null }],
    })
  })

  it('builds a numbered, deeply frozen invoice snapshot immune to later caller mutations', () => {
    const entries = sampleEntries()
    const client = { name: 'Mara Events', email: 'billing@mara.test' }
    const rates = { default: 150, 'nate@example.com': 120 }

    const built = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 7,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client,
      range: { start: '2026-12-07', end: '2026-12-13' },
      entries,
      rates,
      issuerEmail: 'kasadis@example.com',
      issuedBy: 'Kasadis',
      watermarks: {
        nate: {
          synced_at: '2026-12-14T00:05:00.000Z',
          email: 'nate@example.com',
          name: 'Nate Freeman',
        },
      },
      now: '2026-12-14T01:00:00.000Z',
    })

    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok invoice')

    expect(built.invoice.number).toBe('KG-2026-007')
    expect(built.invoice.total_minutes).toBe(150) // 90 + 60 (non-billable excluded)
    expect(built.invoice.subtotal_cents).toBe(34_500) // $225 + $120
    expect(built.invoice.line_items).toHaveLength(2)
    expect(built.invoice.by_person).toHaveLength(2)

    // Deeply frozen and decoupled from caller mutations
    expect(Object.isFrozen(built.invoice)).toBe(true)
    expect(Object.isFrozen(built.invoice.line_items)).toBe(true)
    expect(Object.isFrozen(built.invoice.line_items[0])).toBe(true)

    entries[0].note = 'MUTATED LATER'
    entries[0].billable_minutes = 999
    client.name = 'MUTATED CLIENT'
    rates.default = 999

    expect(built.invoice.line_items[0]).not.toHaveProperty('note')
    expect(built.invoice).not.toHaveProperty('presentation')
    expect(JSON.parse(built.meta_json)).not.toHaveProperty('presentation')
    expect(built.invoice.line_items[0].minutes).toBe(90)
    expect(built.invoice.client.name).toBe('Mara Events')
    expect(JSON.parse(built.line_items_json)[0].amount_cents).toBe(22_500)
  })

  it('refuses already-invoiced entries, invalid ranges, and formats hub prefixes cleanly', () => {
    expect(formatInvoiceNumber('kasadis-gem', 2026, 3)).toBe('KASADIS-GEM-2026-003')
    const invoiced = sampleEntries()
    invoiced[0].status = 'invoiced'
    invoiced[0].invoice_id = 'KG-2026-001'

    const dup = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 2,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-07', end: '2026-12-13' },
      entries: invoiced,
      rates: { default: 150 },
      issuerEmail: 'kasadis@example.com',
      watermarks: { 'nate@example.com': '2026-12-14T00:00:00.000Z' },
    })
    expect(dup).toEqual({
      ok: false,
      error: 'entries_already_invoiced',
      entry_ids: ['e1'],
    })

    const badRange = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 2,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-14', end: '2026-12-07' },
      entries: [],
      rates: {},
    })
    expect(badRange.ok).toBe(false)
    if (!badRange.ok) expect(badRange.error).toBe('invalid_range')

    const exactBoundary = checkPeriodWatermarks('2026-12-13', [
      { id: 'nate', email: 'nate@example.com', synced_at: '2026-12-13T23:59:59.999Z' },
    ])
    expect(exactBoundary.ok).toBe(true)
  })

  it('supports monthly retainers covering tracked hours ($0 work log) plus recurring subscriptions and one-off expenses', () => {
    const recurring: RecurringExpenseTemplate[] = [
      {
        id: 'codex',
        description: 'Codex Pro subscription',
        amountCents: 20_000,
        category: 'AI',
        active: true,
      },
      {
        id: 'gemini',
        description: 'Gemini subscription',
        amountCents: 20_000,
        category: 'AI',
        active: true,
      },
      {
        id: 'paused',
        description: 'Paused tool',
        amountCents: 5_000,
        active: false,
      },
    ]
    const oneOff: ProjectExpense[] = [
      {
        id: 'exp-1',
        projectId: 'seeyousunday',
        userEmail: 'kasadis@example.com',
        userName: 'Kasadis',
        incurredOn: '2026-12-10',
        description: 'Domain renewal',
        category: 'Infra',
        amountCents: 1_500,
        billable: true,
        status: 'approved',
        note: 'seeyousunday.com annual renewal',
        invoiceId: null,
      },
      {
        id: 'exp-nonbillable',
        projectId: 'seeyousunday',
        userEmail: 'kasadis@example.com',
        incurredOn: '2026-12-10',
        description: 'Internal coffee',
        amountCents: 500,
        billable: false,
        status: 'approved',
        note: '',
        invoiceId: null,
      },
      {
        id: 'exp-outside-range',
        projectId: 'seeyousunday',
        userEmail: 'kasadis@example.com',
        incurredOn: '2026-11-28',
        description: 'Prior month expense',
        amountCents: 9_900,
        billable: true,
        status: 'approved',
        note: '',
        invoiceId: null,
      },
    ]

    const built = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 10,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: sampleEntries(),
      rates: { default: 150, 'nate@example.com': 120 },
      retainer: {
        label: 'Monthly retainer',
        amountCents: 300_000,
        includesHours: true,
      },
      recurringExpenses: recurring,
      expenses: oneOff,
      issuerEmail: 'kasadis@example.com',
      issuedBy: 'Kasadis',
      watermarks: { 'nate@example.com': '2027-01-01T00:00:00.000Z' },
      now: '2027-01-01T01:00:00.000Z',
    })

    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok invoice')

    // Tracked hours remain itemized as work log at $0 extra; retainer + 2 active subscriptions + 1 one-off
    expect(built.invoice.retainer_line).toMatchObject({
      label: 'Monthly retainer',
      amount_cents: 300_000,
      includes_hours: true,
      included_minutes: 1200, // $3,000 / $150/hr = 20h
    })
    expect(built.invoice.total_minutes).toBe(150)
    expect(built.invoice.line_items).toHaveLength(2)
    expect(built.invoice.labor_lines).toHaveLength(2)
    expect(built.invoice.line_items[0].amount_cents).toBe(0)
    expect(built.invoice.line_items[0].included_in_retainer).toBe(true)
    expect(built.invoice.retainer_cents).toBe(300_000)
    expect(built.invoice.labor_cents).toBe(0)
    expect(built.invoice.expenses_cents).toBe(41_500) // $200 + $200 + $15
    expect(built.invoice.subtotal_cents).toBe(341_500) // $3,415.00
    expect(built.invoice.expense_lines.map((l) => l.description)).toEqual([
      'Codex Pro subscription',
      'Gemini subscription',
      'Domain renewal',
    ])
    expect(Object.isFrozen(built.invoice.retainer_line)).toBe(true)
    expect(Object.isFrozen(built.invoice.expense_lines)).toBe(true)
    expect(Object.isFrozen(built.invoice.expense_lines[0])).toBe(true)
    expect(JSON.parse(built.retainer_json ?? 'null')).toEqual(built.invoice.retainer_line)
    expect(JSON.parse(built.expenses_json)).toHaveLength(3)
  })

  it('bills hours on top of retainer when includesHours is false, and allows retainer/expenses-only invoices with zero time entries', () => {
    const plusHours = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 11,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: sampleEntries(),
      rates: { default: 150, 'nate@example.com': 120 },
      retainer: {
        label: 'Base monthly retainer',
        amountCents: 300_000,
        includesHours: false,
      },
      issuerEmail: 'kasadis@example.com',
      watermarks: { 'nate@example.com': '2027-01-01T00:00:00.000Z' },
    })
    expect(plusHours.ok).toBe(true)
    if (!plusHours.ok) throw new Error('Expected ok')
    expect(plusHours.invoice.retainer_cents).toBe(300_000)
    expect(plusHours.invoice.labor_cents).toBe(34_500)
    expect(plusHours.invoice.subtotal_cents).toBe(334_500)

    // Retainer + subscriptions with ZERO time entries succeeds!
    const retainerOnly = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 12,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [],
      rates: {},
      presentation: { summary: '', appendix: false, work: {} },
      retainer: { amountCents: 300_000, includesHours: true },
      expenses: [
        { kind: 'recurring', id: 'codex', description: 'Codex Pro', amountCents: 20_000 },
        { kind: 'recurring', id: 'gemini', description: 'Gemini', amountCents: 20_000 },
      ],
      issuerEmail: 'kasadis@example.com',
    })
    expect(retainerOnly.ok).toBe(true)
    if (!retainerOnly.ok) throw new Error('Expected retainer-only ok')
    expect(retainerOnly.invoice.line_items).toEqual([])
    expect(retainerOnly.invoice.presentation).toEqual({
      summary: '',
      appendix: false,
      deliverables: [],
    })
    expect(retainerOnly.invoice.total_minutes).toBe(0)
    expect(retainerOnly.invoice.retainer_cents).toBe(300_000)
    expect(retainerOnly.invoice.expenses_cents).toBe(40_000)
    expect(retainerOnly.invoice.subtotal_cents).toBe(340_000)

    // Rejects already-invoiced expenses
    const dupExpense = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 13,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [],
      rates: {},
      expenses: [
        {
          id: 'exp-locked',
          projectId: 'seeyousunday',
          userEmail: 'kasadis@example.com',
          incurredOn: '2026-12-10',
          description: 'Already billed',
          amountCents: 5_000,
          billable: true,
          status: 'invoiced',
          note: '',
          invoiceId: 'KG-2026-001',
        },
      ],
      issuerEmail: 'kasadis@example.com',
    })
    expect(dupExpense).toEqual({
      ok: false,
      error: 'expenses_already_invoiced',
      expense_ids: ['exp-locked'],
    })
  })

  it('implements SeeYouSunday rate discounts, 24h retainer cap, no-rollover expiry, overage billing, rollover carryover, invoice discounts, and role title', () => {
    const rateDiscounts: BillingDiscount[] = [
      {
        id: 'nonprofit',
        label: 'Non-profit discount',
        kind: 'rate_cents',
        amount: 2_500,
        active: true,
      },
      {
        id: 'retainer-rate',
        label: 'Retainer discount',
        kind: 'rate_cents',
        amount: 2_500,
        active: true,
      },
      {
        id: 'inactive-rate',
        label: 'Inactive discount',
        kind: 'rate_cents',
        amount: 1_000,
        active: false,
      },
    ]

    // Going rate $175/hr - $25/hr non-profit - $25/hr retainer = $125/hr effective
    const rate = computeEffectiveHourlyRate(17_500, 0, rateDiscounts)
    expect(rate).toEqual({
      base_rate_cents: 17_500,
      effective_rate_cents: 12_500,
      total_rate_discount_cents: 5_000,
      rate_discounts: [
        { id: 'nonprofit', label: 'Non-profit discount', amount_cents: 2_500 },
        { id: 'retainer-rate', label: 'Retainer discount', amount_cents: 2_500 },
      ],
    })

    // Under-cap: $3,000 / $125 = 24h included; 18h worked -> 6h expired (no rollover), $0 overage
    const underCapPeriod = computeRetainerPeriod({
      retainerCents: 300_000,
      effectiveRateCents: rate.effective_rate_cents,
      retainerRollover: false,
      billableMinutes: 18 * 60,
    })
    expect(underCapPeriod).toEqual({
      includedMinutes: 24 * 60,
      carryoverMinutes: 0,
      availableMinutes: 24 * 60,
      usedMinutes: 18 * 60,
      remainingMinutes: 6 * 60,
      expiredMinutes: 6 * 60,
      overageMinutes: 0,
      overageRateCents: 12_500,
      overageCents: 0,
      overageWaived: false,
      waivedOverageCents: 0,
    })

    // Over-cap: 27.5h worked -> 3.5h overage @ $125/hr = $437.50
    const overCapDefault = computeRetainerPeriod({
      retainerCents: 300_000,
      effectiveRateCents: rate.effective_rate_cents,
      retainerRollover: false,
      billableMinutes: 27.5 * 60,
    })
    expect(overCapDefault).toEqual({
      includedMinutes: 1440,
      carryoverMinutes: 0,
      availableMinutes: 1440,
      usedMinutes: 1650,
      remainingMinutes: 0,
      expiredMinutes: 0,
      overageMinutes: 210,
      overageRateCents: 12_500,
      overageCents: 43_750,
      overageWaived: false,
      waivedOverageCents: 0,
    })

    // Over-cap with higher overage rate ($175/hr) -> 3.5h @ $175/hr = $612.50
    const overCapHigher = computeRetainerPeriod({
      retainerCents: 300_000,
      effectiveRateCents: rate.effective_rate_cents,
      overageRateCents: 17_500,
      retainerRollover: false,
      billableMinutes: 27.5 * 60,
    })
    expect(overCapHigher.overageMinutes).toBe(210)
    expect(overCapHigher.overageRateCents).toBe(17_500)
    expect(overCapHigher.overageCents).toBe(61_250)

    // Rollover enabled: 6h unused carries over, giving 30h next month -> 27.5h has 0 overage & 2.5h remaining
    const rolloverMonth1 = computeRetainerPeriod({
      retainerCents: 300_000,
      effectiveRateCents: 12_500,
      retainerRollover: true,
      billableMinutes: 18 * 60,
    })
    expect(rolloverMonth1.remainingMinutes).toBe(360)
    expect(rolloverMonth1.expiredMinutes).toBe(0)

    const rolloverMonth2 = computeRetainerPeriod({
      retainerCents: 300_000,
      effectiveRateCents: 12_500,
      retainerRollover: true,
      priorCarryoverMinutes: rolloverMonth1.remainingMinutes,
      billableMinutes: 27.5 * 60,
    })
    expect(rolloverMonth2.carryoverMinutes).toBe(360)
    expect(rolloverMonth2.availableMinutes).toBe(1800)
    expect(rolloverMonth2.overageMinutes).toBe(0)
    expect(rolloverMonth2.remainingMinutes).toBe(150)

    const makeHoursEntries = (totalMins: number): TimeEntryRecord[] => [
      {
        id: `e-${totalMins}`,
        project_id: 'seeyousunday',
        user_email: 'kasadis@example.com',
        user_name: 'Kasadis',
        started_at: '2026-12-05T10:00:00.000Z',
        ended_at: '2026-12-05T18:00:00.000Z',
        raw_minutes: totalMins,
        billable_minutes: totalMins,
        adjustment_min: 0,
        billable: true,
        status: 'approved',
        source: 'auto',
        source_ref: null,
        note: 'Engineering & architecture work',
        invoice_id: null,
      },
    ]

    const subscriptions: RecurringExpenseTemplate[] = [
      { id: 'codex', description: 'Codex Pro subscription', amountCents: 20_000, active: true },
      { id: 'gemini', description: 'Gemini subscription', amountCents: 20_000, active: true },
    ]

    // Full SeeYouSunday invoice: 27.5h worked (3.5h overage @ $125 = $437.50) + $3,000 retainer + $400 subs
    // Subtotal = $3,837.50 (383750 cents), minus 10% loyalty discount ($383.75) and $50 flat credit = $3,403.75
    const fullDiscounts: BillingDiscount[] = [
      ...rateDiscounts,
      { id: 'pct10', label: 'Year-end 10% credit', kind: 'percent', amount: 10, active: true },
      {
        id: 'flat50',
        label: 'Onboarding credit',
        kind: 'fixed_cents',
        amount: 5_000,
        active: true,
      },
    ]

    const inv = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 20,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'See You Sunday',
      roleTitle: 'Director of Engineering, Security, and Architecture',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: makeHoursEntries(27.5 * 60),
      rates: {},
      baseRateCents: 17_500,
      discounts: fullDiscounts,
      retainer: {
        label: 'Monthly retainer',
        amountCents: 300_000,
        includesHours: true,
        retainerRollover: false,
      },
      recurringExpenses: subscriptions,
      issuerEmail: 'kasadis@example.com',
      issuedBy: 'Kasadis',
      now: '2027-01-01T00:00:00.000Z',
    })

    expect(inv.ok).toBe(true)
    if (!inv.ok) throw new Error('Expected ok SeeYouSunday invoice')
    expect(inv.invoice.role_title).toBe('Director of Engineering, Security, and Architecture')
    expect(inv.invoice.rate_breakdown).toEqual({
      role_title: 'Director of Engineering, Security, and Architecture',
      base_rate_cents: 17_500,
      effective_rate_cents: 12_500,
      rate_discounts: [
        { id: 'nonprofit', label: 'Non-profit discount', amount_cents: 2_500 },
        { id: 'retainer-rate', label: 'Retainer discount', amount_cents: 2_500 },
      ],
    })
    expect(inv.invoice.retainer_summary).toMatchObject({
      included_minutes: 1440,
      used_minutes: 1650,
      remaining_minutes: 0,
      expired_minutes: 0,
      overage_minutes: 210,
      overage_rate_cents: 12_500,
      overage_cents: 43_750,
    })
    expect(inv.invoice.retainer_cents).toBe(300_000)
    expect(inv.invoice.labor_cents).toBe(43_750)
    expect(inv.invoice.expenses_cents).toBe(40_000)
    expect(inv.invoice.subtotal_cents).toBe(383_750)
    expect(inv.invoice.discount_lines).toEqual([
      {
        id: 'pct10',
        label: 'Year-end 10% credit',
        kind: 'percent',
        amount: 10,
        discount_cents: 38_375,
      },
      {
        id: 'flat50',
        label: 'Onboarding credit',
        kind: 'fixed_cents',
        amount: 5_000,
        discount_cents: 5_000,
      },
    ])
    expect(inv.invoice.discount_cents).toBe(43_375)
    expect(inv.invoice.total_cents).toBe(340_375)
    expect(Object.isFrozen(inv.invoice.rate_breakdown)).toBe(true)
    expect(Object.isFrozen(inv.invoice.retainer_summary)).toBe(true)
    expect(Object.isFrozen(inv.invoice.discount_lines)).toBe(true)

    // Waived overage (billOverage: false): overageCents = 0, overage_waived = true, preserves overage_minutes & waived_overage_cents
    const waivedInv = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 21,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'See You Sunday',
      roleTitle: 'Director of Engineering, Security, and Architecture',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: makeHoursEntries(27.5 * 60),
      rates: {},
      baseRateCents: 17_500,
      discounts: rateDiscounts,
      retainer: {
        label: 'Monthly retainer',
        amountCents: 300_000,
        includesHours: true,
        retainerRollover: false,
      },
      billOverage: false,
      recurringExpenses: subscriptions,
      issuerEmail: 'kasadis@example.com',
      issuedBy: 'Kasadis',
      now: '2027-01-01T00:00:00.000Z',
    })
    expect(waivedInv.ok).toBe(true)
    if (!waivedInv.ok) throw new Error('Expected ok waived overage invoice')
    expect(waivedInv.invoice.retainer_summary).toMatchObject({
      overage_minutes: 210,
      overage_rate_cents: 12_500,
      overage_cents: 0,
      overage_waived: true,
      waived_overage_cents: 43_750,
    })
    expect(waivedInv.invoice.labor_cents).toBe(0)
    expect(waivedInv.invoice.retainer_cents).toBe(300_000)
    expect(waivedInv.invoice.expenses_cents).toBe(40_000)
    expect(waivedInv.invoice.subtotal_cents).toBe(340_000) // Retainer + expenses only
    expect(waivedInv.invoice.total_cents).toBe(340_000)
  })

  it('keeps fully discounted $0/hr effective rate at $0 instead of reverting to default (#15)', () => {
    const entry: TimeEntryRecord = {
      id: 'e-free',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      started_at: '2026-12-08T10:00:00.000Z',
      ended_at: '2026-12-08T11:00:00.000Z',
      raw_minutes: 60,
      billable_minutes: 60,
      adjustment_min: 0,
      billable: true,
      status: 'approved',
      source: 'manual',
      source_ref: null,
      note: 'Pro bono hour',
      invoice_id: null,
    }
    const built = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 30,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [entry],
      rates: { default: 100 },
      discounts: [
        { id: 'full', label: '100% rate credit', kind: 'rate_cents', amount: 10_000, active: true },
      ],
      issuerEmail: 'kasadis@example.com',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok')
    expect(built.invoice.rate_breakdown?.effective_rate_cents).toBe(0)
    expect(built.invoice.line_items[0].rate_cents).toBe(0)
    expect(built.invoice.line_items[0].amount_cents).toBe(0)
    expect(built.invoice.labor_cents).toBe(0)
    expect(built.invoice.total_cents).toBe(0)
  })

  it('accrues zero unused allowance or rollover hours for add-on retainers with includesHours=false (#16)', () => {
    const built = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 31,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [],
      rates: { default: 100 },
      retainer: {
        label: 'Advisory add-on',
        amountCents: 100_000,
        includesHours: false,
        retainerRollover: true,
      },
      issuerEmail: 'kasadis@example.com',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok')
    expect(built.invoice.retainer_summary).toMatchObject({
      includes_hours: false,
      rollover: false,
      included_minutes: 0,
      carryover_minutes: 0,
      available_minutes: 0,
      used_minutes: 0,
      remaining_minutes: 0,
      expired_minutes: 0,
      overage_minutes: 0,
    })
    expect(built.invoice.retainer_line?.included_minutes).toBeUndefined()
  })

  it('calculates multi-month retainers and recurring expenses per distinct calendar month (#14)', () => {
    const built = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 32,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-10-01', end: '2026-11-30' },
      entries: [],
      rates: { default: 125 },
      retainer: {
        label: 'Monthly retainer',
        amountCents: 300_000,
        includesHours: true,
        retainerHours: 24,
      },
      recurringExpenses: [
        { id: 'codex', description: 'Codex Pro', amountCents: 20_000, active: true },
      ],
      issuerEmail: 'kasadis@example.com',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok')
    expect(built.invoice.retainer_months).toEqual(['2026-10', '2026-11'])
    expect(built.invoice.retainer_cents).toBe(600_000)
    expect(built.invoice.retainer_summary?.included_minutes).toBe(48 * 60)
    expect(built.invoice.recurring_expense_months).toEqual({ codex: ['2026-10', '2026-11'] })
    expect(built.invoice.expense_lines).toHaveLength(2)
    expect(built.invoice.expense_lines.map((l) => l.billing_month)).toEqual(['2026-10', '2026-11'])
    expect(built.invoice.expenses_cents).toBe(40_000)
    expect(built.invoice.total_cents).toBe(640_000)
  })

  it('requires exact full-email watermark matches so users sharing an email local part never collide (#24)', () => {
    const entry: TimeEntryRecord = {
      id: 'e-alice-b',
      project_id: 'seeyousunday',
      user_email: 'alice@client.test',
      user_name: 'Alice Client',
      started_at: '2026-12-08T10:00:00.000Z',
      ended_at: '2026-12-08T11:00:00.000Z',
      raw_minutes: 60,
      billable_minutes: 60,
      adjustment_min: 0,
      billable: true,
      status: 'approved',
      source: 'manual',
      source_ref: null,
      note: 'Client work',
      invoice_id: null,
    }
    // Watermark for alice@other.test (same local-part "alice") MUST NOT satisfy alice@client.test,
    // and issuer alice@company.test MUST NOT skip collaborator alice@client.test!
    const blocked = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 33,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-07', end: '2026-12-13' },
      entries: [entry],
      rates: { default: 100 },
      issuerEmail: 'alice@company.test',
      watermarks: [
        { id: 'alice', email: 'alice@other.test', synced_at: '2026-12-14T00:00:00.000Z' },
        { id: 'alice', email: 'alice@client.test', synced_at: '2026-12-10T00:00:00.000Z' },
      ],
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok && blocked.error === 'peer_watermark_behind') {
      expect(blocked.peers.map((p) => p.email)).toContain('alice@client.test')
    } else {
      throw new Error('Expected peer_watermark_behind for alice@client.test')
    }
  })

  it('multiplies integer minutes by integer cents before dividing by 60 (22 min @ 10005 cents/hr -> 3669 cents) (#27)', () => {
    const laborEntry: TimeEntryRecord = {
      id: 'e-round',
      project_id: 'seeyousunday',
      user_email: 'kasadis@example.com',
      user_name: 'Kasadis',
      started_at: '2026-12-08T10:00:00.000Z',
      ended_at: '2026-12-08T10:22:00.000Z',
      raw_minutes: 22,
      billable_minutes: 22,
      adjustment_min: 0,
      billable: true,
      status: 'approved',
      source: 'manual',
      source_ref: null,
      note: 'Precision test',
      invoice_id: null,
    }
    const laborInv = buildInvoiceSnapshot({
      hubId: 'KG',
      seq: 34,
      project: { id: 'seeyousunday', name: 'See You Sunday' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [laborEntry],
      rates: { default: 100.05 },
      issuerEmail: 'kasadis@example.com',
    })
    expect(laborInv.ok).toBe(true)
    if (!laborInv.ok) throw new Error('Expected ok')
    expect(laborInv.invoice.line_items[0].amount_cents).toBe(3669)
    expect(laborInv.invoice.labor_cents).toBe(3669)

    // Same exact boundary for billed and waived overage!
    const billedOverage = computeRetainerPeriod({
      retainerCents: 100_000,
      retainerHours: 1,
      overageRateCents: 10_005,
      billableMinutes: 60 + 22,
      billOverage: true,
    })
    expect(billedOverage.overageMinutes).toBe(22)
    expect(billedOverage.overageCents).toBe(3669)

    const waivedOverage = computeRetainerPeriod({
      retainerCents: 100_000,
      retainerHours: 1,
      overageRateCents: 10_005,
      billableMinutes: 60 + 22,
      billOverage: false,
    })
    expect(waivedOverage.overageCents).toBe(0)
    expect(waivedOverage.waivedOverageCents).toBe(3669)
  })

  it('caps sequential invoice discounts at remaining subtotal and persists frozen hub/project metadata (#26, #28)', () => {
    const built = buildInvoiceSnapshot({
      hubId: 'origin-hub-1',
      seq: 35,
      project: { id: 'seeyousunday', name: 'Original Project Name' },
      client: 'Mara Events',
      range: { start: '2026-12-01', end: '2026-12-31' },
      entries: [],
      rates: {},
      retainer: { amountCents: 10_000, includesHours: false },
      discounts: [
        { id: 'fix80', label: 'Flat $80 credit', kind: 'fixed_cents', amount: 8_000, active: true },
        { id: 'pct50', label: '50% credit', kind: 'percent', amount: 50, active: true },
        { id: 'extra', label: 'Overflow credit', kind: 'fixed_cents', amount: 1_000, active: true },
      ],
      issuerEmail: 'kasadis@example.com',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error('Expected ok')
    expect(built.invoice.subtotal_cents).toBe(10_000)
    expect(built.invoice.discount_lines.map((d) => d.discount_cents)).toEqual([8_000, 2_000])
    expect(built.invoice.discount_cents).toBe(10_000)
    expect(built.invoice.total_cents).toBe(0)
    const sumLines = built.invoice.discount_lines.reduce((s, d) => s + d.discount_cents, 0)
    expect(sumLines).toBe(built.invoice.discount_cents)
    expect(built.invoice.subtotal_cents - built.invoice.total_cents).toBe(
      built.invoice.discount_cents,
    )

    // Frozen metadata persists hub_id and project_name (#26)
    const meta = JSON.parse(built.meta_json) as Record<string, unknown>
    expect(meta.hub_id).toBe('origin-hub-1')
    expect(meta.project_name).toBe('Original Project Name')
  })
})

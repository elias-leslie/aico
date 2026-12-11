import { describe, expect, it } from 'vitest'
import {
  type ActivityEvent,
  type AgentTranscript,
  buildInvoiceSnapshot,
  checkPeriodWatermarks,
  effectiveMinutes,
  formatInvoiceNumber,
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
      }, // 16m gap > 5m -> 2 blocks
    ]

    const blocks = sessionizeActivity(events, { idleMin: 5, roundMin: 15 })
    expect(blocks).toHaveLength(4)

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
    expect(nateBlocks).toHaveLength(2)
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

    expect(built.invoice.line_items[0].note).toBe('Checkout sheet wiring')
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
      watermarks: { nate: '2026-12-14T00:00:00.000Z' },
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
})

import { expect, it } from 'vitest'
import { activeBlocks, billingCycle, midnight } from './billing-cycle'
import { compose, recipients } from './mail'

const project = 'site'
const t = Date.parse('2026-12-12T12:00:00Z')
const event = (min: number, kind = 'ws_input', project_id = project) => ({
  at: t + min * 60000,
  kind,
  project_id,
  user_email: 'a',
  id: String(min),
  ref: null,
  session_id: null,
  meta_json: null,
})
it('sums active time once across sessions and rounds once daily, ignoring background signals', () => {
  const blocks = activeBlocks(
    [
      event(0),
      event(0),
      event(3, 'attention'),
      event(4, 'ws_visible'),
      event(8, 'git_commit'),
      event(16),
      event(30),
      event(31, 'chat_send', 'other'),
      event(56),
    ],
    project,
    t + 60 * 60000,
    5,
    15,
  )
  expect(blocks.map((b) => b.raw_minutes)).toEqual([8, 5, 1, 4])
  expect(blocks.reduce((m, b) => m + b.billable_minutes, 0)).toBe(30)
  expect(
    activeBlocks([event(0, 'git_commit'), event(8, 'ws_visible')], project, t + 60 * 60000, 5, 15),
  ).toEqual([])
})
it('keeps the original clock keys around a subsequently attributed switch', () => {
  const before = [event(0), event(2, 'clock_stop', ''), event(4)]
  const original = activeBlocks(before, project, t + 10 * 60000, 5, 15)
  const linked = activeBlocks(
    [...before, event(2), event(4, 'clock_stop', '')],
    project,
    t + 10 * 60000,
    5,
    15,
  )
  expect(linked.map((row) => row.raw_minutes)).toEqual([2, 2, 5])
  expect([linked[0].key, linked[2].key]).toEqual(original.map((row) => row.key))
  expect(linked.reduce((total, row) => total + row.billable_minutes, 0)).toBe(15)
})

it('uses owner midnights across DST and clips a month-end anchor without drifting', () => {
  const plan = {
    first: '2026-01-31',
    openingPaid: 0,
    expenseLimit: 40000,
    priorAuthor: '',
    trackingFrom: t,
    dueDays: 14,
  }
  expect(billingCycle(plan, '2026-03-05')).toMatchObject({
    from: '2026-02-28',
    next: '2026-03-31',
    to: '2026-03-30',
  })
  expect(midnight('2026-03-09') - midnight('2026-03-08')).toBe(23 * 3600000)
})
it('validates each delivery address and encodes the attachment and subject', () => {
  const content = {
    subject: 'Test\r\nBcc: other@example.com',
    message: 'Text',
    pdf: Buffer.from('sample'),
    filename: 'draft.pdf',
  }
  expect(() =>
    compose('from@example.com', 'to@example.com\r\nBcc: x@example.com', content),
  ).toThrow()
  const to = recipients('To@example.com, TO@example.com\nteam@example.org; other@example.org')
  expect(to).toBe('to@example.com, team@example.org, other@example.org')
  expect(() => recipients('to@example.com\r\nBcc: private@example.com')).toThrow()
  const mime = Buffer.from(compose('from@example.com', to, content), 'base64url').toString()
  expect(mime).toContain('To: to@example.com,\r\n team@example.org,\r\n other@example.org')
  expect(mime).not.toContain('Bcc:')
  expect(mime).toContain('application/pdf')
  expect(mime).toContain('c2FtcGxl')
})

it('sends a timeline link as text without a billing attachment', () => {
  const message = 'Review dates\nhttps://app.example.org/review-timeline?id=test'
  const raw = compose('from@example.com', 'to@example.org', { subject: 'Review dates', message })
  const mime = Buffer.from(raw, 'base64url').toString()
  expect(mime).not.toContain('multipart')
  expect(mime).not.toContain('application/pdf')
  expect(Buffer.from(mime.split('\r\n\r\n')[1], 'base64').toString()).toBe(message)
})

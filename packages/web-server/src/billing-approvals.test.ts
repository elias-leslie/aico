import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  APPROVAL_FILE_BYTES,
  MAX_EXPENSE_CENTS,
  readApprovalFile,
  recordApproval,
  spending,
} from './billing-approvals'
import { WebStore } from './db'

const project = 'site'
const dec = '2026-12-12'
const jan = '2027-01-12'
const feb = '2027-02-12'
const rate = 12_500
let store: WebStore
beforeEach(() => {
  store = new WebStore(':memory:', { hostName: 'test' })
})
afterEach(() => store.close())
const save = (from: string, body: Record<string, unknown>) =>
  recordApproval(store, project, from, rate, body, Date.now())
const read = (from: string) => spending(store, project, from, rate)

it('keeps a one-period dollar approval fixed as rates change and expires it on renewal', () => {
  expect(save(dec, { extraCents: 50_000, expenseCents: 80_000 })).toMatchObject({
    scope: 'period',
    extraMinutes: 240,
    extraCents: 50_000,
    expenseCents: 80_000,
  })
  expect(spending(store, project, dec, 15_000)).toMatchObject({
    extraMinutes: 200,
    extraCents: 50_000,
  })
  expect(read(jan)).toEqual({ extraMinutes: 0, expenseCents: 0 })
})

it('uses only the applicable monthly authority, even after same-period overrides and revocation', () => {
  save(dec, { scope: 'monthly', extraCents: 100_000, expenseCents: 60_000, note: 'standing' })
  expect(read('2026-11-12')).toEqual({ extraMinutes: 0, expenseCents: 0 })
  save(dec, { extraCents: 300_000, note: 'sprint' })
  expect(read(dec)).toMatchObject({ extraMinutes: 1440, standingCents: 100_000 })
  expect(read(jan)).toMatchObject({
    from: dec,
    extraMinutes: 480,
    note: 'standing',
    expenseCents: 0,
    scope: 'monthly',
  })
  save(jan, { extraCents: 50_000 })
  expect(read(jan).extraMinutes).toBe(240)
  save(jan, { extraCents: 0 })
  expect(read(jan).extraMinutes).toBe(0)
  expect(read(feb).extraMinutes).toBe(480)
  save(jan, { scope: 'monthly', extraCents: 0 })
  expect(read(feb).extraMinutes).toBe(0)
  expect(read(dec).extraMinutes).toBe(1440)
  expect(spending(store, 'other', dec, rate)).toEqual({ extraMinutes: 0, expenseCents: 0 })
})

it('respects original time approvals and gives them priority over a standing amount', () => {
  store.saveOwnerBilling('spending:site:' + jan, { extraMinutes: 135, expenseCents: 55_000 })
  save(dec, { scope: 'monthly', extraCents: 100_000 })
  expect(read(jan)).toMatchObject({ extraMinutes: 135, expenseCents: 55_000 })
  expect(read(jan).extraCents).toBeUndefined()
  expect(save(jan, { extraMinutes: 15 }).extraMinutes).toBe(15)
  expect(read(feb).extraMinutes).toBe(480)
})

it('stores proof separately, checks project ownership and keeps original proof on edits', () => {
  const name = 'Approval.eml'
  const data = Buffer.from('Subject: Additional hours\r\n\r\nApproved')
  const base64 = data.toString('base64')
  const original = save(dec, { extraCents: 50_000, attachment: { name, base64 } })
  const id = original.attachment!.id
  expect(original.attachment).toEqual({ name, id })
  expect(JSON.stringify(read(dec))).not.toContain(base64)
  expect(readApprovalFile(store, project, id)).toEqual({ name, data })
  expect(() => readApprovalFile(store, 'other', id)).toThrow(/not found/)
  expect(() =>
    recordApproval(store, 'other', dec, rate, { extraCents: 1, attachment: { id } }, 1),
  ).toThrow(/not found/)
  expect(save(dec, { extraCents: 50_000, attachment: { id } }).attachment).toEqual({ id, name })
  save(dec, { extraCents: 0 })
  expect(read(dec).attachment).toBeUndefined()
  expect(readApprovalFile(store, project, id)).toEqual({ name, data })
})

it('rejects invalid amounts and files without replacing a prior approval', () => {
  const before = save(dec, { extraCents: 25_000 })
  for (const bad of [
    { scope: 'forever' },
    { extraCents: -1 },
    { extraCents: 1.5 },
    { extraCents: MAX_EXPENSE_CENTS + 1 },
    { expenseCents: -1 },
    { extraMinutes: 10 },
    { note: 'x'.repeat(2001) },
    { attachment: { name: 'approval.png', base64: '!!' } },
    { attachment: { name: '../proof.pdf', base64: 'eA==' } },
    { attachment: { name: 'proof\r\n.jpg', base64: 'eA==' } },
    { attachment: { name: 'proof.html', base64: 'eA==' } },
    {
      attachment: {
        name: 'proof.pdf',
        base64: Buffer.alloc(APPROVAL_FILE_BYTES + 1).toString('base64'),
      },
    },
  ]) {
    expect(() => save(dec, { extraCents: 0, ...bad })).toThrow()
  }
  expect(read(dec)).toEqual(before)
  expect(store.listOwnerBilling('approval-file')).toHaveLength(0)
})

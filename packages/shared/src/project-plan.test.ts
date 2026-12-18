import { expect, it } from 'vitest'
import { draftId, planData, planItems, planMeta, planRank } from './project-plan'

it('gives an exact source the same Plan id on each hub while keeping unrelated drafts separate', () => {
  const hash = 'a'.repeat(64)
  expect(draftId({ messageId: hash })).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  expect(draftId({ source: 'roadmap:' + hash })).toBe(draftId({ messageId: hash }))
  expect(draftId({})).not.toBe(draftId({}))
})

const legacy = { title: 'Release', target: null, confirmed: false, done: false }
const entry = (id: string, data: unknown) => ({
  id,
  kind: 'milestone',
  heads: [{ version: id, data }],
})

it('round trips a linked item and preserves the original shared fields', () => {
  const data = planData(
    { ...legacy, lane: 'now', rank: -1, phase: 'Launch', messageId: 'one' },
    { ...legacy, blocker: 'Review' },
  )
  expect(planItems([entry('x', data)])[0]).toMatchObject({
    ...legacy,
    lane: 'now',
    phase: 'Launch',
    messageId: 'one',
    data: { blocker: 'Review' },
  })
  expect(planMeta({ ...legacy, status: 'plan:old' }).lane).toBe('next')
})

it('orders by priority independently of dates and permits insertion among tied peers', () => {
  const records = [entry('c', legacy), entry('b', legacy), entry('a', legacy), entry('gone', null)]
  const items = planItems(records)
  const rank = planRank(items, 'next', 1, 'c')
  const changed = planData({ ...items[2], target: '2027-01-01', rank })
  expect(planItems([...records.slice(1), entry('c', changed)]).map((x) => x.id)).toEqual([
    'a',
    'c',
    'b',
  ])
})

it('surfaces a deletion conflict once, ignores coding work and tombstones', () => {
  const item = entry('x', null)
  item.heads.push({ version: 'v2', data: legacy })
  expect(
    planItems([item, entry('y', null), { ...entry('c', legacy), kind: 'work' }]),
  ).toMatchObject([{ id: 'x', conflict: true }])
})

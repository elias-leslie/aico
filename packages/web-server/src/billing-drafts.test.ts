import type { InvoiceSnapshot } from '@aico/time'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  cleanBillingNote,
  draftKey,
  draftNotice,
  editDraft,
  finishDraftNotice,
  type MailReviewer,
} from './billing-drafts'
import { WebStore } from './db'

function fixture() {
  const store = new WebStore(':memory:', { hostName: 'test' })
  onTestFinished(() => store.close())
  const reviewer: MailReviewer = async (input) => ({
    model: 'test',
    result: {
      subject: 'Proposed version',
      message: 'A revised message.\n[Approval link]',
      planning: input.question === 'Estimate the whole backlog' ? 'unclear' : 'scenario',
      basis:
        input.question === 'Estimate the whole backlog'
          ? 'Which pilot flow should we test?'
          : 'Test assumption',
      commitment: (input.draft as { message: string }).message.includes('guarantee'),
      reply: 'Pilot and review.',
      conflict: (input.draft as { message: string }).message.startsWith('Contradiction'),
      warnings: [],
      lowHours: 4,
      highHours: 4,
      futurePeriods: 1,
    },
  })
  return (used: number, approvedCents = 0) => ({
    store,
    reviewer,
    approvedCents,
    kind: 'request' as const,
    revision: String(used),
    link: true,
    cwd: null,
    invoice: {
      project_id: 'pilot',
      project_name: 'Pilot',
      presentation: { cycle: { from: '2026-12-12', to: '2027-01-11' }, deliverables: [] },
      retainer_summary: {
        used_minutes: used * 60,
        included_minutes: 1440,
        available_minutes: 1440,
        amount_cents: 300000,
        remaining_minutes: Math.max(0, 24 - used) * 60,
        overage_minutes: Math.max(0, used - 24) * 60,
        overage_rate_cents: 12500,
      },
    } as unknown as InvoiceSnapshot,
  })
}

it('keeps private shortfalls and statement receipts out of refresh copy', async () => {
  const input = fixture()(20)
  const invoice = input.invoice
  const cycle = {
    ...invoice.presentation!.cycle!,
    refresh: { cents: 300000, minutes: 1440 },
    payments: [{ date: '2026-12-15', cents: 300000, minutes: 1440 }],
    expensePayments: [{ date: '2026-12-15', cents: 40000 }],
    expenseCreditBefore: 10,
  }
  const gift = {
    minutes: 120,
    label: 'Holiday gift',
    value_cents: 25000,
    before_overage_minutes: 83,
  }
  const reviewer = vi.fn(input.reviewer)
  const data = {
    ...input,
    reviewer,
    invoice: {
      ...invoice,
      presentation: { ...invoice.presentation!, cycle },
      retainer_summary: { ...invoice.retainer_summary!, gift },
    },
  }
  await editDraft(data, { action: 'open' })
  expect(JSON.stringify(reviewer.mock.calls[0][0])).not.toMatch(
    /before_overage|Holiday gift|expenseCreditBefore|expensePayments|payments/,
  )
  await editDraft({ ...data, kind: 'invoice' }, { action: 'open' })
  expect(reviewer.mock.calls[1][0]).toMatchObject({ retainer: { gift: { label: gift.label } } })
  expect(JSON.stringify(reviewer.mock.calls[1][0])).not.toContain('before_overage')
})

it('opens and reuses a draft without AI when automatic review is disabled', async () => {
  const input = fixture()(20)
  const reviewer = vi.fn(input.reviewer)
  const disabled = { ...input, reviewer, automaticReview: false }
  const draft = await editDraft(disabled, { action: 'open' })
  expect(draft.reviewed).toBe(false)
  expect(await editDraft(disabled, { action: 'open' })).toEqual(draft)
  expect(reviewer).not.toHaveBeenCalled()
  expect((await editDraft(disabled, { action: 'review', draft })).reviewed).toBe(true)
  expect(reviewer).toHaveBeenCalledTimes(1)
})

it('shares the review when two tabs open the same draft', async () => {
  const input = fixture()(20)
  const reviewer = vi.fn(input.reviewer)
  const open = () => editDraft({ ...input, reviewer }, { action: 'open' })
  const [first, second] = await Promise.all([open(), open()])
  expect(first.reviewed).toBe(true)
  expect(second).toEqual(first)
  expect(reviewer).toHaveBeenCalledTimes(1)
})

it('refreshes untouched hours and retains owner text without carrying the old review forward', async () => {
  const at = fixture()
  const draft = await editDraft(at(20), { action: 'open' })
  expect(draft.message).toContain('20h of the 24h')
  const fresh = await editDraft(at(22), { action: 'open' })
  expect(fresh.message).toContain('22h of the 24h')
  expect(fresh.reviewed).toBe(true)
  await editDraft(at(22), {
    action: 'save',
    draft: { ...fresh, message: 'Contradiction\n[Approval link]' },
  })
  const updated = await editDraft(at(23), { action: 'open' })
  expect(updated.message).toContain('Contradiction')
  expect(updated.reviewed).toBe(false)
  const check = await editDraft(at(23), { action: 'review', draft: updated })
  expect(check.reviewed).toBe(false)
  expect(check.warnings.length).toBeGreaterThan(0)
})

it('keeps estimates and follow-ups private and counts prior overage toward the total cap', async () => {
  const input = fixture()(28, 50000)
  const draft = await editDraft(input, { action: 'open' })
  const chat = await editDraft(input, {
    action: 'discuss',
    question: 'What if we do this now?',
    draft,
  })
  expect(chat.message).toBe(draft.message)
  expect(chat.subject).toBe(draft.subject)
  expect(chat.conversation[1].text).toContain('Total period limit needed: $1,000.00')
  const next = await editDraft(input, {
    action: 'discuss',
    question: 'And later?',
    draft: { ...chat, note: 'Private detail' },
  })
  expect(next.reviewed).toBe(false)
  const refined = await editDraft(input, { action: 'refine', draft: next })
  expect(refined.message).toContain('A revised message.')
  expect(refined.reviewed).toBe(true)
  expect(refined.conversation).toEqual(next.conversation)
})

it('asks for missing scope even if a reviewer supplied numbers and refuses to sign off a fixed quote', async () => {
  const input = fixture()(20)
  const draft = await editDraft(input, { action: 'open' })
  const discussion = await editDraft(input, {
    action: 'discuss',
    estimate: true,
    question: 'Estimate the whole backlog',
    draft,
  })
  expect(discussion.conversation[1].text).toBe('Which pilot flow should we test?')
  expect(discussion.message).toBe(draft.message)
  const checked = await editDraft(input, {
    action: 'review',
    draft: { ...discussion, message: 'I guarantee the whole project for $500.\n[Approval link]' },
  })
  expect(checked.reviewed).toBe(false)
  expect(checked.warnings.join(' ')).toContain('fixed price')
})

it('uses open project dates to ask a client without disclosing internal readiness notes', async () => {
  const input = fixture()(12)
  const marker = { title: 'Pilot', target: '2027-02-02', confirmed: false }
  for (const [id, projectId, done] of [
    ['a', 'pilot', false],
    ['b', 'pilot', true],
    ['c', 'other', false],
  ]) {
    input.store.saveOwnerBilling('project-milestone:' + id, {
      projectId,
      milestone: {
        ...marker,
        id,
        done,
        scope: 'Private assumptions',
        waitingOn: 'Unconfirmed partners',
        review: { why: 'Internal assessment' },
      },
    })
  }
  const draft = await editDraft(input, { action: 'open' })
  const reviewer: MailReviewer = async (data, cwd) => {
    expect(data.askAboutDates).toBe(true)
    expect(data.dates).toEqual([marker])
    expect(JSON.stringify(data)).not.toMatch(
      /Internal assessment|Private assumptions|Unconfirmed partners/,
    )
    return input.reviewer(data, cwd)
  }
  await editDraft({ ...input, reviewer }, { action: 'refine', draft, askAboutDates: true })
})

const ask = vi.hoisted(() => vi.fn())
vi.mock('@aico/agent', async (original) => ({
  ...(await original<typeof import('@aico/agent')>()),
  ask,
}))
vi.mock('./billing-prompt', () => ({ billingPrompt: (slug: string) => slug }))

it('returns a proposed note without accepting changed amounts or a blank rewrite', async () => {
  for (const note of ['Change to 80 hours.', 'Review the next 8 hours.']) {
    ask.mockResolvedValueOnce({ outcome: { kind: 'done', model: 'editor', data: { note } } })
  }
  await expect(cleanBillingNote('review next 8 hours', '/tmp')).resolves.toEqual({
    note: 'Review the next 8 hours.',
  })
  expect(ask.mock.calls[0][0].question).toContain('billing-note-cleanup')
  expect(ask).toHaveBeenCalledTimes(2)
})

it('links one time notice directly to the affected billing period and closes it independently of draft edits', async () => {
  const { invoice, store } = fixture()(6)
  const asks = { create: vi.fn(async () => 'review-1'), close: vi.fn(async () => {}) }
  const notify = () => draftNotice(store, asks, 'billing.example.com', invoice, 'review', true)
  await notify()
  await notify()
  expect(asks.create).toHaveBeenCalledTimes(1)
  expect(asks.create).toHaveBeenCalledWith(
    expect.objectContaining({
      open: 'https://billing.example.com/projects?id=pilot&tab=time&billingFrom=2026-12-12#billing-review',
    }),
  )
  await finishDraftNotice(store, asks, draftKey('pilot', '2026-12-12', 'review'), 'done')
  expect(asks.close).toHaveBeenCalledWith('review-1', 'done')
})

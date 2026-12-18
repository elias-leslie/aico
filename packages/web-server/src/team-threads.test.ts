import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { recordData, signedRecord } from './project-record-format'
import { threadState, writeThread } from './team-threads'

const root = {
  id: 'a'.repeat(64),
  text: 'Are the times correct?',
  author: 'nate',
  name: 'Nate',
  at: 1,
  attachments: [],
}
const work = { planId: randomUUID(), planVersion: 'c'.repeat(64) }
const data = { title: 'Visit', target: null, confirmed: true, done: false }

function setup(source: { agent?: string; agentRequest?: boolean } = {}) {
  const { privateKey } = generateKeyPairSync('ed25519')
  const records: ReturnType<typeof signedRecord>[] = []
  const reply = {
    ...root,
    id: 'b'.repeat(64),
    name: 'Alex',
    author: 'alex',
    at: 3,
    text: 'Checking.',
  }
  const ctx: Parameters<typeof writeThread>[0] = {
    team: {
      id: 'site',
      roomId: 'room',
      scope: 'site',
      me: 'alex',
      canSend: true,
      names: new Map([
        ['nate', 'Nate'],
        ['alex', 'Alex'],
      ]),
    },
    store: { teamThreadEvents: () => records, teamFilePost: () => undefined },
    respondents: new Set(['nate', 'alex']),
    personal: false,
    canAskAgent: true,
    plans: [
      {
        id: work.planId,
        version: work.planVersion,
        ...data,
        data,
        lane: 'now',
        rank: 0,
        phase: '',
        conflict: false,
      },
    ],
    message: (id) =>
      id === root.id ? { ...root, ...source } : id === reply.id ? reply : undefined,
    origin: () => ({ local: true }),
  }
  const writer = {
    send: vi.fn(() => reply.id),
    save: (id: string, body: string) => {
      records.push(
        signedRecord(
          {
            schema: 'aico.project.v1',
            project: 'site',
            repo: 1,
            kind: 'comment',
            id,
            author: ctx.team.me,
            device: 'peer',
            at: 2 + records.length,
            parents: [],
            data: recordData('comment', { source: 'team-thread', title: 'Team discussion', body }),
          },
          privateKey,
        ),
      )
    },
  }
  const read = () => threadState(ctx).snapshot.threads[0]
  const write = (action: string, fields: Record<string, unknown>) =>
    writeThread(
      ctx,
      {
        id: randomUUID(),
        roomId: 'room',
        action,
        ...(action !== 'start' && { threadId: root.id, version: read().version }),
        ...fields,
      },
      writer,
    )
  // Alex starts a thread on Nate's existing message, links the plan and replies.
  write('start', { messageId: root.id, ...work, requested: ['nate'] })
  write('reply', { text: reply.text })
  return { ctx, read, write, writer, records }
}

it('keeps the original signed message, replies, requests and plan links across edits and retries', () => {
  const { ctx, read, write, writer, records } = setup()
  expect(read().canEdit).toBeFalsy()
  expect(() => write('edit', { title: 'Other' })).toThrow(/author/)
  ctx.team.me = 'nate'
  const before = read()
  expect(before.canEdit).toBe(true)
  const change = {
    id: randomUUID(),
    version: before.version,
    title: 'Largo',
    text: 'Check Sunday hours.',
  }
  write('edit', change)
  write('edit', change)
  expect(() => write('edit', { ...change, id: randomUUID() })).toThrow(/changed/)
  expect(() => write('edit', { title: 'Largo' })).toThrow(/Change the title/)
  write('edit', { text: 'Confirm Sunday hours.' })
  expect(threadState(ctx).personal('Site')[0].title).toBe('Largo')
  write('edit', { title: '' })
  const after = read()
  expect(after).toMatchObject({
    id: root.id,
    root: before.root,
    replies: before.replies,
    planIds: [work.planId],
    requested: ['nate'],
  })
  expect(after.version).not.toBe(before.version)
  expect(after.revisions).toMatchObject([
    { title: 'Largo', text: 'Check Sunday hours.' },
    { title: 'Largo', text: 'Confirm Sunday hours.' },
    { title: undefined, text: 'Confirm Sunday hours.' },
  ])
  expect(writer.send).toHaveBeenCalledTimes(1)
  expect(records).toHaveLength(5)
  records.reverse()
  ctx.team.me = 'alex'
  expect(read().revisions).toEqual(after.revisions)
})

it('rejects spoofed edits on replay, agent sessions, hidden actions and private text', () => {
  const { ctx, read, write, writer } = setup()
  const before = read()
  writer.save(
    randomUUID(),
    JSON.stringify({
      action: 'edit',
      threadId: root.id,
      seq: 2,
      base: before.version,
      intent: before.version,
      text: 'Rewrite',
      author: 'nate',
    }),
  )
  expect(read()).toEqual(before)
  ctx.team.me = 'nate'
  for (const fields of [
    { session: 'abcd1234' },
    { requested: [] },
    { title: 'Line\nbreak' },
    { text: '/home/private/path' },
    { text: '   ' },
    { text: '[#other]\nChange' },
  ])
    expect(() => write('edit', { text: 'Replace', ...fields })).toThrow()
  ctx.team.canSend = false
  expect(() => write('edit', { text: 'Write' })).toThrow()
  ctx.team.canSend = true
  write('settle', { outcome: 'noted' })
  expect(read().canEdit).toBeFalsy()
  expect(() => write('edit', { text: 'Closed' })).toThrow()
})

it.each([{ agent: 'Codex' }, { agentRequest: true }])(
  'never revises existing agent messages or instructions (%o)',
  (source) => {
    const { ctx, read, write } = setup(source)
    ctx.team.me = 'nate'
    expect(read().canEdit).toBeFalsy()
    expect(() => write('edit', { text: 'New instructions' })).toThrow()
  },
)

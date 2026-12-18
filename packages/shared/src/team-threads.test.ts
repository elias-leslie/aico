import { expect, it } from 'vitest'
import {
  normalizeReferenceUrl,
  type TeamThread,
  type ThreadSnapshot,
  threadList,
} from './team-threads'

it('uses one search and priority order for open requests, discussions and settled decisions', () => {
  const discussion: TeamThread = {
    id: 'open',
    version: 'v1',
    root: { id: 'msg', name: 'Alex', author: 'alex', at: 2, text: 'A question' },
    replies: [],
    requested: [],
    references: [],
    planIds: [],
    updatedAt: 2,
  }
  const snapshot: ThreadSnapshot = {
    roomId: 'room',
    project: 'site',
    canSend: true,
    canAskAgent: false,
    me: 'sam',
    members: [],
    untrusted: true,
    threads: [
      {
        ...discussion,
        id: 'closed',
        updatedAt: 10,
        settled: { outcome: 'answered', summary: 'Confirmed', at: 10, by: 'sam' },
      },
      discussion,
      { ...discussion, id: 'mine', requested: ['sam'], planIds: ['one'], updatedAt: 1 },
    ],
    plans: [
      {
        id: 'one',
        title: 'Launch event',
        target: null,
        done: false,
        lane: 'now',
        version: 'v1',
        references: [],
      },
    ],
  }
  expect(threadList(snapshot).map((t) => t.id)).toEqual(['mine', 'open', 'closed'])
  expect(threadList(snapshot, '  LAUNCH ').map((t) => t.id)).toEqual(['mine'])
  expect(threadList(snapshot, 'confirmed').map((t) => t.id)).toEqual(['closed'])
  expect(snapshot.threads[0].id).toBe('closed')
  discussion.revisions = [{ id: 'edit', title: 'Largo', text: 'Check Sunday hours', at: 15 }]
  expect(threadList(snapshot, 'largo')).toEqual([discussion])
  expect(threadList(snapshot, 'sunday')).toEqual([discussion])
  expect(threadList(snapshot, 'question')).toContain(discussion)
})

it('resolves public links, canonical Drive wire links and accessible project design revisions only', () => {
  const design = {
    id: 'abcdef123456',
    host: 'peer',
    title: 'Map',
    updatedAt: '2026-12-17T01:00:00Z',
  }
  const parse = (value: string) => normalizeReferenceUrl(value, 'site', [design])
  const view = 'https://aico.example.org/api/mockups/abcdef123456/view'
  const doc = 'https://docs.google.com/document/d/ExampleDocument/edit'
  expect(parse(`${view}?project=site&host=peer`)).toEqual({ kind: 'design', ...design })
  expect(
    parse('https://example.org/workbench?tab=designs&design=abcdef123456&project=site'),
  ).toEqual({ kind: 'design', ...design })
  expect(parse(`${doc}?usp=sharing`)).toEqual({
    kind: 'link',
    url: doc.replace('Example', '%45xample'),
  })
  expect(parse('  https://example.org/guide#L1-L2 ')).toEqual({
    kind: 'link',
    url: 'https://example.org/guide#L1-L2',
  })
  for (const raw of [
    `${view}?project=other`,
    `${view}?project=site&host=wrong`,
    `${doc}?resourcekey=private`,
    'http://example.org',
    'https://example.org/?unknown=value',
    'https://user@example.org/doc',
    'file:///tmp/file',
    'javascript:alert(1)',
  ])
    expect(parse(raw)).toBeUndefined()
})

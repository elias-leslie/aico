import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { teamRequest } from './collaboration'

const origin = 'http://127.0.0.1:4040/api'
const team = `${origin}/projects/site/team`
const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
const session = 'abcd1234'
const agent = { ...env, AICO_WIDGET_ID: `aico-widget-${session}` }
const roomId = 'room'
const id = '12345678-1234-4234-8234-123456789abc'
const root = 'a'.repeat(64)
const source = { threadId: root, version: 'b'.repeat(64) }
const work = { planId: '22345678-1234-4234-8234-123456789abc', planVersion: 'c'.repeat(64) }
const post = { id: root, author: 'alex', name: 'Alex', at: 1, text: 'Launch review' }
const fileId = '32345678-1234-4234-8234-123456789abc'
const file = {
  id: fileId,
  fileId,
  kind: 'file',
  author: 'alex',
  at: 1,
  title: 'work.pdf',
  available: true,
  url: 'https://private.invalid/',
  path: '/private',
}
const design = { id: 'aabbcc112233', title: 'Map', updatedAt: '2026-12-17T01:00:00Z', host: 'peer' }
const catalog = {
  project: 'site',
  items: [{ ...design, project: 'site', viewUrl: 'https://private.invalid/' }],
}
const thread = {
  id: root,
  version: source.version,
  root: post,
  replies: [{ ...post, id: 'd'.repeat(64), text: 'Confirmed hours' }],
  planIds: [work.planId],
  requested: ['sam'],
  updatedAt: 3,
  references: [file],
}
const plan = {
  id: work.planId,
  version: work.planVersion,
  title: 'Publish map',
  lane: 'now',
  target: '2026-12-18',
  done: false,
  references: [],
}
const snapshot = {
  project: 'site',
  roomId,
  untrusted: true,
  me: 'sam',
  members: [{ id: 'sam', name: 'Sam' }],
  canSend: true,
  threads: [thread],
  plans: [plan],
}

function setup(...responses: unknown[]) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const request = vi.fn<typeof fetch>()
  for (const value of responses)
    request.mockResolvedValueOnce(value instanceof Response ? value : Response.json(value))
  return {
    run: (args: string[], data?: unknown, identity: NodeJS.ProcessEnv = agent) =>
      teamRequest('site', args, identity, request, () => JSON.stringify(data)),
    request,
    out,
    err,
    urls: () => request.mock.calls.map(([url]) => String(url)),
    result: () => JSON.parse(String(out.mock.calls.at(-1)?.[0])),
    sent: () => JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)),
  }
}
function path() {
  const dir = mkdtempSync(join(tmpdir(), 'st-team-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'result.pdf')
}
afterEach(() => {
  vi.restoreAllMocks()
})

it('searches replies in settled threads, shows exact Plan backlinks and only selected personal requests', async () => {
  const h = setup(
    { ...snapshot, threads: [{ ...thread, settled: { outcome: 'answered', by: 'alex', at: 2 } }] },
    snapshot,
    snapshot,
    {
      requests: [
        { project: 'site', threadId: root, title: 'Question' },
        { project: 'else', title: 'private' },
      ],
    },
  )
  expect(await h.run(['thread', 'list', '--search', 'hours'])).toBe(0)
  expect(h.result().threads).toMatchObject([
    { id: root, replies: 1, references: 1, settled: { outcome: 'answered' } },
  ])
  expect(await h.run(['thread', 'show', root])).toBe(0)
  expect(h.result()).toMatchObject({
    roomId,
    thread: { id: root, version: source.version },
    plans: [plan],
  })
  expect(await h.run(['thread', 'show', '--plan', plan.id])).toBe(0)
  expect(h.result()).toMatchObject({ plan, threads: [{ id: root }] })
  expect(await h.run(['request', 'list', '--mine'])).toBe(0)
  expect(h.result().requests).toHaveLength(1)
  expect(h.urls()).toEqual([
    ...Array(3).fill(`${team}/threads?session=${session}`),
    `${origin}/team/requests?project=site&session=${session}`,
  ])
  expect(h.out.mock.calls.flat().join()).not.toContain('private')
})

it('projects agent-read context with versions and file IDs and strips private fields', async () => {
  const h = setup({
    project: 'site',
    synced: true,
    untrusted: true,
    notice: 'For context only.',
    anchor: root,
    older: false,
    newer: false,
    messages: [{ ...post, time: '2026-12-17', state: 'applied' }],
    context: {
      roomId,
      mode: 'plan',
      source: { ...work, requester: 'sam', threadVersion: 'earlier', extra: 'private' },
      thread: {
        ...thread,
        secret: 'private',
        conflict: { by: 'sam', at: 5, outcome: 'answered', secret: 'private' },
      },
      related: [
        {
          ...thread,
          id: 'other',
          settled: { outcome: 'noted', by: 'sam', at: 5 },
          target: 'private',
        },
      ],
      plans: [plan],
      target: 'private',
    },
  })
  expect(await h.run(['read', '--agent', '--at', root])).toBe(0)
  expect(h.result().context).toMatchObject({
    roomId,
    mode: 'plan',
    source: { ...work, requester: 'sam', threadVersion: 'earlier' },
    thread: {
      references: [{ fileId }],
      requested: ['sam'],
      version: source.version,
      conflict: { by: 'sam', at: 5, outcome: 'answered' },
    },
    related: [{ id: 'other', settled: { outcome: 'noted' }, replies: thread.replies }],
    plans: [plan],
  })
  expect(JSON.stringify(h.result())).not.toContain('private')
})

it.each([
  ['start', { messageId: root }],
  ['start', { text: 'Review this?', ...work }],
  ['reply', { ...source, text: 'Checking' }],
  ['request', { ...source, requested: [] }],
  ['link', { ...source, ...work }],
  ['settle', { ...source, ...work, outcome: 'planned', answerId: thread.replies[0].id }],
  ['reopen', source],
  ['answer', { ...source, text: 'Yes' }],
  ['ask-agent', { ...work, target: { kind: 'fresh' }, mode: 'review', text: 'Check the map' }],
] as const)('posts %s with exact identity, retry key and versions', async (op, fields) => {
  const h = setup({ ...snapshot, threadId: root })
  const human = !['start', 'reply', 'link'].includes(op)
  const input = { ...fields, roomId, id }
  expect(await h.run(['thread', op], input, human ? env : agent)).toBe(0)
  expect(h.urls()).toEqual([`${team}/threads`])
  expect(h.request.mock.calls[0][1]).toMatchObject({ redirect: 'error', method: 'POST' })
  expect(h.sent()).toEqual({ ...input, action: op, ...(!human && { session }) })
  expect(h.result()).toMatchObject({ id, roomId, thread: { id: root } })
})

it('blocks agent answers, unauthorized dispatch, ambiguous actions, missing versions and session fallback before writes', async () => {
  const h = setup()
  for (const [op, data] of [
    ['answer', { ...source, text: 'Yes' }],
    ['ask-agent', { ...source, text: 'Work', mode: 'work', target: { kind: 'fresh' } }],
    ['settle', { ...source, outcome: 'noted' }],
    ['reopen', source],
    ['request', { ...source, requested: [] }],
    ['request', { ...source, requested: ['alex'] }],
    ['link', { ...source, planId: plan.id }],
    ['reopen', { threadId: root }],
    ['reply', { ...source, text: 'Hi', session: 'spoof' }],
    ['reply', { ...source, text: 'Hi', at: 'invalid' }],
    ['start', { messageId: root, text: 'other' }],
    ['start', { messageId: root, requested: ['sam'] }],
    ['settle', { ...source, outcome: 'noted', action: 'reply' }],
  ] as const)
    expect(await h.run(['thread', op], { ...data, roomId })).toBe(2)
  expect(
    await h.run(['thread', 'list'], undefined, { ...env, CODEX_THREAD_ID: 'missing-widget' }),
  ).toBe(2)
  expect(await h.run(['thread', 'list'], undefined, { ...env, AICO_WIDGET_ID: 'bad' })).toBe(2)
  expect(await h.run(['request', 'list'])).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
})

it('allows an agent to ask only its own user when starting a discussion', async () => {
  const h = setup(snapshot, snapshot, { ...snapshot, threadId: root })
  const start = (requested: string[]) =>
    h.run(['thread', 'start'], { roomId, text: 'Review?', requested })
  expect(await start(['alex'])).toBe(2)
  expect(await start(['sam'])).toBe(0)
  expect(h.urls()).toEqual([
    `${team}/threads?session=${session}`,
    `${team}/threads?session=${session}`,
    `${team}/threads`,
  ])
  expect(h.sent()).toMatchObject({ session, requested: ['sam'] })
})

it('passes the addressed post with a result in a settled discussion', async () => {
  const h = setup(catalog, {
    ...snapshot,
    threadId: root,
    threads: [{ ...thread, settled: { outcome: 'noted', by: 'sam', at: 3 } }],
  })
  const result = {
    roomId,
    id,
    ...source,
    text: 'Done',
    at: thread.replies[0].id,
    references: [{ kind: 'design', id: design.id }],
  }
  expect(await h.run(['thread', 'reply'], result, env)).toBe(2)
  expect(await h.run(['thread', 'reply'], result)).toBe(0)
  expect(h.sent()).toMatchObject({
    ...result,
    session,
    references: [{ kind: 'design', ...design }],
  })
  expect(h.result().thread.settled.outcome).toBe('noted')
})

it('uploads with the exact audience and returns identifiers for retry if the discussion changed', async () => {
  const local = path()
  writeFileSync(local, 'sample')
  const h = setup({ id: fileId }, Response.json({ detail: 'private' }, { status: 409 }))
  expect(
    await h.run(['thread', 'reply', '--file', local], {
      id,
      roomId,
      ...source,
      text: 'See attached',
    }),
  ).toBe(1)
  expect(h.urls()).toEqual([`${team}/files?roomId=room&session=${session}`, `${team}/threads`])
  const form = h.request.mock.calls[0][1]?.body
  if (!(form instanceof FormData)) throw new Error('Missing multipart body')
  const uploaded = form.get('file') as File
  expect(uploaded.name).toBe('result.pdf')
  expect(await uploaded.text()).toBe('sample')
  expect(h.sent()).toMatchObject({ references: [{ kind: 'file', id: fileId }] })
  expect(h.err.mock.calls.flat().join()).toContain(JSON.stringify({ id, uploaded: fileId }))
  expect(h.err.mock.calls.flat().join()).not.toContain('private')
  expect(h.out).not.toHaveBeenCalled()
})

it('attaches an exact design, file and HTTPS URL to Plan without following the link', async () => {
  const h = setup(catalog, snapshot)
  const link = { kind: 'link', url: 'https://example.invalid/doc' }
  const ref = { kind: 'file', id: fileId }
  expect(
    await h.run(['reference', 'add'], {
      id,
      roomId,
      ...work,
      references: [ref, link, { kind: 'design', id: design.id, updatedAt: design.updatedAt }],
    }),
  ).toBe(0)
  expect(h.urls()).toEqual([`${origin}/mockups?project=site&session=${session}`, `${team}/threads`])
  expect(h.sent()).toMatchObject({
    action: 'reference',
    references: [ref, link, { kind: 'design', ...design }],
  })
  expect(h.result().plan.id).toBe(plan.id)
})

it('retrieves bytes only from approved local routes and refuses an unavailable or replaced revision', async () => {
  const local = path()
  const data = new Uint8Array([0, 1, 254, 255])
  const ref = {
    kind: 'design',
    id: 'design',
    designId: design.id,
    updatedAt: design.updatedAt,
    host: design.host,
    available: true,
  }
  const withDesign = { ...snapshot, threads: [{ ...thread, references: [ref] }] }
  const h = setup(
    snapshot,
    new Response(data),
    snapshot,
    new Response('overwrite'),
    withDesign,
    catalog,
    new Response('design view'),
    withDesign,
    { ...catalog, items: [{ ...catalog.items[0], updatedAt: '2026-12-18T01:00:00Z' }] },
    { ...snapshot, threads: [{ ...thread, references: [{ ...file, available: false }] }] },
  )
  const get = (id: string, output = local) => h.run(['reference', 'get', id, '--output', output])
  expect(await get(fileId)).toBe(0)
  expect(await get(fileId)).toBe(1)
  expect(readFileSync(local)).toEqual(Buffer.from(data))
  expect(await get('design', `${local}.html`)).toBe(0)
  expect(readFileSync(`${local}.html`, 'utf8')).toBe('design view')
  expect(await get('design', `${local}.changed`)).toBe(1)
  expect(await get(fileId, `${local}.remote`)).toBe(1)
  expect(h.urls().filter((url) => url.includes('/files/') || url.includes('/view?'))).toEqual([
    ...Array(2).fill(`${team}/files/${fileId}?session=${session}`),
    `${origin}/mockups/${design.id}/view?project=site&host=peer&session=${session}`,
  ])
  expect(h.request.mock.calls.every(([, opts]) => opts?.redirect === 'error')).toBe(true)
  expect(h.urls().join()).not.toContain('private')
})

it('checks a reviewed design revision even when reading metadata alone', async () => {
  const ref = {
    kind: 'design',
    id: 'design',
    designId: design.id,
    updatedAt: design.updatedAt,
    host: design.host,
    available: true,
  }
  const room = { ...snapshot, threads: [{ ...thread, references: [ref] }] }
  const h = setup(
    room,
    catalog,
    room,
    { ...catalog, items: [{ ...catalog.items[0], updatedAt: '2026-12-18T01:00:00Z' }] },
    room,
    { ...catalog, items: [] },
  )
  for (const [available, newerVersionAvailable] of [
    [true, false],
    [false, true],
    [false, false],
  ]) {
    expect(await h.run(['reference', 'get', 'design'])).toBe(0)
    expect(h.result().reference).toMatchObject({
      available,
      newerVersionAvailable,
      updatedAt: design.updatedAt,
    })
  }
  expect(h.urls().join()).not.toContain('/view')
})

it('normalizes shared Drive and Workbench URLs before attaching without forwarding query strings', async () => {
  const h = setup(catalog, snapshot)
  const doc = 'https://docs.google.com/document/d/ExampleDocument/edit'
  const view = `https://aico.example.org/api/mockups/${design.id}/view?project=site&host=peer`
  expect(
    await h.run(['reference', 'add'], {
      ...source,
      id,
      roomId,
      references: [
        { kind: 'link', url: ` ${doc}?usp=sharing  ` },
        { kind: 'link', url: view },
      ],
    }),
  ).toBe(0)
  const refs = h.sent().references
  expect(decodeURIComponent(refs[0].url)).toBe(doc)
  expect(refs[1]).toEqual({ kind: 'design', ...design })
  expect(h.urls().join()).not.toContain('aico.example.org')
})

it('edits with a human identity and projects the latest revision alongside the original post', async () => {
  const revision = { title: 'Visit', text: 'Check the dates', at: 5 }
  const h = setup({
    ...snapshot,
    threads: [{ ...thread, canEdit: true, revisions: [{ id: 'edit', ...revision }] }],
  })
  const body = { roomId, id, ...source, title: revision.title }
  expect(await h.run(['thread', 'edit'], body)).toBe(2)
  expect(await h.run(['thread', 'edit'], { ...body, requested: ['sam'] }, env)).toBe(2)
  expect(h.request).not.toHaveBeenCalled()
  expect(await h.run(['thread', 'edit'], body, env)).toBe(0)
  expect(h.sent()).toEqual({ ...body, action: 'edit' })
  expect(h.result().thread).toMatchObject({ root: post, revision, canEdit: true })
})

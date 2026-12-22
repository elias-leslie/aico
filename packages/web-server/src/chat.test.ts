// The real web routes on a faux provider: no model, token or gateway is contacted.
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatSessions, openAgentDb, type RoleRules, Transcript } from '@aico/agent'
import { putOriginal } from '@aico/notes/blobs'
import { NotesStore } from '@aico/notes/db'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApi } from './api'
import type { Ask, Asks } from './asks'
import { chatStarter, setChatActivityHook } from './chat'
import { readChatAttachments } from './chat-attachments'
import { WebStore } from './db'
import { createWebServer } from './server'
import { SessionControl } from './session-control'
import { Shows } from './shows'
import { TerminalHub } from './terminal'
import { FakeTether } from './testing'
import { UserDirectory } from './users'

const first = fauxProvider({ provider: 'openai', api: 'faux-chat', models: [{ id: 'first' }] })
const models = createModels()
models.setProvider(first.provider)
const rules: RoleRules = {
  role: 'implementation',
  chain: [{ id: 'codex/first', piProvider: 'openai', piModel: 'first', effort: null }],
  level: 'lean',
  tools: ['bash', 'read', 'write'],
  guardHook: null,
  egress: 'host',
  hosts: null,
  contain: null,
}
let folder: string
let base: string
let chats: ChatSessions
let sessionControl: SessionControl
let email: string
let tether: FakeTether
let store: WebStore
let server: ReturnType<typeof createWebServer>
let db: ReturnType<typeof openAgentDb>
let asksStalled = false
let answered: { id: string; reply: { files?: string[] } }[]
let questions: Ask[]
let pushes: unknown[]
let captures: {
  store: NotesStore
  blobsDir: string
  limits: { maxBytes: number; maxFiles: number }
}
let attachmentFailure = false
async function attachment() {
  const bytes = Buffer.from('The attachment reached the model.')
  const hash = await putOriginal(captures.blobsDir, bytes)
  return captures.store.insertCapture({
    clientId: 'chat-test-file',
    name: 'sync-log.txt',
    kind: 'text',
    mime: 'text/plain',
    size: bytes.length,
    hash,
  }).capture.id
}
const question = (session: string): Ask => ({
  id: '0123456789ab',
  session,
  requester: null,
  question: 'Keep the first copy?',
  options: ['Keep it', 'Replace it'],
  recommended: 0,
  body: null,
  command: null,
  share: null,
  wantsFiles: null,
  files: [],
  blocking: false,
  state: 'open',
  answer: null,
  note: null,
  delivery: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  answeredAt: null,
})
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  return {
    status: res.status,
    body: (await res.json()) as ReturnType<ChatSessions['get']> & {
      items: { id: string; asks: unknown[] }[]
      questions: { recommended: number }[]
    },
  }
}
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'aico-chat-routes-'))
  db = openAgentDb(':memory:')
  pushes = []
  questions = []
  answered = []
  asksStalled = false
  attachmentFailure = false
  captures = {
    store: new NotesStore(':memory:', { hostName: 'test' }),
    blobsDir: join(folder, 'blobs'),
    limits: { maxBytes: 10000, maxFiles: 5 },
  }
  chats = new ChatSessions(db, {
    dataDir: folder,
    push: async (report) => {
      pushes.push(report)
    },
    rules: () => rules,
    models,
    contextFiles: [],
    attachments: async (ids) => {
      if (attachmentFailure) throw new Error('The photo is still being prepared.')
      return readChatAttachments(ids, captures)
    },
  })
  tether = new FakeTether()
  store = new WebStore(':memory:')
  const asks = {
    list: async () => (asksStalled ? new Promise<Ask[]>(() => {}) : questions),
    snapshot: () => ({ asks: questions, state: asksStalled ? 'stale' : 'ready' }),
    answer: async (
      id: string,
      reply: { option?: number; text?: string; note?: string; files?: string[] },
    ) => {
      answered.push({ id, reply })
      if (reply.text && (reply.text.length > 100 || /[\r\n]/.test(reply.text)))
        throw new Error('Tether requires one-line answer text of at most 100 characters')
      if (reply.note && reply.note.length > 1000) throw new Error('Tether note is too long')
      const ask = questions.find((q) => q.id === id) as Ask
      ask.answer =
        reply.option !== undefined ? (ask.options[reply.option] ?? null) : (reply.text ?? null)
      ask.state = 'answered'
      ask.files = (reply.files ?? []).map((file) => ({
        id: file,
        name: 'sync-log.txt',
        mime: 'text/plain',
        size: 3,
        path: null,
        host: null,
      }))
      return ask
    },
    act: async () => {
      questions = []
      return null
    },
  } as unknown as Asks
  email = 'owner@example.com'
  sessionControl = new SessionControl({ localHostName: 'workstation' })
  const users = new UserDirectory({
    users: [
      { email, role: 'owner', name: 'Owner' },
      ...['guest', 'watcher'].map((name) => ({
        email: `${name}@example.com`,
        name,
        role: 'collaborator' as const,
        permissions: {
          projects: ['example'],
          hosts: ['workstation'],
          interactiveTerminals: false,
          managePreviews: false,
          linkPeerHub: false,
          yourSessions: 'watch' as const,
        },
      })),
    ],
  })
  const api = buildApi({
    sessionControl,
    localHostName: 'workstation',
    tether: tether.client,
    store,
    chats,
    captures,
    asks,
    uploads: { dir: folder, remoteDir: folder, maxBytes: 1024, maxAgeMs: 1000 },
    shows: new Shows({ tether: tether.client }),
  })
  sessionControl.register(api, { users, store, tether: tether.client, disconnect: () => {} })
  server = createWebServer(
    { allowedHostnames: ['127.0.0.1'], allowedOrigins: [] },
    api,
    new TerminalHub({ tether: tether.client, historyLines: 10, touched: () => {} }),
    undefined,
    {
      verify: async () => ({
        ok: true,
        identity: { viaCloudflare: true, email },
        expiresAt: Date.now() + 600_000,
      }),
    } as never,
    users,
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  sessionControl.stop()
  await chats.shutdown()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  db.close()
  store.close()
  captures.store.close()
  rmSync(folder, { recursive: true, force: true })
})
const start = async () => {
  first.setResponses([fauxAssistantMessage('First answer')])
  const res = await call('POST', '/api/chat', {
    role: 'implementation',
    cwd: folder,
    message: 'First question',
  })
  expect(res.status).toBe(200)
  await chats.settled(res.body.id)
  return res.body.id as string
}
describe('Aico chat routes', () => {
  it('shares only the chosen live chat, protects owner controls and draft, and cuts off a live stream on revoke', async () => {
    tether.projectList = [{ id: 'example', name: 'Example', root: folder }]
    const id = await start()
    const other = await start()
    const path = `/api/chat/${id}`
    const grantPath = '/api/collab/users/guest@example.com/session-control'
    const generation = `chat:${chats.summary(id).startedAt}`
    const share = (grant: boolean) => call('POST', grantPath, { id, generation, grant })
    const guest = 'guest@example.com'
    const owner = email
    const prompt = { message: 'Guest message' }
    const draft = 'Private draft text'
    const file = await attachment()
    chats.draft(id, draft, [file])
    questions = [question(id)]
    expect((await call('GET', `/api/sessions/${id}/session-control`)).body).toMatchObject({
      generation,
      collaborators: expect.arrayContaining([
        { email: guest, name: 'guest', granted: false, expiresAt: null },
      ]),
    })
    email = guest
    expect((await call('GET', '/api/sessions')).body.items).toEqual([])
    expect((await call('GET', path)).status).toBe(403)
    expect((await call('POST', `${path}/send`, prompt)).status).toBe(403)
    expect((await share(true)).status).toBe(403)
    email = owner
    expect(
      (await call('POST', grantPath, { id, generation: 'chat:old', grant: true })).status,
    ).toBe(409)
    expect((await share(true)).status).toBe(200)
    email = 'watcher@example.com'
    expect((await call('GET', path)).status).toBe(403)
    email = guest
    expect((await call('GET', '/api/sessions')).body.items).toMatchObject([
      {
        id,
        project_id: 'example',
        generation,
        temporary_join: true,
        input_access: 'join',
        can_rename: false,
        can_end: false,
        asks: [],
      },
    ])
    expect((await call('GET', `/api/sessions/${id}`)).body).toMatchObject({
      id,
      temporary_join: true,
    })
    expect((await call('GET', `/api/chat/${other}`)).status).toBe(403)
    expect((await call('GET', path)).body).toMatchObject({
      temporary_join: true,
      draft: '',
      draftAttachments: [],
      questions: [],
      tools: [],
      cwd: '',
    })
    expect((await call('PUT', `${path}/draft`, { draft: 'no' })).status).toBe(403)
    for (const action of ['stop', 'resume', 'branch', 'answer'])
      expect((await call('POST', `${path}/${action}`, prompt)).status).toBe(403)
    for (const field of [{ model: 'other' }, { attachments: [file] }, { effort: 'low' }])
      expect((await call('POST', `${path}/send`, { ...prompt, ...field })).status).toBe(403)
    expect((await call('DELETE', `/api/sessions/${id}`)).status).toBe(403)
    const stream = await fetch(`${base}${path}/stream`)
    expect(stream.status).toBe(200)
    first.setResponses([fauxAssistantMessage('Reply to guest')])
    expect((await call('POST', `${path}/send`, prompt)).body).toMatchObject({
      temporary_join: true,
      draft: '',
      draftAttachments: [],
      questions: [],
    })
    await chats.settled(id)
    expect(chats.get(id)).toMatchObject({ draft, draftAttachments: [file] })
    expect(chats.summary(id).last).toBe('Reply to guest')
    email = owner
    expect((await share(false)).status).toBe(200)
    const events = await stream.text()
    expect(events).toContain('Reply to guest')
    expect(events).toContain('event: revoked')
    expect(events).not.toContain(draft)
    expect(events).not.toContain(file)
    expect(events).not.toContain(questions[0].question)
    email = guest
    expect((await call('GET', path)).status).toBe(403)
    expect((await call('POST', `${path}/send`, prompt)).status).toBe(403)
    expect((await call('GET', '/api/sessions')).body.items).toEqual([])
  })
  it('reads a retained image by chat, message and block without embedding it in chat JSON', async () => {
    const id = await start()
    const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    const data = bytes.toString('base64')
    const transcript = Transcript.open(db, id)
    for (const role of ['user', 'toolResult']) {
      transcript.message({
        role,
        content: [
          { type: 'text', text: 'Screenshot' },
          { type: 'image', data, mimeType: 'image/gif' },
          { type: 'image', data: Buffer.from('<svg/>').toString('base64'), mimeType: 'image/png' },
        ],
      })
    }
    const { messages } = (await call('GET', `/api/chat/${id}`)).body
    expect(JSON.stringify(messages)).not.toContain(data)
    const gallery = await call('GET', `/api/history/aico-agent%3A${id}/images`)
    expect(gallery.body.items).toEqual(
      messages.slice(-2).flatMap(({ seq }: { seq: number }) => [
        { chat: id, seq, index: 1 },
        { chat: id, seq, index: 2 },
      ]),
    )
    for (const message of messages.slice(-2)) {
      const path = `/api/chat/${id}/images/${message.seq}`
      const response = await fetch(`${base}${path}/1`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/gif')
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
      expect((await call('GET', `${path}/0`)).status).toBe(404)
      expect((await call('GET', `${path}/2`)).status).toBe(415)
      expect((await call('GET', `${path}/3`)).status).toBe(404)
      expect((await call('GET', `${path}/1e0`)).status).toBe(400)
      expect((await call('GET', `/api/chat/missing/images/${message.seq}/1`)).status).toBe(404)
    }
  })
  it.each(['chat', 'asks'])(
    'keeps an unrelated composer draft when an option is answered through %s',
    async (surface) => {
      const id = await start()
      const file = await attachment()
      chats.draft(id, 'My next message', [file])
      questions = [question(id)]
      first.setResponses([fauxAssistantMessage('First selected')])
      const path =
        surface === 'chat' ? `/api/chat/${id}/answer` : `/api/asks/${questions[0]?.id}/answer`
      const response = await call('POST', path, { ask: questions[0]?.id, option: 0 })
      expect(response.status).toBe(200)
      await chats.settled(id)
      expect(chats.get(id)).toMatchObject({ draft: 'My next message', draftAttachments: [file] })
    },
  )

  it('keeps a failed attachment visible and retries it with its original prompt', async () => {
    const id = await start()
    const file = await attachment()
    attachmentFailure = true
    await call('POST', `/api/chat/${id}/send`, { message: 'Read the photo', attachments: [file] })
    await chats.settled(id)
    expect(chats.get(id)).toMatchObject({
      state: 'failed',
      draft: 'Read the photo',
      draftAttachments: [file],
    })
    attachmentFailure = false
    first.setResponses([fauxAssistantMessage('Attachment received')])
    await call('POST', `/api/chat/${id}/resume`)
    await chats.settled(id)
    expect(chats.get(id).state).toBe('idle')
    expect(JSON.stringify(chats.get(id).messages)).toContain('The attachment reached the model.')
  })
  it('includes a prepared attachment when the next message answers an arriving question', async () => {
    const id = await start()
    const file = await attachment()
    questions = [question(id)]
    first.setResponses([fauxAssistantMessage('Attachment received with the answer')])
    await call('POST', `/api/chat/${id}/answer`, {
      ask: questions[0]?.id,
      message: 'Use this file',
      attachments: [file],
    })
    await chats.settled(id)
    expect(JSON.stringify(chats.get(id).messages)).toContain('The attachment reached the model.')
  })
  it('passes capture ids as files when a chat question wants files', async () => {
    const id = await start()
    const file = await attachment()
    questions = [{ ...question(id), wantsFiles: { min: 1, max: 2, hint: null } }]
    first.setResponses([fauxAssistantMessage('Got it')])
    const res = await call('POST', `/api/chat/${id}/answer`, {
      ask: questions[0]?.id,
      message: 'Here',
      attachments: [file],
    })
    expect(res.status).toBe(200)
    expect(answered[0]?.reply.files).toEqual([file])
  })
  it('sends no files for a question that does not take them', async () => {
    const id = await start()
    const file = await attachment()
    questions = [question(id)]
    first.setResponses([fauxAssistantMessage('Got it')])
    await call('POST', `/api/chat/${id}/answer`, {
      ask: questions[0]?.id,
      message: 'Here',
      attachments: [file],
    })
    expect(answered[0]?.reply.files).toBeUndefined()
  })
  it('hands the files of a drawer answer to the chat', async () => {
    const id = await start()
    const file = await attachment()
    questions = [{ ...question(id), wantsFiles: { min: 1, max: 2, hint: null } }]
    const ask = questions[0] as Ask
    first.setResponses([fauxAssistantMessage('Saw the file')])
    const res = await call('POST', `/api/asks/${ask.id}/answer`, { text: 'Photo', files: [file] })
    expect(res.status).toBe(200)
    await chats.settled(id)
    expect(JSON.stringify(chats.get(id).messages)).toContain('The attachment reached the model.')
  })
  it('names the starting session only for a chat another session started', () => {
    expect(chatStarter({ startedBy: 'codex:0123abcd' })).toBe('0123abcd')
    expect(chatStarter({ startedBy: '0123abcd' })).toBe('0123abcd')
    for (const startedBy of ['owner', null, 'codex:683968', 'codex:not-a-session'])
      expect(chatStarter({ startedBy })).toBeNull()
  })
  it('starts from role routing, stores two messages and pushes the session state and totals to Tether', async () => {
    const sends: (string | undefined)[] = []
    setChatActivityHook(chats, ({ submitted }) => sends.push(submitted))
    const id = await start()
    first.setResponses([fauxAssistantMessage('Second answer')])
    expect(
      (await call('POST', `/api/chat/${id}/send`, { message: 'Second question' })).status,
    ).toBe(200)
    await chats.settled(id)
    expect(sends).toEqual(['First question', 'Second question'])
    const view = (await call('GET', `/api/chat/${id}`)).body
    expect(view.messages.map((m: { role: string }) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(view.state).toBe('idle')
    expect(view.nextModel).toBe('codex/first')
    expect(pushes.at(-1)).toMatchObject({
      id,
      chat: { state: 'idle', title: 'First question' },
      turns: [{ turn: 1 }, { turn: 2 }],
    })
    expect(
      pushes.find((push) => (push as { chat?: { state: string } }).chat?.state === 'working'),
    ).toMatchObject({ endedAt: null, outcome: null })
    const sessions = (await call('GET', '/api/sessions')).body.items
    expect(sessions.find((s: { id: string }) => s.id === id)).toMatchObject({
      backend: 'aico-agent',
      activity: 'idle',
      asks: [],
    })
    expect(
      (await call('POST', `/api/chat/${id}/send`, { message: ' ', model: 'outside-role' })).status,
    ).toBe(422)
    expect((await call('GET', '/api/chat/missing')).status).toBe(404)
  })
  it('returns queued messages as a draft on Stop and can finish the interrupted reply', async () => {
    const id = await start()
    const file = await attachment()
    first.setResponses([
      fauxAssistantMessage(fauxToolCall('bash', { command: 'printf partial; sleep 20' })),
    ])
    let arrived: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      arrived = resolve
    })
    const off = chats.subscribe(id, () => {
      if (db.prepare('SELECT 1 FROM tool_calls WHERE run_id = ?').get(id)) arrived()
    })
    await call('POST', `/api/chat/${id}/send`, { message: 'Run a command' })
    await started
    off()
    await call('PUT', `/api/chat/${id}/draft`, { draft: 'Queued one' })
    await call('POST', `/api/chat/${id}/send`, { message: 'Queued one', attachments: [file] })
    await call('POST', `/api/chat/${id}/send`, { message: 'Queued two' })
    const stopped = (await call('POST', `/api/chat/${id}/stop`)).body
    expect(stopped).toMatchObject({
      state: 'stopped',
      draft: 'Queued one\n\nQueued two',
      queued: [],
      draftAttachments: [file],
    })
    expect(stopped.totals.toolCalls).toBe(1)
    expect(JSON.stringify(stopped.messages)).toContain('printf partial')
    first.setResponses([fauxAssistantMessage('Finished the interrupted reply')])
    await call('POST', `/api/chat/${id}/resume`)
    await chats.settled(id)
    expect(chats.get(id)).toMatchObject({
      state: 'idle',
      note: expect.stringContaining('Resumed at'),
    })
  })
  it('branches from a turn without changing its source or copying later messages', async () => {
    const id = await start()
    const sends: string[] = []
    setChatActivityHook(chats, ({ submitted }) => submitted && sends.push(submitted))
    const source = JSON.stringify(chats.get(id).messages)
    first.setResponses([fauxAssistantMessage('Branch answer')])
    const result = await call('POST', `/api/chat/${id}/branch`, {
      turn: 1,
      message: 'Try a different approach',
      model: 'codex/first',
    })
    expect(result.status).toBe(200)
    await chats.settled(result.body.id)
    expect(chats.get(result.body.id)).toMatchObject({ parent: id, branchTurn: 1, state: 'idle' })
    expect(sends).toEqual(['Try a different approach'])
    expect(chats.get(result.body.id).title).toMatch(/^Branch at turn 1 · /)
    expect(JSON.stringify(chats.get(id).messages)).toBe(source)
    expect(
      (await call('POST', `/api/chat/${id}/branch`, { turn: 999, message: 'No such turn' })).status,
    ).toBe(422)
  })
  it('only enters Needs you for a direct ask and delivers the selected answer into the chat', async () => {
    const id = await start()
    questions = [question(id)]
    const view = (await call('GET', `/api/chat/${id}`)).body
    expect(view.state).toBe('needs-you')
    expect(view.questions[0].recommended).toBe(0)
    expect((await call('GET', '/api/sessions')).body.items[0].asks).toHaveLength(1)
    first.setResponses([fauxAssistantMessage('Keeping the first copy')])
    expect(
      (await call('POST', `/api/chat/${id}/answer`, { ask: questions[0]?.id, option: 0 })).status,
    ).toBe(200)
    await chats.settled(id)
    expect((await call('GET', `/api/chat/${id}`)).body).toMatchObject({
      state: 'idle',
      questions: [],
    })
    expect(JSON.stringify(chats.get(id).messages)).toContain('Keep it')
  })
  it('answers a multiline explanation while preserving the full chat message', async () => {
    const id = await start()
    questions = [question(id)]
    const message = 'Keep the original copy.\n' + 'This is the reason. '.repeat(80)
    chats.draft(id, message)
    first.setResponses([fauxAssistantMessage('Understood')])
    expect(
      (await call('POST', `/api/chat/${id}/answer`, { ask: questions[0]?.id, message })).status,
    ).toBe(200)
    await chats.settled(id)
    expect(JSON.stringify(chats.get(id).messages)).toContain(
      JSON.stringify(message.trim()).slice(1, -1),
    )
    expect(chats.get(id).draft).toBe('')
  })
  it('uses the chosen model and effort to finish after a model swap', async () => {
    const id = await start()
    first.setResponses([
      () => ({
        ...fauxAssistantMessage('Unapproved substituted reply'),
        responseModel: 'different-model',
      }),
    ])
    await call('POST', `/api/chat/${id}/send`, { message: 'Continue' })
    await chats.settled(id)
    expect(chats.get(id).state).toBe('swapped')
    first.setResponses([fauxAssistantMessage('Resumed on the chosen model')])
    await call('POST', `/api/chat/${id}/resume`, { model: 'codex/first', effort: 'low' })
    await chats.settled(id)
    expect(chats.get(id)).toMatchObject({ state: 'idle', effort: 'low' })
    expect(chats.get(id).messages.find((m) => m.seq === 3)).toMatchObject({
      stop_reason: 'aborted',
    })
  })
  it('can return an explicitly chosen effort to routing', async () => {
    const id = await start()
    first.setResponses([fauxAssistantMessage('low'), fauxAssistantMessage('routed')])
    await call('POST', `/api/chat/${id}/send`, { message: 'Use low effort', effort: 'low' })
    await chats.settled(id)
    expect(chats.get(id).effort).toBe('low')
    await call('POST', `/api/chat/${id}/send`, { message: 'Use the role’s effort', effort: null })
    await chats.settled(id)
    expect(chats.get(id).effort).toBeNull()
  })
  it('removes an ended chat from Sessions but keeps its history and transcript', async () => {
    const id = await start()
    questions = [question(id)]
    await call('DELETE', `/api/sessions/${id}`)
    expect((await call('GET', '/api/sessions')).body.items.find((s) => s.id === id)).toBeUndefined()
    expect(chats.list().find((chat) => chat.id === id)?.state).toBe('ended')
    const archived = await call('GET', `/api/sessions/${id}`)
    expect(archived.body).toMatchObject({ is_alive: false })
    expect(archived.body).not.toHaveProperty('input_access')
    const ended = (await call('GET', `/api/chat/${id}`)).body
    expect(ended.state).toBe('ended')
    expect(ended.startedBy).toBe('owner')
    expect(ended.testing).toBe(false)
    expect(ended.lastReplyAt).toBeGreaterThan(0)
    expect(ended.messages.length).toBeGreaterThan(0)
    expect(questions).toEqual([])
  })
  it('searches retained chat text only, reuses event offsets and updates after new messages', async () => {
    const id = await start()
    const path = `/api/history/search/messages?q=signifigance&tool=aico-agent&session=${id}`
    let retained = true
    tether.historySearch = async (query: string) => ({
      query,
      covers: [],
      items: [],
      more: false,
      searched: { sessions: 0, since: null, bytes: 0, ms: 1 },
      chats: retained ? [{ id: `aico-agent:${id}`, tool: 'aico-agent', startedAt: 1 }] : [],
    })
    expect((await call('GET', path)).body.items).toEqual([])
    const transcript = Transcript.open(db, id)
    transcript.message({ role: 'toolResult', content: [{ type: 'text', text: 'Significance' }] })
    transcript.message({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Significance' },
        { type: 'text', text: 'Significance Movement' },
      ],
    })
    chats.changed(id)
    const result = await call('GET', path)
    expect(result.body.items).toMatchObject([
      { matches: 1, hits: [{ offset: 4, match: 'Significance' }] },
    ])
    const jump = await call('GET', `/api/history/aico-agent%3A${id}/events?from=4&limit=1&full=1`)
    expect(jump.body.items).toMatchObject([{ text: 'Significance Movement' }])
    expect((await call('GET', path.replace(id, '0123abcd'))).body.items).toEqual([])
    retained = false
    expect((await call('GET', path)).body.items).toEqual([])
  })
  it('keeps ended chat messages readable and paginated in Recent', async () => {
    const id = await start()
    await call('DELETE', `/api/sessions/${id}`)
    const path = `/api/history/aico-agent%3A${id}/events`
    const newest = (await call('GET', `${path}?limit=1`))
      .body as unknown as import('@aico/tether-client').HistoryEventPage
    expect(newest.items).toHaveLength(1)
    expect(newest.items[0]).toMatchObject({ role: 'assistant', kind: 'text', text: 'First answer' })
    expect(newest.older).not.toBeNull()
    const older = (await call('GET', `${path}?limit=1&before=${newest.older}`))
      .body as unknown as import('@aico/tether-client').HistoryEventPage
    expect(older.items[0]).toMatchObject({ role: 'user', kind: 'text' })
    expect(older.older).toBeNull()
    const forward = (await call('GET', `${path}?limit=1&from=${older.newer}`))
      .body as unknown as import('@aico/tether-client').HistoryEventPage
    expect(forward.items).toEqual(newest.items)
    expect((await call('GET', `${path}?limit=0`)).body.items).toHaveLength(1)
    // Other pushed runs still use Tether's existing history reader.
    expect((await call('GET', '/api/history/aico-agent%3Adeadbeef/events')).body.items).toEqual([])
  })
  it('shares when a live chat was opened across devices', async () => {
    const id = await start()
    expect((await call('POST', '/api/sessions/seen', { ids: [id] })).status).toBe(200)
    const seen = store.seenAt().get(id)
    expect(seen).toBeGreaterThan(0)
    expect((await call('GET', '/api/sessions')).body.items.find((s) => s.id === id)).toMatchObject({
      seen_at: seen,
    })
    expect((await call('GET', `/api/sessions/${id}`)).body).toMatchObject({ seen_at: seen })
  })
  it('records agent test chat provenance and keeps it after End', async () => {
    const sends: (string | undefined)[] = []
    setChatActivityHook(chats, ({ submitted }) => sends.push(submitted))
    first.setResponses([fauxAssistantMessage('Test reply')])
    const { body, status } = await call('POST', '/api/chat', {
      role: 'implementation',
      cwd: folder,
      message: 'Test only',
      startedBy: 'codex:test-session',
      testing: true,
    })
    expect(status).toBe(200)
    await chats.settled(body.id)
    expect(sends).toEqual([undefined])
    expect(chats.summary(body.id)).toMatchObject({ startedBy: 'codex:test-session', testing: true })
    await call('DELETE', `/api/sessions/${body.id}`)
    expect(chats.summary(body.id)).toMatchObject({
      startedBy: 'codex:test-session',
      testing: true,
      state: 'ended',
    })
    expect(
      (await call('GET', '/api/sessions')).body.items.find((s) => s.id === body.id),
    ).toBeUndefined()
  })
  it('requires an agent session when marking a chat as a test', async () => {
    expect(
      (
        await call('POST', '/api/chat', {
          role: 'implementation',
          cwd: folder,
          message: 'Test only',
          testing: true,
        })
      ).status,
    ).toBe(422)
  })
  it('keeps the chat readable when Tether’s question listing stalls', async () => {
    const id = await start()
    asksStalled = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 300)
    try {
      const response = await fetch(`${base}/api/chat/${id}`, { signal: controller.signal })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ state: 'idle', questionsStatus: 'stale' })
    } finally {
      clearTimeout(timer)
    }
  })
  it('streams completed and partial chat snapshots, and closes a subscriber independently of the run', async () => {
    const id = await start()
    const controller = new AbortController()
    const res = await fetch(`${base}/api/chat/${id}/stream`, { signal: controller.signal })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body?.getReader()
    const chunk = await reader?.read()
    expect(new TextDecoder().decode(chunk?.value)).toContain(': open')
    controller.abort()
    expect(chats.get(id).state).toBe('idle')
  })
  it('keeps a stopped chat as an ended session after End', async () => {
    const id = await start()
    expect((await call('DELETE', `/api/sessions/${id}`)).status).toBe(200)
    expect(chats.get(id).state).toBe('ended')
    expect((await call('POST', `/api/chat/${id}/send`, { message: 'too late' })).status).toBe(409)
  })
})

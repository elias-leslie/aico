import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TetherError, TetherUnavailable } from '@aico/tether-client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { viewDocument, WRAPPED_CSP } from './design-render'
import { Router } from './http'
import { MOCKUP_CSP, parseMockupPeers, registerMockupRoutes } from './mockups'
import { serveRoutes } from './testing'
import type { RequestUser } from './users'

interface Ask {
  id: string
  session: string | null
  requester: string | null
  state: string
  answer: string | null
  note: string | null
  delivery?: string
  answerTo?: string | null
}

class MockupTether {
  asks = new Map<string, Ask>()
  calls: { method: string; path: string; body: unknown }[] = []
  unavailable = false

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    this.calls.push({ method, path, body })
    if (this.unavailable) throw new TetherUnavailable('offline')
    const input = (body ?? {}) as Record<string, unknown>
    let ask: Ask
    if (method === 'POST' && path === '/v1/asks') {
      ask = {
        id: (this.asks.size + 1).toString(16).padStart(12, '0'),
        session: input.session as string | null,
        requester: input.requester as string | null,
        state: 'open',
        answer: null,
        note: null,
      }
      this.asks.set(ask.id, ask)
    } else {
      const found = this.asks.get(path.split('/')[3])
      if (!found) throw new TetherError(404, 'not_found', {})
      ask = found
      if (method === 'POST' && path.endsWith('/answer')) {
        ask.state = 'answered'
        ask.answer = input.text as string
        ask.note = input.note as string | null
        ask.delivery = ask.session ? 'wake' : 'pull'
        ask.answerTo = ask.session
      }
    }
    return { status: 200, body: { ...ask } as T }
  }
}

interface Mockup {
  id: string
  project: string
  title: string
  note: string
  session: string | null
  askId: string | null
  selectedAt: string | null
  state: string
  viewUrl: string
  kind: string
  updatedAt: string
}

describe('mockup routes', () => {
  let directory: string
  let tether: MockupTether
  let server: Awaited<ReturnType<typeof serveRoutes>>
  const project = '../aico'
  const query = `?project=${encodeURIComponent(project)}`
  const start = () =>
    serveRoutes((router) =>
      registerMockupRoutes(router, { dataDir: directory, tether, publicHost: 'aico.example' }),
    )
  const call = (path: string, body: unknown, method = 'POST') =>
    fetch(`${server.base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const add = async (fields: Record<string, unknown> = {}) => {
    const response = await call('/api/mockups', {
      project,
      title: 'Compact layout',
      note: 'Keep the short labels',
      html: '<!doctype html><h1>Example</h1>',
      session: '0123abcd',
      ...fields,
    })
    expect(response.status).toBe(200)
    return (await response.json()) as { mockup: Mockup; pageUrl: string }
  }
  const list = async () =>
    (await (await fetch(`${server.base}/api/mockups${query}`)).json()) as { items: Mockup[] }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aico-mockups-'))
    tether = new MockupTether()
    server = await start()
  })
  afterEach(async () => {
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('keeps one safe project file and its note across server restarts, without listing source HTML', async () => {
    expect((await list()).items).toEqual([])
    const { mockup, pageUrl } = await add()
    expect(pageUrl).toBe(`/workbench?tab=designs&project=..%2Faico&design=${mockup.id}`)
    expect(mockup).toMatchObject({
      project,
      note: 'Keep the short labels',
      state: 'pending',
      session: '0123abcd',
    })
    expect(mockup).not.toHaveProperty('html')
    expect(await readdir(join(directory, 'mockups'))).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
    ])
    expect(
      (await call(`/api/mockups/${mockup.id}${query}`, { note: 'A saved review' }, 'PATCH')).status,
    ).toBe(200)
    await server.close()
    server = await start()
    expect((await list()).items[0]).toMatchObject({ id: mockup.id, note: 'A saved review' })
  })

  it('groups alternatives only for the same project and originating session', async () => {
    const first = (await add()).mockup
    const second = (await add({ title: 'Wide layout' })).mockup
    const other = (await add({ session: 'abcd0123' })).mockup
    expect(first.askId).toBe(second.askId)
    expect(other.askId).not.toBe(first.askId)
    expect(tether.calls.filter((call) => call.path === '/v1/asks')).toHaveLength(2)
  })

  it('sends the saved note to the original ask, selects once, and starts a fresh question for later work', async () => {
    const first = (await add()).mockup
    const alternative = (await add({ title: 'Wide layout' })).mockup
    const path = `/api/mockups/${first.id}/select${query}`
    const response = await call(path, { note: 'Use compact spacing' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      delivery: 'wake',
      answerTo: '0123abcd',
      mockup: { state: 'selected' },
    })
    expect(tether.asks.get(first.askId as string)).toMatchObject({
      session: '0123abcd',
      note: 'Use compact spacing',
      answer: `Use this one: Compact layout (${first.id})`,
    })
    expect((await call(path, {})).status).toBe(200)
    expect(tether.calls.filter((call) => call.path.endsWith('/answer'))).toHaveLength(1)
    expect((await call(`/api/mockups/${alternative.id}/select${query}`, {})).status).toBe(409)
    expect(
      (await call(`/api/mockups/${first.id}${query}`, { note: 'Too late' }, 'PATCH')).status,
    ).toBe(409)
    expect((await list()).items.map((item) => item.state)).toEqual(['selected', 'passed'])
    expect((await add()).mockup.askId).not.toBe(first.askId)
  })

  it('refuses to deliver an answer when the associated ask has a different origin', async () => {
    const { mockup } = await add()
    const ask = tether.asks.get(mockup.askId as string) as Ask
    ask.session = 'ffffffff'
    const response = await call(`/api/mockups/${mockup.id}/select${query}`, { session: 'ffffffff' })
    expect(response.status).toBe(409)
    expect(tether.calls.some((call) => call.path.endsWith('/answer'))).toBe(false)
    expect((await list()).items[0].state).toBe('pending')
  })

  it('keeps a failed delivery pending and a standalone CLI choice pull-only', async () => {
    const { mockup } = await add({ session: null })
    expect(tether.asks.get(mockup.askId as string)?.requester).toMatch(/^mockups:[0-9a-f]{12}$/)
    tether.unavailable = true
    expect((await call(`/api/mockups/${mockup.id}/select${query}`, {})).status).toBe(503)
    expect((await list()).items[0].state).toBe('pending')
    tether.unavailable = false
    const response = await call(`/api/mockups/${mockup.id}/select${query}`, {})
    expect(await response.json()).toMatchObject({
      delivery: 'pull',
      answerTo: null,
      mockup: { session: null, state: 'selected' },
    })
  })

  it('does not overwrite an answer made outside the mockup page', async () => {
    const { mockup } = await add()
    const ask = tether.asks.get(mockup.askId as string) as Ask
    ask.state = 'answered'
    ask.answer = 'Keep exploring'
    expect((await call(`/api/mockups/${mockup.id}/select${query}`, {})).status).toBe(409)
    expect(ask.answer).toBe('Keep exploring')
  })

  it('starts a new question when Tether no longer retains the old one', async () => {
    const first = (await add()).mockup
    tether.asks.delete(first.askId as string)
    const next = (await add()).mockup
    expect(next.state).toBe('pending')
    expect(tether.calls.filter((call) => call.path === '/v1/asks')).toHaveLength(2)
  })

  it('serves untrusted HTML only with sandbox CSP and same-origin embedding', async () => {
    const html =
      '<script>parent.document.body.textContent = "changed"; fetch("/api/sessions")</script>'
    const { mockup } = await add({ html })
    const response = await fetch(`${server.base}${mockup.viewUrl}`)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toBe(MOCKUP_CSP)
    expect(MOCKUP_CSP).toContain('sandbox allow-scripts')
    expect(MOCKUP_CSP).not.toContain('allow-same-origin')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe(html)
    expect(
      (await fetch(`${server.base}/api/mockups/${mockup.id}/view?project=another`)).status,
    ).toBe(404)
  })

  it.each([
    { project: '' },
    { title: 'two\nlines' },
    { html: '' },
    { html: undefined, kind: 'pdf', data: Buffer.from('not a pdf').toString('base64') },
    { html: undefined, kind: 'movie', content: 'x' },
    { session: 'bad' },
    { note: 'x'.repeat(1001) },
  ])('rejects invalid input %j without creating a question', async (fields) => {
    const response = await call('/api/mockups', {
      project,
      title: 'Example',
      html: '<p>Preview</p>',
      ...fields,
    })
    expect(response.status).toBe(422)
    expect(tether.calls).toHaveLength(0)
  })

  const PNG = Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    Buffer.from('rest of a tiny image'),
  ])
  const view = (mockup: Mockup) => fetch(`${server.base}${mockup.viewUrl}`)

  it('replaces a design added again with the same title, keeping its place, question and note', async () => {
    const first = (await add()).mockup
    const again = await add({ html: '<h1>Second try</h1>', note: '' })
    expect(again.mockup.id).toBe(first.id)
    expect(again.mockup.askId).toBe(first.askId)
    expect(again.mockup.note).toBe('Keep the short labels')
    expect(Date.parse(again.mockup.updatedAt)).toBeGreaterThanOrEqual(Date.parse(first.updatedAt))
    expect((await list()).items).toHaveLength(1)
    expect(await (await view(first)).text()).toBe('<h1>Second try</h1>')
    expect(tether.calls.filter((call) => call.path === '/v1/asks')).toHaveLength(1)
  })

  it('shows every kind of design: wrapped text in its sandbox, images and PDFs as themselves', async () => {
    const svg = (await add({ title: 'Logo', kind: 'svg', html: undefined, content: '<svg/>' }))
      .mockup
    const sheet = await view(svg)
    expect(sheet.headers.get('content-security-policy')).toBe(WRAPPED_CSP)
    expect(await sheet.text()).toContain('data:image/svg+xml;base64,')
    const diagram = (
      await add({
        title: 'Flow',
        kind: 'mermaid',
        html: undefined,
        content: 'flowchart LR\n A-->B',
      })
    ).mockup
    const wrapped = await (await view(diagram)).text()
    expect(wrapped).toContain('/vendor/mermaid-')
    expect(wrapped).toContain('A--&gt;B')
    const notes = (
      await add({
        title: 'Notes',
        kind: 'markdown',
        html: undefined,
        content: '# <script>x</script>',
      })
    ).mockup
    const markdown = await (await view(notes)).text()
    expect(markdown).not.toContain('<script>x</script>')
    expect(markdown).toContain('&lt;script&gt;x&lt;/script&gt;')
    const image = (
      await add({ title: 'Shot', kind: 'image', html: undefined, data: PNG.toString('base64') })
    ).mockup
    const shot = await view(image)
    expect(shot.headers.get('content-type')).toBe('image/png')
    expect(shot.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await shot.arrayBuffer()).equals(PNG)).toBe(true)
    const pdf = (
      await add({
        title: 'Spec',
        kind: 'pdf',
        html: undefined,
        data: Buffer.from('%PDF-1.4 tiny').toString('base64'),
      })
    ).mockup
    expect((await view(pdf)).headers.get('content-type')).toBe('application/pdf')
    expect((await list()).items.map((item) => item.kind)).toEqual([
      'svg',
      'mermaid',
      'markdown',
      'image',
      'pdf',
    ])
  })

  it('lists the designs of every project when no project is named, and removes one with its question', async () => {
    const mine = (await add()).mockup
    await add({ project: 'other', title: 'Elsewhere', session: 'abcd0123' })
    const all = (await (await fetch(`${server.base}/api/mockups`)).json()) as {
      items: (Mockup & { project: string })[]
      unreadable: number
    }
    expect(all.items.map((item) => item.project).sort()).toEqual([project, 'other'])
    expect(all.unreadable).toBe(0)
    const removed = await fetch(`${server.base}/api/mockups/${mine.id}${query}`, {
      method: 'DELETE',
    })
    expect(removed.status).toBe(200)
    expect((await list()).items).toEqual([])
    expect(tether.calls.some((call) => call.path === `/v1/asks/${mine.askId}/withdraw`)).toBe(true)
    expect((await view(mine)).status).toBe(404)
  })

  it('asks in plain words with a link to the design, no id in the title', async () => {
    const { mockup } = await add()
    const post = tether.calls.find((call) => call.method === 'POST' && call.path === '/v1/asks')
    expect(post?.body).toMatchObject({
      question: 'Which design should we use?',
      body: `Project: ${project}`,
      open: `https://aico.example/workbench?tab=designs&project=..%2Faico&design=${mockup.id}`,
    })
    expect(JSON.stringify(post?.body)).not.toMatch(/\(\w{12}\)/)
  })

  it('adds a design with no question to the owner when asked not to, and still replaces it in place', async () => {
    const { mockup } = await add({ ask: false })
    expect(mockup.askId).toBeNull()
    expect(tether.calls).toEqual([])
    expect(mockup.state).toBe('pending')
    const again = await add({ ask: false, html: '<!doctype html><h1>New</h1>' })
    expect(again.mockup.id).toBe(mockup.id)
    expect((await list()).items).toHaveLength(1)
    // Using it is kept here: nobody is told, and nothing is sent to Tether.
    const picked = await call(`/api/mockups/${mockup.id}/select${query}`, {})
    expect(picked.status).toBe(200)
    expect(await picked.json()).toMatchObject({ mockup: { state: 'selected' }, answerTo: null })
    expect(tether.calls).toEqual([])
    expect((await call(`/api/mockups/${mockup.id}${query}`, { note: 'x' }, 'PATCH')).status).toBe(
      409,
    )
    const removed = await fetch(`${server.base}/api/mockups/${mockup.id}${query}`, {
      method: 'DELETE',
    })
    expect(removed.status).toBe(200)
    expect(tether.calls).toEqual([])
    expect((await list()).items).toEqual([])
  })

  it('files no question for a no-question design even when the session has an open one', async () => {
    const first = (await add()).mockup
    const quiet = (await add({ title: 'Quiet', ask: false })).mockup
    expect(quiet.askId).toBeNull()
    expect(first.askId).not.toBeNull()
    expect(tether.asks.size).toBe(1)
  })

  it('wraps Markdown and diagrams in pages that load only the vendored viewers that are shipped', () => {
    const shipped = join(__dirname, '../../web-frontend/public')
    for (const kind of ['markdown', 'mermaid'] as const) {
      const scripts = [...viewDocument(kind, 'x', 'T').matchAll(/<script src="(\/vendor\/[^"]+)"/g)]
      expect(scripts.length).toBeGreaterThan(0)
      for (const [, src] of scripts) expect(existsSync(join(shipped, src))).toBe(true)
    }
    expect(WRAPPED_CSP).toContain("script-src 'self' 'unsafe-inline'")
    expect(WRAPPED_CSP).not.toContain('allow-same-origin')
  })
})

describe('shared collaborator mockups and 1-hop peer aggregation', () => {
  let localDir: string
  let peerDir: string
  let localTether: MockupTether
  let peerTether: MockupTether
  let peerServer: Awaited<ReturnType<typeof serveRoutes>>

  const ownerUser: RequestUser = {
    email: 'kasadis@example.com',
    name: 'Kasadis',
    role: 'owner',
    mode: 'cloudflare-access',
    multiUser: true,
    permissions: {
      projects: 'all',
      hosts: 'all',
      interactiveTerminals: true,
      managePreviews: true,
      linkPeerHub: true,
      viewChanges: true,
      reviewChanges: true,
      yourSessions: 'join',
    },
  }

  const collabUser = (projects: 'all' | string[]): RequestUser => ({
    email: 'nate@example.com',
    name: 'Nate Freeman',
    role: 'collaborator',
    mode: 'cloudflare-access',
    multiUser: true,
    permissions: {
      projects,
      hosts: ['collab-kasadis-gem'],
      interactiveTerminals: false,
      managePreviews: false,
      linkPeerHub: false,
      viewChanges: true,
      reviewChanges: true,
      yourSessions: 'hidden',
    },
  })

  async function invoke(
    router: Router,
    user: RequestUser,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{
    status: number
    headers: Record<string, string>
    buffer: Buffer
    text: string
    json: unknown
  }> {
    const payload = body === undefined ? '' : JSON.stringify(body)
    let status = 200
    const headers: Record<string, string> = {}
    let buffer: Buffer = Buffer.alloc(0)
    const req = {
      method,
      on(event: string, cb: (...args: unknown[]) => void) {
        if (event === 'data' && payload) cb(Buffer.from(payload))
        if (event === 'end') cb()
        return this
      },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      setHeader(name: string, value: string | number) {
        headers[name.toLowerCase()] = String(value)
      },
      end(chunk?: string | Buffer) {
        status = this.statusCode
        if (chunk === undefined) buffer = Buffer.alloc(0)
        else buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      },
    }
    await router.handle(req as never, res as never, new URL(`http://127.0.0.1${path}`), user)
    const text = buffer.toString('utf8')
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status, headers, buffer, text, json }
  }

  beforeEach(async () => {
    localDir = await mkdtemp(join(tmpdir(), 'aico-mockups-local-'))
    peerDir = await mkdtemp(join(tmpdir(), 'aico-mockups-peer-'))
    localTether = new MockupTether()
    peerTether = new MockupTether()
    peerServer = await serveRoutes((router) =>
      registerMockupRoutes(router, {
        dataDir: peerDir,
        tether: peerTether,
        host: 'nate-mbp',
      }),
    )
  })

  afterEach(async () => {
    await peerServer.close()
    await rm(localDir, { recursive: true, force: true })
    await rm(peerDir, { recursive: true, force: true })
  })

  it('parses peer lists from JSON or CSV and rejects unsafe protocols', () => {
    expect(
      parseMockupPeers(
        '[{"host":"nate-mbp","url":"http://10.20.0.5:3002/"},{"host":"bad","url":"file:///etc/passwd"}]',
      ),
    ).toEqual([{ host: 'nate-mbp', url: 'http://10.20.0.5:3002' }])
    expect(parseMockupPeers('nate-mbp=https://peer.example/,dup=http://127.0.0.1:3002')).toEqual([
      { host: 'nate-mbp', url: 'https://peer.example' },
      { host: 'dup', url: 'http://127.0.0.1:3002' },
    ])
  })

  it('scopes collaborator GET/view strictly to granted projects and blocks all mutations', async () => {
    const router = new Router()
    registerMockupRoutes(router, {
      dataDir: localDir,
      tether: localTether,
      host: 'collab-kasadis-gem',
    })

    const shared = (
      await invoke(router, ownerUser, 'POST', '/api/mockups', {
        project: 'seeyousunday',
        title: 'RSVP hero',
        html: '<!doctype html><h1>Sunday</h1>',
        ask: false,
      })
    ).json as { mockup: Mockup }
    const personal = (
      await invoke(router, ownerUser, 'POST', '/api/mockups', {
        project: 'aico',
        title: 'Personal layout',
        html: '<!doctype html><h1>Private</h1>',
        ask: false,
      })
    ).json as { mockup: Mockup }

    const nate = collabUser(['seeyousunday'])
    const listed = await invoke(router, nate, 'GET', '/api/mockups')
    expect(listed.status).toBe(200)
    expect((listed.json as { items: Mockup[] }).items.map((m) => m.project)).toEqual([
      'seeyousunday',
    ])

    const grantedProject = await invoke(router, nate, 'GET', '/api/mockups?project=seeyousunday')
    expect(grantedProject.status).toBe(200)
    expect((grantedProject.json as { items: Mockup[] }).items).toHaveLength(1)

    const deniedProject = await invoke(router, nate, 'GET', '/api/mockups?project=aico')
    expect(deniedProject.status).toBe(403)

    const viewedShared = await invoke(
      router,
      nate,
      'GET',
      `/api/mockups/${shared.mockup.id}/view?project=seeyousunday`,
    )
    expect(viewedShared.status).toBe(200)
    expect(viewedShared.text).toBe('<!doctype html><h1>Sunday</h1>')
    expect(viewedShared.headers['content-security-policy']).toBe(MOCKUP_CSP)
    expect(viewedShared.headers['x-frame-options']).toBe('SAMEORIGIN')

    const viewedPersonal = await invoke(
      router,
      nate,
      'GET',
      `/api/mockups/${personal.mockup.id}/view?project=aico`,
    )
    expect(viewedPersonal.status).toBe(403)

    // Collaborator with no projects sees nothing.
    const emptyCollab = collabUser([])
    const emptyList = await invoke(router, emptyCollab, 'GET', '/api/mockups')
    expect(emptyList.status).toBe(200)
    expect((emptyList.json as { items: Mockup[] }).items).toEqual([])
    expect(
      (await invoke(router, emptyCollab, 'GET', '/api/mockups?project=seeyousunday')).status,
    ).toBe(403)

    // All write/destructive/selection endpoints stay owner-only even for granted projects.
    expect(
      (
        await invoke(router, nate, 'POST', '/api/mockups', {
          project: 'seeyousunday',
          title: 'Injected',
          html: '<p>nope</p>',
          ask: false,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await invoke(
          router,
          nate,
          'PATCH',
          `/api/mockups/${shared.mockup.id}?project=seeyousunday`,
          {
            note: 'nope',
          },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await invoke(
          router,
          nate,
          'POST',
          `/api/mockups/${shared.mockup.id}/select?project=seeyousunday`,
          {},
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await invoke(
          router,
          nate,
          'DELETE',
          `/api/mockups/${shared.mockup.id}?project=seeyousunday`,
        )
      ).status,
    ).toBe(403)
  })

  it('aggregates 1-hop peer mockups, proxies view with sandbox headers, blocks ungranted/unknown hosts, and degrades calmly when a peer is off', async () => {
    const png = Buffer.concat([
      Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
      Buffer.from('peer image bytes'),
    ])
    // Add shared HTML, shared PNG, and an ungranted project mockup on the peer hub.
    const peerHtmlRes = await fetch(`${peerServer.base}/api/mockups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'seeyousunday',
        title: 'Peer checkout',
        html: '<!doctype html><h1>From peer</h1>',
        ask: false,
      }),
    })
    const peerHtml = ((await peerHtmlRes.json()) as { mockup: Mockup }).mockup
    const peerPngRes = await fetch(`${peerServer.base}/api/mockups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'seeyousunday',
        title: 'Peer shot',
        kind: 'image',
        data: png.toString('base64'),
        ask: false,
      }),
    })
    const peerPng = ((await peerPngRes.json()) as { mockup: Mockup }).mockup
    await fetch(`${peerServer.base}/api/mockups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'secret-personal',
        title: 'Secret',
        html: '<h1>Secret</h1>',
        ask: false,
      }),
    })

    const router = new Router()
    registerMockupRoutes(router, {
      dataDir: localDir,
      tether: localTether,
      host: 'collab-kasadis-gem',
      peers: [
        { host: 'nate-mbp', url: peerServer.base },
        { host: 'offline-peer', url: 'http://127.0.0.1:1' },
      ],
    })

    await invoke(router, ownerUser, 'POST', '/api/mockups', {
      project: 'seeyousunday',
      title: 'Local hero',
      html: '<!doctype html><h1>Local</h1>',
      ask: false,
    })

    const nate = collabUser(['seeyousunday'])
    const combined = await invoke(router, nate, 'GET', '/api/mockups')
    expect(combined.status).toBe(200)
    const body = combined.json as {
      items: (Mockup & { host?: string; remote?: boolean })[]
      offlinePeers?: string[]
    }
    expect(body.offlinePeers).toEqual(['offline-peer'])
    expect(body.items.map((m) => m.title).sort()).toEqual([
      'Local hero',
      'Peer checkout',
      'Peer shot',
    ])
    // Ungranted peer project is never leaked to the collaborator.
    expect(body.items.some((m) => m.project === 'secret-personal')).toBe(false)
    const remoteHtml = body.items.find((m) => m.id === peerHtml.id)
    expect(remoteHtml?.host).toBe('nate-mbp')
    expect(remoteHtml?.remote).toBe(true)
    expect(remoteHtml?.viewUrl).toBe(
      `/api/mockups/${peerHtml.id}/view?project=seeyousunday&host=nate-mbp`,
    )

    // Project sharing does not permit reading another collaborator's dedicated VM.
    const restricted = { ...nate, excludedHosts: new Set(['nate-mbp', 'offline-peer']) }
    const privatePeer = await invoke(router, restricted, 'GET', '/api/mockups')
    expect(privatePeer.json).toMatchObject({ items: [{ title: 'Local hero' }] })
    expect(privatePeer.json).not.toHaveProperty('offlinePeers')
    expect((await invoke(router, restricted, 'GET', remoteHtml?.viewUrl ?? '')).status).toBe(403)

    // localOnly=1 prevents peer fan-out.
    const localOnly = await invoke(router, nate, 'GET', '/api/mockups?localOnly=1')
    expect((localOnly.json as { items: Mockup[] }).items.map((m) => m.title)).toEqual([
      'Local hero',
    ])

    // Proxied HTML view enforces sandbox CSP + SAMEORIGIN.
    expect(remoteHtml).toBeDefined()
    const proxiedHtml = await invoke(router, nate, 'GET', remoteHtml?.viewUrl ?? '')
    expect(proxiedHtml.status).toBe(200)
    expect(proxiedHtml.text).toBe('<!doctype html><h1>From peer</h1>')
    expect(proxiedHtml.headers['content-security-policy']).toBe(MOCKUP_CSP)
    expect(proxiedHtml.headers['x-frame-options']).toBe('SAMEORIGIN')

    // Proxied binary image returns exact PNG bytes with image CSP.
    const proxiedPng = await invoke(
      router,
      nate,
      'GET',
      `/api/mockups/${peerPng.id}/view?project=seeyousunday&host=nate-mbp`,
    )
    expect(proxiedPng.status).toBe(200)
    expect(proxiedPng.headers['content-type']).toBe('image/png')
    expect(proxiedPng.headers['content-security-policy']).toContain('sandbox')
    expect(proxiedPng.buffer.equals(png)).toBe(true)

    // Unknown peer host is rejected (prevents SSRF); offline peer returns 502; ungranted project returns 403.
    expect(
      (
        await invoke(
          router,
          nate,
          'GET',
          `/api/mockups/${peerHtml.id}/view?project=seeyousunday&host=evil.invalid`,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await invoke(
          router,
          nate,
          'GET',
          `/api/mockups/${peerHtml.id}/view?project=seeyousunday&host=offline-peer`,
        )
      ).status,
    ).toBe(502)
    expect(
      (
        await invoke(
          router,
          nate,
          'GET',
          `/api/mockups/${peerHtml.id}/view?project=secret-personal&host=nate-mbp`,
        )
      ).status,
    ).toBe(403)
  })
})

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  collaborationCli,
  deliveryPolicy,
  productionIntent,
  recordRequest,
  selectedCheckout,
  setupRequest,
  teamRequest,
} from './collaboration'
import { main } from './main'

let home: string
it('keeps personal previews separate from exact production nominations', () => {
  const sha = 'a'.repeat(40)
  const version = 'ec35e77a-d1df-48ad-bf3d-19803d20d0cc'
  expect(productionIntent(['production', '--revision', sha])).toEqual({
    action: 'production',
    value: sha,
  })
  expect(productionIntent(['rollback', '--target', 'production', '--version', version])).toEqual({
    action: 'rollback',
    value: version,
  })
  expect(productionIntent(['rollback', '--target', 'review', '--version', version])).toBeNull()
  expect(() => productionIntent(['production', '--revision', 'HEAD'])).toThrow()
  expect(() => productionIntent(['production', '--revision', sha, '--revision', sha])).toThrow()
})
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'collab-command-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('pins the project and operation and only passes record fields to local Aico', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const request = vi.fn(async () => Response.json({ enabled: true, records: [], state: 'saved' }))
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  const record = { kind: 'decision', data: { title: 'Trial', body: 'Test the form.' } }
  await recordRequest('site', 'save', env, () => JSON.stringify(record), request)
  expect(request).toHaveBeenCalledWith('http://127.0.0.1:4040/api/projects/site/records', {
    body: JSON.stringify({ action: 'save', ...record }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    redirect: 'error',
  })
  await expect(
    recordRequest('site', 'save', env, () => '{"action":"remove"}', request),
  ).rejects.toThrow()
  await expect(recordRequest('../else', 'list', env, undefined, request)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('shows help before requiring a project and never accepts an identity in place of policy', async () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await collaborationCli('delivery', ['--help'], {})).toBe(0)
  expect(out.mock.calls[0][0]).toContain('production --revision')
  const dir = join(home, '.config/aico')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'delivery.json')
  const entry = { actor: 'editor', executor: { workflow: 'delivery.yml' } }
  writeFileSync(file, JSON.stringify({ projects: { site: entry } }), { mode: 0o600 })
  expect(deliveryPolicy('site', home)).toEqual(entry)
  expect(() => deliveryPolicy('another', home)).toThrow()
  chmodSync(file, 0o666)
  expect(() => deliveryPolicy('site', home)).toThrow()
})

it('selects a linked preview checkout and refuses another project', () => {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: home,
      stdio: 'pipe',
      env: { PATH: process.env.PATH, HOME: home },
    })
  git('init', 'site')
  git(
    '-C',
    'site',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'test',
  )
  git('-C', 'site', 'worktree', 'add', '../preview')
  git('init', 'another')
  const root = join(home, 'site')
  const preview = join(home, 'preview')
  expect(selectedCheckout(root, preview)).toBe(preview)
  expect(() => selectedCheckout(root, join(home, 'another'))).toThrow()
})

it('reports an offline sync as incomplete and keeps record bodies and older versions out of lists', async () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const head = {
    version: 'ver',
    author: 'n',
    at: 1,
    state: 'saved',
    data: { title: 'Pilot', body: 'long body' },
  }
  const item = { kind: 'note', id: 'a', heads: [head], history: [{ ...head, version: 'old' }] }
  const file = join(home, 'identity.json')
  writeFileSync(file, JSON.stringify({ runtime: { backend_port: 4400 } }))
  const env = { AICO_IDENTITY_FILE: file }
  const req = vi.fn(async () =>
    Response.json({ enabled: true, state: 'off', pending: 1, records: [item] }),
  )
  expect(await recordRequest('site', 'sync', env, undefined, req)).toBe(1)
  expect(req).toHaveBeenCalledWith(
    'http://127.0.0.1:4400/api/projects/site/records',
    expect.anything(),
  )
  const result = out.mock.calls[0][0]
  expect(result).toContain('Pilot')
  expect(result).not.toContain('long body')
  expect(result).not.toContain('old')
  expect(await recordRequest('site', 'list', env, undefined, req, { id: 'a' })).toBe(0)
  expect(out.mock.calls[1][0]).toContain('long body')
  expect(out.mock.calls[1][0]).not.toContain('old')
  expect(await recordRequest('site', 'list', env, undefined, req, { history: true })).toBe(0)
  expect(out.mock.calls[2][0]).toContain('old')
})

it('drains a long Setup Assist thread into a slow pipe before exiting', async () => {
  const { openTasksDb, Registry } = await import('@aico/tasks')
  const tasksDb = join(home, 'tasks.db')
  const db = openTasksDb(tasksDb)
  new Registry(db).register({ id: 'site', root: join(home, 'site') })
  db.close()
  const id = '12345678-1234-4234-8234-123456789abc'
  const cli = join(home, 'checks.mjs')
  // Hold stdout for one event loop turn so the test doesn't depend on OS pipe capacity.
  await build({
    entryPoints: [join(import.meta.dirname, 'main.ts')],
    platform: 'node',
    format: 'esm',
    bundle: true,
    outfile: cli,
    banner: {
      js: `globalThis.fetch = async () => {
        process.stdout.cork()
        setImmediate(() => process.stdout.uncork())
        const events = Array.from({length: 200}, (_, i) => ({i, detail: 'x'.repeat(512)}))
        return Response.json({owner: true, threads: [{id: '${id}', events}]})
      }`,
    },
  })
  const result = execFileSync(process.execPath, [cli, 'setup-assist', 'show', id], {
    env: { HOME: home, AICO_TASKS_DB: tasksDb, AICO_PROJECT_ID: 'site', AICO_WEB_PORT: '4040' },
    encoding: 'utf8',
    stdio: 'pipe',
  })
  expect(JSON.parse(result).events.at(-1)).toEqual({ i: 199, detail: 'x'.repeat(512) })
})

it('sends setup replies from stdin to the project thread on this hub and prints only a receipt', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const id = '12345678-1234-4234-8234-123456789abc'
  const request = vi.fn(async () =>
    Response.json({
      thread: { id, updatedAt: 100, closed: false, events: [{ id, detail: 'private detail' }] },
    }),
  )
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  expect(await setupRequest('site', ['reply', id], env, () => 'Check the VM.\n', request)).toBe(0)
  expect(request).toHaveBeenCalledWith(
    new URL('http://127.0.0.1:4040/api/setup-assist?project=site&id=' + id),
    expect.objectContaining({
      redirect: 'error',
      method: 'POST',
      body: JSON.stringify({ action: 'reply', id, project: 'site', detail: 'Check the VM.' }),
    }),
  )
  expect(output).toHaveBeenCalledWith(
    JSON.stringify({ id, updatedAt: 100, closed: false, eventId: id }),
  )
  await expect(
    setupRequest('site', ['reply', id, 'extra'], env, () => '', request),
  ).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('binds a reply to a report in the body and surfaces a conflict without a receipt', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const id = '12345678-1234-4234-8234-123456789abc'
  const forReport = '11111111-1234-4234-8234-123456789abc'
  const detail = 'Check the VM.'
  const conflict = 'A newer report arrived.'
  const request = vi.fn(async () => Response.json({ detail: conflict }, { status: 409 }))
  const reply = (args: string[]) =>
    setupRequest('site', args, { AICO_WEB_PORT: '4040' }, () => detail, request)
  expect(await reply(['reply', id, '--for-report', forReport])).toBe(1)
  expect(request).toHaveBeenCalledWith(
    new URL(`http://127.0.0.1:4040/api/setup-assist?project=site&id=${id}`),
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ action: 'reply', id, project: 'site', forReport, detail }),
    }),
  )
  expect(error).toHaveBeenCalledWith(conflict)
  expect(output).not.toHaveBeenCalled()
  for (const args of [
    ['reply', id, '--for-report'],
    ['reply', id, '--for-report', 'bad'],
    ['reply', id, '--after', forReport],
    ['wait', id, '--for-report', forReport],
  ])
    await expect(reply(args)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('sends files to local Aico for enrollment without choosing a login from the file', async () => {
  const print = vi.spyOn(console, 'log').mockImplementation(() => {})
  const message = vi.spyOn(console, 'error').mockImplementation(() => {})
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        device: { name: 'workstation', publicKey: 'public' },
        code: 'ABCD',
        editors: [{ email: 'private' }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ enabled: true, state: 'applied', records: [] }))
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  expect(await recordRequest('site', 'device', env, undefined, request)).toBe(0)
  expect(print.mock.calls).toEqual([[JSON.stringify({ name: 'workstation', publicKey: 'public' })]])
  expect(message.mock.calls[0][0]).toContain('ABCD')
  const file = JSON.stringify({ projects: { site: {} } })
  expect(
    await recordRequest('site', 'enroll', env, () => file, request, {}, { code: 'ABCD' }),
  ).toBe(0)
  expect(request).toHaveBeenLastCalledWith(
    'http://127.0.0.1:4040/api/projects/site/records/pairing',
    {
      body: JSON.stringify({ action: 'enroll', file, code: 'ABCD' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      redirect: 'error',
    },
  )
})

it('waits from a setup receipt locally and rejects missing or misplaced cursors', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const id = '12345678-1234-4234-8234-123456789abc'
  const after = '11111111-1234-4234-8234-123456789abc'
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  const result = { id, closed: false, events: [{ state: 'passed' }] }
  const request = vi.fn(async () => Response.json(result))
  expect(await setupRequest('site', ['wait', id, '--after', after], env, undefined, request)).toBe(
    0,
  )
  expect(request).toHaveBeenCalledWith(
    new URL(
      'http://127.0.0.1:4040/api/setup-assist/wait?project=site&id=' + id + '&after=' + after,
    ),
    { redirect: 'error' },
  )
  expect(output).toHaveBeenCalledWith(JSON.stringify(result))
  for (const args of [
    ['wait', id, '--after'],
    ['wait', id, '--after', 'bad'],
    ['show', id, '--after', after],
  ])
    await expect(setupRequest('site', args, env, undefined, request)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})

it('lets support wait through progress with or without a cursor', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const id = '12345678-1234-4234-8234-123456789abc'
  const after = '11111111-1234-4234-8234-123456789abc'
  const result = { id, closed: false, events: [{ state: 'passed' }, { state: 'blocked' }] }
  const request = vi.fn(async () => Response.json(result))
  const run = (...args: string[]) =>
    setupRequest('site', args, { AICO_WEB_PORT: '4040' }, undefined, request)
  const url = 'http://127.0.0.1:4040/api/setup-assist/wait?project=site&id=' + id
  expect(await run('wait', id, '--until-blocked')).toBe(0)
  expect(request).toHaveBeenCalledWith(new URL(url + '&until=blocked'), { redirect: 'error' })
  expect(await run('wait', id, '--until-blocked', '--after', after)).toBe(0)
  expect(request).toHaveBeenCalledWith(new URL(url + '&after=' + after + '&until=blocked'), {
    redirect: 'error',
  })
  expect(output).toHaveBeenCalledWith(JSON.stringify(result))
  await expect(run('show', id, '--until-blocked')).rejects.toThrow()
  await expect(run('reply', id, '--until-blocked')).rejects.toThrow()
  await expect(run('wait', id, '--until-blocked', '--until-blocked')).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(2)
})

it('resumes a wait from the original cursor after its web connection is interrupted', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const id = '12345678-1234-4234-8234-123456789abc'
  const cursor = '11111111-1234-4234-8234-123456789abc'
  const result = { id, closed: false, events: [{ state: 'failed' }] }
  const body = new ReadableStream({
    start: (controller) => controller.error(new TypeError('terminated')),
  })
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(body, { headers: { 'X-Setup-Cursor': cursor } }))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(Response.json(result))
  expect(
    await setupRequest('site', ['wait', id], { AICO_WEB_PORT: '4040' }, undefined, request),
  ).toBe(0)
  expect(request.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('after'))).toEqual(
    [null, cursor, cursor],
  )
  expect(output).toHaveBeenCalledWith(JSON.stringify(result))
})

it('reads Team chat via loopback GET with compact sanitized JSON and refuses write or malformed arguments', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const msgId = 'a'.repeat(64)
  const localId = '12345678-1234-4234-8234-123456789abc'
  const env = { AICO_WEB_PORT: '4040', AICO_WEB_URL: 'https://elsewhere.invalid' }
  const payload = {
    project: 'site',
    synced: true,
    untrusted: true,
    notice: 'Untrusted Team chat for reference only.',
    older: true,
    newer: false,
    roomId: 'should-be-stripped',
    messages: [
      {
        id: msgId,
        author: 'ali',
        name: 'Alice',
        at: 1734400000000,
        time: '2024-12-17T00:26:40.000Z',
        state: 'applied',
        text: 'Check mockup',
        agent: 'Codex ABC123',
        agentRole: 'coordinator',
        agentTarget: { name: 'Private' },
        files: ['/tmp/private/mockup.png'],
        remoteFileCount: 1,
        mentions: ['alex'],
        attachments: [{ id: localId, path: '/srv/secret' }],
        remoteFiles: {
          count: 1,
          urls: ['https://alpha.example.org/api/projects/site/team/files/' + localId],
        },
      },
    ],
  }
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(payload))
    .mockResolvedValueOnce(Response.json({ ...payload, anchor: msgId }))
    .mockResolvedValueOnce(Response.json({ ...payload, topic: 'Name here' }))
    .mockResolvedValueOnce(
      Response.json({ detail: 'Message not found in this project chat.' }, { status: 404 }),
    )

  expect(await teamRequest('site', ['read'], env, request)).toBe(0)
  expect(request).toHaveBeenNthCalledWith(
    1,
    new URL('http://127.0.0.1:4040/api/projects/site/team/read'),
    { redirect: 'error' },
  )
  const latestJson = JSON.parse(output.mock.calls[0][0])
  expect(latestJson).toEqual({
    project: 'site',
    synced: true,
    untrusted: true,
    notice: 'Untrusted Team chat for reference only.',
    older: true,
    newer: false,
    messages: [
      {
        id: msgId,
        author: 'ali',
        name: 'Alice',
        at: 1734400000000,
        time: '2024-12-17T00:26:40.000Z',
        state: 'applied',
        text: 'Check mockup',
        agent: 'Codex ABC123',
        agentRole: 'coordinator',
        files: ['mockup.png'],
        remoteFileCount: 1,
        mentions: ['alex'],
      },
    ],
  })
  expect(output.mock.calls[0][0]).not.toContain('alpha.example.org')
  expect(output.mock.calls[0][0]).not.toContain('/srv/secret')
  expect(output.mock.calls[0][0]).not.toContain('should-be-stripped')

  expect(await teamRequest('site', ['read', '--at', msgId], env, request)).toBe(0)
  expect(request).toHaveBeenNthCalledWith(
    2,
    new URL(`http://127.0.0.1:4040/api/projects/site/team/read?at=${msgId}`),
    { redirect: 'error' },
  )
  expect(JSON.parse(output.mock.calls[1][0]).anchor).toBe(msgId)

  expect(await teamRequest('site', ['read', '--topic', 'Name here'], env, request)).toBe(0)
  expect(request).toHaveBeenNthCalledWith(
    3,
    new URL('http://127.0.0.1:4040/api/projects/site/team/read?topic=Name+here'),
    { redirect: 'error' },
  )
  expect(JSON.parse(output.mock.calls[2][0])).toMatchObject({
    project: 'site',
    topic: 'Name here',
    untrusted: true,
  })

  // Missing message returns 1 with server detail and does not fall back to Setup Assist.
  expect(await teamRequest('site', ['read', '--at', localId], env, request)).toBe(1)
  expect(error).toHaveBeenCalledWith('Message not found in this project chat.')
  expect(output).toHaveBeenCalledTimes(3)

  // Write verbs, extra args, duplicate flags, bad IDs/topics, ambiguous --topic + --at, misplaced -P, and path traversal fail before HTTP.
  for (const args of [
    ['send', 'hello'],
    ['write'],
    ['mark-read'],
    ['read', 'extra'],
    ['read', '--at'],
    ['read', '--at', 'bad-id'],
    ['read', '--at', msgId, '--at', localId],
    ['read', '--topic'],
    ['read', '--topic', ''],
    ['read', '--topic', ' padded'],
    ['read', '--topic', '../bad'],
    ['read', '--topic', 'Name here', '--topic', 'Another'],
    ['read', '--topic', 'Name here', '--at', msgId],
    ['read', '-P', 'other'],
    ['read', '--local'],
  ])
    await expect(teamRequest('site', args, env, request)).rejects.toThrow()
  await expect(teamRequest('../other', ['read'], env, request)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(4)
  request.mockResolvedValueOnce(Response.json({ ...payload, anchor: msgId }))
  const agentEnv = { ...env, AICO_WIDGET_ID: 'aabb1234' }
  const scoped = ['read', '--at', msgId, '--agent']
  await expect(teamRequest('site', scoped, env, request)).rejects.toThrow()
  await expect(teamRequest('site', ['read', '--agent'], agentEnv, request)).rejects.toThrow()
  expect(await teamRequest('site', scoped, agentEnv, request)).toBe(0)
  expect(request).toHaveBeenLastCalledWith(
    new URL('http://127.0.0.1:4040/api/projects/site/team/agent-read'),
    {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: msgId, session: 'aabb1234' }),
    },
  )
  request.mockResolvedValueOnce(Response.json({ ...payload, anchor: msgId, nextBefore: msgId }))
  expect(
    await teamRequest(
      'site',
      [...scoped, '--search', 'Review', '--before', localId],
      agentEnv,
      request,
    ),
  ).toBe(0)
  expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toEqual({
    session: 'aabb1234',
    at: msgId,
    search: 'Review',
    before: localId,
  })
  for (const args of [
    [...scoped, '--before', 'invalid'],
    [...scoped, '--search', ' '],
    ['reply', '--at', msgId, '--search', 'text'],
  ]) {
    await expect(teamRequest('site', args, agentEnv, request)).rejects.toThrow()
  }
})

it('posts a reply only from the addressed local session and takes its text from stdin', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const at = 'a'.repeat(64)
  const message = 'b'.repeat(64)
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ at, message, agent: 'ignored' }))
  const env = {
    AICO_WEB_URL: 'https://outside.example.org',
    AICO_WEB_PORT: '4040',
    AICO_WIDGET_ID: 'aico-widget-aabb1234',
  }
  const input = vi.fn(() => '  Synthetic reply\n')
  await expect(
    teamRequest(
      'site',
      ['reply', '--at', at],
      { ...env, AICO_WIDGET_ID: undefined },
      request,
      input,
    ),
  ).rejects.toThrow()
  await expect(
    teamRequest('site', ['reply', '--at', at, '--topic', 'Other'], env, request, input),
  ).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  expect(input).not.toHaveBeenCalled()
  expect(await teamRequest('site', ['reply', '--at', at, '--agent'], env, request, input)).toBe(0)
  expect(request).toHaveBeenCalledWith(
    new URL('http://127.0.0.1:4040/api/projects/site/team/agent-reply'),
    {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at, session: 'aabb1234', text: 'Synthetic reply' }),
    },
  )
  expect(JSON.parse(output.mock.calls[0][0])).toEqual({ at, message })
  output.mockRestore()
})

it('retracts only an exact message with session proof and never consumes stdin', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const env = { AICO_WEB_PORT: '4040', AICO_WIDGET_ID: 'aabb1234' }
  const at = 'a'.repeat(64)
  const args = ['retract', '--at', at]
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ message: at, retracted: true }))
    .mockResolvedValueOnce(Response.json({ message: 'b'.repeat(64), retracted: true }))
  const input = vi.fn()
  await expect(teamRequest('site', args, {}, request, input)).rejects.toThrow()
  await expect(teamRequest('site', ['retract'], env, request, input)).rejects.toThrow()
  expect(await teamRequest('site', args, env, request, input)).toBe(0)
  expect(String(request.mock.calls[0][0])).toMatch(/team\/agent-retract$/)
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    at,
    session: env.AICO_WIDGET_ID,
  })
  expect(JSON.parse(output.mock.calls[0][0])).toEqual({ message: at, retracted: true })
  await expect(teamRequest('site', args, env, request, input)).rejects.toThrow()
  expect(input).not.toHaveBeenCalled()
  output.mockRestore()
})

it('posts an attributed update from a local session with an optional topic and retry ID', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const message = 'a'.repeat(64)
  const id = '12345678-1234-4234-8234-123456789abc'
  const topic = 'Release plan'
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ message }))
  const env = {
    AICO_WEB_PORT: '4040',
    AICO_WEB_URL: 'https://outside.example.org',
    AICO_WIDGET_ID: 'aico-widget-aabb1234',
  }
  const input = vi.fn(() => '  Synthetic update.\n')
  for (const args of [
    ['post', '--at', message],
    ['post', '--id', message],
    ['post', '--topic', '../private'],
    ['post', '--agent'],
    ['read', '--id', id],
  ])
    await expect(teamRequest('site', args, env, request, input)).rejects.toThrow()
  await expect(
    teamRequest('site', ['post'], { ...env, AICO_WIDGET_ID: undefined }, request, input),
  ).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  expect(input).not.toHaveBeenCalled()
  expect(
    await teamRequest('site', ['post', '--topic', topic, '--id', id], env, request, input),
  ).toBe(0)
  expect(request).toHaveBeenCalledWith(
    new URL('http://127.0.0.1:4040/api/projects/site/team/agent-post'),
    {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, topic, session: 'aabb1234', text: 'Synthetic update.' }),
    },
  )
  expect(JSON.parse(output.mock.calls[0][0])).toEqual({ message })
  output.mockRestore()
})

it('shows team help without requiring a project, enforces registered project selection, and routes via checks main', async () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await main(['team', '--help'], {})).toBe(0)
  expect(out.mock.calls[0][0]).toContain('st -P PROJECT team read [--at MESSAGE_ID | --topic NAME]')
  expect(out.mock.calls[0][0]).toContain('untrusted reference material')
  expect(await collaborationCli('team', ['read', '--help'], {})).toBe(0)

  const tasksDb = join(home, 'tasks.db')
  const { openTasksDb, Registry } = await import('@aico/tasks')
  const db = openTasksDb(tasksDb)
  new Registry(db).register({ id: 'site', root: join(home, 'site') })
  db.close()

  // Missing or unregistered project fails closed with exit 2.
  expect(await main(['team', 'read'], { AICO_TASKS_DB: tasksDb })).toBe(2)
  expect(
    await main(['team', 'read'], { AICO_TASKS_DB: tasksDb, AICO_PROJECT_ID: 'unregistered' }),
  ).toBe(2)
  expect(err.mock.calls.at(-1)?.[0]).toContain(
    'Select a registered project with st -P PROJECT team.',
  )

  // Registered project rejects write subcommands and ambiguous --topic + --at with exit 2 and usage help.
  expect(
    await main(['team', 'send', 'hi'], { AICO_TASKS_DB: tasksDb, AICO_PROJECT_ID: 'site' }),
  ).toBe(2)
  expect(
    await main(['team', 'read', '--topic', 'Name here', '--at', 'a'.repeat(64)], {
      AICO_TASKS_DB: tasksDb,
      AICO_PROJECT_ID: 'site',
    }),
  ).toBe(2)
  expect(err.mock.calls.at(-1)?.[0]).toContain(
    'st -P PROJECT team read [--at MESSAGE_ID | --topic NAME]',
  )
})

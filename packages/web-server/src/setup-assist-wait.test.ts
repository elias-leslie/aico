import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it, onTestFinished } from 'vitest'
import { Router } from './http'
import { registerSetupWait } from './setup-assist-wait'
import { type RequestUser, resolvePermissions } from './users'

it('streams only participant reports after a reply and wakes the local owner on close', async () => {
  const id = randomUUID()
  const cursor = randomUUID()
  const thread = {
    closed: false,
    events: [
      { id: randomUUID(), state: 'passed' },
      { id: cursor, state: 'reply' },
    ],
  }
  const router = new Router()
  let allowed = true
  const changed = registerSetupWait(
    router,
    {
      setupThreads: (_, project, key) =>
        project === 'site' && key === id ? [JSON.stringify(thread)] : [],
    },
    () => (allowed ? [{ id: 'site' }] : []),
  )
  const user: RequestUser = {
    role: 'owner',
    name: 'owner',
    email: null,
    mode: 'local',
    multiUser: true,
    permissions: resolvePermissions('owner', {}),
  }
  const server = createServer((req, res) => {
    void router.handle(req, res, new URL(req.url ?? '/', 'http://localhost'), user)
  })
  server.listen(0, '127.0.0.1')
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  const url = 'http://127.0.0.1:' + address.port + '/api/setup-assist/wait?project=site&id=' + id
  expect((await fetch(url, { headers: { origin: 'https://remote.invalid' } })).status).toBe(403)
  expect((await fetch(url.replace('project=site', 'project=other'))).status).toBe(404)
  expect((await fetch(url + '&after=' + randomUUID())).status).toBe(404)
  const waiting = await fetch(url)
  expect(waiting.status).toBe(200)
  expect(waiting.headers.get('X-Setup-Cursor')).toBe(cursor)
  const report = { id: randomUUID(), state: 'working' }
  thread.events.push(report)
  thread.events.push({ id: randomUUID(), state: 'reply' })
  expect(changed(id, cursor)).toBeUndefined()
  const expected = { id, closed: false, events: [report] }
  expect(await waiting.json()).toEqual(expected)
  expect(await (await fetch(url + '&after=' + cursor)).json()).toEqual(expected)

  // A wait that loses access can neither read the failure nor suppress support.
  const revoked = await fetch(url + '&after=' + report.id)
  allowed = false
  const failure = { id: randomUUID(), state: 'failed' }
  thread.events.push(failure)
  expect(changed(id, failure.id)).toBeUndefined()
  expect(await revoked.json()).toEqual({ detail: 'Setup thread unavailable.' })
  allowed = true
  const close = await fetch(url + '&after=' + failure.id)
  thread.closed = true
  changed(id)
  expect(await close.json()).toEqual({ id, closed: true, events: [] })
})

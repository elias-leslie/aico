import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import { expect, it, onTestFinished, vi } from 'vitest'
import { frontedBy } from './service-primary'

async function listen(listener: RequestListener) {
  const server = createServer(listener)
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function pair(maxBodyBytes = 16) {
  const accepted: string[] = []
  const local: string[] = []
  const sockets = new Set<Socket>()
  const primary = await listen(async (req, res) => {
    sockets.add(req.socket)
    accepted.push(await text(req))
    if (req.url === '/drop') return req.socket.destroy()
    res.end('primary')
  })
  const taken = vi.fn()
  const standby = await listen(
    frontedBy(
      primary,
      async (req, res) => {
        local.push(await text(req))
        res.end('standby')
      },
      { maxBodyBytes, taken },
    ),
  )
  return { standby, accepted, local, sockets, taken }
}

it.each([false, true])('never replays a POST on reply loss (reuse %s)', async (reuse) => {
  const { standby, accepted, local, sockets, taken } = await pair()
  if (reuse) {
    expect(await (await fetch(standby)).text()).toBe('primary')
    taken.mockClear()
  }
  const response = await fetch(`${standby}/drop`, { method: 'POST', body: 'open ask' })
  expect(sockets.size).toBe(1)
  expect(accepted).toEqual(reuse ? ['', 'open ask'] : ['open ask'])
  expect(local).toEqual([])
  expect(taken).not.toHaveBeenCalled()
  expect(response.status).toBe(502)
  expect(await response.json()).toMatchObject({
    detail: expect.stringContaining('may have completed'),
  })
  expect(await (await fetch(standby)).text()).toBe('primary')
})

it('can answer a dropped GET locally without marking the primary down', async () => {
  const { standby, sockets } = await pair()
  expect(await (await fetch(standby)).text()).toBe('primary')
  expect(await (await fetch(`${standby}/drop`)).text()).toBe('standby')
  expect(sockets.size).toBe(1)
  expect(await (await fetch(standby)).text()).toBe('primary')
})

it('rejects an oversized body without delivering an empty request to either handler', async () => {
  const { standby, accepted, local } = await pair(2)
  const response = await fetch(standby, { method: 'POST', body: 'abc' })
  expect(local).toEqual([])
  expect(accepted).toEqual([])
  expect(response.status).toBe(413)
  expect(await response.json()).toEqual({ detail: 'Request body too large' })
  expect((await fetch(standby, { method: 'POST', body: 'ab' })).status).toBe(200)
  expect(accepted).toEqual(['ab'])
})

import { expect, it, vi } from 'vitest'
import { coordinate } from './coordinate'

it('binds a guest handoff to its chosen host without routing the request to that address', async () => {
  const io = {
    port: 9876,
    widget: '11111111',
    fetcher: vi.fn<typeof fetch>(async () => new Response('{}')),
    readStdin: vi.fn(),
    out: vi.fn(),
    err: vi.fn(),
  }
  for (const target of ['22222222@', '22222222@a@b', '22222222@guest/path', '22222222@host:80'])
    expect(await coordinate(['request', target], io)).toBe(2)
  expect(io.fetcher).not.toHaveBeenCalled()
  expect(await coordinate(['request', '22222222@collab-mac'], io)).toBe(0)
  expect(await coordinate(['request', '22222222'], io)).toBe(0)
  expect(await coordinate(['request', 'Nova@collab-mac'], io)).toBe(0)
  const request = { action: 'request', session: io.widget, target: '22222222' }
  expect(
    io.fetcher.mock.calls.map(([url, options]) => [url, JSON.parse(String(options?.body))]),
  ).toEqual([
    ['http://127.0.0.1:9876/api/agent-coordination', { ...request, targetHost: 'collab-mac' }],
    ['http://127.0.0.1:9876/api/agent-coordination', request],
    [
      'http://127.0.0.1:9876/api/agent-coordination',
      { ...request, target: 'Nova', targetHost: 'collab-mac' },
    ],
  ])
  expect(io.readStdin).not.toHaveBeenCalled()
})

it('only sends stdin to local Aico with this widget and refuses a redirect', async () => {
  const id = 'b'.repeat(32)
  const fetcher = vi.fn(async () => new Response('{}'))
  const io = {
    port: 9876,
    widget: 'aico-widget-abcd1234',
    fetcher,
    readStdin: vi.fn(async () => 'example note'),
    out: vi.fn(),
    err: vi.fn(),
  }
  expect(await coordinate(['send', id], { ...io, widget: undefined })).toBe(1)
  expect(await coordinate(['send', id, 'text'], io)).toBe(2)
  expect(await coordinate(['send', id, '--source-key', 'bad key'], io)).toBe(2)
  expect(io.readStdin).not.toHaveBeenCalled()
  expect(await coordinate(['send', id, '--source-key', 'test-1'], io)).toBe(0)
  expect(fetcher).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      body: JSON.stringify({
        session: 'abcd1234',
        action: 'send',
        id,
        text: 'example note',
        sourceKey: 'test-1',
      }),
    }),
  )
  expect(await coordinate(['send', id], io)).toBe(0)
  expect(fetcher).toHaveBeenCalledWith(
    'http://127.0.0.1:9876/api/agent-coordination',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ session: 'abcd1234', action: 'send', id, text: 'example note' }),
    }),
  )
})

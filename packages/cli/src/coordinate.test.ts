import { expect, it, vi } from 'vitest'
import { coordinate } from './coordinate'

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
  expect(io.readStdin).not.toHaveBeenCalled()
  expect(await coordinate(['send', id], io)).toBe(0)
  expect(fetcher).toHaveBeenCalledWith(
    'http://127.0.0.1:9876/api/agent-coordination',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ action: 'send', session: 'abcd1234', id, text: 'example note' }),
    }),
  )
})

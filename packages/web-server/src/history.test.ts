import type { HistoryEvent } from '@aico/tether-client'
import { describe, expect, it, vi } from 'vitest'
import { chatEvents } from './history'
import { eventImages, historyImages } from './history-images'

const message = (role: string, content: unknown) => ({
  seq: 0,
  role,
  model: 'test-model',
  turn: 1,
  at: '2026-11-04T00:00:00Z',
  stop_reason: null,
  content,
  meta: {},
  outcome: null,
  input: null,
  cache_read: null,
  cache_write: null,
  output: null,
})
describe('retained chat history', () => {
  it('projects text, thinking, calls, results and image markers without exposing image data', () => {
    const page = chatEvents(
      [
        message('user', 'A question'),
        message('assistant', [
          { type: 'thinking', thinking: 'A thought' },
          { type: 'toolCall', name: 'read', arguments: { path: '/scratch/test' } },
        ]),
        message('toolResult', [{ type: 'text', text: 'A result' }]),
        message('user', [{ type: 'image', data: 'not-a-real-image' }]),
        message('assistant', [{ type: 'text', text: 'An answer' }]),
      ],
      {},
    )
    expect(page.items.map((e) => [e.offset, e.role, e.kind, e.text])).toEqual([
      [0, 'user', 'text', 'A question'],
      [1, 'assistant', 'thinking', 'A thought'],
      [2, 'assistant', 'tool_call', '{"path":"/scratch/test"}'],
      [3, 'tool', 'tool_result', 'A result'],
      [4, 'user', 'note', 'Image attachment'],
      [5, 'assistant', 'text', 'An answer'],
    ])
    expect(page.items[2].tool).toBe('read')
    expect(JSON.stringify(page)).not.toContain('not-a-real-image')
    expect(chatEvents([], {})).toEqual({ items: [], size: 0, older: null, newer: null })
  })

  it('hides known token shapes in retained messages', () => {
    const token = `ghp_${'Fake0123456789abcdefghijklmnopqrstuv'}`
    const page = chatEvents(
      [
        message('assistant', [
          { type: 'toolCall', name: 'bash', arguments: { command: `echo ${token}` } },
        ]),
      ],
      {},
    )
    expect(JSON.stringify(page)).not.toContain('Fake0123456789')
  })
})

describe('images in the transcript', () => {
  it('preserves the order across pages without treating tool listings as links', async () => {
    const read = vi.fn(async (before?: number) => ({
      size: 100,
      newer: null,
      older: before === undefined ? 40 : null,
      items:
        before === undefined
          ? [
              event('tool_result', '/skip.png'),
              event('tool_call', '/repo/screen 1.jpg', 'Read'),
              event('text', '[final](sandbox:/out/ready%20now.png)'),
            ]
          : [
              event('text', '~/a.png and https://other.net/unrelated.png and /notes/one.jpg'),
              event('tool_call', '{"path":"/tmp/demo.webp"}', 'view_image'),
              event('text', '~/a.png'),
              event('thinking', '/skip.png'),
              event('tool_call', 'image(await tools.view_image({path:"/x/test.png"}))', 'exec'),
            ],
    }))
    expect(await historyImages(read, () => false)).toEqual([
      '~/a.png',
      '/tmp/demo.webp',
      '/x/test.png',
      '/repo/screen 1.jpg',
      '/out/ready now.png',
    ])
    expect(read).toHaveBeenLastCalledWith(40)
  })
  it('never resolves a dynamic suffix as a path or follows an external file URL', () => {
    expect(
      eventImages(
        event('tool_call', 'image(await tools.view_image({path:folder+"/tmp.png"}))', 'exec'),
      ),
    ).toEqual([])
    expect(eventImages(event('text', 'file://other/private.png'))).toEqual([])
    expect(eventImages(event('tool_call', 'cat /wrong.png', 'shell'))).toEqual([])
  })
})
function event(kind: HistoryEvent['kind'], text: string, tool?: string): HistoryEvent {
  return { kind, text, tool, role: 'assistant', offset: 0, at: null }
}

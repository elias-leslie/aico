import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { setFilesOpener } from '@/lib/files-opener'
import { MessageText } from './MessageText'

it('opens a reply’s documents in Files and web addresses in the browser', () => {
  const open = vi.fn()
  setFilesOpener(open)
  try {
    const { getByRole, container } = render(
      <MessageText
        text={
          '**[Reviewed invoice](sandbox:/mnt/data/Invoice%20Draft.pdf)** · [Notes](~/notes.md) · ![Photo](/tmp/image.png)\n[Site](https://example.org/) and https://example.org/draft?x=123.'
        }
      />,
    )
    for (const name of ['Reviewed invoice', 'Notes', 'Photo'])
      fireEvent.click(getByRole('button', { name }))
    expect(open.mock.calls).toEqual([
      [{ kind: 'path', path: '/mnt/data/Invoice Draft.pdf' }],
      [{ kind: 'path', path: '~/notes.md' }],
      [{ kind: 'path', path: '/tmp/image.png' }],
    ])
    expect(container.querySelector('img')).toBeNull()
    expect(Array.from(container.querySelectorAll('a'), (a) => a.href)).toEqual([
      'https://example.org/',
      'https://example.org/draft?x=123',
    ])
  } finally {
    setFilesOpener(null)
  }
})

it('keeps code examples and an unfinished link literal until the link arrives', () => {
  const text =
    '`/tmp/demo.txt`\n```txt\nhttps://example.org/\n```\n[Mockup](sandbox:/tmp/view.html'
  const { container, rerender, getByRole } = render(<MessageText text={text} />)
  expect(container.querySelector('button,a')).toBeNull()
  expect(container).toHaveTextContent('[Mockup](sandbox:/tmp/view.html')
  rerender(<MessageText text={text + ')'} />)
  expect(getByRole('button', { name: 'Mockup' })).toBeVisible()
})

it('renders emphasis without changing code or interpreting HTML', () => {
  const { container } = render(
    <MessageText
      text={
        '**First** and *second* with `**literal**`.\n```txt\n**code**\n```\n<img src=x onerror=alert(1)>'
      }
    />,
  )
  expect(container.querySelector('strong')).toHaveTextContent('First')
  expect(container.querySelector('em')).toHaveTextContent('second')
  expect(container.querySelector('code')).toHaveTextContent('**literal**')
  expect(container.querySelector('pre')).toHaveTextContent('**code**')
  expect(container.querySelector('img')).toBeNull()
  expect(container).toHaveTextContent('<img src=x onerror=alert(1)>')
})

it.each(['**First', '*First', '`First'])(
  'keeps every character of an unfinished streamed marker: %s',
  (text) => {
    const { container } = render(<MessageText text={text} />)
    expect(container.textContent).toBe(text)
  },
)

it('keeps an open code block readable while the reply is streaming or stopped', () => {
  const { container } = render(<MessageText text={'```ts\nconst value = 1'} />)
  expect(container.querySelector('pre code')).toHaveTextContent(
    'const value = 1',
  )
  expect(container).not.toHaveTextContent('```ts')
})

it('sends the exact absolute report destination to Files, leaving punctuation and quoted code alone', () => {
  const open = vi.fn()
  setFilesOpener(open)
  try {
    const pdf = '/mnt/data/SeeYouSunday-Security-and-Performance-2026-12-24.pdf'
    const label = 'SeeYouSunday Security & Performance Report (PDF)'
    const { getByRole, container } = render(
      <MessageText text={`[${label}](${pdf}).\n\x60${pdf}\x60`} />,
    )
    fireEvent.click(getByRole('button', { name: label }))
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'path', path: pdf })
    expect(container.querySelector('code')).toHaveTextContent(pdf)
  } finally {
    setFilesOpener(null)
  }
})

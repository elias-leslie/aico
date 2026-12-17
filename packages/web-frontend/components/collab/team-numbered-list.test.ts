// @vitest-environment node

import { expect, it } from 'vitest'
import {
  nextNumberedItem,
  numberedDraft,
  numberedMessage,
} from './team-numbered-list'

it('starts an empty list without creating a sendable message', () => {
  expect(numberedDraft('')).toEqual({ text: '1. ', caret: 3 })
  expect(numberedMessage('1. ')).toBe('')
  expect(numberedMessage(' \r\n  ')).toBe('')
})

it('turns dictated paragraphs and existing numbering into one list', () => {
  const value = '  First sentence. Still first.\r\n \r\n 7) Second\r8. Third\n'
  const text = '1. First sentence. Still first.\n2. Second\n3. Third'
  expect(numberedDraft(value)).toEqual({ text, caret: text.length })
  expect(numberedDraft(text).text).toBe(text)
  expect(numberedMessage(value)).toBe(text)
})

it('accepts a numbered paste at the waiting marker without doubling it', () => {
  const value = '1. Start\n2. 1. Check fonts\n2) Review contrast'
  const text = '1. Start\n2. Check fonts\n3. Review contrast'
  const caret = value.indexOf('fonts')
  expect(numberedDraft(value, caret)).toEqual({
    text,
    caret: text.indexOf('fonts'),
  })
})

it('preserves dates, numbers, links and mentions', () => {
  const lines = [
    '2026. Looking back',
    '2026-12-17',
    '12.17.2026 at noon',
    '17. 12. 2026 at noon',
    '3.14 seconds',
    '1.example.org',
    'https://example.org/2.5?q=4',
    '@Nate check 2.0',
  ]
  const text = lines.map((line, i) => `${i + 1}. ${line}`).join('\n')
  expect(numberedDraft(lines.join('\n')).text).toBe(text)
  expect(numberedMessage(text)).toBe(text)
  expect(numberedMessage('1. 42.')).toBe('1. 42.')
})

it('maps the caret through CRLF, removed blank lines and emoji', () => {
  const value = 'Hi\r\n\r\n  🙂 hello\r\nNext'
  const text = '1. Hi\n2. 🙂 hello\n3. Next'
  expect(numberedDraft(value, value.indexOf('hello'))).toEqual({
    text,
    caret: text.indexOf('hello'),
  })
})

it('splits at the caret and preserves following items', () => {
  const value = '1. Plan\n2. Draft Review\n3. Ship'
  const text = '1. Plan\n2. Draft\n3. Review\n4. Ship'
  expect(nextNumberedItem(value, value.indexOf('Review'))).toEqual({
    text,
    caret: text.indexOf('Review'),
  })
})

it('replaces a selection with a break, including across items', () => {
  const value = '1. Plan today\n2. Then test\n3. Ship'
  const text = '1. Plan\n2. test\n3. Ship'
  expect(
    nextNumberedItem(value, value.indexOf('today'), value.indexOf('test')),
  ).toEqual({ text, caret: text.indexOf('test') })
})

it('does not leak part of a selected marker into the next item', () => {
  const value = '1. Plan today\r\n2. Ship'
  const text = '1. Plan\n2. Ship'
  expect(
    nextNumberedItem(value, value.indexOf('today'), value.indexOf('2.') + 1),
  ).toEqual({ text, caret: text.indexOf('Ship') })
})

it('keeps the caret in a newly inserted empty item before the next line', () => {
  const value = '1. First\n2. Last'
  const text = '1. First\n2. \n3. Last'
  const edit = nextNumberedItem(value, value.indexOf('\n'))
  expect(edit).toEqual({ text, caret: text.lastIndexOf('\n') })
  expect(numberedDraft(text, edit.caret)).toEqual(edit)
  expect(numberedMessage(text)).toBe(value)
})

it('accounts for a wider marker and drops the empty last item on send', () => {
  const value = numberedMessage(Array(9).fill('Step').join('\n'))
  const text = `${value}\n10. `
  const edit = nextNumberedItem(value, value.length)
  expect(edit).toEqual({ text, caret: text.length })
  expect(nextNumberedItem(text, edit.caret)).toEqual(edit)
  expect(numberedMessage(edit.text)).toBe(value)
})

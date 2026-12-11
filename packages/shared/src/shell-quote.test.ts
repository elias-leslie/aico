import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { SAFE_SHELL_WORD_RE, shellQuote, shellQuoteMinimal } from './shell-quote'

const CASES = [
  '',
  'plain',
  'codex',
  '--yolo',
  '/usr/bin/env',
  'a@b+c=1,2:3/4-5.6_7%',
  '$3',
  "a'b",
  "it's 'quoted'",
  '$(id)',
  '`id`',
  'a b',
  '%12',
  '\\n',
  'line1\nline2',
  'a"b\\c',
  'ü',
]

describe('shellQuote', () => {
  it('always wraps in single quotes and escapes embedded single quotes', () => {
    expect(shellQuote('')).toBe("''")
    expect(shellQuote('google-ai-ultra')).toBe("'google-ai-ultra'")
    expect(shellQuote("it's here")).toBe("'it'\\''s here'")
    expect(['a', 'b c'].map(shellQuote)).toEqual(["'a'", "'b c'"])
  })

  it.each(CASES)('a POSIX shell reads %j back unchanged', (word) => {
    expect(execFileSync('/bin/sh', ['-c', `printf %s ${shellQuote(word)}`]).toString()).toBe(word)
  })
})

describe('shellQuoteMinimal', () => {
  it('leaves plain safe words unquoted and single-quotes everything else', () => {
    expect(shellQuoteMinimal('codex')).toBe('codex')
    expect(shellQuoteMinimal('--yolo')).toBe('--yolo')
    expect(shellQuoteMinimal('/usr/bin/env')).toBe('/usr/bin/env')
    expect(shellQuoteMinimal('')).toBe("''")
    expect(shellQuoteMinimal("it's here")).toBe("'it'\\''s here'")
    expect(shellQuoteMinimal('$HOME')).toBe("'$HOME'")
    expect(['codex', '--yolo', 'two words'].map(shellQuoteMinimal).join(' ')).toBe(
      "codex --yolo 'two words'",
    )
    expect(SAFE_SHELL_WORD_RE.test('safe_word-1.0')).toBe(true)
    expect(SAFE_SHELL_WORD_RE.test('has space')).toBe(false)
    expect(SAFE_SHELL_WORD_RE.test('')).toBe(false)
  })

  it.each(CASES)('a POSIX shell reads %j back unchanged', (word) => {
    expect(execFileSync('/bin/sh', ['-c', `printf %s ${shellQuoteMinimal(word)}`]).toString()).toBe(
      word,
    )
  })
})

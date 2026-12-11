/** Characters that need no quoting as a standalone POSIX shell word. */
export const SAFE_SHELL_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/

/**
 * Quote one argument for a POSIX shell, always wrapped in single quotes
 * (`'...'`, escaping embedded single quotes as `'\''`).
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Quote one argument for a POSIX shell, leaving plain safe words unquoted
 * (`SAFE_SHELL_WORD_RE`) for readable command lines.
 */
export function shellQuoteMinimal(value: string): string {
  return SAFE_SHELL_WORD_RE.test(value) ? value : shellQuote(value)
}

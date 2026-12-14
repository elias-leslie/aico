import type { IBuffer, IBufferLine, ILink, Terminal } from '@xterm/xterm'
import {
  agentFilePath,
  BARE,
  isAppPath,
  isWebLink,
  MARKDOWN,
} from '@/lib/agent-file-path'
import { MAX_LINK_SCAN_CHARS } from '@/lib/constants/terminal'
import { openFilesAnywhere } from '@/lib/workbench'

// Terminal tools can print the address or use it as an invisible OSC 8
// destination. Keep file: handling local to the terminal.
const FILE_URI = /(?<![^\s"\x60'(<[{=])file:\/[^\s<>()\]\x60"'{}|]+/
const LINK = new RegExp(
  [MARKDOWN, FILE_URI, BARE].map((re) => re.source).join('|'),
  'gi',
)
const fileScheme = (value: string) => /^file:/i.test(value)
/** Trailing punctuation and a `:line:col` suffix are not part of the path. */
const TRAILING = /(?::\d+){1,2}$/

export interface FoundPath {
  path: string
  /** Offsets into the text, end exclusive. */
  start: number
  end: number
  /** A file URI remains a file even if its path matches an Aico route. */
  fileUri?: true
}

/** A printed Markdown label and its destination are one tap target. */
function printedLinks(text: string): FoundPath[] {
  const found: FoundPath[] = []
  for (const match of text.matchAll(LINK)) {
    const target = match.groups?.target
    let address = target ?? match[0].replace(/[.,:;!?]+$/, '')
    if (!target && !isWebLink(address)) address = address.replace(TRAILING, '')
    const path = destination(address, !target)
    if (!path) continue
    const length = target ? match[0].length : address.length
    found.push({
      path,
      start: match.index,
      end: match.index + length,
      ...(fileScheme(address) ? { fileUri: true } : {}),
    })
  }
  return found
}

export function findPaths(text: string): FoundPath[] {
  return printedLinks(text).filter(({ path }) => !isWebLink(path))
}

function destination(target: string, literal = false): string | null {
  if (fileScheme(target)) {
    // Work with the original path so URL normalization can't hide "..".
    // Strip URI queries/fragments before decoding escaped filename bytes once.
    const path = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/)[^?#]*)/i.exec(
      target,
    )?.[1]
    return path ? agentFilePath(path) : null
  }
  if (!isWebLink(target)) return agentFilePath(target, literal)
  try {
    const url = new URL(target)
    return url.protocol === 'https:' || url.protocol === 'http:' ? target : null
  } catch {
    return null
  }
}

function openTarget(path: string, fileUri = false) {
  if (isWebLink(path) || (!fileUri && isAppPath(path)))
    window.open(path, '_blank', 'noopener,noreferrer')
  else openFilesAnywhere({ kind: 'path', path, terminal: true })
}

/** xterm also receives named hyperlinks (OSC 8) with no path in the visible text. */
export const terminalLinkHandler = {
  allowNonHttpProtocols: true,
  activate(_event: MouseEvent, uri: string) {
    const path = destination(uri)
    if (path) openTarget(path, fileScheme(uri))
  },
}

/** Phones have no hover. xterm exposes the link handler but no public lookup by
 * cell. Read only the link ID at the tap, leaving ordinary text usable if the
 * optional OSC metadata is absent. Covered against the installed xterm. */
function namedLink(term: Terminal, line: IBufferLine, x: number) {
  const cell = line.getCell?.(x) as
    | { extended?: { urlId?: number } }
    | undefined
  const id = cell?.extended?.urlId
  if (!id) return
  const core = (
    term as unknown as {
      _core?: {
        _oscLinkService?: {
          getLinkData(id: number): { uri: string } | undefined
        }
      }
    }
  )._core
  return core?._oscLinkService?.getLinkData(id)?.uri
}

/** Codex paints "Label (address)" with an underlined address. It can break
 * that underline across hard newlines and indent the next piece. Follow
 * only the contiguous underline, never arbitrary neighboring terminal text. */
function paintedLink(
  buffer: IBuffer,
  y: number,
  x: number,
): string | undefined {
  const get = (i: number) =>
    i >= 0 && i < buffer.length ? buffer.getLine(i) : undefined
  let line = get(y)
  if (!line?.getCell) return
  const ink = (row: IBufferLine, col: number) => row.getCell(col)?.isUnderline()
  const cols = (row: IBufferLine) => {
    let last = row.length - 1
    while (last >= 0 && !row.getCell(last)?.getChars().trim()) last--
    return last + 1
  }
  if (!ink(line, x)) {
    // The label can end just before the parenthesis or on the previous line.
    if (!line.getCell(x)?.getChars().trim()) return
    const tail = line.translateToString(true, x)
    if (!/^[^()·|]*\(/.test(tail)) {
      if (/[()·|]/.test(tail)) return
      line = get(++y)
      if (!line || !/^\s*\(/.test(line.translateToString(true))) return
      x = 0
    }
    while (x < line.length && line.getCell(x)?.getChars() !== '(') x++
    if (!ink(line, ++x)) return
  }
  let first = x
  let end = x + 1
  while (ink(line, first - 1)) first--
  while (ink(line, end)) end++
  let address = line.translateToString(false, first, end)
  let previous = line
  let top = y
  while (
    address.length < MAX_LINK_SCAN_CHARS &&
    !previous.translateToString(true, 0, first).trim()
  ) {
    const prev = get(--top)
    if (!prev) break
    const limit = cols(prev)
    if (
      !ink(prev, limit - 1) ||
      /^(?:https?:\/\/|sandbox:\/|~\/)/i.test(address)
    )
      break
    first = limit - 1
    while (ink(prev, first - 1)) first--
    address = prev.translateToString(false, first, limit) + address
    previous = prev
  }
  while (
    address.length < MAX_LINK_SCAN_CHARS &&
    !line.translateToString(true, end).trim()
  ) {
    const next = get(++y)
    if (!next) break
    const start = next.translateToString(true).search(/\S/)
    if (start < 0 || !ink(next, start)) break
    end = start + 1
    while (ink(next, end)) end++
    const piece = next.translateToString(false, start, end)
    if (/^(?:https?:\/\/|sandbox:\/|~\/)/i.test(piece)) break
    address += piece
    line = next
  }
  return address
}

/** Cell coordinates are one-based relative to the current viewport. */
export function openTappedLink(
  term: Terminal,
  column: number,
  row: number,
): boolean {
  const buffer = term.buffer.active
  const y = buffer.viewportY + row - 1
  const { first, lines } = wrappedRows(buffer, y, term.cols)
  const line = lines[y - first]
  if (!line) return false
  const uri = namedLink(term, line, column - 1)
  if (uri) {
    const path = destination(uri)
    if (path) openTarget(path, fileScheme(uri))
    return true
  }
  // Columns count cells, while regular expressions index UTF-16 text.
  const parts = lines.map((l, i) => l.translateToString(i === lines.length - 1))
  const index =
    parts.slice(0, y - first).join('').length +
    line.translateToString(false, 0, column - 1).length
  const hit = printedLinks(parts.join('')).find(
    ({ start, end }) => start <= index && index < end,
  )
  // A literal path beats a nearby label. An underline can extend the path
  // under the finger across hard line breaks.
  const painted =
    !hit || line.getCell?.(column - 1)?.isUnderline()
      ? paintedLink(buffer, y, column - 1)
      : undefined
  const target = (painted && destination(painted, true)) || hit?.path
  if (!target) return false
  openTarget(target, hit?.fileUri || (!!painted && fileScheme(painted)))
  return true
}

/**
 * The wrapped rows that read as one line around `row` (0-based), at most
 * `maxChars` of text either side, and never past the rows the buffer holds.
 *
 * xterm's `getLine` answers past the last row too: its rows wrap around, so a
 * screen where every row is marked wrapped (a full-screen program painting
 * wider than the pane, as in the middle of a resize) never reached the end of
 * the chain, and this loop built rows until the page ran out of memory.
 */
export function wrappedRows(
  buffer: Pick<IBuffer, 'length' | 'getLine'>,
  row: number,
  cols: number,
  maxChars: number = MAX_LINK_SCAN_CHARS,
): { first: number; lines: IBufferLine[] } {
  if (row < 0 || row >= buffer.length) return { first: row, lines: [] }
  const span = Math.max(1, Math.ceil(maxChars / Math.max(cols, 1)))
  let first = row
  const floor = Math.max(0, first - span)
  while (first > floor && buffer.getLine(first)?.isWrapped) first -= 1
  const end = Math.min(buffer.length, row + 1 + span)
  const lines: IBufferLine[] = []
  for (let y = first; y < end; y += 1) {
    const line = buffer.getLine(y)
    if (!line || (y > first && !line.isWrapped)) break
    lines.push(line)
  }
  return { first, lines }
}

/**
 * Makes file paths in the terminal clickable: a click opens the path in the
 * Files viewer. Rows wrapped from one long line are read as one line.
 */
export function registerPathLinks(term: Terminal): { dispose(): void } {
  return term.registerLinkProvider({
    provideLinks(row, callback) {
      const cols = term.cols
      const { first, lines } = wrappedRows(term.buffer.active, row - 1, cols)
      const text = lines
        .map((line, index) =>
          line.translateToString(index === lines.length - 1),
        )
        .join('')
      const at = (offset: number) => ({
        x: (offset % cols) + 1,
        y: first + Math.floor(offset / cols) + 1,
      })
      const links: ILink[] = findPaths(text)
        .map(({ path, start, end, fileUri }) => ({
          text: text.slice(start, end),
          range: { start: at(start), end: at(end - 1) },
          activate: () => {
            openTarget(path, fileUri)
          },
        }))
        .filter(({ range }) => range.start.y <= row && range.end.y >= row)
      callback(links.length ? links : undefined)
    },
  })
}

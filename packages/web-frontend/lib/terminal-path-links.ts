import {
  destination,
  fileScheme,
  findPaths,
  isAppPath,
  isImagePath,
  isWebLink,
  printedLinks,
} from '@aico/shared/agent-file-path'
import type { IBuffer, IBufferLine, ILink, Terminal } from '@xterm/xterm'

export { findPaths } from '@aico/shared/agent-file-path'

import { MAX_LINK_SCAN_CHARS } from '@/lib/constants/terminal'
import { openFilesAnywhere } from '@/lib/workbench'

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

/** Read once when opening the gallery. OSC 8 puts a marker on its rows, so
 * ordinary prose needs no cell scan. A named address always replaces its
 * label, including when that label looks like a local filename. */
export function terminalImagePaths(term: Terminal | null): string[] {
  if (!term) return []
  const buffer = term.buffer.active
  const marked = new Set(term.markers.map((marker) => marker.line))
  const images = new Set<string>()
  const add = (path: string | null, fileUri = false) => {
    if (
      path &&
      isImagePath(path) &&
      !isWebLink(path) &&
      (fileUri || !isAppPath(path))
    )
      images.add(path)
  }
  let text = ''
  const flush = () => {
    if (text.includes('/'))
      for (const hit of findPaths(text)) add(hit.path, hit.fileUri)
    text = ''
  }
  const cell = buffer.getNullCell()
  let named = false
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    if (!line.isWrapped) flush()
    const soft = y + 1 < buffer.length && buffer.getLine(y + 1)?.isWrapped
    const row = line.translateToString(!soft)
    // Resizing can move a link onto a continuation of its marked row.
    named =
      marked.has(y) || buffer.type === 'alternate' || (line.isWrapped && named)
    if (!named && !row.includes('/')) {
      text += row
      continue
    }
    let start = 0
    for (let x = 0; x < line.length; x++) {
      const uri = named && namedLink(term, line, x)
      if (!uri && !line.getCell(x, cell)?.isUnderline()) continue
      const first = x
      while (x + 1 < line.length) {
        const next = named && namedLink(term, line, x + 1)
        if (
          uri ? next !== uri : next || !line.getCell(x + 1, cell)?.isUnderline()
        )
          break
        x++
      }
      const address = uri || paintedLink(buffer, y, first)
      if (!address) continue
      const path = destination(address, !uri)
      if (!uri && !path) continue
      text += line.translateToString(false, start, first)
      flush()
      add(path, fileScheme(address))
      start = x + 1
    }
    text += start ? line.translateToString(!soft, start) : row
  }
  flush()
  return [...images]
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

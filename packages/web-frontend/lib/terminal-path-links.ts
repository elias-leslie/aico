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

/** Keep logical columns across xterm soft wraps. An agent can also hard-wrap
 * the underlined part of "PDF (address)" within each individual table cell. */
function paintedRow(buffer: IBuffer, y: number, cols: number) {
  const { first, lines } = wrappedRows(buffer, y, cols)
  const parts = []
  const width = lines.length * cols
  const cell = (x: number) => lines[Math.floor(x / cols)]?.getCell?.(x % cols)
  const char = (x: number) => cell(x)?.getChars() ?? ''
  const read = (from: number, to: number) => {
    let value = ''
    for (let x = from; x < to; ) {
      const n = Math.min(to - x, cols - (x % cols))
      value += lines[Math.floor(x / cols)].translateToString(
        false,
        x % cols,
        (x % cols) + n,
      )
      x += n
    }
    return value
  }
  for (let x = 0; x < width; x++) {
    if (!cell(x)?.isUnderline()) continue
    const start = x
    while (cell(x + 1)?.isUnderline()) x++
    const end = x + 1
    const value = read(start, end).trim()
    if (!value) continue
    let left = start
    if (char(start - 1) === '(') {
      // Captions can themselves end with a format such as "(PDF)".
      left--
      let depth = 0
      while (left > 0) {
        const c = char(left - 1)
        if (cell(left - 1)?.isUnderline() || /[·│|]/.test(c)) break
        if (c === ')') depth++
        if (c === '(' && --depth < 0) break
        if (!c.trim() && !char(left - 2).trim()) break
        left--
      }
      while (left < start && !char(left).trim()) left++
    }
    parts.push({
      start,
      end,
      left,
      value,
      before: read(0, start),
      after: read(end, width).trimEnd(),
    })
  }
  return { first, lines, next: first + lines.length, parts }
}

type PaintedRow = ReturnType<typeof paintedRow>
type PaintedPart = PaintedRow['parts'][number]

function continues(above: PaintedPart, below: PaintedPart, single: boolean) {
  if (
    below.start !== below.left ||
    (below.value.startsWith('/') && /\.[\w]+[.,;:!?]*$/.test(above.value)) ||
    /^(?:https?:\/\/|sandbox:\/|file:\/|~\/)/i.test(below.value)
  )
    return false
  if (above.after && !/^(?:\s{2}|\s*[│|])/.test(above.after)) return false
  return (
    above.left === below.start ||
    (single &&
      !above.after &&
      !below.before.trim() &&
      below.start <= above.start)
  )
}

function paintedAddress(term: Terminal, row: PaintedRow, part: PaintedPart) {
  const buffer = term.buffer.active
  let address = part.value
  let current = part
  let cursor = row
  while (cursor.first > 0 && address.length < MAX_LINK_SCAN_CHARS) {
    const prev = paintedRow(buffer, cursor.first - 1, term.cols)
    const single = cursor.parts.length === 1 && prev.parts.length === 1
    const above = prev.parts.find((p) => continues(p, current, single))
    if (!above) break
    address = above.value + address
    current = above
    cursor = prev
  }
  current = part
  cursor = row
  while (cursor.next < buffer.length && address.length < MAX_LINK_SCAN_CHARS) {
    const next = paintedRow(buffer, cursor.next, term.cols)
    const single = cursor.parts.length === 1 && next.parts.length === 1
    const below = next.parts.find((p) => continues(current, p, single))
    if (!below) break
    address += below.value
    current = below
    cursor = next
  }
  return isWebLink(address) ? address : address.replace(/[.,:;!?]+$/, '')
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
    let painted: PaintedRow | undefined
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
      let address = uri
      if (!address) {
        painted ??= paintedRow(buffer, y, term.cols)
        const col = (y - painted.first) * term.cols + first
        const part = painted.parts.find((p) => p.start <= col && col < p.end)
        if (part) address = paintedAddress(term, painted, part)
      }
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
  const line = y >= 0 && y < buffer.length ? buffer.getLine(y) : undefined
  if (!line) return false
  const uri = namedLink(term, line, column - 1)
  if (uri) {
    const path = destination(uri)
    if (path) openTarget(path, fileScheme(uri))
    return true
  }
  const hit = linksOnRow(term, y).find(
    (link) => link.start < column && column <= link.end,
  )
  if (hit) {
    openTarget(hit.path, hit.fileUri)
    return true
  }
  return false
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

// A terminal program may insert a newline itself inside a printed address.
// Only remove hard breaks inside a paired Markdown destination, "(path)"
// or inline code. Keep the characters' original offsets for hit testing.
function printedRow(
  buffer: IBuffer,
  row: PaintedRow,
  cols: number,
  text: string,
) {
  const start = /([(\x60])(?:sandbox:|file:|~)?\/[^\s()\x60]+$/i
  const fragment = /^\s*[\w.%+@-][\w.%+@/-]*([)\x60]|$)/
  const logical = (at: number) => {
    const { first, lines } = wrappedRows(buffer, at, cols)
    return {
      first,
      next: first + lines.length,
      value: lines
        .map((line, i) => line.translateToString(i === lines.length - 1))
        .join(''),
    }
  }
  const plain = { text, prefix: 0 }
  let joined = text
  let first = row.first
  let next = row.next
  let prefix = 0
  let opening = start.exec(text)
  let closing = fragment.exec(text)?.[1]
  if (!opening && closing === undefined) return plain
  while (!opening && first > 0 && joined.length < MAX_LINK_SCAN_CHARS) {
    const previous = logical(first - 1)
    opening = start.exec(previous.value)
    if (!opening && fragment.exec(previous.value)?.[1] !== '') return plain
    const before = joined.length
    joined = previous.value + joined.trimStart()
    prefix += joined.length - before
    first = previous.first
  }
  if (!opening) return plain
  while (
    !closing &&
    next < buffer.length &&
    joined.length < MAX_LINK_SCAN_CHARS
  ) {
    const following = logical(next)
    closing = fragment.exec(following.value)?.[1]
    if (closing === undefined) return plain
    joined += following.value.trimStart()
    next = following.next
  }
  return closing === (opening[1] === '(' ? ')' : '\x60')
    ? { text: joined, prefix }
    : plain
}

/** The mouse and touch use the same row ranges. A complete painted address
 * replaces a plain-text match for just one fragment of that address. */
function linksOnRow(term: Terminal, y: number) {
  const buffer = term.buffer.active
  const painted = paintedRow(buffer, y, term.cols)
  const { first, lines } = painted
  const line = lines[y - first]
  if (!line) return []
  const parts = lines.map((l, i) => l.translateToString(i === lines.length - 1))
  const { text, prefix } = printedRow(
    buffer,
    painted,
    term.cols,
    parts.join(''),
  )
  const offset = prefix + parts.slice(0, y - first).join('').length
  const limit = offset + parts[y - first].length
  // Printed offsets count UTF-16 units. Terminal cells can contain a wide
  // character, a combined character or an empty space.
  const column = (pos: number) => {
    const index = pos - offset
    if (!line.getCell) return Math.max(0, Math.min(index, term.cols))
    let x = 0
    for (let n = 0; x < line.length && n < index; x++) {
      const cell = line.getCell(x)
      n += cell?.getChars().length || 1
      if (cell?.getWidth() === 2) x++
    }
    return x
  }
  const hits = printedLinks(text)
    .filter((p) => p.start < limit && p.end > offset)
    .map((p) => ({ ...p, start: column(p.start), end: column(p.end) }))
  const left = (y - first) * term.cols
  for (const part of painted.parts) {
    if (part.end <= left || part.left >= left + term.cols) continue
    const ink = Math.max(0, part.start - left)
    if (namedLink(term, line, ink)) continue
    const address = paintedAddress(term, painted, part)
    const path = destination(address, true)
    if (!path) continue
    let start = Math.max(0, part.left - left)
    const end = Math.min(term.cols, part.end - left)
    for (let i = hits.length - 1; i >= 0; i--) {
      const hit = hits[i]
      if (hit.start < end && hit.end > ink) hits.splice(i, 1)
      else if (hit.end > start && hit.end <= ink) start = ink
    }
    hits.push({
      path,
      start,
      end,
      ...(fileScheme(address) ? { fileUri: true as const } : {}),
    })
  }
  // A separate caption immediately above the address is clickable on a
  // laptop too. Keep an earlier link or another column out of its range.
  if (
    y + 1 === painted.next &&
    painted.next < buffer.length &&
    /^\s*\(/.test(buffer.getLine(painted.next)?.translateToString(true) ?? '')
  ) {
    const below = paintedRow(buffer, painted.next, term.cols)
    const next = below.parts[0]
    const caption = /[^·│|]+$/.exec(parts[y - first])?.[0].trim()
    if (
      caption &&
      next &&
      /^\s*\($/.test(next.before) &&
      !namedLink(term, below.lines[0], next.start)
    ) {
      const address = paintedAddress(term, below, next)
      const path = destination(address, true)
      const start = column(limit - caption.length)
      if (path && !hits.some((hit) => hit.end > start)) {
        hits.push({
          path,
          start,
          end: column(limit),
          ...(fileScheme(address) ? { fileUri: true as const } : {}),
        })
      }
    }
  }
  return hits
}

export function registerPathLinks(term: Terminal): { dispose(): void } {
  return term.registerLinkProvider({
    provideLinks(row, callback) {
      const links: ILink[] = linksOnRow(term, row - 1)
        .filter(({ path }) => !isWebLink(path))
        .map(({ path, start, end, fileUri }) => ({
          text: path,
          range: { start: { x: start + 1, y: row }, end: { x: end, y: row } },
          activate: () => openTarget(path, fileUri),
        }))
      callback(links.length ? links : undefined)
    },
  })
}

// A marker ends at whitespace or the end of a line. Keep years, dotted
// dates, versions and numeric domains intact. Dictation may supply its own
// marker immediately after the one already waiting in the composer.
const marker = /^\d{1,3}[.)](?:\s+|$)/

function itemBody(line: string) {
  let body = line.trimStart()
  for (let i = 0; i < 2; i++) {
    if (/^\d{1,2}\.\s+\d{1,2}\.\s+\d{4}\b/.test(body)) break
    const match = marker.exec(body)
    if (!match || (i === 1 && match[0] === body)) break
    body = body.slice(match[0].length)
  }
  return body
}

function format(
  value: string,
  caret: number,
  mode: 'draft' | 'split' | 'send',
) {
  // Textareas use UTF-16 offsets and LF, even for Windows clipboard text.
  const position = value.slice(0, caret).replace(/\r\n?/g, '\n').length
  const items: string[] = []
  let offset = 0
  let length = 0
  let nextCaret = 3

  function append(body: string) {
    const item = `${items.length + 1}. ${body}`
    length += (items.length ? 1 : 0) + item.length
    items.push(item)
  }

  for (const line of value.replace(/\r\n?/g, '\n').split('\n')) {
    const start = offset
    const end = start + line.length
    offset = end + 1
    const body = itemBody(line)
    const here = position >= start && position <= end
    const split = mode === 'split' && here
    if (mode === 'send') {
      if (body) append(body.trimEnd())
      continue
    }
    if (!line.trim() && !split) continue
    const at = Math.max(0, position - (end - body.length))
    if (split && body) {
      append(body.slice(0, at).trimEnd())
      const rest = body.slice(at).trimStart()
      append(rest)
      nextCaret = length - rest.length
    } else {
      append(body)
      if (here) nextCaret = length - body.length + at
      else if (end < position) nextCaret = length
    }
  }
  const text = items.join('\n')
  return { text: text || (mode === 'send' ? '' : '1. '), caret: nextCaret }
}

export function numberedDraft(text: string, caret = text.length) {
  return format(text, caret, 'draft')
}

export function nextNumberedItem(text: string, start: number, end = start) {
  if (end > start) {
    // Don't leave a fragment of a marker in the text when replacing a range.
    const pastMarker = (at: number) => {
      const left = text.slice(0, at)
      const from = Math.max(left.lastIndexOf('\n'), left.lastIndexOf('\r')) + 1
      const line = text.slice(from).split(/[\r\n]/, 1)[0]
      return Math.max(at, from + line.length - itemBody(line).length)
    }
    start = pastMarker(start)
    end = pastMarker(end)
  }
  return format(text.slice(0, start) + text.slice(end), start, 'split')
}

export function numberedMessage(text: string) {
  return format(text, 0, 'send').text
}

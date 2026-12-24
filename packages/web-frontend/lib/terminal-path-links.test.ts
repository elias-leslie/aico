// @vitest-environment node
import { type ILink, Terminal } from '@xterm/xterm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { setFilesOpener } from './files-opener'
import {
  findPaths,
  openTappedLink,
  registerPathLinks,
  terminalImagePaths,
  terminalLinkHandler,
  wrappedRows,
} from './terminal-path-links'

const paths = (text: string) => findPaths(text).map((found) => found.path)

describe('findPaths', () => {
  it('finds absolute and home paths where words start', () => {
    expect(
      paths('Wrote /srv/out/report.md and ~/notes/a b.txt, see (/tmp/x).'),
    ).toEqual(['/srv/out/report.md', '~/notes/a', '/tmp/x'])
  })

  it('drops trailing punctuation and line numbers', () => {
    expect(paths('at /srv/app/main.ts:12:3: error')).toEqual([
      '/srv/app/main.ts',
    ])
    expect(paths('saved to /srv/out/.')).toEqual(['/srv/out/'])
  })

  it('skips URLs, bare slashes and paths inside words', () => {
    expect(paths('https://example.com/a and a/b/c and / and ~/')).toEqual([])
  })

  it('reports where each path sits', () => {
    expect(findPaths('cat "/etc/hosts"')).toEqual([
      { path: '/etc/hosts', start: 5, end: 15 },
    ])
  })

  it('keeps literal percent signs in printed filenames', () => {
    expect(paths('/tmp/100%.md ~/a%20b.png')).toEqual([
      '/tmp/100%.md',
      '~/a%20b.png',
    ])
  })

  it('keeps files in terminal backticks and decodes a labeled image only once', () => {
    expect(
      paths('`/tmp/x.png` ![picture](sandbox:/mnt/data/a%2520b.jpg)'),
    ).toEqual(['/tmp/x.png', '/mnt/data/a%20b.jpg'])
  })

  it('opens a sandbox file by its local name while matching the entire printed link', () => {
    const target = 'sandbox:/mnt/data/Revised%20draft.pdf'
    expect(findPaths(`(${target}),`)).toEqual([
      { path: '/mnt/data/Revised draft.pdf', start: 1, end: target.length + 1 },
    ])
    expect(
      paths(
        'sandbox://server/path sandbox:relative sandbox:/%FF sandbox:/%2fhost',
      ),
    ).toEqual([])
  })
})

describe('a tap in a real terminal buffer', () => {
  function desktop(term: Terminal) {
    const registered = vi.spyOn(term, 'registerLinkProvider')
    registerPathLinks(term)
    const [provider] = registered.mock.calls[0]
    return (column: number, row: number) => {
      let hit: ILink | undefined
      provider.provideLinks(term.buffer.active.viewportY + row, (links) => {
        hit = links?.find(
          ({ range }) => range.start.x <= column && range.end.x >= column,
        )
      })
      hit?.activate({} as MouseEvent, hit.text)
      return !!hit
    }
  }

  async function write(text: string, cols = 26, rows = 4) {
    const open = vi.fn()
    setFilesOpener(open)
    const term = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      linkHandler: terminalLinkHandler,
    })
    onTestFinished(() => {
      setFilesOpener(null)
      term.dispose()
    })
    await new Promise<void>((resolve) => term.write(text, resolve))
    return { open, term }
  }
  it('collects the loaded pictures once, in reading order, even above the viewport', async () => {
    const link = (uri: string, label: string) =>
      `\x1b]8;;${uri}\x07${label}\x1b]8;;\x07`
    const { term, open } = await write(
      [
        '文件 /tmp/a.png ' +
          link('file:///tmp/first%20folder/a.png', 'a.png') +
          ' ~/b.JPG',
        '![Picture](sandbox:/mnt/data/a%20long%20wrapped%20name.gif)',
        link('https://example.com/pic.png', '/tmp/private.png'),
        link('file://remote/pic.png', '/tmp/another.png'),
        link('file:///notes/c.png', 'Picture'),
        '/tmp/a.png /tmp/text.md https://example.com/test.webp',
        '/tmp/other/a.png',
        'Done',
      ].join('\r\n'),
      20,
      3,
    )
    expect(terminalImagePaths(term)).toEqual([
      '/tmp/a.png',
      '/tmp/first folder/a.png',
      '~/b.JPG',
      '/mnt/data/a long wrapped name.gif',
      '/notes/c.png',
      '/tmp/other/a.png',
    ])
    expect(terminalImagePaths(null)).toEqual([])
    expect(open).not.toHaveBeenCalled()
  })

  it('follows underlines across indented hard wraps without adding the partial path', async () => {
    const underline = (v: string) => '\x1b[4m' + v + '\x1b[0m'
    const { term } = await write(
      [
        '  Before (' + underline('sandbox:/mnt/data/Before-'),
        '  ' + underline('Review.webp') + ') · After',
        '  (' + underline('sandbox:/mnt/data/After'),
        '  ' + underline('/Review.webp') + ')',
      ].join('\r\n'),
      48,
      6,
    )
    expect(terminalImagePaths(term)).toEqual([
      '/mnt/data/Before-Review.webp',
      '/mnt/data/After/Review.webp',
    ])
  })
  it('reads the active screen only and ignores replaced links after a redraw', async () => {
    const { term } = await write(
      '\x1b]8;;file:///old.png\x07stale\x1b]8;;\x07\r\x1b[2K/tmp/new.png',
    )
    const send = (s: string) =>
      new Promise<void>((resolve) => term.write(s, resolve))
    expect(terminalImagePaths(term)).toEqual(['/tmp/new.png'])
    await send(
      '\x1b[?1049h\x1b[H\x1b]8;;file:///alt.png\x07alternate\x1b]8;;\x07',
    )
    expect(terminalImagePaths(term)).toEqual(['/alt.png'])
    await send('\x1b[?1049l')
    expect(terminalImagePaths(term)).toEqual(['/tmp/new.png'])
  })

  it('keeps the named target when the visible filename reflows across rows', async () => {
    const { term } = await write(
      'This is a long caption \x1b]8;;file:///right.png\x07/wrong.png\x1b]8;;\x07\r\nend',
      52,
    )
    term.resize(22, 4)
    expect(terminalImagePaths(term)).toEqual(['/right.png'])
  })
  const pdf = '/mnt/data/SeeYouSunday-Security-and-Performance-2026-12-24.pdf'
  const ink = (s: string) => '\x1b[4m' + s + '\x1b[0m'
  const label = 'SeeYouSunday Security & Performance Report (PDF)'
  it.each([40, 60, 96, 120, 150])(
    'preserves the exact report link and omits the trailing period at %i columns',
    async (cols) => {
      const text = `[${label}](${pdf}).`
      const { term, open } = await write(text, cols, 8)
      for (const click of [
        desktop(term),
        (x: number, y: number) => openTappedLink(term, x, y),
      ]) {
        for (const pos of [1, 38, 53, text.length - 3]) {
          expect(click((pos % cols) + 1, Math.floor(pos / cols) + 1)).toBe(true)
          expect(open).toHaveBeenLastCalledWith({
            kind: 'path',
            path: pdf,
            terminal: true,
          })
        }
      }
    },
  )
  it('retains a parenthesized caption when the rendered link wraps onto a separate line', async () => {
    const { term, open } = await write(
      '  ' +
        label +
        ' (' +
        ink(pdf.slice(0, 31)) +
        '\r\n  ' +
        ink(pdf.slice(31)) +
        ').',
      92,
    )
    const click = desktop(term)
    for (const [x, y] of [
      [5, 1],
      [63, 1],
      [5, 2],
    ]) {
      expect(click(x, y)).toBe(true)
      expect(open).toHaveBeenLastCalledWith({
        kind: 'path',
        path: pdf,
        terminal: true,
      })
    }
  })
  it.each([
    ['printed', '  Download PDF (', '', ')'],
    ['inline code', '  `', '', '`'],
    ['Markdown', '  [' + label + '](', '', ').'],
    ['sandbox', '  Download PDF (', 'sandbox:', ')'],
  ])(
    'opens the entire %s file path on either side of a hard line break',
    async (_kind, start, scheme, end) => {
      const cut = pdf.indexOf('Performance')
      const { term, open } = await write(
        start + scheme + pdf.slice(0, cut) + '\r\n    ' + pdf.slice(cut) + end,
        80,
      )
      for (const click of [
        desktop(term),
        (x: number, y: number) => openTappedLink(term, x, y),
      ]) {
        for (const [x, y] of [
          [start.length + 4, 1],
          [9, 2],
        ]) {
          expect(click(x, y)).toBe(true)
          expect(open).toHaveBeenLastCalledWith({
            kind: 'path',
            path: pdf,
            terminal: true,
          })
        }
      }
    },
  )

  it('keeps underline padding out of addresses and opens a caption on the previous row on desktop too', async () => {
    const cut = pdf.indexOf('Performance')
    const { term, open } = await write(
      '  Download PDF\r\n  (' +
        ink(pdf.slice(0, cut) + '  ') +
        '\r\n' +
        ink('  ' + pdf.slice(cut)) +
        ')',
      80,
    )
    for (const click of [
      desktop(term),
      (x: number, y: number) => openTappedLink(term, x, y),
    ]) {
      for (const [x, y] of [
        [12, 2],
        [5, 1],
        [5, 3],
      ]) {
        expect(click(x, y)).toBe(true)
        expect(open).toHaveBeenLastCalledWith({
          kind: 'path',
          path: pdf,
          terminal: true,
        })
      }
    }
  })

  it('does not join two consecutive underlined documents or include a sentence ending', async () => {
    const { term, open } = await write(
      ink(pdf) + '\r\n' + ink('/tmp/next.pdf.'),
      80,
    )
    const click = desktop(term)
    expect(click(8, 1)).toBe(true)
    expect(click(8, 2)).toBe(true)
    expect(open.mock.calls.map(([request]) => request.path)).toEqual([
      pdf,
      '/tmp/next.pdf',
    ])
  })

  it('opens either half or the label when the agent prints an underlined address on separate indented lines', async () => {
    const underline = (v: string) => '\x1b[4m' + v + '\x1b[0m'
    const { open, term } = await write(
      [
        '  Before (' + underline('sandbox:/mnt/data/Before-'),
        '  ' + underline('Review.pdf') + ') · Reviewed invoice',
        '  (' + underline('sandbox:/mnt/data/SeeYouSunday-Invoice-'),
        '  ' + underline('Draft-Reviewed.pdf') + ') · Progress PDF',
        '  (' + underline('sandbox:/mnt/data/Progress.pdf') + ')',
      ].join('\r\n'),
      48,
      6,
    )
    for (const [x, y] of [
      [6, 1],
      [5, 2],
      [22, 2],
      [16, 3],
      [8, 4],
      [28, 4],
    ])
      expect(openTappedLink(term, x, y)).toBe(true)
    const invoice = '/mnt/data/SeeYouSunday-Invoice-Draft-Reviewed.pdf'
    expect(open.mock.calls.map(([x]) => x.path)).toEqual([
      '/mnt/data/Before-Review.pdf',
      '/mnt/data/Before-Review.pdf',
      invoice,
      invoice,
      invoice,
      '/mnt/data/Progress.pdf',
    ])
  })

  it('opens the label, address and identical endings of side-by-side PDFs in the right column', async () => {
    const ink = (s: string) => '\x1b[4m' + s + '\x1b[0m'
    const a = 'sandbox:/mnt/data/SeeYouSunday-Aico-Work-Summary-2026-12-'
    const b = 'sandbox:/mnt/data/SeeYouSunday-Proposed-Work-Summary-2026-12-'
    const { term, open } = await write(
      [
        '   Work summary     PDF (' + ink(a) + '          PDF (' + ink(b),
        '                    ' +
          ink('14.pdf') +
          ')                                                                 ' +
          ink('14.pdf') +
          ')',
      ].join('\r\n'),
      166,
    )
    for (const click of [
      desktop(term),
      (x: number, y: number) => openTappedLink(term, x, y),
    ]) {
      for (const [start, path] of [
        [21, a],
        [93, b],
      ] as const) {
        for (const [x, y] of [
          [start, 1],
          [start + 10, 1],
          [start + 2, 2],
        ]) {
          expect(click(x, y)).toBe(true)
          expect(open).toHaveBeenLastCalledWith({
            kind: 'path',
            terminal: true,
            path: path.slice(8) + '14.pdf',
          })
        }
      }
    }
    expect(open).toHaveBeenCalledTimes(12)
  })

  it('opens an indented filename after a single caption in ordinary text', async () => {
    const { term, open } = await write(
      'See report (\x1b[4msandbox:/tmp/bill-\x1b[0m\r\n  \x1b[4m14.pdf\x1b[0m)',
      48,
    )
    expect(desktop(term)(15, 1)).toBe(true)
    expect(openTappedLink(term, 4, 2)).toBe(true)
    expect(open.mock.calls.map(([r]) => r.path)).toEqual([
      '/tmp/bill-14.pdf',
      '/tmp/bill-14.pdf',
    ])
  })
  it('keeps columns separate across several continuations and when a shorter link ends', async () => {
    const ink = (s: string) => '\x1b[4m' + s + '\x1b[0m'
    const { term, open } = await write(
      [
        '  A (' +
          ink('sandbox:/tmp/left-') +
          '    B (' +
          ink('sandbox:/tmp/right-'),
        '  ' + ink('a.png') + ')                   ' + ink('b-'),
        '                           ' + ink('c.png') + ')',
      ].join('\r\n'),
      60,
    )
    expect(terminalImagePaths(term)).toEqual([
      '/tmp/left-a.png',
      '/tmp/right-b-c.png',
    ])
    const click = desktop(term)
    expect(click(29, 3)).toBe(true)
    expect(open.mock.calls[0][0].path).toBe('/tmp/right-b-c.png')
    expect(click(12, 2)).toBe(false)
  })

  it('retains column positions when long table rows also wrap at the screen edge', async () => {
    const ink = (s: string) => '\x1b[4m' + s + '\x1b[0m'
    const { term, open } = await write(
      [
        'PDF (' +
          ink('sandbox:/tmp/first-') +
          '      PDF (' +
          ink('sandbox:/tmp/second-'),
        ink('one.pdf') + ')                      ' + ink('two.pdf') + ')',
      ].join('\r\n'),
      22,
      8,
    )
    for (const click of [
      desktop(term),
      (x: number, y: number) => openTappedLink(term, x, y),
    ]) {
      for (const [x, y] of [
        [10, 2],
        [5, 3],
        [11, 5],
      ]) {
        expect(click(x, y)).toBe(true)
        expect(open.mock.calls.at(-1)?.[0].path).toBe('/tmp/second-two.pdf')
      }
    }
  })

  it('uses the actual address of a named link even if only its label is visible', async () => {
    const { open, term } = await write(
      '\x1b]8;;sandbox:/mnt/data/Bill.pdf\x07Reviewed invoice\x1b]8;;\x07',
    )
    expect(openTappedLink(term, 4, 1)).toBe(true)
    expect(open).toHaveBeenCalledWith({
      kind: 'path',
      terminal: true,
      path: '/mnt/data/Bill.pdf',
    })
    expect(openTappedLink(term, 17, 1)).toBe(false)
  })
  it.each(['\x1b\\', '\x07'])(
    'follows the actual Viewed image link with either OSC terminator %j',
    async (end) => {
      const uri = 'file:///tmp/reader%20folder/pixel.png'
      const { open, term } = await write(
        '\x1b[2m• \x1b[0;1mViewed image \x1b[0;2m\x1b]8;;' +
          uri +
          end +
          'pixel.png\x1b[0m\x1b]8;;' +
          end,
      )
      expect(openTappedLink(term, 18, 1)).toBe(true)
      terminalLinkHandler.activate({} as MouseEvent, uri)
      expect(open.mock.calls.map(([request]) => request.path)).toEqual([
        '/tmp/reader folder/pixel.png',
        '/tmp/reader folder/pixel.png',
      ])
    },
  )
  it('keeps identically labeled files distinct, including names under app routes', async () => {
    const { open, term } = await write(
      '\x1b]8;;file://localhost/notes/%E2%98%83%23%3F%2520.png#L9\x07pixel.png\x1b]8;;\x07 ' +
        '\x1b]8;;file:/other/pixel.png\x07pixel.png\x1b]8;;\x07',
    )
    openTappedLink(term, 3, 1)
    openTappedLink(term, 12, 1)
    expect(open.mock.calls.map(([request]) => request.path)).toEqual([
      '/notes/☃#?%20.png',
      '/other/pixel.png',
    ])
  })
  it('recognizes file addresses in plain output and Markdown without adopting an external authority', () => {
    expect(
      paths('See file:///tmp/log%20file.txt or [Demo](file:///opt/view.html)'),
    ).toEqual(['/tmp/log file.txt', '/opt/view.html'])
    expect(
      paths(
        'file://host/report file:////mounted/file file:///tmp/%2e%2e/secret file:///tmp/%00.png file:///tmp/%FF file://user@localhost/x',
      ),
    ).toEqual([])
  })
  it('rejects unsupported named links without interpreting their labels as paths', async () => {
    const { open, term } = await write(
      '\x1b]8;;javascript:bad\x07/tmp/bad.pdf\x1b]8;;\x07',
    )
    openTappedLink(term, 3, 1)
    expect(open).not.toHaveBeenCalled()
  })
  it('leaves underlined terminal controls alone', async () => {
    const { term, open } = await write('\x1b[4mJump to bottom\x1b[0m')
    expect(openTappedLink(term, 2, 1)).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })
  it('prefers the file under the finger over a later link in the same sentence', async () => {
    const { term, open } = await write(
      '/tmp/a.pdf and Report (\x1b[4msandbox:/tmp/b.pdf\x1b[0m)',
      60,
    )
    expect(openTappedLink(term, 5, 1)).toBe(true)
    expect(open.mock.calls[0][0].path).toBe('/tmp/a.pdf')
  })
  it('counts wide cells and wrapped rows when scrolled back', async () => {
    const { open, term } = await write(
      'before\r\nbefore\r\n文件 [Report](sandbox:/mnt/data/Draft%20A.md)\r\nend\r\nend\r\nend',
    )
    term.scrollLines(-1)
    expect(openTappedLink(term, 4, 1)).toBe(false)
    expect(openTappedLink(term, 6, 1)).toBe(true)
    expect(openTappedLink(term, 3, 2)).toBe(true)
    expect(open.mock.calls.map(([x]) => x.path)).toEqual([
      '/mnt/data/Draft A.md',
      '/mnt/data/Draft A.md',
    ])
  })
})

describe('wrappedRows', () => {
  const rows = (wrapped: boolean[]) => ({
    length: wrapped.length,
    // Like xterm: rows wrap around, so asking past the end answers a row.
    getLine: (y: number) =>
      ({
        isWrapped:
          wrapped[((y % wrapped.length) + wrapped.length) % wrapped.length],
      }) as never,
  })

  it('reads the rows one line wraps over', () => {
    const buffer = rows([false, true, true, false, true])
    expect(wrappedRows(buffer, 2, 80).first).toBe(0)
    expect(wrappedRows(buffer, 2, 80).lines).toHaveLength(3)
    expect(wrappedRows(buffer, 4, 80).first).toBe(3)
  })

  it('stops when every row is wrapped instead of looping around the buffer', () => {
    // A screen painted wider than the pane marks every row wrapped; this
    // used to build rows until the page ran out of memory.
    const buffer = rows(Array.from({ length: 64 }, () => true))
    const { first, lines } = wrappedRows(buffer, 30, 129)
    expect(first).toBeGreaterThanOrEqual(0)
    expect(lines.length).toBeLessThanOrEqual(64)
  })

  it('reads a bounded window of a very long wrapped line', () => {
    const buffer = rows(Array.from({ length: 20000 }, () => true))
    const { lines } = wrappedRows(buffer, 10000, 100, 4000)
    expect(lines.length).toBeLessThanOrEqual(81)
  })

  it('copes with a row outside the buffer', () => {
    const buffer = rows([false, true])
    expect(wrappedRows(buffer, 50, 80).lines).toEqual([])
    expect(wrappedRows(buffer, -3, 80).lines).toEqual([])
  })
})

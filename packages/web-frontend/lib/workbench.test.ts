import { afterEach, describe, expect, it, vi } from 'vitest'
import { setFilesOpener } from './files-opener'
import {
  openFilesAnywhere,
  openFilesWindow,
  openNotes,
  openWorkbench,
  readTab,
  sharedLinkTarget,
  splitOff,
  WORKBENCH_TABS,
  workbenchHref,
  workbenchTip,
} from './workbench'

const shown = vi.hoisted(() => ({ project: null as string | null }))
vi.mock('./frame/shown-project', () => ({ shownProject: () => shown.project }))

const popup = () => ({ focus: vi.fn() }) as unknown as Window

afterEach(() => {
  vi.unstubAllGlobals()
  shown.project = null
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('the Workbench links', () => {
  it('keep a tab, its project and its place in the address', () => {
    expect(workbenchHref('files', { project: 'aico', path: '/tmp' })).toBe(
      '/workbench?tab=files&project=aico&path=%2Ftmp',
    )
    expect(workbenchHref('notes', { project: null })).toBe(
      '/workbench?tab=notes',
    )
    expect(readTab('files')).toBe('files')
    expect(readTab('nope')).toBeNull()
  })

  it('name every tab in the tooltip', () => {
    expect(workbenchTip()).toBe(
      `Workbench: ${WORKBENCH_TABS.map((tab) => tab.label).join(', ')}`,
    )
    expect(workbenchTip()).toContain('Notes')
    expect(workbenchTip()).toContain('Files')
  })
})

describe('openFilesAnywhere', () => {
  const small = () =>
    vi.stubGlobal('matchMedia', () => ({ matches: false }) as MediaQueryList)
  afterEach(() => setFilesOpener(null))

  it('uses the open session first', () => {
    const opener = vi.fn()
    const open = vi.spyOn(window, 'open')
    setFilesOpener(opener)
    openFilesAnywhere({ kind: 'path', path: '/srv/a.md' })
    expect(opener).toHaveBeenCalledWith({ kind: 'path', path: '/srv/a.md' })
    expect(open).not.toHaveBeenCalled()
  })

  it('with no session, uses the Files window', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    vi.stubGlobal('matchMedia', () => ({ matches: true }) as MediaQueryList)
    openFilesAnywhere({ kind: 'shared', showId: 'ab12cd34ef56' })
    expect(open.mock.calls[0]?.[0]).toBe(
      '/workbench?tab=files&view=shared&show=ab12cd34ef56',
    )
  })

  it('on a phone with no session, opens a tab of its own for a text file', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    small()
    openFilesAnywhere({ kind: 'path', path: '/srv/a.txt' })
    expect(open).toHaveBeenCalledWith(
      '/workbench?tab=files&path=%2Fsrv%2Fa.txt',
      '_blank',
    )
  })

  it.each(['preview.html', 'chart.svg', 'notes.md', 'report.pdf'])(
    'uses the full phone width for %s',
    (name) => {
      small()
      const open = vi.spyOn(window, 'open').mockReturnValue(popup())
      openFilesAnywhere({ kind: 'path', path: `/tmp/${name}` })
      expect(open).toHaveBeenCalledWith(
        `/workbench?tab=files&path=%2Ftmp%2F${name}`,
        '_blank',
      )
    },
  )

  it.each([1.5, 2.625])(
    'gives isolated pages the whole viewport at %sx without changing source links or PDFs',
    (scale) => {
      vi.stubGlobal('devicePixelRatio', scale)
      const open = vi.spyOn(window, 'open').mockReturnValue(popup())
      openFilesAnywhere({ kind: 'path', path: '/tmp/My report.md' })
      expect(open).toHaveBeenCalledWith(
        '/api/files/view?root=%2Ftmp&path=My+report.md',
        '_blank',
      )
      openFilesAnywhere({
        kind: 'path',
        path: '/tmp/My report.md',
        source: true,
      })
      expect(open).toHaveBeenLastCalledWith(
        '/workbench?tab=files&path=%2Ftmp%2FMy+report.md&view=source',
        '_blank',
      )
      openFilesAnywhere({ kind: 'path', path: '/tmp/bill.pdf' })
      expect(open).toHaveBeenLastCalledWith(
        '/workbench?tab=files&path=%2Ftmp%2Fbill.pdf',
        '_blank',
      )
    },
  )
  it('keeps an explicit HTML source request in Files', () => {
    small()
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    openFilesAnywhere({ kind: 'path', path: '/tmp/preview.html', source: true })
    expect(open).toHaveBeenCalledWith(
      '/workbench?tab=files&path=%2Ftmp%2Fpreview.html&view=source',
      '_blank',
    )
  })

  it('uses a full tab instead of a narrow side window on desktop without a session', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }) as MediaQueryList)
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    openFilesAnywhere({ kind: 'path', path: '/mnt/data/Draft #1.PDF' })
    expect(open).toHaveBeenCalledWith(
      '/workbench?tab=files&path=%2Fmnt%2Fdata%2FDraft+%231.PDF',
      '_blank',
    )
  })

  it('goes there in this page when the tab is blocked', () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    small()
    openFilesAnywhere({ kind: 'shared' })
    expect(assign).toHaveBeenCalledWith('/workbench?tab=files&view=shared')
  })
})

describe('an older share link', () => {
  it('leads to the share in Files, and any other address to nothing', () => {
    expect(sharedLinkTarget('?show=ab12cd34ef56')).toBe(
      '/workbench?tab=files&view=shared&show=ab12cd34ef56',
    )
    expect(sharedLinkTarget('?ask=ab12cd34ef56')).toBeNull()
    expect(sharedLinkTarget('')).toBeNull()
  })
})

describe('opening the Workbench', () => {
  it('opens Notes on the project of the session on screen, in the shared window', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    shown.project = 'portfolio-ai'
    openNotes()
    expect(open).toHaveBeenCalledWith(
      '/workbench?tab=notes&project=portfolio-ai',
      'aico-workbench',
      expect.stringContaining('popup'),
    )
    openNotes(null)
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=notes',
      'aico-workbench',
      expect.any(String),
    )
  })

  it('opens Files on a folder, a path or what is shared', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    expect(openFilesWindow({ project: 'aico' })).toBe(true)
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files&project=aico',
      'aico-workbench',
      expect.any(String),
    )
    openFilesWindow({ session: 'ab12cd34', path: '/tmp/x.txt' })
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files&session=ab12cd34&path=%2Ftmp%2Fx.txt',
      'aico-workbench',
      expect.any(String),
    )
    openFilesWindow({ shared: 'show1' })
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files&view=shared&show=show1',
      'aico-workbench',
      expect.any(String),
    )
  })

  it('brings a tab that has its own window forward instead of the shared one', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(popup())
    expect(splitOff('files', { project: 'aico' })).toBe(true)
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files&project=aico',
      'aico-workbench-files',
      expect.any(String),
    )
    // That window says it is there.
    localStorage.setItem('aico-workbench-split:files', String(Date.now()))
    openWorkbench('files', { project: 'other' })
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files&project=other',
      'aico-workbench-files',
      expect.any(String),
    )
    // Notes has none, and a window that stopped saying so no longer counts.
    openWorkbench('notes')
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=notes',
      'aico-workbench',
      expect.any(String),
    )
    localStorage.setItem(
      'aico-workbench-split:files',
      String(Date.now() - 60_000),
    )
    openWorkbench('files')
    expect(open).toHaveBeenLastCalledWith(
      '/workbench?tab=files',
      'aico-workbench',
      expect.any(String),
    )
  })

  it('keeps Files in place on a phone and where the browser blocks the window', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    expect(openFilesWindow({ project: 'aico' })).toBe(false)
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    )
    open.mockClear()
    expect(openFilesWindow({ project: 'aico' })).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('keeps Files in place on a narrow screen even with a mouse', () => {
    const open = vi.spyOn(window, 'open')
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: !query.includes('min-width') })),
    )
    expect(openFilesWindow({ project: 'aico' })).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('opens Notes in this window where there is no side window', () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const assign = vi.fn()
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      assign,
    } as unknown as Location)
    openNotes('aico')
    expect(assign).toHaveBeenCalledWith('/notes?project=aico')
  })
})

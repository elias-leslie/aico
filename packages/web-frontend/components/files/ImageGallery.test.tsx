import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ChatImage,
  type ImageSet,
  openImageWindow,
  pictures,
  watchImageWindow,
} from '@/lib/chat-images'
import { ImageGallery } from './ImageGallery'

const uploads: ImageSet = {
  paths: ['/x/a.png', '/y/a.png', '/y/a.png', '/last.jpeg'],
  selected: '/y/a.png',
}
const next = () => screen.getByRole('button', { name: 'Next image' })
const grid = () => screen.getByRole('button', { name: 'Image grid' })
const ready = () => screen.findByText('2 of 3')
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  history.replaceState(null, '')
})
describe('images in one chat', () => {
  it('merges uploads and later live links, keeping different files with the same name', () => {
    expect(
      pictures(
        uploads,
        ['~/x/a.png', '/x/a.png', '/y/a.png'],
        '/home/test',
      ).map((i) => i.path),
    ).toEqual(['/home/test/x/a.png', '/x/a.png', '/y/a.png', '/last.jpeg'])
    expect(
      pictures(uploads, ['/x/a.png', '/last.jpeg']).map((i) => i.path),
    ).toEqual(['/x/a.png', '/y/a.png', '/last.jpeg'])
    expect(pictures({ paths: [], selected: '/new.png' }, [])[0].src).toBe(
      '/api/files/raw?root=%2F&path=new.png',
    )
  })
  it('scrolls long grids, skips unavailable thumbnails and keeps a way to see them', async () => {
    render(
      <ImageGallery
        set={{ paths: uploads.paths }}
        onClose={vi.fn()}
        standalone
      />,
    )
    await screen.findByText('3 images')
    expect(screen.getByLabelText('Chat image grid')).toHaveClass(
      'auto-rows-max',
    )
    fireEvent.error(screen.getByTitle('/x/a.png').querySelector('img')!)
    expect(screen.queryByTitle('/x/a.png')).toBeNull()
    expect(screen.getByText('2 images')).toBeVisible()
    fireEvent.click(screen.getByText('Show 1 unavailable'))
    expect(screen.getByTitle('/x/a.png')).toBeVisible()
    fireEvent.click(screen.getByText('Hide 1 unavailable'))
    fireEvent.click(screen.getByTitle('/y/a.png'))
    expect(screen.getByText('1 of 2')).toBeVisible()
  })
  it('keeps History on a phone with no pointer but pops out a narrow desktop with a mouse', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android')
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(openImageWindow(uploads)).toBe(false)
    expect(open).not.toHaveBeenCalled()
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux')
    vi.stubGlobal('innerWidth', 495)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: fine)',
    }))
    openImageWindow(uploads, true)
    expect(open).toHaveBeenCalledOnce()
  })
  it('switches with keys, grid, arrows and swipes, and keeps the image across a return to chat', async () => {
    const props = { set: uploads, onClose: vi.fn() }
    const { rerender } = render(<ImageGallery {...props} />)
    await ready()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('3 of 3')).toBeVisible()
    expect(next()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
    fireEvent.click(grid())
    expect(screen.getByTitle('/y/a.png')).toHaveAttribute(
      'aria-current',
      'true',
    )
    fireEvent.click(screen.getByTitle('/x/a.png'))
    const img = screen.getByRole('img', { name: 'a.png' })
    fireEvent.touchStart(img, { touches: [{ clientX: 220, clientY: 12 }] })
    fireEvent.touchEnd(img, {
      touches: [],
      changedTouches: [{ clientX: 100, clientY: 11 }],
    })
    await ready()
    fireEvent.click(next())
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    await waitFor(() => expect(props.onClose).toHaveBeenCalled())
    rerender(<ImageGallery {...props} hidden />)
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(<ImageGallery {...props} />)
    expect(screen.getByRole('img', { name: 'last.jpeg' })).toBeVisible()
    fireEvent.click(grid())
    rerender(<ImageGallery {...props} hidden />)
    rerender(<ImageGallery {...props} />)
    expect(screen.getByTitle('/last.jpeg')).toHaveAttribute(
      'aria-current',
      'true',
    )
  })
  it('copies the current path or private attachment link and can advance past missing files', async () => {
    const copy = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: copy } })
    const attachment = { chat: 'abcd', seq: 3, index: 1 }
    const { unmount } = render(
      <ImageGallery set={uploads} onClose={vi.fn()} standalone />,
    )
    await ready()
    fireEvent.error(screen.getByRole('img'))
    expect(screen.getByText(/image is unavailable/)).toBeVisible()
    fireEvent.click(next())
    fireEvent.click(screen.getByText('Copy path'))
    await screen.findByText('Copied')
    expect(copy).toHaveBeenCalledWith('/last.jpeg')
    unmount()
    render(
      <ImageGallery
        set={{ paths: [], selected: attachment }}
        onClose={vi.fn()}
        standalone
      />,
    )
    fireEvent.click(screen.getByText('Copy link'))
    await screen.findByText('Copied')
    expect(copy).toHaveBeenLastCalledWith(
      window.location.origin + '/api/chat/abcd/images/3/1',
    )
  })
  it('keeps the clicked image while saved history arrives, including native image blocks', async () => {
    let resolve!: (items: ChatImage[]) => void
    const fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = (items) => done(new Response(JSON.stringify({ items })))
        }),
    )
    vi.stubGlobal('fetch', fetch)
    render(
      <ImageGallery
        set={{ ...uploads, history: 'pi:one' }}
        onClose={vi.fn()}
      />,
    )
    expect(fetch).toHaveBeenCalledWith(
      '/api/history/pi%3Aone/images',
      expect.anything(),
    )
    fireEvent.click(next())
    await act(async () =>
      resolve(['/older.png', { chat: 'abcd', seq: 2, index: 0 }, '/x/a.png']),
    )
    expect(screen.getByText('5 of 5')).toBeVisible()
    expect(screen.getByRole('img', { name: 'last.jpeg' })).toBeVisible()
    fireEvent.click(grid())
    fireEvent.click(screen.getByText('Attachment 2.1'))
    expect(screen.getByRole('img')).toHaveAttribute(
      'src',
      '/api/chat/abcd/images/2/0',
    )
  })
  it('reuses one focused desktop window, falls back for a blocked window and skips touch-only popups', () => {
    const popup = Object.assign(new EventTarget(), {
      location: { pathname: 'blank', replace: vi.fn() },
      sessionStorage,
      focus: vi.fn(),
    })
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValue(popup as unknown as Window)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(openImageWindow(uploads)).toBe(true)
    expect(open).toHaveBeenCalledWith(
      '',
      'aico-images',
      expect.stringContaining('popup'),
    )
    expect(popup.location.replace).toHaveBeenCalledWith('/images')
    const show = vi.fn()
    const stop = watchImageWindow(show)
    expect(show).toHaveBeenCalledWith(uploads)
    popup.location.pathname = '/images'
    popup.addEventListener('aico:chat-images', () =>
      window.dispatchEvent(new Event('aico:chat-images')),
    )
    expect(openImageWindow({ paths: ['/other.png'] })).toBe(true)
    expect(show).toHaveBeenLastCalledWith({ paths: ['/other.png'] })
    expect(popup.focus).toHaveBeenCalledTimes(2)
    stop()
    open.mockReturnValue(null)
    expect(openImageWindow(uploads)).toBe(false)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    expect(openImageWindow(uploads)).toBe(false)
    expect(open).toHaveBeenCalledTimes(3)
  })
})

'use client'

import {
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  Download,
  ExternalLink,
  Grid2X2,
  ImageOff,
  Maximize2,
  MessageSquarePlus,
  ZoomIn,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { fetchFilePlaces } from '@/lib/api/pane-files'
import {
  type ChatImage,
  type ImageSet,
  type Picture,
  picture,
  pictures,
  savedImages,
} from '@/lib/chat-images'
import { useFileContent } from '@/lib/hooks/use-pane-files'
import { addToDraft } from '@/lib/insert-chat'
import { OpenInApp, ShareFile } from './FileBrowser'
import { ReaderDialog } from './ReaderDialog'

function reference(item: Picture) {
  return item.path ?? new URL(item.key, window.location.origin).href
}

function CopyImageReference({ item }: { item: Picture }) {
  const [state, setState] = useState<'copy' | 'copied' | 'manual'>('copy')
  const value = reference(item)
  const label = item.path ? 'Copy path' : 'Copy link'
  useEffect(() => {
    if (state !== 'copied') return
    const timer = window.setTimeout(() => setState('copy'), 1500)
    return () => window.clearTimeout(timer)
  }, [state])
  return (
    <>
      <button
        type="button"
        className="lantern-btn ghost h-11! max-sm:w-11! max-sm:p-0!"
        aria-label={label}
        title={value}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setState('copied')
          } catch {
            setState('manual')
          }
        }}
      >
        {state === 'copied' ? (
          <Check className="size-4" />
        ) : (
          <Copy className="size-4" />
        )}
        <span className="max-sm:sr-only" aria-live="polite">
          {state === 'copied' ? 'Copied' : label}
        </span>
      </button>
      {state === 'manual' && (
        <label className="absolute inset-x-2 top-14 z-10 rounded-lg bg-[var(--rim)] p-3 text-sm shadow-lg">
          Select and copy this {item.path ? 'path' : 'link'}
          <input
            className="mt-2 block w-full rounded border border-[var(--frame-edge)] p-2"
            readOnly
            value={value}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => setState('copy')}
          />
        </label>
      )}
    </>
  )
}

function DesktopAction({ path }: { path: string }) {
  const cut = path.lastIndexOf('/')
  const content = useFileContent(
    { kind: 'location', root: path.slice(0, cut) || '/' },
    path.slice(cut + 1),
  )
  return content.data?.desktop ? (
    <OpenInApp file={content.data.desktop} />
  ) : null
}

function ImageOptions({
  item,
  standalone,
}: {
  item: Picture
  standalone: boolean
}) {
  if (!item.src) return null
  return (
    <div className="flex max-h-[40%] flex-wrap items-center gap-2 overflow-auto border-b border-[var(--frame-edge)] p-3">
      <span className="min-w-0 flex-auto text-xs break-all text-[var(--mist)]">
        {item.path}
      </span>
      {standalone && item.path && <DesktopAction path={item.path} />}
      <a
        className="lantern-btn small"
        href={item.src}
        target="_blank"
        rel="noopener noreferrer"
      >
        <ExternalLink className="size-4" />
        Open
      </a>
      <a className="lantern-btn small" href={item.src} download={item.name}>
        <Download className="size-4" />
        Download
      </a>
      {!standalone && <ShareFile url={item.src} name={item.name} />}
    </div>
  )
}

function Photo({
  item,
  thumbnail = false,
  onMissing,
  zoom = false,
}: {
  item: Picture
  thumbnail?: boolean
  onMissing?: () => void
  zoom?: boolean
}) {
  const [state, setState] = useState<'loading' | 'loaded' | 'missing'>(
    'loading',
  )
  if (state === 'missing')
    return (
      <span
        className="m-auto flex flex-col items-center gap-2 p-3 text-center text-sm text-[var(--mist)]"
        role="status"
      >
        <ImageOff className="size-6" />
        {thumbnail
          ? 'Unavailable'
          : 'This image is unavailable. It may have been moved or deleted.'}
      </span>
    )
  return (
    <>
      {!thumbnail && state === 'loading' && (
        <span
          className="absolute inset-0 grid place-items-center text-sm text-[var(--mist)]"
          role="status"
        >
          Opening image…
        </span>
      )}
      {item.src && (
        // biome-ignore lint/performance/noImgElement: local authenticated images are served directly
        <img
          src={item.src}
          alt={thumbnail ? '' : item.name}
          draggable={false}
          loading={thumbnail ? 'lazy' : 'eager'}
          decoding="async"
          onLoad={() => setState('loaded')}
          onError={() => {
            setState('missing')
            onMissing?.()
          }}
          className={
            zoom
              ? 'm-auto max-w-none! shrink-0'
              : 'm-auto max-h-full max-w-full object-contain'
          }
        />
      )}
    </>
  )
}

const control = 'lantern-icon-btn size-11! disabled:opacity-35'

export function ImageGallery({
  set,
  hidden = false,
  standalone = false,
  onClose,
}: {
  set: ImageSet
  hidden?: boolean
  standalone?: boolean
  onClose: () => void
}) {
  const [saved, setSaved] = useState<ChatImage[]>([])
  const [home, setHome] = useState<string>()
  const [homeError, setHomeError] = useState(false)
  const [load, setLoad] = useState<'reading' | 'ready' | 'partial'>('reading')
  const [selected, setSelected] = useState<ChatImage | undefined>(set.selected)
  const [grid, setGrid] = useState(!set.selected)
  const [zoom, setZoom] = useState(false)
  const [picks, setPicks] = useState<Picture[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<{
    message: string
    error?: boolean
  } | null>(null)
  const add = async (items: Picture[]) => {
    setAdding(true)
    setNotice(null)
    try {
      const name = await addToDraft(items.map(reference), standalone)
      setPicks(null)
      setNotice({ message: `Added to draft · ${name}` })
    } catch (error) {
      setNotice({
        error: true,
        message:
          error instanceof Error ? error.message : 'Check the chat draft.',
      })
    } finally {
      setAdding(false)
    }
  }
  useEffect(() => {
    if (!notice || notice.error) return
    const timer = window.setTimeout(() => setNotice(null), 2500)
    return () => window.clearTimeout(timer)
  }, [notice])
  const [missing, setMissing] = useState<Set<string>>(() => new Set())
  const [showMissing, setShowMissing] = useState(false)
  const start = useRef<{ x: number; y: number } | null>(null)
  const active = useRef<HTMLButtonElement>(null)
  const gridScroll = useRef(0)
  const gridElement = useRef<HTMLDivElement>(null)
  // The clicked image is usable while older pages arrive. A newer selection
  // is tracked by its full reference, never by a changing numeric offset.
  useEffect(() => {
    if (load !== 'reading') return
    const stop = new AbortController()
    const { signal } = stop
    async function read() {
      let items: ChatImage[] = []
      let partial = false
      try {
        items = await savedImages(set, signal)
      } catch {
        partial = true
      }
      if (signal.aborted) return
      setSaved(items)
      setLoad(partial ? 'partial' : 'ready')
    }
    void read()
    return () => stop.abort()
  }, [set, load])
  const all = pictures(set, saved, home)
  const expand = all.some((item) => !item.src)
  useEffect(() => {
    if (!expand || homeError) return
    let live = true
    fetchFilePlaces().then(
      ({ places }) => {
        if (!live) return
        const root = places.find((place) => place.id === 'home')?.path
        if (root) setHome(root)
        else setHomeError(true)
      },
      () => {
        if (live) setHomeError(true)
      },
    )
    return () => {
      live = false
    }
  }, [expand, homeError])
  const key = selected && picture(selected, home).key
  // Old working files can disappear. Keep them accessible by request without
  // filling the grid and the arrow sequence with empty frames.
  const available = all.filter((item) => !missing.has(item.key))
  const list =
    showMissing || !available.length || (!grid && key && missing.has(key))
      ? all
      : available
  const index = Math.max(
    0,
    list.findIndex((item) => item.key === key),
  )
  const current = list[index]
  const title = grid ? 'Chat images' : (current?.name ?? 'Chat images')
  const move = (to: number) => {
    const item = list[to]
    if (!item) return
    setNotice(null)
    setSelected(item.image)
    setZoom(false)
    setGrid(false)
  }
  useEffect(() => {
    if (standalone) document.title = `${title} · Aico`
  }, [standalone, title])
  useEffect(() => {
    if (!grid || hidden || !gridElement.current) return
    gridElement.current.scrollTop = gridScroll.current
    if (key) active.current?.scrollIntoView?.({ block: 'nearest' })
  }, [grid, hidden, key])
  useEffect(() => {
    if (hidden || grid) return
    const press = (event: KeyboardEvent) => {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.target instanceof HTMLInputElement
      )
        return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      event.stopPropagation()
      move(index + (event.key === 'ArrowLeft' ? -1 : 1))
    }
    window.addEventListener('keydown', press, true)
    return () => window.removeEventListener('keydown', press, true)
  })
  if (hidden) return null
  return (
    <ReaderDialog
      name={title}
      path={grid ? title : (current?.path ?? title)}
      backLabel={standalone ? undefined : 'Chat'}
      standalone={standalone}
      onClose={onClose}
      pending={grid || !current}
      toolbar={
        <>
          {grid
            ? !picks &&
              missing.size > 0 &&
              available.length > 0 && (
                <button
                  type="button"
                  className="lantern-btn ghost h-11!"
                  aria-pressed={showMissing}
                  onClick={() => setShowMissing(!showMissing)}
                >
                  {showMissing ? 'Hide' : 'Show'} {missing.size} unavailable
                </button>
              )
            : current && (
                <CopyImageReference key={current.key} item={current} />
              )}
          {((!grid && current) || picks) && (
            <button
              type="button"
              className="lantern-btn small h-11! shrink-0"
              onClick={() => void add(picks ?? [current])}
              title="Insert into the active chat draft"
              disabled={adding || picks?.length === 0}
            >
              <MessageSquarePlus className="size-4 max-sm:hidden" />
              {adding
                ? 'Adding…'
                : picks?.length
                  ? `Add ${picks.length} to chat`
                  : 'Add to chat'}
            </button>
          )}
        </>
      }
    >
      {(actions) => (
        <>
          {notice && (
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="absolute inset-x-3 top-[calc(3.5rem+env(safe-area-inset-top))] z-10 mx-auto w-fit max-w-[90%] truncate rounded-lg border border-[var(--frame-edge)] bg-[var(--rim)] px-4 py-2 text-sm shadow-lg"
            >
              <span role={notice.error ? 'alert' : 'status'}>
                {notice.message}
              </span>
            </button>
          )}
          {(load === 'partial' || homeError) && (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-1 text-xs"
            >
              Some images couldn’t be loaded.
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => {
                  setLoad('reading')
                  setHomeError(false)
                }}
              >
                Try again
              </button>
            </div>
          )}
          {grid ? (
            list.length ? (
              <div
                ref={gridElement}
                onScroll={(e) => {
                  gridScroll.current = e.currentTarget.scrollTop
                }}
                aria-label="Chat image grid"
                className="grid min-h-0 flex-1 auto-rows-max grid-cols-[repeat(auto-fill,minmax(min(148px,100%),1fr))] content-start gap-3 overflow-auto p-3 sm:grid-cols-[repeat(auto-fill,minmax(185px,1fr))] sm:p-5"
              >
                {list.map((item, i) => (
                  <button
                    key={item.key}
                    ref={item.key === key ? active : undefined}
                    type="button"
                    onClick={() => {
                      if (!picks) return move(i)
                      if (adding) return
                      setPicks(
                        picks.some((p) => p.key === item.key)
                          ? picks.filter((p) => p.key !== item.key)
                          : [...picks, item],
                      )
                    }}
                    aria-pressed={
                      picks ? picks.some((p) => p.key === item.key) : undefined
                    }
                    aria-current={
                      !picks && item.key === key ? 'true' : undefined
                    }
                    title={item.path ?? item.name}
                    className="relative aria-pressed:ring-2 aria-pressed:ring-[var(--lantern)] min-w-0 overflow-hidden rounded-lg border border-[var(--frame-edge)] bg-[var(--rim)] text-left hover:border-[var(--mist)] focus-visible:outline-2 focus-visible:outline-[var(--lantern)] aria-current:border-[var(--lantern)] aria-current:ring-1 aria-current:ring-[var(--lantern)]"
                  >
                    {picks && (
                      <span className="absolute top-2 right-2 rounded-full bg-[var(--ink)] text-[var(--lantern)]">
                        {picks.some((p) => p.key === item.key) ? (
                          <CheckCircle2 />
                        ) : (
                          <Circle />
                        )}
                      </span>
                    )}
                    <span className="flex aspect-[4/3] overflow-hidden bg-[var(--ink)]">
                      <Photo
                        item={item}
                        thumbnail
                        onMissing={() => {
                          setMissing((known) =>
                            known.has(item.key)
                              ? known
                              : new Set(known).add(item.key),
                          )
                        }}
                      />
                    </span>
                    <span className="flex items-center gap-2 px-2.5 py-2 text-xs">
                      <span className="font-mono text-[var(--mist)]">
                        {i + 1}
                      </span>
                      <span className="truncate" dir="auto">
                        {item.name}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              load !== 'partial' && (
                <p role="status" className="files-state m-auto">
                  {load === 'reading'
                    ? 'Looking for images…'
                    : 'No images found in this chat.'}
                </p>
              )
            )
          ) : (
            current && (
              <>
                {actions && (
                  <ImageOptions
                    key={`options-${current.key}`}
                    item={current}
                    standalone={standalone}
                  />
                )}
                <div
                  key={current.key}
                  className="relative flex min-h-0 flex-1 overflow-auto overscroll-contain"
                  style={{ touchAction: zoom ? 'auto' : 'pan-y pinch-zoom' }}
                  onTouchStart={(e) => {
                    const t = e.touches[0]
                    start.current =
                      !zoom &&
                      e.touches.length === 1 &&
                      (window.visualViewport?.scale ?? 1) === 1
                        ? { x: t.clientX, y: t.clientY }
                        : null
                  }}
                  onTouchCancel={() => {
                    start.current = null
                  }}
                  onTouchEnd={(e) => {
                    const first = start.current
                    start.current = null
                    if (!first || e.touches.length) return
                    const t = e.changedTouches[0]
                    const dx = t.clientX - first.x
                    if (
                      Math.abs(dx) > Math.max(36, Math.abs(t.clientY - first.y))
                    )
                      move(index + (dx < 0 ? 1 : -1))
                  }}
                >
                  {current.src || !homeError ? (
                    <Photo item={current} zoom={zoom} />
                  ) : (
                    <p role="status" className="m-auto">
                      Couldn’t open the home folder.
                    </p>
                  )}
                </div>
              </>
            )
          )}
          {list.length > 0 && (
            <footer className="flex shrink-0 items-center justify-between border-t border-[var(--frame-edge)] bg-[var(--rim)] px-2 py-1">
              <button
                type="button"
                className={control}
                title={grid ? 'Show image' : 'Image grid'}
                aria-label={grid ? 'Show image' : 'Image grid'}
                onClick={() => {
                  setPicks(null)
                  setNotice(null)
                  if (grid) move(index)
                  else setGrid(true)
                }}
              >
                <Grid2X2
                  className="size-5"
                  style={grid ? { color: 'var(--lantern)' } : undefined}
                />
              </button>
              <div className="flex items-center gap-1">
                {!grid && (
                  <button
                    type="button"
                    className={control}
                    title="Previous image · ←"
                    aria-label="Previous image"
                    disabled={index === 0}
                    onClick={() => move(index - 1)}
                  >
                    <ChevronLeft />
                  </button>
                )}
                <span
                  aria-live="polite"
                  className="min-w-16 text-center text-sm tabular-nums"
                >
                  {grid
                    ? `${list.length} ${list.length === 1 ? 'image' : 'images'}`
                    : `${index + 1} of ${list.length}`}
                  {load === 'reading' ? '…' : ''}
                </span>
                {!grid && (
                  <button
                    type="button"
                    className={control}
                    title="Next image · →"
                    aria-label="Next image"
                    disabled={index === list.length - 1}
                    onClick={() => move(index + 1)}
                  >
                    <ChevronRight />
                  </button>
                )}
              </div>
              {grid ? (
                <button
                  type="button"
                  className="lantern-btn ghost h-11!"
                  disabled={adding}
                  onClick={() => {
                    setPicks(picks ? null : [])
                    setNotice(null)
                  }}
                >
                  {picks ? 'Cancel' : 'Select'}
                </button>
              ) : (
                <button
                  type="button"
                  className={control}
                  title={zoom ? 'Fit to window' : 'Actual size'}
                  aria-label={zoom ? 'Fit to window' : 'Actual size'}
                  onClick={() => setZoom(!zoom)}
                >
                  {zoom ? (
                    <Maximize2 className="size-5" />
                  ) : (
                    <ZoomIn className="size-5" />
                  )}
                </button>
              )}
            </footer>
          )}
        </>
      )}
    </ReaderDialog>
  )
}

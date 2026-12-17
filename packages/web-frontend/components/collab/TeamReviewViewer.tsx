'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, X } from 'lucide-react'
import { type MouseEvent, useEffect, useRef, useState } from 'react'
import { teamFileUrl } from '@/lib/api/project-team'
import { MessageText, senderName } from './TeamConversation'
import base from './TeamReview.module.css'
import {
  captureDigest,
  captureDrive,
  captureImage,
  type ReviewPin,
  type ReviewVersion,
  remoteCapture,
  type SharedPin,
  type SharedReview,
} from './TeamReviewData'
import styles from './TeamReviewViewer.module.css'
import { teamReference } from './TeamTopics'

type Point = Pick<ReviewPin, 'x' | 'y'>
const splitScreen = '(min-width: 800px)'

async function savedCapture(href: string, size: number, signal: AbortSignal) {
  const response = await fetch(href, {
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
  })
  if (!response.ok || response.headers.get('Content-Length') !== String(size)) {
    throw new Error('Capture unavailable')
  }
  return response.blob()
}

function useCapture(href: string, digest: string, size: number) {
  const [blob, setBlob] = useState<Blob | null>(null)
  const [manual, setManual] = useState<File | null>(null)
  const [src, setSrc] = useState('')
  const [state, setState] = useState<
    'loading' | 'missing' | 'mismatch' | 'ready'
  >(href ? 'loading' : 'missing')
  const [attempt, setAttempt] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: an explicit retry must start a fresh request for the same file.
  useEffect(() => {
    const controller = new AbortController()
    if (!href || manual) return
    void savedCapture(href, size, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setBlob(next)
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('missing')
      })
    return () => controller.abort()
  }, [href, manual, size, attempt])

  useEffect(() => {
    const source = manual ?? blob
    if (!source) return
    let discarded = false
    let objectUrl = ''
    void (async () => {
      try {
        if (
          !captureImage(source) ||
          (size && source.size !== size) ||
          (await captureDigest(source)) !== digest
        ) {
          if (!discarded) setState('mismatch')
          return
        }
        if (discarded) return
        objectUrl = URL.createObjectURL(source)
        setSrc(objectUrl)
        setState('ready')
      } catch {
        if (!discarded) setState('missing')
      }
    })()
    return () => {
      discarded = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [blob, digest, manual, size])

  return {
    src: state === 'ready' ? src : '',
    state,
    failed: () => setState('missing'),
    load: (file: File) => {
      setState('loading')
      setManual(file)
    },
    retry: () => {
      setBlob(null)
      setManual(null)
      setState('loading')
      setAttempt((n) => n + 1)
    },
  }
}

function CapturePane({
  review: { post, version },
  slot,
  project,
  active,
  pins,
  selected,
  choosePin,
  canComment,
  addPin,
  copy,
  paneRef,
  onScroll,
}: {
  review: SharedReview
  slot: number
  project: string
  active: boolean
  pins: SharedPin[]
  selected?: SharedPin
  choosePin: (pin: SharedPin) => void
  canComment: boolean
  addPin: (pin: ReviewPin, comment: string) => void
  copy: (text: string) => void
  paneRef: (node: HTMLDivElement | null) => void
  onScroll: (node: HTMLDivElement) => void
}) {
  const capture = version.captures[slot]
  const letter = slot === 0 ? 'A' : 'B'
  const local = post.attachments.find(({ id }) => id === capture.file)
  const href = local ? teamFileUrl(project, local.id) : ''
  const remote = remoteCapture(post, project, capture.file)
  const alternate = captureDrive(capture.drive ?? '')?.href
  const { src, state, failed, load, retry } = useCapture(
    href,
    capture.digest,
    local?.size ?? 0,
  )
  const [point, setPoint] = useState<Point | null>(null)
  const [comment, setComment] = useState('')
  const [displayed, setDisplayed] = useState(false)
  const selectedElement = useRef<HTMLSpanElement>(null)
  const reference = teamReference(project, '', post.id)

  useEffect(() => {
    if (selected && active && displayed) {
      selectedElement.current?.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
      })
    }
  }, [selected, active, displayed])

  const mark = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0) {
      setPoint({ x: 50, y: 50 })
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const at = (value: number) =>
      Math.max(0, Math.min(100, Math.round(value * 100)))
    setPoint({
      x: at((event.clientX - rect.left) / rect.width),
      y: at((event.clientY - rect.top) / rect.height),
    })
  }

  return (
    <section
      hidden={!active}
      className={styles.pane}
      aria-label={`Capture ${letter}`}
    >
      <header className={styles.identity}>
        <div>
          <strong>
            {letter} · {capture.name}
          </strong>
          <small>
            {new URL(capture.page).host}
            {capture.branch && ` · ${capture.branch}`}
          </small>
          <small>
            {capture.commit
              ? `Reported commit ${capture.commit}`
              : 'Commit unknown'}{' '}
            · Deployment unverified
          </small>
        </div>
        <a href={capture.page} target="_blank" rel="noopener noreferrer">
          Open site <ArrowUpRight size={14} aria-hidden />
        </a>
      </header>
      {src ? (
        <div
          className={styles.scroll}
          ref={paneRef}
          role="region"
          aria-label={`Screenshot ${letter}`}
          onScroll={(event) => onScroll(event.currentTarget)}
        >
          <div className={styles.media} style={{ width: version.width }}>
            {canComment ? (
              <button
                type="button"
                className={styles.target}
                aria-label={`Place pin on capture ${letter}`}
                onClick={mark}
              >
                {/* biome-ignore lint/performance/noImgElement: verified project-private capture */}
                <img
                  src={src}
                  alt={`${capture.name}, ${new URL(capture.page).pathname}`}
                  onLoad={() => setDisplayed(true)}
                  onError={failed}
                />
              </button>
            ) : (
              // biome-ignore lint/performance/noImgElement: verified project-private capture
              <img
                src={src}
                alt={`${capture.name}, ${new URL(capture.page).pathname}`}
                onLoad={() => setDisplayed(true)}
                onError={failed}
              />
            )}
            {displayed && selected && (
              <span
                className={styles.marker}
                ref={selectedElement}
                style={{
                  left: `${selected.pin.x}%`,
                  top: `${selected.pin.y}%`,
                }}
                aria-hidden
              />
            )}
            {displayed && point && (
              <span
                className={styles.marker}
                data-new
                style={{ left: `${point.x}%`, top: `${point.y}%` }}
                aria-hidden
              />
            )}
          </div>
        </div>
      ) : (
        <div className={styles.missing}>
          <p role="status">
            {state === 'loading'
              ? 'Checking capture…'
              : state === 'mismatch'
                ? 'This file does not match the shared capture.'
                : 'Capture unavailable on this hub.'}
          </p>
          {state !== 'loading' && (
            <>
              <div className={styles.controls}>
                {href && (
                  <button
                    type="button"
                    className="lantern-btn small ghost"
                    onClick={retry}
                  >
                    Retry capture
                  </button>
                )}
                {alternate && (
                  <a href={alternate} target="_blank" rel="noopener noreferrer">
                    Open Drive copy <ArrowUpRight size={14} aria-hidden />
                  </a>
                )}
                {remote && (
                  <a href={remote} target="_blank" rel="noopener noreferrer">
                    Open original hub <ArrowUpRight size={14} aria-hidden />
                  </a>
                )}
              </div>
              <label>
                Load the original screenshot
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    if (file) load(file)
                    event.currentTarget.value = ''
                  }}
                />
              </label>
            </>
          )}
        </div>
      )}
      {canComment && src && displayed && !point && (
        <p className={styles.hint}>
          Select a point on the capture to add a comment.
        </p>
      )}
      {point && src && (
        <div className={styles.point}>
          <div className={styles.controls}>
            <label>
              Across {point.x}%{' '}
              <input
                aria-label="Pin across"
                type="range"
                min={0}
                max={100}
                value={point.x}
                onChange={(event) =>
                  setPoint({ ...point, x: Number(event.currentTarget.value) })
                }
              />
            </label>
            <label>
              Down {point.y}%{' '}
              <input
                aria-label="Pin down"
                type="range"
                min={0}
                max={100}
                value={point.y}
                onChange={(event) =>
                  setPoint({ ...point, y: Number(event.currentTarget.value) })
                }
              />
            </label>
          </div>
          <label>
            Comment
            <textarea
              value={comment}
              maxLength={1000}
              rows={2}
              onChange={(event) => setComment(event.currentTarget.value)}
            />
          </label>
          <div className={styles.controls}>
            <button
              type="button"
              className="lantern-btn small ghost"
              onClick={() => setPoint(null)}
            >
              Cancel pin
            </button>
            <button
              type="button"
              className="lantern-btn small primary"
              disabled={!comment.trim()}
              onClick={() =>
                addPin(
                  { message: post.id, slot, digest: capture.digest, ...point },
                  comment,
                )
              }
            >
              Add comment to draft
            </button>
          </div>
        </div>
      )}
      {pins.length > 0 && (
        <div
          className={styles.pins}
          aria-label={`Comments on capture ${letter}`}
        >
          {pins.map((item) => (
            <div
              key={`${item.post.id}:${item.pin.x}:${item.pin.y}`}
              className={styles.pin}
            >
              <button
                type="button"
                className="lantern-btn small ghost"
                aria-pressed={item === selected}
                onClick={() => choosePin(item)}
              >
                {senderName(item.post)} · {item.pin.x}% across, {item.pin.y}%
                down
              </button>
              {item === selected && <MessageText text={item.comment} />}
            </div>
          ))}
        </div>
      )}
      {reference && (
        <button
          type="button"
          className="lantern-btn small ghost"
          onClick={() => {
            const area = point ?? selected?.pin
            const note =
              selected && !point
                ? teamReference(project, '', selected.post.id)
                : ''
            copy(
              [
                reference,
                `Review capture ${letter} from ${capture.name} on ${capture.page} at ${version.width} × ${version.height} CSS px. Deployment unverified.`,
                `Team attachment ${capture.file}. Capture SHA-256 ${capture.digest}.`,
                ...(capture.commit
                  ? [`Reported commit ${capture.commit}.`]
                  : []),
                ...(area
                  ? [
                      `Point ${area.x}% across and ${area.y}% down the original image.`,
                    ]
                  : []),
                ...(note ? [note] : []),
              ].join('\n'),
            )
          }}
        >
          Copy capture {letter} for agent
        </button>
      )}
    </section>
  )
}

function VersionPanes({
  review,
  project,
  notes,
  addPin,
}: {
  review: SharedReview
  project: string
  notes: SharedPin[]
  addPin?: (pin: ReviewPin, comment: string) => void
}) {
  const [mode, setMode] = useState<'a' | 'b' | 'split'>('a')
  const [wide, setWide] = useState(false)
  const [linked, setLinked] = useState(false)
  const [pin, setPin] = useState<SharedPin>()
  const [feedback, setFeedback] = useState('')
  const panes = useRef<(HTMLDivElement | null)[]>([])
  const programmatic = useRef<HTMLDivElement | null>(null)
  const pair = review.version.captures.length === 2
  const split = pair && wide && mode === 'split'
  useEffect(() => {
    const media = window.matchMedia(splitScreen)
    const update = () => setWide(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  return (
    <>
      {pair && (
        <div className={styles.controls}>
          <div
            className={base.mode}
            role="group"
            aria-label="Comparison layout"
          >
            <button
              type="button"
              className="lantern-btn small ghost"
              aria-pressed={!split && mode !== 'b'}
              onClick={() => setMode('a')}
            >
              Show A
            </button>
            <button
              type="button"
              className="lantern-btn small ghost"
              aria-pressed={mode === 'b'}
              onClick={() => setMode('b')}
            >
              Show B
            </button>
            {wide && (
              <button
                type="button"
                className="lantern-btn small ghost"
                aria-pressed={split}
                onClick={() => setMode('split')}
              >
                Split
              </button>
            )}
          </div>
          {split && (
            <label>
              <input
                type="checkbox"
                checked={linked}
                onChange={(event) => setLinked(event.currentTarget.checked)}
              />{' '}
              Link scrolling
            </label>
          )}
        </div>
      )}
      <div className={styles.panes} data-split={split}>
        {review.version.captures.map(({ digest }, slot) => (
          <CapturePane
            key={slot === 0 ? 'a' : 'b'}
            review={review}
            slot={slot}
            project={project}
            active={split || (mode === 'b' ? slot === 1 : slot === 0)}
            pins={notes.filter(
              ({ pin }) =>
                pin.message === review.post.id &&
                pin.slot === slot &&
                pin.digest === digest,
            )}
            selected={pin?.pin.slot === slot ? pin : undefined}
            choosePin={(next) => setPin(pin === next ? undefined : next)}
            canComment={!!addPin}
            addPin={(point, comment) => addPin?.(point, comment)}
            copy={(text) => {
              void Promise.resolve()
                .then(() => navigator.clipboard.writeText(text))
                .then(() => setFeedback('Capture reference copied.'))
                .catch(() =>
                  setFeedback('Couldn’t copy the capture reference.'),
                )
            }}
            paneRef={(node) => {
              panes.current[slot] = node
            }}
            onScroll={(node) => {
              if (!split || !linked) return
              if (programmatic.current === node) {
                programmatic.current = null
                return
              }
              const other = panes.current[slot === 0 ? 1 : 0]
              if (!other) return
              const top = Math.min(
                node.scrollTop,
                other.scrollHeight - other.clientHeight,
              )
              if (other.scrollTop === top) return
              programmatic.current = other
              other.scrollTop = top
            }}
          />
        ))}
      </div>
      {feedback && (
        <p className={styles.hint} role="status">
          {feedback}
        </p>
      )}
    </>
  )
}

export function TeamReviewCard({
  review,
  versions,
  notes,
  project,
  revise,
  addPin,
}: {
  review: SharedReview
  versions: SharedReview[]
  notes: SharedPin[]
  project: string
  revise?: (version: ReviewVersion) => void
  addPin?: (pin: ReviewPin, comment: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [versionId, setVersionId] = useState(review.post.id)
  const path = new URL(review.version.captures[0].page).pathname
  const current = versions.find(({ post }) => post.id === versionId) ?? review
  const newest = versions.at(-1)
  const showNew =
    newest &&
    newest.post.at >= current.post.at &&
    newest.post.id !== current.post.id
  const closeForDraft = useRef(false)

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        if (value) setVersionId(review.post.id)
      }}
    >
      <Dialog.Trigger className="lantern-btn small">
        {review.version.captures.length === 1
          ? 'Open capture'
          : 'Compare captures'}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={base.overlay} />
        <Dialog.Content
          className={`${base.panel} ${styles.viewer}`}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (closeForDraft.current) event.preventDefault()
            closeForDraft.current = false
          }}
        >
          <header className={base.header}>
            <Dialog.Title>Design review · {path}</Dialog.Title>
            <Dialog.Close
              className="lantern-icon-btn"
              aria-label="Close review"
            >
              <X size={17} aria-hidden />
            </Dialog.Close>
          </header>
          <div className={styles.controls}>
            <small>
              {current.version.width} × {current.version.height} CSS px ·{' '}
              {new Date(current.post.at).toLocaleString()}
            </small>
            {versions.length > 1 && (
              <label>
                Revision{' '}
                <select
                  value={current.post.id}
                  onChange={(event) => setVersionId(event.currentTarget.value)}
                >
                  {versions.map(({ post }, i) => (
                    <option value={post.id} key={post.id}>
                      {i + 1} · {senderName(post)} ·{' '}
                      {new Date(post.at).toLocaleString()}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showNew && (
              <button
                type="button"
                className="lantern-btn small"
                onClick={() => setVersionId(newest.post.id)}
              >
                New version available
              </button>
            )}
            {revise && (
              <button
                type="button"
                className="lantern-btn small ghost"
                onClick={() => {
                  closeForDraft.current = true
                  setOpen(false)
                  revise(current.version)
                }}
              >
                Add revision
              </button>
            )}
          </div>
          <VersionPanes
            key={current.post.id}
            review={current}
            project={project}
            notes={notes}
            addPin={
              addPin &&
              ((point, comment) => {
                closeForDraft.current = true
                setOpen(false)
                addPin(point, comment)
              })
            }
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

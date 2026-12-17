'use client'

import { useEffect, useRef, useState } from 'react'
import styles from './TeamReview.module.css'
import {
  type CaptureDraft,
  captureDigest,
  captureDrive,
  captureImage,
  manual,
  pageUrl,
  type ReviewVersion,
  reviewCommit,
  viewportDimension,
} from './TeamReviewData'
import { validateIncomingFiles } from './team-clipboard'

export interface ReviewSite {
  name: string
  origin: string
  branch?: string
}

interface Entry {
  source: string
  address: string
  commit: string
  drive: string
  file?: File
}

function initialEntry(
  site: ReviewVersion['captures'][number] | undefined,
  configured: ReviewSite[],
  index: number,
): Entry {
  const address = site?.page ?? ''
  const source = configured.find(
    ({ origin }) => address && new URL(address).origin === origin,
  )?.origin
  return {
    source: site ? (source ?? manual) : (configured[index]?.origin ?? manual),
    address,
    drive: '',
    commit: '',
  }
}

export function TeamReviewCaptureFields({
  configured,
  revise,
  attachmentCount,
  maxFileBytes,
  add,
}: {
  configured: ReviewSite[]
  revise?: ReviewVersion
  attachmentCount: number
  maxFileBytes?: number
  add: (draft: CaptureDraft, files: File[]) => void
}) {
  const [width, setWidth] = useState(String(revise?.width ?? ''))
  const [height, setHeight] = useState(String(revise?.height ?? ''))
  const [path, setPath] = useState(
    revise ? new URL(revise.captures[0].page).pathname : '/',
  )
  const [pair, setPair] = useState(revise?.captures.length === 2)
  const [entries, setEntries] = useState(() => [
    initialEntry(revise?.captures[0], configured, 0),
    initialEntry(revise?.captures[1], configured, 1),
  ])
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const fields = pair ? entries : entries.slice(0, 1)
  const pages = fields.map(({ source, address }) =>
    pageUrl(source === manual ? address : path, source),
  )
  const isMatched =
    !!pages[0] && pages.every((page) => page?.pathname === pages[0]?.pathname)
  const sameReview =
    !revise || pages[0]?.pathname === new URL(revise.captures[0].page).pathname
  const hasFiles = fields.every(({ file }) => file && captureImage(file))
  const isValid =
    isMatched &&
    sameReview &&
    hasFiles &&
    viewportDimension(Number(width)) &&
    viewportDimension(Number(height)) &&
    fields.every(
      ({ commit, drive }) =>
        (!commit.trim() || reviewCommit(commit.trim())) &&
        (!drive.trim() || captureDrive(drive)),
    )

  const update = (index: number, patch: Partial<Entry>) => {
    setError('')
    setEntries((previous) =>
      previous.map((entry, i) =>
        i === index ? { ...entry, ...patch } : entry,
      ),
    )
  }

  const addDraft = async () => {
    if (!isValid || working) return
    const files = fields.flatMap(({ file }) => (file ? [file] : []))
    const checked = validateIncomingFiles(attachmentCount, files, maxFileBytes)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    setWorking(true)
    setError('')
    try {
      const captures = await Promise.all(
        fields.map(async (entry, index) => {
          const page = pages[index]
          if (!page || !entry.file) throw new Error('Missing capture')
          const site = configured.find(({ origin }) => page.origin === origin)
          return {
            key: crypto.randomUUID(),
            name: site?.name ?? page.host,
            page: page.href,
            branch: site?.branch,
            commit: entry.commit.trim() || undefined,
            drive: captureDrive(entry.drive)?.wire,
            digest: await captureDigest(entry.file),
          }
        }),
      )
      if (!mounted.current) return
      add(
        {
          id: revise?.id ?? crypto.randomUUID(),
          width: Number(width),
          height: Number(height),
          captures,
        },
        files,
      )
    } catch {
      if (mounted.current)
        setError('Couldn’t read the captures. Choose the image files again.')
    } finally {
      if (mounted.current) setWorking(false)
    }
  }

  return (
    <>
      <div className={styles.fields}>
        <p className={styles.note}>
          Choose screenshots of the same page and viewport. Share captures
          approved for this project discussion.
        </p>
        <label>
          Captures
          <select
            value={pair ? 'two' : 'one'}
            onChange={(event) => setPair(event.currentTarget.value === 'two')}
            disabled={working}
          >
            <option value="one">One capture</option>
            <option value="two">Two captures</option>
          </select>
        </label>
        {fields.some(({ source }) => source !== manual) && (
          <label>
            Page path
            <input
              value={path}
              readOnly={!!revise}
              onChange={(event) => setPath(event.currentTarget.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={fields.some(
                ({ source }, index) => source !== manual && !pages[index],
              )}
              disabled={working}
            />
          </label>
        )}
        <div className={styles.dimensions}>
          <label>
            Viewport width (px)
            <input
              type="number"
              min={1}
              max={10000}
              value={width}
              readOnly={!!revise}
              onChange={(event) => setWidth(event.currentTarget.value)}
              disabled={working}
            />
          </label>
          <label>
            Viewport height (px)
            <input
              type="number"
              min={1}
              max={10000}
              value={height}
              readOnly={!!revise}
              onChange={(event) => setHeight(event.currentTarget.value)}
              disabled={working}
            />
          </label>
        </div>
        {fields.map((entry, index) => {
          const label = index === 0 ? 'Capture A' : 'Capture B'
          return (
            <fieldset
              key={label}
              className={styles.captureFields}
              disabled={working}
            >
              <legend>{label}</legend>
              {configured.length > 0 && (
                <label>
                  Site
                  <select
                    value={entry.source}
                    onChange={(event) =>
                      update(index, { source: event.currentTarget.value })
                    }
                  >
                    {configured.map(({ name, origin }) => (
                      <option value={origin} key={origin}>
                        {name}
                      </option>
                    ))}
                    <option value={manual}>Paste a link</option>
                  </select>
                </label>
              )}
              {entry.source === manual && (
                <label>
                  Preview URL
                  <input
                    value={entry.address}
                    onChange={(event) =>
                      update(index, { address: event.currentTarget.value })
                    }
                    placeholder="https://preview.example.org/about"
                    aria-invalid={!!entry.address && !pages[index]}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
              <label>
                Screenshot
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-invalid={!!entry.file && !captureImage(entry.file)}
                  onChange={(event) =>
                    update(index, { file: event.currentTarget.files?.[0] })
                  }
                />
              </label>
              {entry.file && !captureImage(entry.file) && (
                <p className={styles.error}>
                  Choose a PNG, JPEG or WebP image.
                </p>
              )}
              <label>
                Reported commit <small>(optional)</small>
                <input
                  value={entry.commit}
                  onChange={(event) =>
                    update(index, { commit: event.currentTarget.value })
                  }
                  aria-invalid={
                    !!entry.commit.trim() && !reviewCommit(entry.commit.trim())
                  }
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <details>
                <summary>Private Drive copy</summary>
                <label>
                  Drive file link <small>(optional)</small>
                  <input
                    value={entry.drive}
                    onChange={(event) =>
                      update(index, { drive: event.currentTarget.value })
                    }
                    aria-invalid={
                      !!entry.drive.trim() && !captureDrive(entry.drive)
                    }
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <p className={styles.note}>
                  Use a copy with project access so teammates can open it when
                  this hub is away.
                </p>
              </details>
            </fieldset>
          )
        })}
      </div>
      {pages.every(Boolean) && !isMatched && (
        <p className={styles.error} role="status">
          Both captures need the same page path.
        </p>
      )}
      {!!pages[0] && !sameReview && (
        <p className={styles.error} role="status">
          Use the same page path as the original review.
        </p>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <button
          className="lantern-btn primary"
          type="button"
          disabled={!isValid || working}
          onClick={() => void addDraft()}
        >
          {working ? 'Reading captures…' : 'Add review to draft'}
        </button>
      </div>
    </>
  )
}

'use client'

import { maskKnownSecrets } from '@aico/shared/secrets'
import * as Dialog from '@radix-ui/react-dialog'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight, Link2, X } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-fetch'
import styles from './TeamReview.module.css'
import {
  type ReviewSite,
  TeamReviewCaptureFields,
} from './TeamReviewCaptureFields'
import {
  type CaptureDraft,
  manual,
  pageUrl,
  publicHttps,
  type ReviewVersion,
  safeLabel,
} from './TeamReviewData'

function validSites(raw: ReviewSite[]) {
  const found = new Map<string, ReviewSite>()
  for (const site of raw) {
    if (
      !site ||
      !safeLabel(site.name) ||
      (site.branch !== undefined && !safeLabel(site.branch)) ||
      typeof site.origin !== 'string' ||
      !URL.canParse(site.origin)
    )
      continue
    const url = new URL(site.origin)
    if (
      site.origin === url.origin &&
      publicHttps(url) &&
      maskKnownSecrets(site.origin) === site.origin &&
      !found.has(site.origin)
    )
      found.set(site.origin, site)
  }
  return [...found.values()]
}

function ReviewFields({
  project,
  roomId,
  add,
  addReview,
  attachmentCount,
  maxFileBytes,
  revise,
}: TeamReviewProps) {
  const [captures, setCaptures] = useState(!!revise)
  const pageErrorId = useId()
  const commitErrorId = useId()
  const [selected, setSelected] = useState<string | null>(null)
  const [path, setPath] = useState('')
  const [address, setAddress] = useState('')
  const [commit, setCommit] = useState('')
  const [included, setIncluded] = useState<string[]>([])

  const sites = useQuery({
    queryKey: ['team-review-sites', project, roomId],
    queryFn: async ({ signal }) => {
      const data = await apiFetch<{ sites: ReviewSite[] }>(
        `/api/projects/${encodeURIComponent(project)}/team/review-sites?${new URLSearchParams({ roomId })}`,
        { signal, cache: 'no-store' },
      )
      if (!Array.isArray(data?.sites)) throw new Error('Invalid review sites')
      return validSites(data.sites)
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
  })
  const configured = sites.data ?? []
  const source = selected ?? configured[0]?.origin ?? manual
  const pasteLink = source === manual
  const input = pasteLink ? address : path
  const page = pageUrl(input, source)
  const pageError = !!input.trim() && !page
  const revision = commit.trim()
  const commitError = !!revision && !/^[a-f0-9]{4,64}$/i.test(revision)
  const primary = configured.find(({ origin }) => origin === page?.origin)
  const others = page
    ? configured.filter(({ origin }) => origin !== page.origin)
    : []
  const comparisons = page
    ? others
        .filter(({ origin }) => included.includes(origin))
        .map(
          ({ name, origin, branch }) =>
            `${name}${branch ? ` (${branch})` : ''} — ${origin}${page.pathname}`,
        )
    : []
  const text =
    page && !commitError
      ? [
          `${primary ? `${primary.name}${primary.branch ? ` (${primary.branch})` : ''} preview` : 'Preview'} — ${page.href}`,
          ...(revision ? [`Reported commit ${revision}`] : []),
          ...(comparisons.length ? ['Same page on', ...comparisons] : []),
        ].join('\n')
      : ''
  const tooLong = text.length > 4000

  return (
    <>
      {sites.isFetching && (
        <p className={styles.note} role="status">
          Loading preview sites…
        </p>
      )}
      {sites.isError && !sites.isFetching && (
        <div className={styles.notice}>
          <span role="status">
            Couldn’t load preview sites. You can paste a link.
          </span>
          <button
            className="lantern-btn small ghost"
            type="button"
            onClick={() => void sites.refetch()}
          >
            Retry
          </button>
        </div>
      )}
      {addReview && !revise && (
        <div className={styles.mode} role="group" aria-label="Preview format">
          <button
            type="button"
            className="lantern-btn small ghost"
            aria-pressed={!captures}
            onClick={() => setCaptures(false)}
          >
            Share links
          </button>
          <button
            type="button"
            className="lantern-btn small ghost"
            aria-pressed={captures}
            onClick={() => setCaptures(true)}
          >
            Review captures
          </button>
        </div>
      )}
      {captures &&
        addReview &&
        (sites.isFetched ? (
          <TeamReviewCaptureFields
            configured={configured}
            revise={revise}
            attachmentCount={attachmentCount ?? 0}
            maxFileBytes={maxFileBytes}
            add={addReview}
          />
        ) : null)}
      {!captures && (
        <>
          <div className={styles.fields}>
            {configured.length > 0 && (
              <label>
                Preview site
                <select
                  value={source}
                  onChange={(event) => setSelected(event.target.value)}
                >
                  {configured.map(({ origin, name }) => (
                    <option value={origin} key={origin}>
                      {name}
                    </option>
                  ))}
                  <option value={manual}>Paste a link</option>
                </select>
              </label>
            )}
            <label>
              {pasteLink ? 'Preview URL' : 'Page path'}
              <input
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  pasteLink ? 'https://preview.example.org/about' : '/'
                }
                value={input}
                aria-invalid={pageError}
                aria-describedby={pageError ? pageErrorId : undefined}
                onChange={(event) => {
                  setSelected(source)
                  const value = event.target.value
                  if (pasteLink) setAddress(value)
                  else if (/^https:\/\//i.test(value.trim())) {
                    setAddress(value)
                    setSelected(manual)
                  } else setPath(value)
                }}
              />
              {pageError && (
                <span className={styles.error} id={pageErrorId}>
                  {pasteLink
                    ? 'Use a public HTTPS link with only the page address.'
                    : 'Use a page path such as /about.'}
                </span>
              )}
            </label>
            <label>
              Commit SHA <span className={styles.note}>(optional)</span>
              <input
                type="text"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                value={commit}
                aria-invalid={commitError}
                aria-describedby={commitError ? commitErrorId : undefined}
                onChange={(event) => setCommit(event.target.value)}
              />
              {commitError && (
                <span className={styles.error} id={commitErrorId}>
                  Enter a commit SHA or leave this blank.
                </span>
              )}
            </label>
          </div>
          {page && (
            <div className={styles.reviewLinks}>
              <a
                className={styles.primary}
                href={page.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>Open preview</span>
                <ArrowUpRight size={15} aria-hidden />
                <small>{page.host + page.pathname}</small>
              </a>
              {others.length > 0 && (
                <fieldset className={styles.comparisons}>
                  <legend>Compare the same page</legend>
                  {others.map(({ name, origin, branch }) => (
                    <div className={styles.comparison} key={origin}>
                      <a
                        href={origin + page.pathname}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <span>{name}</span>
                        <ArrowUpRight size={13} aria-hidden />
                        {branch && <small>{branch}</small>}
                      </a>
                      <label>
                        <input
                          type="checkbox"
                          checked={included.includes(origin)}
                          onChange={(event) => {
                            const checked = event.target.checked
                            setIncluded((current) =>
                              checked
                                ? [...current, origin]
                                : current.filter((item) => item !== origin),
                            )
                          }}
                          aria-label={`Include ${name} in draft`}
                        />
                        Include
                      </label>
                    </div>
                  ))}
                </fieldset>
              )}
            </div>
          )}
          {tooLong && (
            <p className={styles.error} role="status">
              This is too long for one message. Try including fewer links.
            </p>
          )}
          <div className={styles.actions}>
            <button
              className="lantern-btn primary"
              type="button"
              disabled={!text || tooLong}
              onClick={() => add(text)}
            >
              Add to draft
            </button>
          </div>
        </>
      )}
    </>
  )
}

interface TeamReviewProps {
  project: string
  roomId: string
  add: (text: string) => void
  addReview?: (draft: CaptureDraft, files: File[]) => void
  attachmentCount?: number
  maxFileBytes?: number
  revise?: ReviewVersion
  clearRevision?: () => void
}

export function TeamReview(props: TeamReviewProps) {
  const { project, roomId, add, addReview, revise, clearRevision } = props
  const [open, setOpen] = useState(false)
  const added = useRef(false)

  const close = () => {
    setOpen(false)
    clearRevision?.()
  }

  return (
    <Dialog.Root
      open={open || !!revise}
      onOpenChange={(value) => (value ? setOpen(true) : close())}
    >
      <Dialog.Trigger asChild>
        <button
          className={`lantern-btn small ghost ${styles.trigger}`}
          aria-label="Preview"
          type="button"
          disabled={!roomId}
        >
          <Link2 size={15} aria-hidden /> <span>Preview</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.panel}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (added.current) {
              event.preventDefault()
              added.current = false
            }
          }}
        >
          <header className={styles.header}>
            <Dialog.Title>
              {revise ? 'Add review revision' : 'Share preview'}
            </Dialog.Title>
            <Dialog.Close
              className="lantern-icon-btn"
              aria-label="Close share preview"
            >
              <X size={17} aria-hidden />
            </Dialog.Close>
          </header>
          <ReviewFields
            key={JSON.stringify([project, roomId, revise?.id])}
            {...props}
            addReview={
              addReview &&
              ((draft, files) => {
                added.current = true
                close()
                addReview(draft, files)
              })
            }
            add={(text) => {
              added.current = true
              close()
              add(text)
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

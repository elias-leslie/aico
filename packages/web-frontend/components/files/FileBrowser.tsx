'use client'

import { clsx } from 'clsx'
import {
  Binary,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  File,
  FileCode,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  Monitor,
  Share2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { RenderedView } from '@/components/render/RenderedView'
import {
  type DesktopFile,
  type FilesSource,
  isHtmlPath,
  type ListingView,
  openInApp,
  type PaneFileTreeEntry,
  rawFileUrl,
  sharedPageUrl,
} from '@/lib/api/pane-files'
import { isPermanentRefusal } from '@/lib/api-fetch'
import { useFileContent, useFileTree } from '@/lib/hooks/use-pane-files'
import { openScaledPage, renderedFileUrl, renderedKindOf } from '@/lib/render'
import { isMobileDevice } from '@/lib/utils/device'
import { inWorkbenchWindow } from '@/lib/workbench'
import { modifiedLabel } from './listing'
import { PdfPages } from './PdfPages'
import { ReaderDialog } from './ReaderDialog'

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.cpp',
  '.c',
  '.h',
  '.hpp',
  '.php',
  '.rb',
  '.swift',
  '.kt',
  '.sh',
  '.bash',
  '.zsh',
  '.css',
  '.scss',
  '.html',
  '.htm',
  '.xml',
  '.sql',
])
const JSON_EXTENSIONS = new Set(['.json', '.jsonc', '.json5'])
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.yaml',
  '.yml',
  '.txt',
  '.toml',
  '.ini',
  '.cfg',
  '.env',
])

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getFileIcon(entry: PaneFileTreeEntry) {
  if (entry.is_directory) return null
  const extension = entry.extension?.toLowerCase()
  if (extension && CODE_EXTENSIONS.has(extension)) return FileCode
  if (extension && JSON_EXTENSIONS.has(extension)) return FileJson
  if (extension && TEXT_EXTENSIONS.has(extension)) return FileText
  return File
}

interface TreeNodeProps {
  source: FilesSource
  entry: PaneFileTreeEntry
  depth: number
  selectedPath: string | null
  onSelect: (entry: PaneFileTreeEntry) => void
  view?: ListingView
  open: OpenFolders
  onToggle: (entry: PaneFileTreeEntry) => void
}

/** The folders open in the list, by path. Kept above the rows so a find can't close them; one
 * closed during a find keeps its row (open false) until the find changes. */
type OpenFolders = ReadonlyMap<
  string,
  { entry: PaneFileTreeEntry; open: boolean }
>

const findText = (view?: ListingView) => view?.match?.trim().toLowerCase() ?? ''

/** A folder's listing during a find: its open folders stay, above the names found. */
function withOpenFolders(
  entries: PaneFileTreeEntry[] | undefined,
  parent: string,
  open: OpenFolders,
  view?: ListingView,
): PaneFileTreeEntry[] | undefined {
  if (!findText(view)) return entries
  const shown = new Set(entries?.map((entry) => entry.path))
  const kept = [...open.values()]
    .map((folder) => folder.entry)
    .filter(
      (entry) =>
        !shown.has(entry.path) &&
        (view?.showHidden !== false || !entry.name.startsWith('.')) &&
        entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/'))) ===
          parent,
    )
  return kept.length ? [...kept, ...(entries ?? [])] : entries
}

function TreeNode({
  source,
  entry,
  depth,
  selectedPath,
  onSelect,
  view,
  open,
  onToggle,
}: TreeNodeProps) {
  const expanded = open.get(entry.path)?.open ?? false
  const isSelected = selectedPath === entry.path
  // Finding narrows an open folder too, unless the folder is itself what was found: then all of it.
  const inside =
    view && entry.name.toLowerCase().includes(findText(view))
      ? { ...view, match: undefined }
      : view
  const childTree = useFileTree(
    source,
    entry.path,
    expanded && entry.is_directory,
    inside,
  )
  const children = withOpenFolders(childTree.entries, entry.path, open, inside)
  const FileIcon = getFileIcon(entry)

  const handleClick = useCallback(
    (event: React.MouseEvent) => {
      if (entry.is_directory) {
        onToggle(entry)
        return
      }
      // A double-click still opens it: the second click would close it again.
      if (event.detail <= 1) onSelect(entry)
    },
    [entry, onSelect, onToggle],
  )

  return (
    <li aria-expanded={entry.is_directory ? expanded : undefined}>
      <button
        type="button"
        onClick={handleClick}
        aria-current={isSelected ? 'true' : undefined}
        className="lantern-file-row"
        style={{ paddingLeft: 10 + depth * 16 }}
      >
        {entry.is_directory ? (
          expanded ? (
            <FolderOpen className="dir" strokeWidth={1.7} />
          ) : (
            <Folder className="dir" strokeWidth={1.7} />
          )
        ) : FileIcon ? (
          <FileIcon strokeWidth={1.7} />
        ) : null}

        <span
          className="n"
          title={
            entry.is_symlink
              ? entry.link_broken
                ? `${entry.name}: a link to ${entry.link_target ?? 'nothing'}, which isn’t there`
                : `${entry.name}: a link to ${entry.link_target ?? 'another path'}`
              : undefined
          }
        >
          {entry.name}
          {entry.is_symlink ? (
            <span className="lnk">
              {entry.link_broken
                ? ` → ${entry.link_target ?? ''} (nothing there)`
                : ` → ${entry.link_target ?? ''}`}
            </span>
          ) : null}
        </span>
        <span className="s meta">
          {entry.modified !== undefined ? (
            <span
              className="when"
              title={new Date(entry.modified).toLocaleString()}
            >
              {modifiedLabel(entry.modified)}
            </span>
          ) : null}
          {entry.is_directory ? (
            <ChevronRight
              aria-hidden="true"
              className={clsx(
                'h-3.5 w-3.5 transition-transform',
                expanded && 'rotate-90',
              )}
            />
          ) : entry.size !== undefined ? (
            <span className="size">{formatSize(entry.size)}</span>
          ) : null}
        </span>
      </button>

      {entry.is_directory && expanded && (
        <ul role="group">
          {childTree.isLoading ? (
            <li
              className="py-1.5 text-xs"
              style={{ paddingLeft: 38 + depth * 16, color: 'var(--mist)' }}
            >
              Loading
            </li>
          ) : childTree.isError ? (
            <li
              className="py-1.5 text-xs"
              style={{ paddingLeft: 38 + depth * 16, color: 'var(--mist)' }}
            >
              {childTree.error?.message || 'Couldn’t load this folder.'}
            </li>
          ) : (
            <>
              {children?.map((child) => (
                <TreeNode
                  key={child.path}
                  source={source}
                  entry={child}
                  depth={depth + 1}
                  selectedPath={selectedPath}
                  onSelect={onSelect}
                  view={inside}
                  open={open}
                  onToggle={onToggle}
                />
              ))}
              {!children?.length && (
                <li
                  className="py-1.5 text-xs"
                  style={{ paddingLeft: 38 + depth * 16, color: 'var(--mist)' }}
                >
                  {findText(inside) ? 'No match in here' : 'Empty'}
                </li>
              )}
              <MoreRow tree={childTree} indent={38 + depth * 16} />
            </>
          )}
        </ul>
      )}
    </li>
  )
}

/** The rest of a long folder: how many are shown, and a button for the next page. */
function MoreRow({
  tree,
  indent,
}: {
  tree: ReturnType<typeof useFileTree>
  indent: number
}) {
  if (!tree.hasMore) return null
  return (
    <li
      className="flex flex-wrap items-center gap-2 py-1"
      style={{ paddingLeft: indent }}
    >
      <span className="text-xs" style={{ color: 'var(--mist)' }}>
        Showing {tree.entries?.length ?? 0} of {tree.total ?? 'many'}
      </span>
      <button
        type="button"
        className="lantern-btn"
        disabled={tree.loadingMore}
        onClick={tree.loadMore}
      >
        {tree.loadingMore ? 'Loading' : 'Show more'}
      </button>
    </li>
  )
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/** A path inside a folder, as one absolute path. */
function joinPath(root: string, path: string): string {
  if (!path) return root
  return `${root.replace(/\/+$/, '')}/${path}`
}

/** A file in the browser: its path inside the source and its name. */
export interface FileChoice {
  path: string
  name: string
  source?: true
  /** A page shared with its supporting files. */
  page?: true
}

/**
 * A folder list stays in place behind a file opened from it. A tab's folder gives
 * paths relative to it; any other folder gives absolute paths, opens images
 * inline and opens the file by itself.
 */
export function FileBrowser({
  source,
  onInsertPath,
  shared = false,
  view,
  localRoot,
}: {
  localRoot?: string | null
  source: FilesSource
  /** Types the path into the session; without it there is no Insert path. */
  onInsertPath?: (path: string) => void
  /** A shared or attached folder can include assets for its pages. */
  shared?: boolean
  /** Order and dotfiles of a listing of any folder. */
  view?: ListingView
}) {
  const [selected, setSelected] = useState<FileChoice | null>(null)
  const tree = useFileTree(source, '', true, view)
  const [open, setOpen] = useState<OpenFolders>(new Map())
  const finding = findText(view)
  const toggle = useCallback(
    (entry: PaneFileTreeEntry) => {
      setOpen((current) => {
        const next = new Map(current)
        if (!current.get(entry.path)?.open)
          next.set(entry.path, { entry, open: true })
        else if (finding) next.set(entry.path, { entry, open: false })
        else next.delete(entry.path)
        return next
      })
    },
    [finding],
  )
  const [foundFor, setFoundFor] = useState(finding)
  if (foundFor !== finding) {
    setFoundFor(finding)
    setOpen(new Map([...open].filter(([, folder]) => folder.open)))
  }
  const entries = withOpenFolders(tree.entries, '', open, view)

  const root = source.kind === 'location' ? source.root : localRoot
  const pick = useCallback(
    (entry: PaneFileTreeEntry) => {
      if (root && openScaledPage(joinPath(root, entry.path), shared)) return
      setSelected(entry)
    },
    [root, shared],
  )

  const reader = selected && (
    <FilePreview
      source={localRoot ? { kind: 'location', root: localRoot } : source}
      selected={selected}
      shared={shared}
      onInsertPath={
        onInsertPath &&
        ((path) => onInsertPath(localRoot ? selected.path : path))
      }
      onClose={() => setSelected(null)}
    />
  )
  return (
    <>
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-2 pb-2">
        {tree.isLoading ? (
          <p className="files-state">Loading files</p>
        ) : tree.isError ? (
          <div className="files-state">
            <p>{tree.error?.message || 'Couldn’t load the files.'}</p>
            {isPermanentRefusal(tree.error) ? null : (
              <button
                type="button"
                className="lantern-btn mt-3"
                onClick={() => void tree.refetch()}
              >
                Try again
              </button>
            )}
          </div>
        ) : entries?.length ? (
          <ul className="m-0 list-none p-0">
            {entries.map((entry) => (
              <TreeNode
                key={entry.path}
                source={source}
                entry={entry}
                depth={0}
                selectedPath={selected?.path ?? null}
                onSelect={pick}
                view={view}
                open={open}
                onToggle={toggle}
              />
            ))}
            <MoreRow tree={tree} indent={10} />
          </ul>
        ) : (
          <p className="files-state">
            {view?.match?.trim()
              ? `No name here has “${view.match.trim()}” in it.`
              : 'This folder is empty.'}
          </p>
        )}
      </div>

      {reader}
    </>
  )
}

function OpenInApp({ file }: { file: DesktopFile }) {
  const [state, setState] = useState<'ready' | 'opening' | 'sent'>('ready')
  const [error, setError] = useState('')
  useEffect(() => {
    if (state !== 'sent') return
    const reset = window.setTimeout(() => setState('ready'), 1500)
    return () => window.clearTimeout(reset)
  }, [state])
  async function launch() {
    setError('')
    setState('opening')
    try {
      await openInApp(file)
      setState('sent')
    } catch (err) {
      setState('ready')
      setError(
        err instanceof Error ? err.message : 'Couldn’t reach the desktop.',
      )
    }
  }
  return (
    <>
      <button
        type="button"
        className="lantern-btn small"
        title={`Open the original in the default app on ${file.host}`}
        disabled={state === 'opening'}
        onClick={launch}
      >
        <Monitor className="h-3.5 w-3.5" />
        <span aria-live="polite">
          {state === 'sent'
            ? `Sent to ${file.host}`
            : state === 'opening'
              ? 'Opening…'
              : `Open in app · ${file.host}`}
        </span>
      </button>
      {error && (
        <span role="alert" className="basis-full text-xs">
          {error}
        </span>
      )}
    </>
  )
}

/** Give the chosen app a copy of the file, never a private Aico URL. */
function ShareFile({ url, name }: { url: string; name: string }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!navigator.share || !navigator.canShare) return null

  async function share(event: React.MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget
    setBusy(true)
    setFailed(false)
    try {
      const response = await fetch(url, { redirect: 'error' })
      if (
        !response.ok ||
        response.headers.get('Content-Type')?.startsWith('text/html')
      )
        throw new Error('File unavailable')
      const blob = await response.blob()
      if (!button.isConnected) return
      const file = new window.File([blob], name, {
        type: blob.type.split(';')[0],
      })
      const data = { files: [file] }
      if (!navigator.canShare(data)) throw new Error('Unsupported file')
      await navigator.share(data)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError'))
        setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className="lantern-btn small"
        disabled={busy}
        onClick={share}
      >
        <Share2 className="h-3.5 w-3.5" />
        {busy ? 'Preparing…' : 'Share'}
      </button>
      {failed && (
        <span role="alert" className="basis-full text-xs">
          Couldn’t share this file. Download it to open it in another app.
        </span>
      )}
    </>
  )
}

interface PreviewProps {
  source: FilesSource
  selected: FileChoice
  onInsertPath?: (path: string) => void
  shared?: boolean
}

export function FilePreview({
  onClose,
  ...props
}: PreviewProps & { onClose: () => void }) {
  return (
    <ReaderDialog
      name={props.selected.name}
      path={
        props.source.kind === 'location'
          ? joinPath(props.source.root, props.selected.path)
          : props.selected.path
      }
      onClose={onClose}
    >
      {(actions) => <FileContents {...props} actions={actions} />}
    </ReaderDialog>
  )
}

export function FileContents({
  source,
  selected,
  onInsertPath,
  actions,
  shared = false,
}: PreviewProps & { actions: boolean }) {
  const [copiedThing, setCopiedThing] = useState<'path' | 'content' | null>(
    null,
  )
  // Rendered or Source, for the file the pick was made on; another file starts from its default.
  const [pick, setPick] = useState<{
    path: string
    mode: 'rendered' | 'source'
  } | null>(null)
  const content = useFileContent(source, selected.path)
  const root = source.kind === 'location' ? source.root : null
  const relativePath = content.data?.path ?? selected.path
  const selectedPath =
    root === null ? relativePath : joinPath(root, relativePath)
  const rawUrl = root !== null ? rawFileUrl(root, relativePath) : null
  // A shared web page's Open shows it rendered, in its own tab (only shared files are served so).
  const pageUrl =
    (shared || selected.page) &&
    selectedPath &&
    root !== null &&
    isHtmlPath(selectedPath)
      ? sharedPageUrl(selectedPath)
      : null
  const image =
    rawUrl && IMAGE_EXTENSIONS.has(content.data?.extension?.toLowerCase() ?? '')
      ? rawUrl
      : null
  // The desktop Workbench opens in a narrow side window.
  const mobile =
    isMobileDevice() &&
    !(inWorkbenchWindow() && window.matchMedia?.('(pointer: fine)').matches)
  const renderKind =
    root !== null && content.data ? renderedKindOf(content.data.name) : null
  // The shared page's Source button is an explicit request to see the code.
  const mode =
    pick?.path === selectedPath
      ? pick.mode
      : renderKind === 'pdf' || (renderKind && !selected.source)
        ? 'rendered'
        : 'source'
  const viewUrl =
    renderKind && root !== null
      ? (pageUrl ?? renderedFileUrl(root, relativePath))
      : null
  const rendered = mode === 'rendered' && viewUrl !== null
  const openUrl =
    pageUrl ??
    (rendered ? viewUrl : content.data?.is_binary && !image ? null : rawUrl)

  const handleCopy = useCallback(
    async (kind: 'path' | 'content') => {
      const value = kind === 'path' ? selectedPath : content.data?.content
      if (!value) return
      try {
        await navigator.clipboard.writeText(value)
        setCopiedThing(kind)
        window.setTimeout(() => setCopiedThing(null), 1500)
      } catch {}
    },
    [content.data?.content, selectedPath],
  )

  const handleInsertPath = useCallback(() => {
    if (selectedPath) onInsertPath?.(selectedPath)
  }, [onInsertPath, selectedPath])

  const infoPills = useMemo(() => {
    if (!content.data) return []
    return [
      `${formatSize(content.data.size)}`,
      image
        ? 'image'
        : content.data.is_binary
          ? 'binary'
          : `${content.data.lines} lines`,
      content.data.language,
    ].filter(Boolean)
  }, [content.data, image])

  return (
    <section
      aria-label="File contents"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {content.isLoading ? (
        <div className="files-state m-auto">
          <p>Loading the file</p>
        </div>
      ) : content.isError ? (
        <div className="files-state m-auto">
          <p>{content.error?.message || 'Couldn’t open this file.'}</p>
          {isPermanentRefusal(content.error) ? null : (
            <button
              type="button"
              className="lantern-btn mt-3"
              onClick={() => void content.refetch()}
            >
              Try again
            </button>
          )}
        </div>
      ) : content.data ? (
        <>
          <div
            className={clsx(
              'max-h-[50%] flex-none flex-wrap items-center gap-2 overflow-auto px-3 py-2',
              actions && 'flex',
            )}
            hidden={!actions}
            style={{
              borderBottom: '1px solid rgb(var(--glass-rgb) / 0.06)',
            }}
          >
            <div className="min-w-0 flex-[1_1_12rem]">
              <p
                className="m-0 truncate text-[11.5px]"
                style={{
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--mist)',
                }}
              >
                {infoPills.join(' · ')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {renderKind &&
                selectedPath &&
                !(renderKind === 'pdf' && content.data.is_binary) && (
                  <fieldset aria-label="View" className="lantern-seg compact">
                    {(['rendered', 'source'] as const).map((option) => (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={mode === option}
                        onClick={() =>
                          setPick({ path: selectedPath, mode: option })
                        }
                      >
                        {option === 'rendered' ? 'Rendered' : 'Source'}
                      </button>
                    ))}
                  </fieldset>
                )}
              {!mobile && content.data.desktop && (
                <OpenInApp
                  key={content.data.desktop.path}
                  file={content.data.desktop}
                />
              )}
              {openUrl && (
                <a
                  href={openUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lantern-btn small"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  {pageUrl || (rendered && renderKind === 'html')
                    ? 'Open page'
                    : rendered && renderKind === 'pdf'
                      ? 'Open PDF'
                      : 'Open'}
                </a>
              )}
              {rawUrl && (
                <a
                  href={rawUrl}
                  download={selected.name}
                  className="lantern-btn small"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                </a>
              )}
              {mobile && rawUrl && renderKind !== 'html' && (
                <ShareFile
                  key={rawUrl}
                  name={selected.name}
                  url={renderKind === 'pdf' && viewUrl ? viewUrl : rawUrl}
                />
              )}
              {onInsertPath && (
                <button
                  type="button"
                  onClick={handleInsertPath}
                  className="lantern-btn small primary"
                >
                  Insert path
                </button>
              )}
              <button
                type="button"
                onClick={() => handleCopy('path')}
                className="lantern-btn small"
              >
                {copiedThing === 'path' ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedThing === 'path' ? 'Copied' : 'Copy path'}
              </button>
              {!content.data.is_binary && content.data.content && (
                <button
                  type="button"
                  onClick={() => handleCopy('content')}
                  className="lantern-btn small"
                >
                  {copiedThing === 'content' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedThing === 'content' ? 'Copied' : 'Copy contents'}
                </button>
              )}
            </div>
          </div>

          {content.data.truncated && !rendered && (
            <p
              className="m-0 flex-none px-3 py-1.5 text-xs"
              style={{
                color: 'var(--mist)',
                backgroundColor: 'var(--paper)',
              }}
            >
              Showing the first 1 MB
            </p>
          )}

          {rendered && renderKind === 'pdf' ? (
            <PdfPages key={viewUrl} src={viewUrl} />
          ) : rendered && renderKind ? (
            <RenderedView
              kind={renderKind}
              src={viewUrl}
              title={`Rendered: ${content.data.name}`}
              className="min-h-0 w-full flex-1"
            />
          ) : image ? (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
              {/* biome-ignore lint/performance/noImgElement: a static export has no image optimizer; the file is served as it is */}
              <img
                src={image}
                alt={content.data.name}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          ) : content.data.is_binary ? (
            <div className="files-state m-auto">
              <Binary
                aria-hidden="true"
                className="mx-auto mb-2 h-8 w-8"
                strokeWidth={1.5}
              />
              <p>
                {root === null
                  ? 'This computer only shares text previews for this session.'
                  : 'This file can’t be previewed here. See File options for available actions.'}
              </p>
            </div>
          ) : (
            <pre
              className="m-0 min-h-0 flex-1 overflow-auto px-4 py-4 text-[15px] whitespace-pre-wrap [overflow-wrap:anywhere] md:px-8"
              style={{
                fontFamily: 'var(--font-mono)',
                lineHeight: 1.6,
                color: 'var(--bone)',
              }}
            >
              {content.data.content}
            </pre>
          )}
        </>
      ) : null}
    </section>
  )
}

'use client'

import { useEffect, useRef, useState } from 'react'
import { fetchPathInfo, type PathInfo } from '@/lib/api/pane-files'
import type { FilesRequest } from '@/lib/files-opener'
import { sessionHostLabel } from '@/lib/machines'
import { FileContents } from './FileBrowser'
import { leaveReader, ReaderDialog } from './ReaderDialog'

type PathRequest = Extract<FilesRequest, { kind: 'path' }>
export type Reading = PathRequest & {
  remote?: { sessionId: string; host: string; workingDir?: string | null }
}

/** A path printed by a linked machine belongs to that machine. Its session
 * exposes project-relative files, never the hub's copy of that path. */
export function LinkedFile({
  request,
  onFolder,
  onClose,
}: {
  request: Reading
  onFolder: (path: string) => void
  onClose: () => void
}) {
  const { path, remote } = request
  const folder = useRef(onFolder)
  folder.current = onFolder
  const [result, setResult] = useState<PathInfo | Error | null>(null)
  useEffect(() => {
    if (remote) return
    let current = true
    fetchPathInfo(path).then(
      (info) => {
        if (!current) return
        if (info.kind === 'folder') {
          leaveReader(() => folder.current(info.path))
        } else setResult(info)
      },
      (error) => {
        if (current) setResult(error)
      },
    )
    return () => {
      current = false
    }
  }, [path, remote])

  const canonical = result && !(result instanceof Error) ? result.path : null
  const cut = canonical?.lastIndexOf('/') ?? -1
  const name = canonical?.slice(cut + 1) ?? (path.split('/').pop() || path)
  const root = remote?.workingDir?.replace(/\/+$/, '')
  const relative =
    root !== undefined &&
    path.startsWith(root + '/') &&
    !path.split('/').includes('..')
      ? path.slice(root.length + 1)
      : null
  return (
    <ReaderDialog
      name={name}
      path={path}
      onClose={onClose}
      pending={!relative && !canonical}
    >
      {(actions) => {
        if (remote && relative)
          return (
            <FileContents
              source={{ kind: 'session', sessionId: remote.sessionId }}
              selected={{ name, path: relative, source: request.source }}
              actions={actions}
            />
          )
        if (canonical)
          return (
            <FileContents
              source={{
                kind: 'location',
                root: canonical.slice(0, cut) || '/',
              }}
              selected={{
                name,
                path: name,
                source: request.source,
                page: request.page,
              }}
              actions={actions}
            />
          )
        return (
          <p className="files-state m-auto" role="status">
            {remote
              ? `Only files in the session folder on ${sessionHostLabel(remote.host)} are available here.`
              : result instanceof Error
                ? result.message
                : 'Opening file…'}
          </p>
        )
      }}
    </ReaderDialog>
  )
}

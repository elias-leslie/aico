'use client'

import {
  type ReadonlyURLSearchParams,
  useRouter,
  useSearchParams,
} from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FilesPanel } from '@/components/files/FilesPanel'
import {
  type FilePlace,
  type ProjectSource,
  sourceKey,
} from '@/lib/api/pane-files'
import type { FilesRequest } from '@/lib/files-opener'
import { useProjectSettings } from '@/lib/hooks/use-project-settings'
import { type ActiveSession, filesSourceFor } from '@/lib/utils/slot'
import { workbenchHref, workbenchSession } from '@/lib/workbench-tabs'

/**
 * The Files tab: the project's folder to start in, and everywhere else on this
 * computer. The address keeps the folder (`path`), or `view=shared`, so the
 * window can be reloaded or bookmarked. The address that opened it decides where
 * it starts; moving about only updates the address.
 */
const startAt = (params: ReadonlyURLSearchParams) => ({
  path: params.get('path'),
  shared: params.get('view') === 'shared',
  source: params.get('view') === 'source',
  show: params.get('show') ?? undefined,
})

/** Where an address points, to tell an address this tab wrote from Back or Forward. */
const placeOf = (view: string | null, path: string | null) =>
  `${view ?? ''}|${path ?? ''}`

export function FilesTab() {
  const router = useRouter()
  const params = useSearchParams()
  const project = params.get('project')
  const { session, host } = workbenchSession(params)
  const [start, setStart] = useState(() => startAt(params))
  const address = placeOf(params.get('view'), params.get('path'))
  // Back and Forward move the view; an address this tab wrote itself doesn't.
  const wrote = useRef(address)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new address moves the view
  useEffect(() => {
    if (address === wrote.current) return
    wrote.current = address
    setStart(startAt(params))
  }, [address])
  const { projects, isLoading } = useProjectSettings()
  const found = projects.find((entry) => entry.id === project)
  // A remote session can share a project id with a different local checkout.
  const root = session && host ? null : (found?.root_path ?? null)
  // Root to the session's folder when there is no local project root (or no project).
  const source: ProjectSource | null =
    session && (host || !project || (!isLoading && !root))
      ? { kind: 'session', sessionId: session }
      : null
  const waiting =
    !!project && !source && !start.path && !start.shared && isLoading

  const request = useMemo<FilesRequest | null>(() => {
    if (start.shared) return { kind: 'shared', showId: start.show }
    if (start.path)
      return {
        kind: 'path',
        path: start.path,
        ...(start.source ? { source: true } : {}),
      }
    return root ? { kind: 'path', path: root } : null
  }, [start, root])

  const places = useMemo<FilePlace[] | undefined>(
    () =>
      root && project
        ? [{ id: 'project', label: found?.name ?? project, path: root }]
        : undefined,
    [root, project, found?.name],
  )

  const onLocate = useCallback(
    (folder: string | null) => {
      wrote.current = placeOf(folder ? null : 'shared', folder)
      const href = workbenchHref('files', {
        project,
        ...workbenchSession(params),
        path: folder,
        view: folder ? null : 'shared',
      })
      // Leaving Shared for a file's folder is a step Back can undo.
      if (folder && address.startsWith('shared|')) router.push(href)
      else router.replace(href)
    },
    [router, project, params, address],
  )

  if (waiting) return <p className="files-state">Finding {project}’s folder</p>
  if (project && !isLoading && !root && !source && !start.path && !start.shared)
    return (
      <>
        <p className="files-note">
          {project} has no folder here. Showing Home.
        </p>
        <FilesPanel project={null} request={null} onLocate={onLocate} />
      </>
    )
  return (
    <FilesPanel
      project={source}
      request={request}
      extraPlaces={places}
      onLocate={onLocate}
    />
  )
}

/**
 * Session-scoped Files inside the docked Workbench: roots directly to the
 * active session's container/working folder without rewriting the browser URL.
 */
export function DockedFilesTab({
  session,
  request,
  requestNonce,
  onInsertPath,
  sessionName,
}: {
  session: ActiveSession | null
  request: FilesRequest | null
  requestNonce: number
  onInsertPath?: (path: string) => void
  sessionName?: (prefix: string) => string | null
}) {
  const source: ProjectSource | null = session ? filesSourceFor(session) : null
  // Clone request whenever requestNonce changes so re-clicking the same path re-opens it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce intentionally forces refresh
  const activeRequest = useMemo<FilesRequest | null>(
    () => (request ? { ...request } : null),
    [request, requestNonce],
  )
  const extraPlaces = useMemo<FilePlace[] | undefined>(() => {
    if (!session?.workingDir || session.host) return undefined
    return [
      {
        id: 'session-cwd',
        label: session.projectLabel ?? session.projectId ?? 'Session',
        path: session.workingDir,
      },
    ]
  }, [
    session?.host,
    session?.projectId,
    session?.projectLabel,
    session?.workingDir,
  ])

  return (
    <FilesPanel
      key={source ? sourceKey(source) : 'global'}
      project={source}
      request={activeRequest}
      extraPlaces={extraPlaces}
      onInsertPath={onInsertPath}
      sessionName={sessionName}
    />
  )
}

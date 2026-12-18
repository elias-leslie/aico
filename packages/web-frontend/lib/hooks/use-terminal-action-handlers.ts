import { type MutableRefObject, useCallback, useRef, useState } from 'react'
import type { TerminalHandle } from '@/components/terminal.types'
import { useFileUpload } from '@/lib/hooks/use-file-upload'

/** A finished upload, for its confirmation. */
export interface UploadDone {
  /** The file's own name, as picked or dropped. */
  name: string
  /** Where it landed, as the session reads it. */
  path: string
  /** The host it went to; null for this computer. */
  host: string | null
  /** Whether its path was typed into the session. */
  typed: boolean
}

interface UseTerminalActionHandlersParams {
  terminalRefs: MutableRefObject<Map<string, TerminalHandle | null>>
  activeSessionId: string | null
}

/**
 * Find the active terminal ref and its session. Tries activeSessionId first (URL-derived),
 * falls back to the first available ref (handles stale URL, e.g. when
 * pane mode is 'claude' but URL still points to the shell session).
 */
function findActiveTarget(
  terminalRefs: Map<string, TerminalHandle | null>,
  activeSessionId: string | null,
): { id: string; ref: TerminalHandle } | null {
  if (activeSessionId) {
    const ref = terminalRefs.get(activeSessionId)
    if (ref) return { id: activeSessionId, ref }
  }
  // Fallback: first available ref (handles URL/slot desync on initial load)
  for (const [id, ref] of terminalRefs) {
    if (ref) return { id, ref }
  }
  return null
}

function uploadAccess(handle?: TerminalHandle | null) {
  return handle?.uploadAccess ? handle.uploadAccess() : handle
}

export function useTerminalActionHandlers({
  terminalRefs,
  activeSessionId,
}: UseTerminalActionHandlersParams) {
  // File upload functionality
  const fileInputRef = useRef<HTMLInputElement>(null)
  const {
    uploadFile,
    progress,
    isUploading,
    error: uploadError,
    clearError: clearUploadError,
  } = useFileUpload()
  const uploadTargetRef = useRef<string | null>(null)
  const [uploadDone, setUploadDone] = useState<UploadDone | null>(null)
  const clearUploadDone = useCallback(() => setUploadDone(null), [])

  const handleUploadClick = useCallback((targetSessionId?: string) => {
    uploadTargetRef.current = targetSessionId ?? null
    fileInputRef.current?.click()
  }, [])

  const handleFileSelect = useCallback(
    async (file: File | File[], targetSessionId?: string) => {
      const uploadTargetSessionId = targetSessionId ?? uploadTargetRef.current
      uploadTargetRef.current = null
      // The session that gets the path, so the server stores the file where it can read it.
      const target = uploadTargetSessionId
        ? {
            id: uploadTargetSessionId,
            ref: terminalRefs.current.get(uploadTargetSessionId) ?? null,
          }
        : findActiveTarget(terminalRefs.current, activeSessionId)
      setUploadDone(null)
      const access = uploadAccess(target?.ref)
      if (!target?.ref || !access) return
      const paths: string[] = []
      const files = Array.isArray(file) ? file : [file]
      let receipt: UploadDone | null = null
      for (const item of files) {
        const result = await uploadFile(item, target.id)
        if (!result) break
        paths.push(result.path)
        // Never use a different pane, or paste after leaving and rejoining.
        const current = terminalRefs.current.get(target.id)
        const active = !!current && uploadAccess(current) === access
        receipt = {
          name:
            paths.length > 1
              ? `${paths.length} files`
              : item.name || result.filename,
          path: paths.join(' '),
          host: result.host ?? null,
          typed: active && paths.length === files.length,
        }
        if (!active) break
        if (receipt.typed) await current.pasteInput(receipt.path)
      }
      setUploadDone(receipt)
    },
    [uploadFile, activeSessionId, terminalRefs],
  )

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      if (file) {
        // Errors are captured by useFileUpload's error state; void the promise
        void handleFileSelect(file)
      } else {
        uploadTargetRef.current = null
      }
      // Reset input so the same file can be selected again
      e.target.value = ''
    },
    [handleFileSelect],
  )

  return {
    // File upload
    fileInputRef,
    progress,
    isUploading,
    uploadError,
    clearUploadError,
    uploadDone,
    clearUploadDone,
    handleUploadClick,
    handleFileSelect,
    handleFileInputChange,
  }
}

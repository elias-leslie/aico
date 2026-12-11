'use client'

import { MAX_PROJECT_NAME, projectIdForName } from '@aico/shared/project-name'
import { FolderPlus, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useHosts } from '@/lib/hooks/use-hosts'
import { useProjectSetup } from '@/lib/hooks/use-project-setup'
import styles from './ProjectsPage.module.css'

/** Slide-over sheet to create and register a new local project via POST /api/project-setup. */
export function NewProjectSheet({
  onCreated,
  onClose,
}: {
  onCreated: (projectId: string) => void
  onClose: () => void
}) {
  const { hostname } = useHosts()
  const setup = useProjectSetup(true)
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const trimmed = name.trim()
  const projectId = projectIdForName(trimmed)
  const canSubmit = Boolean(setup.root && projectId && !creating)

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    inputRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (!creating) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      opener?.focus?.()
    }
  }, [creating, onClose])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setCreating(true)
    setError(null)
    try {
      const created = await setup.create(trimmed)
      onCreated(created.id)
      onClose()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Couldn’t create the project.',
      )
    } finally {
      setCreating(false)
    }
  }

  return (
    <>
      <div
        className={styles.sheetScrim}
        aria-hidden="true"
        onClick={() => {
          if (!creating) onClose()
        }}
      />
      <div
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label="New project"
      >
        <div className={styles.drawerHead}>
          <div className={styles.drawerTitle}>
            <FolderPlus size={16} aria-hidden="true" />
            <span>New project</span>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Close"
            disabled={creating}
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <form className={styles.drawerForm} onSubmit={(e) => void submit(e)}>
          <div className={styles.drawerBody}>
            <div className={styles.field}>
              <label htmlFor="new-project-name" className={styles.fieldLabel}>
                Name
              </label>
              <input
                ref={inputRef}
                id="new-project-name"
                type="text"
                className={styles.input}
                placeholder="Project name"
                aria-label="Project name"
                value={name}
                maxLength={MAX_PROJECT_NAME}
                disabled={creating}
                onChange={(event) => {
                  setName(event.target.value)
                  if (error) setError(null)
                }}
              />
              {setup.root && projectId && (
                <>
                  <p className={styles.fieldHint}>
                    New folder on {hostname || 'this server'}
                  </p>
                  <p className={styles.pathPreview}>
                    {setup.root === '/' ? '' : setup.root}/{projectId}
                  </p>
                  <p className={styles.fieldHint}>
                    Aico starts a local Git history here.
                  </p>
                </>
              )}
              {trimmed && !projectId && (
                <p className={styles.fieldHint}>
                  Include a letter A–Z or a digit in the project name.
                </p>
              )}
              {!setup.root && (
                <p className={styles.fieldHint}>
                  The projects folder is unavailable on this machine.
                </p>
              )}
            </div>
            {error && (
              <div className={styles.errorBox} role="alert">
                {error}
              </div>
            )}
          </div>
          <div className={styles.drawerFoot}>
            <button
              type="button"
              className="lantern-btn ghost"
              disabled={creating}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="lantern-btn primary"
              disabled={!canSubmit}
            >
              {creating ? 'Creating…' : 'Create project'}
            </button>
          </div>
        </form>
      </div>
    </>
  )
}

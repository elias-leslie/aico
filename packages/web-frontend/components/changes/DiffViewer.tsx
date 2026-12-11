'use client'

import { ChevronDown, ChevronRight, FileCode2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { type DiffFile, parseUnifiedDiff } from '@/lib/changes-diff'
import styles from './ChangesView.module.css'

export interface DiffViewerProps {
  diff: string
  truncated?: boolean
  bytes?: number
}

function statusBadge(status: DiffFile['status']): string | null {
  switch (status) {
    case 'added':
      return 'added'
    case 'deleted':
      return 'deleted'
    case 'renamed':
      return 'renamed'
    case 'untracked':
      return 'New file · name only'
    default:
      return null
  }
}

export function DiffViewer({ diff, truncated = false }: DiffViewerProps) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff])
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

  const toggleFile = (key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  return (
    <div className={styles.diffWrap}>
      {files.length === 0 && (
        <p className={styles.quiet}>No line changes to show.</p>
      )}
      {files.map((file) => {
        const key = `${file.path}:${file.oldPath ?? ''}:${file.status}`
        const isClosed = collapsed[key] === true
        const badge = statusBadge(file.status)
        const displayPath =
          file.oldPath && file.oldPath !== file.path
            ? `${file.oldPath} → ${file.path}`
            : file.path
        return (
          <div key={key} className={styles.diffFile}>
            <button
              type="button"
              className={styles.diffFileHeader}
              aria-expanded={!isClosed}
              onClick={() => toggleFile(key)}
            >
              {isClosed ? (
                <ChevronRight
                  size={13}
                  className={styles.diffFileIcon}
                  aria-hidden="true"
                />
              ) : (
                <ChevronDown
                  size={13}
                  className={styles.diffFileIcon}
                  aria-hidden="true"
                />
              )}
              <FileCode2
                size={13}
                className={styles.diffFileIcon}
                aria-hidden="true"
              />
              <span className={styles.diffFilePath} title={displayPath}>
                {displayPath}
              </span>
              {badge && <span className={styles.chip}>{badge}</span>}
              {!file.binary && file.status !== 'untracked' && (
                <>
                  <span className={styles.addStat}>+{file.insertions}</span>
                  <span className={styles.delStat}>−{file.deletions}</span>
                </>
              )}
            </button>

            {!isClosed && (
              <div className={styles.diffBody}>
                {file.binary ? (
                  <p className={styles.diffNotice}>Binary file changed.</p>
                ) : file.status === 'untracked' ? (
                  <p className={styles.diffNotice}>
                    Git isn’t tracking this file yet.
                  </p>
                ) : file.hunks.length === 0 ? (
                  <p className={styles.diffNotice}>No line changes to show.</p>
                ) : (
                  <table className={styles.diffTable}>
                    <tbody>
                      {file.hunks.map((hunk) => {
                        const first = hunk.lines[0]
                        const hunkKey = `${key}:h:${hunk.header}:${first?.oldLine ?? 'x'}:${first?.newLine ?? 'x'}`
                        return <HunkRows key={hunkKey} hunk={hunk} />
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        )
      })}
      {truncated && (
        <p className={styles.quiet}>
          Only part of this diff is shown (128 KB limit). Review the full change
          in the project.
        </p>
      )}
    </div>
  )
}

function HunkRows({ hunk }: { hunk: DiffFile['hunks'][number] }) {
  let metaSeq = 0
  return (
    <>
      {hunk.header && (
        <tr className={styles.rowHunk}>
          <td className={styles.lineNumOld} />
          <td className={styles.lineNum} />
          <td className={styles.sign} />
          <td className={styles.code}>{hunk.header}</td>
        </tr>
      )}
      {hunk.lines.map((line) => {
        const rowClass =
          line.kind === 'add'
            ? styles.rowAdd
            : line.kind === 'del'
              ? styles.rowDel
              : line.kind === 'meta'
                ? styles.rowMeta
                : undefined
        const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''
        const lineKey =
          line.kind === 'meta'
            ? `m:${++metaSeq}:${line.text}`
            : `${line.kind}:${line.oldLine ?? 'x'}:${line.newLine ?? 'x'}`
        return (
          <tr key={lineKey} className={rowClass}>
            <td className={styles.lineNumOld}>{line.oldLine ?? ''}</td>
            <td className={styles.lineNum}>{line.newLine ?? ''}</td>
            <td className={styles.sign}>{sign}</td>
            <td className={styles.code}>{line.text}</td>
          </tr>
        )
      })}
    </>
  )
}

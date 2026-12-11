// Pure unified-diff parser for the Changes inline DiffViewer.
// Groups `git diff` / `git show --patch` output (and trailing `# Untracked files:`
// sections) into collapsible file entries with line-numbered hunks.

export type DiffLineKind = 'context' | 'add' | 'del' | 'meta'

export interface DiffLine {
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface DiffHunk {
  header: string
  lines: DiffLine[]
}

export type DiffFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'

export interface DiffFile {
  path: string
  oldPath: string | null
  status: DiffFileStatus
  insertions: number
  deletions: number
  binary: boolean
  hunks: DiffHunk[]
}

const DIFF_GIT_HEADER = /^diff --git a\/(.+?) b\/(.+)$/
const DIFF_GIT_QUOTED = /^diff --git "a\/(.+?)" "b\/(.+)"$/
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

function cleanPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function parseDiffGitPaths(
  line: string,
): { oldPath: string; newPath: string } | null {
  const quoted = DIFF_GIT_QUOTED.exec(line)
  if (quoted?.[1] && quoted[2]) {
    return { oldPath: cleanPath(quoted[1]), newPath: cleanPath(quoted[2]) }
  }
  const plain = DIFF_GIT_HEADER.exec(line)
  if (plain?.[1] && plain[2]) {
    return { oldPath: cleanPath(plain[1]), newPath: cleanPath(plain[2]) }
  }
  return null
}

function parseFallbackSnippet(raw: string): DiffFile[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const parsed: DiffLine[] = []
  let insertions = 0
  let deletions = 0
  let oldNum = 1
  let newNum = 1
  for (const line of lines) {
    if (line === '' && parsed.length === 0) continue
    if (line.startsWith('+')) {
      insertions += 1
      parsed.push({
        kind: 'add',
        oldLine: null,
        newLine: newNum++,
        text: line.slice(1),
      })
    } else if (line.startsWith('-')) {
      deletions += 1
      parsed.push({
        kind: 'del',
        oldLine: oldNum++,
        newLine: null,
        text: line.slice(1),
      })
    } else if (line.startsWith(' ')) {
      parsed.push({
        kind: 'context',
        oldLine: oldNum++,
        newLine: newNum++,
        text: line.slice(1),
      })
    } else if (line.length > 0) {
      parsed.push({ kind: 'meta', oldLine: null, newLine: null, text: line })
    }
  }
  if (parsed.length === 0) return []
  return [
    {
      path: 'diff',
      oldPath: null,
      status: 'modified',
      insertions,
      deletions,
      binary: false,
      hunks: [{ header: '', lines: parsed }],
    },
  ]
}

/** Parse raw unified git diff output into structured, file-grouped hunks. */
export function parseUnifiedDiff(raw: string): DiffFile[] {
  if (!raw?.trim()) return []
  const normalized = raw.replace(/\r\n/g, '\n')
  const allLines = normalized.split('\n')

  const files: DiffFile[] = []
  let current: DiffFile | null = null
  let currentHunk: DiffHunk | null = null
  let oldLine = 0
  let newLine = 0
  let inUntrackedSection = false

  const flushHunk = () => {
    if (current && currentHunk) {
      current.hunks.push(currentHunk)
    }
    currentHunk = null
  }

  const flushFile = () => {
    flushHunk()
    if (current) {
      files.push(current)
    }
    current = null
  }

  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i] ?? ''

    if (line === '# Untracked files:') {
      flushFile()
      inUntrackedSection = true
      continue
    }

    if (inUntrackedSection) {
      if (line.startsWith('+ ')) {
        const path = line.slice(2).trim()
        if (path) {
          files.push({
            path,
            oldPath: null,
            status: 'untracked',
            insertions: 0,
            deletions: 0,
            binary: false,
            hunks: [],
          })
        }
        continue
      }
      if (!line.trim()) continue
      inUntrackedSection = false
    }

    if (line.startsWith('diff --git ')) {
      flushFile()
      const paths = parseDiffGitPaths(line)
      current = {
        path: paths?.newPath ?? line.slice('diff --git '.length).trim(),
        oldPath:
          paths && paths.oldPath !== paths.newPath ? paths.oldPath : null,
        status: 'modified',
        insertions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
      }
      continue
    }

    if (!current) continue

    if (line.startsWith('new file mode ')) {
      current.status = 'added'
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      current.status = 'deleted'
      continue
    }
    if (line.startsWith('rename from ')) {
      current.status = 'renamed'
      current.oldPath = cleanPath(line.slice('rename from '.length))
      continue
    }
    if (line.startsWith('rename to ')) {
      current.status = 'renamed'
      current.path = cleanPath(line.slice('rename to '.length))
      continue
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      current.binary = true
      continue
    }
    if (
      line.startsWith('index ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('dissimilarity index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      if (line.startsWith('--- /dev/null')) current.status = 'added'
      if (line.startsWith('+++ /dev/null')) current.status = 'deleted'
      continue
    }

    const hunkMatch = HUNK_HEADER.exec(line)
    if (hunkMatch) {
      flushHunk()
      oldLine = Number(hunkMatch[1])
      newLine = Number(hunkMatch[2])
      currentHunk = { header: line, lines: [] }
      continue
    }

    if (!currentHunk) continue

    if (line.startsWith('+')) {
      current.insertions += 1
      currentHunk.lines.push({
        kind: 'add',
        oldLine: null,
        newLine: newLine++,
        text: line.slice(1),
      })
    } else if (line.startsWith('-')) {
      current.deletions += 1
      currentHunk.lines.push({
        kind: 'del',
        oldLine: oldLine++,
        newLine: null,
        text: line.slice(1),
      })
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({
        kind: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        text: line.slice(1),
      })
    } else if (line.startsWith('\\ ')) {
      currentHunk.lines.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        text: line,
      })
    } else if (line === '… diff truncated …') {
      currentHunk.lines.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        text: line,
      })
    }
  }

  flushFile()

  if (files.length === 0) {
    return parseFallbackSnippet(normalized)
  }
  return files
}

export const isWebLink = (target: string) => /^https?:\/\//i.test(target)

/** The pages of Aico itself an agent's text may point to (`/workbench?tab=designs…`). */
const APP_ROUTES =
  'workbench|needs-you|projects|machines|status|today|history|notes|captures|backups|agents|grants|logins|quota|recovery'
const APP_PATH = new RegExp(`^/(?:${APP_ROUTES})(?=[/?#]|$)`)
export const isAppPath = (target: string) => APP_PATH.test(target)

// Pictures are links too. Loading an image is always a deliberate tap.
export const MARKDOWN = /!?\[(?<label>[^\]\n]*)\]\((?<target>(?:[^()\s]|\([^()\s]*\))+)\)/
export const BARE =
  /(?<!\]\()(?<![^\s"\x60'(<[{=])(?<bare>(?:https?:\/\/|(?:sandbox:|~)?\/)[^\s<>()\]\x60"'{}|]+)/

/** Resolve local file addresses without treating other schemes or hosts as paths. */
export function agentFilePath(address: string, literal = false): string | null {
  const sandbox = address.startsWith('sandbox:/')
  const target = sandbox ? address.slice('sandbox:'.length) : address
  if (!target.startsWith('/') && !target.startsWith('~/')) return null
  try {
    // Bare filesystem names can contain literal percent signs, even "%20".
    const path = sandbox || !literal ? decodeURIComponent(target) : target
    const absolute = path.replace(/^~/, '')
    if (
      absolute.length < 2 ||
      absolute.startsWith('//') ||
      path.includes('\\') ||
      path.split('/').includes('..') ||
      Array.from(path).some((ch) => ch.charCodeAt(0) < 32)
    )
      return null
    return path
  } catch {
    return null
  }
}

// Terminal tools can print the address or use it as an invisible OSC 8
// destination. Keep file: handling local to the terminal.
const FILE_URI = /(?<![^\s"\x60'(<[{=])file:\/[^\s<>()\]\x60"'{}|]+/
const LINK = new RegExp([MARKDOWN, FILE_URI, BARE].map((re) => re.source).join('|'), 'gi')
export const fileScheme = (value: string) => /^file:/i.test(value)
/** Trailing punctuation and a `:line:col` suffix are not part of the path. */
const TRAILING = /(?::\d+){1,2}$/

interface FoundPath {
  path: string
  /** Offsets into the text, end exclusive. */
  start: number
  end: number
  /** A file URI remains a file even if its path matches an Aico route. */
  fileUri?: true
}

/** A printed Markdown label and its destination are one tap target. */
export function printedLinks(text: string): FoundPath[] {
  const found: FoundPath[] = []
  for (const match of text.matchAll(LINK)) {
    const target = match.groups?.target
    let address = target ?? match[0].replace(/[.,:;!?]+$/, '')
    if (!target && !isWebLink(address)) address = address.replace(TRAILING, '')
    const path = destination(address, !target)
    if (!path) continue
    const length = target ? match[0].length : address.length
    found.push({
      path,
      start: match.index,
      end: match.index + length,
      ...(fileScheme(address) ? { fileUri: true } : {}),
    })
  }
  return found
}

export function findPaths(text: string): FoundPath[] {
  return printedLinks(text).filter(({ path }) => !isWebLink(path))
}

export function destination(target: string, literal = false): string | null {
  if (fileScheme(target)) {
    // Work with the original path so URL normalization can't hide "..".
    // Strip URI queries/fragments before decoding escaped filename bytes once.
    const path = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/)[^?#]*)/i.exec(target)?.[1]
    return path ? agentFilePath(path) : null
  }
  if (!isWebLink(target)) return agentFilePath(target, literal)
  try {
    const url = new URL(target)
    return url.protocol === 'https:' || url.protocol === 'http:' ? target : null
  } catch {
    return null
  }
}

/** Raster formats served inline by the file viewer and native chat. */
export const isImagePath = (path: string) => /\.(png|jpe?g|gif|webp)$/i.test(path)

/** A link on this machine, or a retained chat attachment with no filesystem path. */
export type ChatImage = string | { chat: string; seq: number; index: number }

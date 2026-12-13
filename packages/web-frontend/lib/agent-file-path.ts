export const isWebLink = (target: string) => /^https?:\/\//i.test(target)

/** The pages of Aico itself an agent's text may point to (`/workbench?tab=designs…`). */
const APP_ROUTES =
  'workbench|needs-you|projects|machines|status|today|history|notes|captures|backups|agents|grants|logins|quota|recovery'
const APP_PATH = new RegExp(`^/(?:${APP_ROUTES})(?=[/?#]|$)`)
export const isAppPath = (target: string) => APP_PATH.test(target)

// Pictures are links too. Loading an image is always a deliberate tap.
export const MARKDOWN =
  /!?\[(?<label>[^\]\n]*)\]\((?<target>(?:[^()\s]|\([^()\s]*\))+)\)/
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

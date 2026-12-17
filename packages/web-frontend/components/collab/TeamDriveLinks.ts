import { maskKnownSecrets } from '@aico/shared/secrets'

const kinds = {
  file: 'Drive file',
  drive: 'Drive folder',
  document: 'Google Doc',
  spreadsheets: 'Google Sheet',
  presentation: 'Google Slides',
  drawings: 'Google Drawing',
}

interface DriveLink {
  id: string
  kind: string
  href: string
  wire: string
}

// Match the original path before URL normalization. Never follow a redirect,
// forward an account selector, resource key or query, or fetch file metadata.
const path =
  /^https:\/\/(?:(?:drive\.google\.com\/(file|drive))|(?:docs\.google\.com\/(document|spreadsheets|presentation|drawings)))(?:\/u\/\d+)?\/(d|(?:mobile\/)?folders)\/([\w%-]+)(?:\/(view|edit|preview))?\/?$/

export function driveLink(raw: string): DriveLink | null {
  const value = raw.trim()
  const parts = path.exec(value.split(/[?#]/, 1)[0])
  if (!parts || /[\s\\]/.test(value) || maskKnownSecrets(value) !== value)
    return null
  const url = new URL(value)
  for (const key of url.searchParams.keys()) {
    if (!['usp', 'gid', 'authuser', 'tab', 'pli'].includes(key)) return null
  }
  if (
    url.hash &&
    !/^#(?:gid|heading|slide|range|bookmark|tab)=[\w.:-]+$/.test(url.hash)
  )
    return null
  const type = (parts[1] ?? parts[2]) as keyof typeof kinds
  if (type === 'drive' ? parts[3] === 'd' : parts[3] !== 'd') return null
  if (type === 'drive' && parts[5]) return null
  let id: string
  try {
    id = decodeURIComponent(parts[4])
  } catch {
    return null
  }
  if (!/^[\w-]+$/.test(id) || id === 'root' || maskKnownSecrets(id) !== id)
    return null
  const base = `${url.origin}/${type}/${type === 'drive' ? 'folders' : 'd'}/`
  const end = type === 'drive' ? '' : type === 'file' ? '/view' : '/edit'

  // Signed v1 peers classify uninterrupted high-entropy paths as credentials.
  // Escape only unreserved characters in the already validated Drive ID. The
  // result is still a navigable HTTPS URL to readers without a Drive picker.
  const escaped = id.replace(
    /.{1,16}/g,
    (part) => `%${part.charCodeAt(0).toString(16)}${part.slice(1)}`,
  )
  return {
    id,
    kind: kinds[type],
    href: base + id + end,
    wire: base + escaped + end,
  }
}

const links =
  /(?<![^\s(["'])https:\/\/(?:drive|docs)\.google\.com\/[^\s<>"'\x60]+/g
const punctuation = /[.,;:!?)\]]+$/

export function validDriveName(name: string) {
  return !/[<>]|:\/\/|\p{Cf}/u.test(name) && maskKnownSecrets(name) === name
}

// Normalize recognized pasted links on send. When reading signed messages,
// decode only our own encoding so other authors' text stays intact.
export function driveText(text: string, format: 'href' | 'wire') {
  if (!text.includes('google.com/')) return text
  return text.replace(links, (raw) => {
    const address = raw.replace(punctuation, '')
    const link = driveLink(address)
    if (!link || (format === 'href' && address !== link.wire)) return raw
    return link[format] + raw.slice(address.length)
  })
}

// Accepted links have already shed all parameters. Keep unsupported private
// or resource-key links inside the draft, before any attachments are uploaded.
export function hasPrivateDriveLink(wire: string) {
  const urls =
    /https?:\/\/(?:[^\s/?#]*@)?(?:drive|docs)\.google\.com(?::\d+)?\/[^\s<>"']+/gi
  for (const [raw] of wire.matchAll(urls)) {
    const address = raw.replace(punctuation, '')
    if (!URL.canParse(address)) return true
    const url = new URL(address)
    if (url.username || url.password || url.search || url.hash) return true
    if (path.test(address) && !driveLink(address)) return true
  }
  return false
}

export function driveLinks(text: string) {
  const result: (DriveLink & { name: string })[] = []
  if (!text.includes('google.com/')) return result
  for (const match of text.matchAll(links)) {
    const link = driveLink(match[0].replace(punctuation, ''))
    if (!link) continue
    const before = text.slice(0, match.index).split('\n').at(-1) ?? ''
    const name = before.endsWith(' — ') ? before.slice(0, -3).trim() : ''
    result.push({ ...link, name: validDriveName(name) ? name : '' })
  }
  return result
}

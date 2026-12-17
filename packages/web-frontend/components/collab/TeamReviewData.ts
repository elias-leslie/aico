import { maskKnownSecrets } from '@aico/shared/secrets'
import type { TeamMessage } from '@/lib/api/project-team'
import { driveLink } from './TeamDriveLinks'

export const manual = 'manual'
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const privateName =
  /(?:^|\.)(?:example|internal|invalid|lan|local|localhost|onion|test|home\.arpa)$/
const controls = /[\p{Cc}\p{Cf}\u2028\u2029]/u

export function publicHttps(url: URL) {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.hostname.includes('.') &&
    !/^[\d.]+$/.test(url.hostname) &&
    !privateName.test(url.hostname) &&
    url.hostname.split('.').every((label) => dnsLabel.test(label))
  )
}

function safePath(path: string) {
  if (!path.startsWith('/') || path.startsWith('//') || /[\s?#\\]/u.test(path))
    return false
  try {
    const decoded = decodeURIComponent(path)
    return (
      !decoded.startsWith('//') &&
      !controls.test(decoded) &&
      !/[?#\\]/.test(decoded) &&
      !decoded.split('/').some((part) => part === '.' || part === '..') &&
      maskKnownSecrets(decoded) === decoded
    )
  } catch {
    return false
  }
}

export function pageUrl(address: string, source: string) {
  const input = address.trim()
  const match = /^https:\/\/[^/?#\s\\]+(\/[^?#]*)?$/i.exec(input)
  const path =
    source === manual ? (match ? (match[1] ?? '/') : '') : input || '/'
  if (!safePath(path)) return null
  const href = source === manual ? input : source + path
  if (
    controls.test(href) ||
    maskKnownSecrets(href) !== href ||
    !URL.canParse(href)
  )
    return null
  const url = new URL(href)
  return publicHttps(url) && !url.search && !url.hash ? url : null
}

export function safeLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !controls.test(value) &&
    !/[<>]|:\/\//.test(value) &&
    maskKnownSecrets(value) === value
  )
}

export interface CaptureSource {
  name: string
  page: string
  branch?: string
  commit?: string
  digest: string
  drive?: string
}

interface ReviewDetails {
  id: string
  width: number
  height: number
}

export interface CaptureDraft extends ReviewDetails {
  captures: (CaptureSource & { key: string })[]
}

export interface ReviewVersion extends ReviewDetails {
  captures: (CaptureSource & { file: string })[]
}

export interface ReviewPin {
  message: string
  slot: number
  digest: string
  x: number
  y: number
}

export interface SharedReview {
  post: TeamMessage
  version: ReviewVersion
}

export interface SharedPin {
  post: TeamMessage
  pin: ReviewPin
  comment: string
}

const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const sha256 = /^[a-f0-9]{64}$/

export function reviewCommit(revision: string) {
  // Signed Team history treats full SHA-1 and SHA-256 hashes as safe references.
  return /^[a-f0-9]{4,31}$|^[a-f0-9]{40}$|^[a-f0-9]{64}$/i.test(revision)
}

export function captureImage(blob: Blob) {
  return blob.size > 0 && /^image\/(png|jpeg|webp)$/i.test(blob.type)
}

export async function captureDigest(blob: Blob) {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

export function captureDrive(
  value: string,
): { href: string; wire: string } | null {
  const link = driveLink(value)
  return link?.kind === 'Drive file' ? link : null
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value)
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  )
}

export function viewportDimension(value: unknown): value is number {
  return integer(value, 1, 10000)
}

function readCapture(raw: unknown): ReviewVersion['captures'][number] | null {
  const capture = object(raw)
  if (!capture) return null
  const { file, name, page, branch, commit, digest, drive } = capture
  if (
    !matches(file, uuid) ||
    !safeLabel(name) ||
    typeof page !== 'string' ||
    !pageUrl(page, manual) ||
    (branch !== undefined && !safeLabel(branch)) ||
    (commit !== undefined &&
      (typeof commit !== 'string' || !reviewCommit(commit))) ||
    !matches(digest, sha256) ||
    (drive !== undefined && (typeof drive !== 'string' || !captureDrive(drive)))
  )
    return null
  return { file, name, page, branch, commit, digest, drive }
}

function readVersion(raw: unknown): ReviewVersion | null {
  const version = object(raw)
  if (!version) return null
  const { id, height, width, captures } = version
  if (
    !matches(id, uuid) ||
    !viewportDimension(height) ||
    !viewportDimension(width) ||
    !Array.isArray(captures) ||
    captures.length < 1 ||
    captures.length > 2
  )
    return null
  const first = readCapture(captures[0])
  if (!first) return null
  if (captures.length === 1) return { id, height, width, captures: [first] }
  const second = readCapture(captures[1])
  if (
    !second ||
    second.file === first.file ||
    new URL(second.page).pathname !== new URL(first.page).pathname
  )
    return null
  return { id, height, width, captures: [first, second] }
}

function readPin(raw: unknown): ReviewPin | null {
  const point = object(raw)
  if (!point) return null
  const { message, slot, digest, x, y } = point
  if (
    // Local posts are UUIDs. Signed records use the version digest as the post ID.
    (!matches(message, uuid) && !matches(message, sha256)) ||
    !integer(slot, 0, 1) ||
    !matches(digest, sha256) ||
    !integer(x, 0, 100) ||
    !integer(y, 0, 100)
  )
    return null
  return { message, slot, digest, x, y }
}

// Keep signed Team messages interoperable with hubs that have no review UI.
// Older readers see the subject, followed by the review reference as plain text.
function block(kind: 'review' | 'pin', data: ReviewVersion | ReviewPin) {
  return `\x60\x60\x60team-${kind}\n${JSON.stringify(data)}\n\x60\x60\x60`
}

export function reviewMessage(
  draft: CaptureDraft,
  attachments: Map<string, string>,
) {
  const captures = draft.captures.map(({ key, ...capture }) => ({
    ...capture,
    file: attachments.get(key) ?? key,
  }))
  const path = new URL(captures[0].page).pathname
  const summary = captures.map(({ name }) => name).join(' and ')
  return [
    `Design review for ${path} · ${summary} · ${draft.width} × ${draft.height}`,
    block('review', {
      id: draft.id,
      width: draft.width,
      height: draft.height,
      captures,
    }),
  ].join('\n')
}

export function reviewComment(point: ReviewPin) {
  return block('pin', point)
}

export function readReviewText(text: string): {
  version: ReviewVersion | null
  pins: ReviewPin[]
  prose: string
} {
  let version: ReviewVersion | null = null
  const pins: ReviewPin[] = []
  const prose = text.replace(
    /^\x60\x60\x60team-(review|pin)\n([^\n]+)\n\x60\x60\x60$/gm,
    (full, kind, payload) => {
      try {
        const data: unknown = JSON.parse(payload)
        if (kind === 'review') {
          const parsed = readVersion(data)
          if (!parsed || version) return full
          version = parsed
        } else {
          const pin = readPin(data)
          if (!pin) return full
          pins.push(pin)
        }
        return ''
      } catch {
        return full
      }
    },
  )
  return { version, pins, prose: prose.trim() }
}

export function remoteCapture(post: TeamMessage, project: string, id: string) {
  const expected = `/api/projects/${encodeURIComponent(project)}/team/files/${id}`
  return post.remoteFiles?.urls.find((href) => {
    if (!URL.canParse(href)) return false
    const url = new URL(href)
    return publicHttps(url) && href === url.origin + expected
  })
}

// Team reads this summary from the delivery executor. A signed work note can
// describe a proposed change, but never proves it was deployed.
export interface TeamDelivery {
  target: string
  status: 'pending' | 'conflict' | 'deploying' | 'failed' | 'verified' | 'unverified'
  revision?: string
  guestRevision?: string
  includedRevisions?: string[]
  at: number
  component?: 'directory' | 'schema' | 'data'
  recovery?: string
}

export type WorkCommand = {
  action: 'claim' | 'release' | 'commit'
  paths: string[]
  branch?: string
  revision?: string
  hook?: true
  clean?: true
}

export function workCommand(input: Record<string, unknown>): WorkCommand | undefined {
  const { action, paths = [], branch, revision, hook, clean } = input
  if (
    (action !== 'claim' && action !== 'release' && action !== 'commit') ||
    (hook !== undefined && (action !== 'claim' || hook !== true)) ||
    (clean !== undefined && (action !== 'commit' || clean !== true)) ||
    !Array.isArray(paths) ||
    (action !== 'release' && !paths.length) ||
    !paths.every(
      (path) => typeof path === 'string' && validWorkPath(path) && path.trim() === path,
    ) ||
    (action === 'claim' && !branch) ||
    (action === 'release' && branch !== undefined) ||
    (branch !== undefined &&
      (typeof branch !== 'string' ||
        !branch.trim() ||
        branch.length > 2000 ||
        /[\p{Cc}\p{Cf}]/u.test(branch))) ||
    (action === 'commit'
      ? typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)
      : revision !== undefined)
  )
    return
  return {
    action,
    paths: [...new Set(paths.map(normalizeWorkPath))],
    ...(typeof branch === 'string' && { branch: branch.trim() }),
    ...(typeof revision === 'string' && { revision }),
    ...(hook === true && { hook: true as const }),
    ...(clean === true && { clean: true as const }),
  }
}

export function deployed(commit: string, deliveries: TeamDelivery[]) {
  return deliveries.some(
    (delivery) =>
      !delivery.component &&
      delivery.status === 'verified' &&
      ([delivery.revision, delivery.guestRevision].includes(commit) ||
        delivery.includedRevisions?.includes(commit) === true),
  )
}

// These are ordinary signed work notes. Keep agents and the Team panel on the
// same wire format so either can see work started by the other.
export function teamWorkNote(title: string, topic: string, branch: string, files: string[]) {
  return {
    title,
    body: topic || 'General',
    branch,
    files: [...new Set(files.map(normalizeWorkPath))],
    source: 'team-work',
    status: 'active',
  }
}

export function validWorkPath(path: string) {
  return (
    !!path.trim() &&
    path.length <= 1000 &&
    !/(?:^|\/)\.\.(?:\/|$)|^\/|\\|^[A-Za-z]:|[\p{Cc}\p{Cf}*?{}]/u.test(path)
  )
}

function segments(path: string) {
  return path
    .trim()
    .split('/')
    .filter((p) => p && p !== '.')
}

function normalizeWorkPath(path: string) {
  return segments(path).join('/') || '.'
}

export const unshared = 'Unshared files'

export function overlaps(first: string, second: string) {
  const a = segments(first)
  const b = segments(second)
  // A coarse privacy label is not a shared path. A whole-tree operation
  // still conflicts with every active claim, including hidden ones.
  if (a.length && b.length && (first === unshared || second === unshared)) return false
  return a.slice(0, Math.min(a.length, b.length)).every((s, index) => s === b[index])
}

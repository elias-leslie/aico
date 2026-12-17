// These are ordinary signed work notes. Keep agents and the Team panel on the
// same wire format so either can see work started by the other.
export function teamWorkNote(title: string, topic: string, branch: string, files: string[]) {
  return { title, body: topic || 'General', branch, files, source: 'team-work', status: 'active' }
}

export function validWorkPath(path: string) {
  return (
    !!path.trim() &&
    path.length <= 1000 &&
    !/(?:^|\/)\.\.(?:\/|$)|^\/|\\|^[A-Za-z]:|[\p{Cc}\p{Cf}*?{}[\]]/u.test(path)
  )
}

function segments(path: string) {
  return path
    .trim()
    .split('/')
    .filter((p) => p && p !== '.')
}

export function overlaps(first: string, second: string) {
  const a = segments(first)
  const b = segments(second)
  return a.slice(0, Math.min(a.length, b.length)).every((s, index) => s === b[index])
}

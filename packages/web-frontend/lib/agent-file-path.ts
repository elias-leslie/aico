/** A sandbox address names a file on this host, never a URL to navigate to. */
export function sandboxPath(address: string): string | null {
  if (!address.startsWith('sandbox:/')) return null
  try {
    const path = decodeURIComponent(address.slice('sandbox:'.length))
    if (
      path.length < 2 ||
      path.startsWith('//') ||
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

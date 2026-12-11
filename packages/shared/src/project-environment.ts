export const PURPOSES = { dev: 'Dev', test: 'Test', staging: 'Staging', prod: 'Live' } as const

export interface ProjectEnvironment {
  id: string
  name: string
  tier?: keyof typeof PURPOSES
  url?: string
  machineKey?: string
}

/** Validate before storing or linking. Browsers otherwise repair malformed absolute URLs. */
export function environmentAddress(value: string): URL | null {
  if (!/^https?:\/\/[^/?#\\]+/i.test(value) || /[\s\\\p{Cc}]/u.test(value)) return null
  try {
    const url = new URL(value)
    return url.username || url.password ? null : url
  } catch {
    return null
  }
}

export function isLocalAddress(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === '[::1]' ||
    /^\[::ffff:7f[\da-f]{2}:[\da-f]+\]$/.test(host)
  )
}

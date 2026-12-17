import { ArrowUpRight } from 'lucide-react'
import type { HostRoster } from '@/lib/hooks/use-hosts'
import type { useSessionMachines } from '@/lib/hooks/use-session-machines'

export function browserHubsFor(
  roster: ReturnType<typeof useSessionMachines>,
  projectId?: string | null,
) {
  if (!roster.usableRoster || !Array.isArray(roster.browserHubs)) return []
  return roster.browserHubs.filter((hub) => {
    if (!hub?.project || !hub.host || (projectId && hub.project !== projectId))
      return false
    try {
      const url = new URL(hub.origin)
      return (
        url.protocol === 'https:' &&
        url.origin === hub.origin &&
        !url.port &&
        url.hostname.startsWith(hub.host + '.')
      )
    } catch {
      return false
    }
  })
}

export function BrowserHubs({
  hubs,
  className,
}: {
  hubs: NonNullable<HostRoster['browserHubs']>
  className?: string
}) {
  if (!hubs.length) return null
  return (
    <div className={className}>
      <h3 className="lantern-sec">Open in browser</h3>
      {hubs.map(({ origin, project }) => (
        <a
          key={origin + '/' + project}
          href={origin}
          target="_blank"
          rel="noopener noreferrer"
          className="flex min-h-11 items-center justify-between gap-2 rounded-md py-1.5 text-sm text-(--lantern) hover:underline"
        >
          <span className="min-w-0 wrap-anywhere">
            {new URL(origin).hostname}
            <span className="block text-xs text-(--mist)">{project}</span>
            <span className="sr-only">Opens in a new tab</span>
          </span>
          <ArrowUpRight size={16} className="shrink-0" aria-hidden />
        </a>
      ))}
    </div>
  )
}

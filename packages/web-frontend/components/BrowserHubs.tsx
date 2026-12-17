import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import type { HostRoster } from '@/lib/hooks/use-hosts'
import { SheetTitleBar } from './SheetChrome'

type Hubs = NonNullable<HostRoster['browserHubs']>

export function BrowserHubs({
  hubs,
  className,
}: {
  hubs: Hubs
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
          className="mt-1 flex min-h-11 items-center justify-between gap-2 rounded-lg border border-(--paper-veil) bg-(--paper) px-3 py-1.5 text-sm text-(--lantern) hover:bg-(--paper-veil)"
        >
          <span className="min-w-0 wrap-anywhere">
            {origin.slice('https://'.length)}
            <span className="block text-xs text-(--mist)">{project}</span>
            <span className="sr-only"> Opens in a new tab</span>
          </span>
          <ArrowUpRight size={16} className="shrink-0" aria-hidden />
        </a>
      ))}
    </div>
  )
}

/** With no launch target here, put the actual next step above the fold. */
export function BrowserMachines({
  hubs,
  title,
  onClose,
  refresh,
}: {
  hubs: Hubs
  title: string
  onClose: () => void
  refresh: () => void
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[10002] bg-(--scrim)" />
        <Dialog.Content className="lantern-sheet fixed top-1/2 left-1/2 z-[10003] flex max-h-[90dvh] w-[min(94vw,460px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl text-(--bone)">
          <SheetTitleBar title={title} />
          <div className="min-h-0 overflow-y-auto px-[18px]">
            <Dialog.Description className="text-sm text-(--mist)">
              {hubs.length
                ? 'Open a machine in a new tab to start a session there.'
                : 'No machine link for this project. Check My machines for other projects.'}
            </Dialog.Description>
            <BrowserHubs hubs={hubs} className="mt-3" />
          </div>
          <div className="flex items-center justify-between p-[18px]">
            <button
              type="button"
              className="lantern-btn ghost"
              onClick={refresh}
            >
              <RefreshCw size={16} aria-hidden /> Refresh machines
            </button>
            <Dialog.Close className="lantern-btn">Done</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

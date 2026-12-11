import { RoutinesPage } from '@/components/routines/RoutinesPage'

/** /routines: scheduled routines across every host. */
export default function RoutinesRoute() {
  return (
    <div
      className="status-shell"
      style={{ height: 'var(--terminal-viewport-height, 100dvh)' }}
    >
      <RoutinesPage />
    </div>
  )
}

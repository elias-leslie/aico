'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { MachinesPage } from '@/components/machines/MachinesPage'

function Machines() {
  const params = useSearchParams()
  return <MachinesPage selected={params.get('machine') ?? undefined} />
}

/** /machines: every machine, whether it is up, and power. /status?kind=machine still opens it. */
export default function MachinesRoute() {
  return (
    <div
      className="status-shell"
      style={{ height: 'var(--terminal-viewport-height, 100dvh)' }}
    >
      <Suspense fallback={null}>
        <Machines />
      </Suspense>
    </div>
  )
}

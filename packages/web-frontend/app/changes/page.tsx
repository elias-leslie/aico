'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { ChangesView } from '@/components/changes/ChangesView'

function Changes() {
  const params = useSearchParams()
  return <ChangesView initialProject={params.get('project') ?? ''} />
}

export default function ChangesRoute() {
  return (
    <div
      className="status-shell"
      style={{
        backgroundColor: 'var(--ink)',
        height: 'var(--terminal-viewport-height, 100dvh)',
      }}
    >
      <Suspense fallback={null}>
        <Changes />
      </Suspense>
    </div>
  )
}

'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { InviteJoinPage } from '@/components/collab/InviteJoinPage'

function InviteContent() {
  const params = useSearchParams()
  return <InviteJoinPage inviteId={params.get('id') ?? ''} />
}

export default function Page() {
  return (
    <div
      className="status-shell"
      style={{
        backgroundColor: 'var(--ink)',
        minHeight: 'var(--terminal-viewport-height, 100dvh)',
        overflowY: 'auto',
      }}
    >
      <Suspense fallback={null}>
        <InviteContent />
      </Suspense>
    </div>
  )
}

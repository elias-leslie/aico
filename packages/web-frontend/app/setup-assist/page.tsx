'use client'

import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { SetupAssistPage } from '@/components/collab/setup-assist/SetupAssistPage'

function SetupAssistContent() {
  const params = useSearchParams()
  const project = params.get('project') ?? ''
  return (
    <SetupAssistPage
      key={project}
      project={project}
      invite={params.get('invite') ?? ''}
      port={params.get('port')}
    />
  )
}

export default function Page() {
  return (
    <Suspense fallback={null}>
      <SetupAssistContent />
    </Suspense>
  )
}

'use client'

import { Suspense } from 'react'
import { TeamWindow } from '@/components/collab/TeamWindow'

export default function TeamPage() {
  return (
    <Suspense fallback={null}>
      <TeamWindow />
    </Suspense>
  )
}

'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import { ProjectsPage } from '@/components/projects/ProjectsPage'

/** /projects, and one project at /projects?id=<id>[&settings=1][&tab=roadmap|workflows|shared|changes|time]. */
function Projects() {
  const router = useRouter()
  const params = useSearchParams()
  const selected = params.get('id') ?? ''
  const settingsOpen = params.get('settings') === '1'
  const tab = params.get('tab')

  return (
    <ProjectsPage
      selected={selected}
      services={params.get('view') === 'services'}
      editEnvironments={
        settingsOpen && params.get('section') === 'environments'
      }
      initialSettingsOpen={settingsOpen}
      initialTab={tab}
      onSettingsClosed={() => {
        if (!settingsOpen) return
        const next = new URLSearchParams(params.toString())
        next.delete('settings')
        next.delete('section')
        const qs = next.toString()
        router.replace(qs ? `/projects?${qs}` : '/projects')
      }}
      onSelect={(id) =>
        router.push(id ? `/projects?id=${encodeURIComponent(id)}` : '/projects')
      }
    />
  )
}

export default function ProjectsRoute() {
  return (
    <Suspense fallback={null}>
      <Projects />
    </Suspense>
  )
}

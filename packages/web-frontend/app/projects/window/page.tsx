'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense } from 'react'
import frame from '@/components/frame/Frame.module.css'
import { ProjectDetail } from '@/components/projects/ProjectDetail'
import { requestNewSession } from '@/lib/frame/new-session-request'

function ProjectWindow() {
  const params = useSearchParams()
  const router = useRouter()
  const id = params.get('id')
  if (!id)
    return <p className="files-state">Open a project from the chat sidebar.</p>
  const settings = params.get('settings') === '1'
  const section = params.get('section')
  const startSession = (project: string) => {
    // The session dialog belongs in the chat that opened this project.
    try {
      const chat = window.opener
      if (
        chat &&
        !chat.closed &&
        chat.location.origin === window.location.origin
      ) {
        requestNewSession(project, chat)
        chat.focus()
        return
      }
    } catch {
      // The opener has navigated to another origin.
    }
    router.push('/?project=' + encodeURIComponent(project))
  }
  return (
    <div className={frame.frame}>
      <main className={frame.pageCol}>
        <ProjectDetail
          key={id}
          id={id}
          initialTab={params.get('tab')}
          initialSettingsOpen={
            settings &&
            (section === 'environments' || section === 'billing'
              ? section
              : true)
          }
          onSettingsClosed={() => {
            if (!settings) return
            const next = new URLSearchParams(params.toString())
            next.delete('settings')
            next.delete('section')
            router.replace('/projects/window?' + next)
          }}
          onNewSession={startSession}
        />
      </main>
    </div>
  )
}

export default function ProjectWindowPage() {
  return (
    <Suspense fallback={null}>
      <ProjectWindow />
    </Suspense>
  )
}
